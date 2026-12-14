/**
 * lib/study/services/attempt-service.ts - Idempotent persistence for completed Study attempts
 * ────────────────────────────────────────────────────────────────────────────────────────────
 * Persists newly completed Practice and Mock Exam attempts to Notion (`Study Attempts`
 * and optional `Study Attempt Answers`) with:
 * - Server-derived authenticated `userId` enforcement (never trusting client input).
 * - Distributed per-attempt locking (`withDistributedLock`) to prevent duplicate rows.
 * - Strict idempotency by `attemptId` + payload consistency check (never overwrites an
 *   existing completed attempt with a different result).
 * - Safe partial-write recovery for optional `Study Attempt Answers` rows.
 * - HMAC-signed retry receipts (`saveReceiptToken`) so failed writes can be retried
 *   cleanly with the exact same `attemptId` without re-trusting client-supplied scores.
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { StudyRepositories } from '../repositories'
import type {
  StudyAttemptAnswerRecord,
  StudyAttemptRecord,
} from '../types'
import {
  buildAttemptAnswerRecordId,
  studyAttemptAnswerRecordSchema,
  studyAttemptRecordSchema,
} from '../schemas'
import {
  DistributedLockLostError,
  DistributedLockUnavailableError,
  withDistributedLock,
  type DistributedLockOptions,
} from '../concurrency/distributed-lock'
import type { GradedExamResult } from './exam-service'
import type { GradedPracticeSubmission } from './practice-service'
import type { StudyQuestion } from '../types'

export type AttemptServiceErrorCode =
  | 'ATTEMPTS_NOT_CONFIGURED'
  | 'ATTEMPT_USER_MISMATCH'
  | 'ATTEMPT_ID_CONFLICT'
  | 'RECEIPT_INVALID'
  | 'RECEIPT_EXPIRED'

export class AttemptServiceError extends Error {
  readonly code: AttemptServiceErrorCode
  readonly status: number

  constructor(code: AttemptServiceErrorCode, status: number, message: string) {
    super(message)
    this.name = 'AttemptServiceError'
    this.code = code
    this.status = status
  }
}

export interface AttemptPersistenceSaved {
  status: 'saved'
  attemptId: string
  completedAt: string
  duplicate: boolean
  /** True only when STUDY_NOTION_ATTEMPT_ANSWERS_DB_ID is configured and answer rows were persisted */
  answersPersisted: boolean
  answersSavedCount: number
}

export interface AttemptPersistenceFailed {
  status: 'failed'
  attemptId: string
  completedAt: string
  retryable: boolean
  errorCode: string
  saveReceiptToken?: string
}

export type AttemptPersistenceResult = AttemptPersistenceSaved | AttemptPersistenceFailed

/**
 * Compact server-signed selection snapshot used only when optional answer-level
 * persistence is enabled and question lookup failed during finish. On retry,
 * authoritative correct answers and versions are loaded from Notion—never trusted
 * from the client.
 */
export interface PracticeAnswerRetrySource {
  examId: string
  selectionsByQuestionId: Record<string, string[]>
}

interface AttemptSaveReceiptPayload {
  sub: string
  attempt: StudyAttemptRecord
  answers?: StudyAttemptAnswerRecord[]
  practiceAnswerSource?: PracticeAnswerRetrySource
  iat: number
  exp: number
}

const RECEIPT_PREFIX = 'att1'
const RECEIPT_TTL_SEC = 30 * 60 // 30 minutes for manual retry after transient failure

export function signAttemptSaveReceipt(
  payload: Omit<AttemptSaveReceiptPayload, 'iat' | 'exp'>,
  sessionSecret: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): string {
  const fullPayload: AttemptSaveReceiptPayload = {
    ...payload,
    iat: nowSec,
    exp: nowSec + RECEIPT_TTL_SEC,
  }
  const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url')
  const input = `${RECEIPT_PREFIX}.${encoded}`
  const sig = createHmac('sha256', sessionSecret).update(input).digest().toString('base64url')
  return `${input}.${sig}`
}

export function verifyAttemptSaveReceipt(
  token: string,
  sessionSecret: string,
  nowSec: number = Math.floor(Date.now() / 1000)
): AttemptSaveReceiptPayload {
  const parts = (token || '').split('.')
  if (parts.length !== 3 || parts[0] !== RECEIPT_PREFIX) {
    throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
  }
  const [, encoded, providedSig] = parts
  const expectedSig = createHmac('sha256', sessionSecret)
    .update(`${RECEIPT_PREFIX}.${encoded}`)
    .digest()

  let providedBuf: Buffer
  try {
    providedBuf = Buffer.from(providedSig, 'base64url')
  } catch {
    throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
  }
  if (providedBuf.length !== expectedSig.length || !timingSafeEqual(providedBuf, expectedSig)) {
    throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
  } catch {
    throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
  }
  const obj = parsed as Partial<AttemptSaveReceiptPayload>
  if (
    typeof obj.sub !== 'string' ||
    !obj.sub.trim() ||
    typeof obj.exp !== 'number' ||
    !Number.isFinite(obj.exp) ||
    typeof obj.iat !== 'number' ||
    !Number.isFinite(obj.iat)
  ) {
    throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
  }

  if (nowSec > obj.exp) {
    throw new AttemptServiceError(
      'RECEIPT_EXPIRED',
      400,
      'Save retry window expired. Complete a new attempt to record progress.'
    )
  }

  const parsedAttempt = studyAttemptRecordSchema.safeParse(obj.attempt)
  if (!parsedAttempt.success || parsedAttempt.data.userId !== obj.sub) {
    throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
  }

  let validatedAnswers: StudyAttemptAnswerRecord[] | undefined
  if (obj.answers !== undefined) {
    if (!Array.isArray(obj.answers)) {
      throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
    }
    validatedAnswers = obj.answers.map((raw) => {
      const check = studyAttemptAnswerRecordSchema.safeParse(raw)
      if (
        !check.success ||
        check.data.userId !== obj.sub ||
        check.data.attemptId !== parsedAttempt.data.attemptId
      ) {
        throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
      }
      return check.data
    })
  }

  let validatedPracticeSource: PracticeAnswerRetrySource | undefined
  if (obj.practiceAnswerSource !== undefined) {
    const src = obj.practiceAnswerSource as Partial<PracticeAnswerRetrySource>
    if (
      !src ||
      typeof src !== 'object' ||
      typeof src.examId !== 'string' ||
      src.examId !== parsedAttempt.data.examId ||
      !src.selectionsByQuestionId ||
      typeof src.selectionsByQuestionId !== 'object' ||
      Array.isArray(src.selectionsByQuestionId)
    ) {
      throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
    }
    const cleanSelections: Record<string, string[]> = {}
    for (const [qId, optIds] of Object.entries(src.selectionsByQuestionId)) {
      if (
        typeof qId !== 'string' ||
        qId.trim().length === 0 ||
        !Array.isArray(optIds) ||
        optIds.length > 10 ||
        !optIds.every((id) => typeof id === 'string' && id.trim().length > 0 && id.length <= 16)
      ) {
        throw new AttemptServiceError('RECEIPT_INVALID', 400, 'Invalid attempt save receipt.')
      }
      cleanSelections[qId] = optIds.map((id) => id.trim())
    }
    validatedPracticeSource = {
      examId: src.examId,
      selectionsByQuestionId: cleanSelections,
    }
  }

  return {
    sub: obj.sub,
    attempt: parsedAttempt.data,
    ...(validatedAnswers ? { answers: validatedAnswers } : {}),
    ...(validatedPracticeSource ? { practiceAnswerSource: validatedPracticeSource } : {}),
    iat: obj.iat,
    exp: obj.exp,
  }
}

function isoInstantsEqual(a: string, b: string): boolean {
  const aMs = Date.parse(a)
  const bMs = Date.parse(b)
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
    return aMs === bMs
  }
  return a === b
}

function attemptsMatch(a: StudyAttemptRecord, b: StudyAttemptRecord): boolean {
  return (
    a.attemptId === b.attemptId &&
    a.userId === b.userId &&
    a.examId === b.examId &&
    a.mode === b.mode &&
    isoInstantsEqual(a.startedAt, b.startedAt) &&
    isoInstantsEqual(a.completedAt, b.completedAt) &&
    a.durationSec === b.durationSec &&
    a.totalQuestions === b.totalQuestions &&
    a.answeredQuestions === b.answeredQuestions &&
    a.correctAnswers === b.correctAnswers &&
    a.incorrectAnswers === b.incorrectAnswers &&
    a.skippedQuestions === b.skippedQuestions &&
    a.scorePercent === b.scorePercent
  )
}

export function computeDurationSeconds(startedAtIso: string, completedAtIso: string): number {
  const startMs = Date.parse(startedAtIso)
  const endMs = Date.parse(completedAtIso)
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) return 0
  return Math.min(86400 * 7, Math.round((endMs - startMs) / 1000))
}

export function normalizeStartedAt(rawStartedAt: string | undefined, fallbackIso: string): string {
  if (!rawStartedAt || typeof rawStartedAt !== 'string') return fallbackIso
  const parsed = Date.parse(rawStartedAt)
  if (Number.isNaN(parsed)) return fallbackIso
  const fallbackMs = Date.parse(fallbackIso)
  if (!Number.isNaN(fallbackMs) && parsed > fallbackMs) return fallbackIso
  return new Date(parsed).toISOString()
}

export function buildPracticeAttemptRecord(params: {
  attemptId?: string
  userId: string
  startedAt?: string
  completedAt: string
  submission: GradedPracticeSubmission
}): StudyAttemptRecord {
  const completedAt = params.completedAt
  const startedAt = normalizeStartedAt(params.startedAt, completedAt)
  return studyAttemptRecordSchema.parse({
    attemptId: (params.attemptId || randomUUID()).trim(),
    userId: params.userId,
    examId: params.submission.examId,
    mode: 'practice',
    startedAt,
    completedAt,
    durationSec: computeDurationSeconds(startedAt, completedAt),
    totalQuestions: params.submission.totalQuestions,
    answeredQuestions: params.submission.answeredCount,
    correctAnswers: params.submission.correctCount,
    incorrectAnswers: params.submission.incorrectCount,
    skippedQuestions: params.submission.skippedCount,
    scorePercent: params.submission.accuracyPercent,
  })
}

export function buildPracticeAttemptAnswerRecords(params: {
  attemptId: string
  userId: string
  questions: readonly StudyQuestion[]
  submission: GradedPracticeSubmission
  alreadyCheckedSelections?: Readonly<Record<string, readonly string[]>>
}): StudyAttemptAnswerRecord[] {
  const records: StudyAttemptAnswerRecord[] = []
  for (let i = 0; i < params.questions.length; i++) {
    const q = params.questions[i]
    const order = i + 1
    const graded = params.submission.results[q.questionId]
    const selectedOptionIds = graded
      ? [...graded.selectedOptionIds]
      : [...(params.alreadyCheckedSelections?.[q.questionId] || [])]
    const isSkipped = graded ? graded.isSkipped : selectedOptionIds.length === 0
    const isCorrect = graded
      ? graded.isCorrect
      : !isSkipped &&
        selectedOptionIds.length === q.correctOptionIds.length &&
        selectedOptionIds.every((id) => q.correctOptionIds.includes(id))

    records.push({
      answerRecordId: buildAttemptAnswerRecordId(params.attemptId, order),
      attemptId: params.attemptId,
      userId: params.userId,
      questionId: q.questionId,
      questionOrder: order,
      selectedOptionIds,
      correctOptionIds: [...q.correctOptionIds],
      result: isSkipped ? 'skipped' : isCorrect ? 'correct' : 'incorrect',
      contentVersion: graded?.contentVersion ?? q.contentVersion,
    })
  }
  return records
}

export function buildPracticeAttemptAnswerRecordsFromSelections(params: {
  attemptId: string
  userId: string
  questions: readonly StudyQuestion[]
  selectionsByQuestionId: Readonly<Record<string, readonly string[]>>
}): StudyAttemptAnswerRecord[] {
  const records: StudyAttemptAnswerRecord[] = []
  for (let i = 0; i < params.questions.length; i++) {
    const q = params.questions[i]
    const order = i + 1
    const validOptionIds = new Set(q.options.map((opt) => opt.id))
    const selectedOptionIds = [
      ...new Set(
        (params.selectionsByQuestionId[q.questionId] || [])
          .map((id) => String(id || '').trim())
          .filter((id) => validOptionIds.has(id))
      ),
    ]
    const isSkipped = selectedOptionIds.length === 0
    const isCorrect =
      !isSkipped &&
      selectedOptionIds.length === q.correctOptionIds.length &&
      selectedOptionIds.every((id) => q.correctOptionIds.includes(id))

    records.push({
      answerRecordId: buildAttemptAnswerRecordId(params.attemptId, order),
      attemptId: params.attemptId,
      userId: params.userId,
      questionId: q.questionId,
      questionOrder: order,
      selectedOptionIds,
      correctOptionIds: [...q.correctOptionIds],
      result: isSkipped ? 'skipped' : isCorrect ? 'correct' : 'incorrect',
      contentVersion: q.contentVersion,
    })
  }
  return records
}

export function buildMockExamAttemptRecord(params: {
  attemptId?: string
  userId: string
  graded: GradedExamResult
}): StudyAttemptRecord {
  const completedAt = params.graded.submittedAt
  const startedAt = normalizeStartedAt(params.graded.startedAt, completedAt)
  const answeredQuestions = params.graded.correctCount + params.graded.incorrectCount
  return studyAttemptRecordSchema.parse({
    attemptId: (params.attemptId || randomUUID()).trim(),
    userId: params.userId,
    examId: params.graded.examId,
    mode: 'mock_exam',
    startedAt,
    completedAt,
    durationSec: computeDurationSeconds(startedAt, completedAt),
    totalQuestions: params.graded.totalQuestions,
    answeredQuestions,
    correctAnswers: params.graded.correctCount,
    incorrectAnswers: params.graded.incorrectCount,
    skippedQuestions: params.graded.skippedCount,
    scorePercent: params.graded.scorePercent,
  })
}

export function buildMockExamAttemptAnswerRecords(params: {
  attemptId: string
  userId: string
  graded: GradedExamResult
}): StudyAttemptAnswerRecord[] {
  return params.graded.reviewItems.map((item, idx) => {
    const order = idx + 1
    return {
      answerRecordId: buildAttemptAnswerRecordId(params.attemptId, order),
      attemptId: params.attemptId,
      userId: params.userId,
      questionId: item.questionId,
      questionOrder: order,
      selectedOptionIds: [...item.selectedOptionIds],
      correctOptionIds: [...item.correctOptionIds],
      result: item.isSkipped ? 'skipped' : item.isCorrect ? 'correct' : 'incorrect',
      contentVersion: item.prompt.contentVersion,
    }
  })
}

/**
 * Persists a completed Practice or Mock Exam attempt (and optional answer records
 * when `repos.attemptAnswers` is configured) idempotently under a distributed lock.
 *
 * Guarantees:
 * - Never duplicates an existing `attemptId`.
 * - Rejects cross-user reuse (`403 ATTEMPT_USER_MISMATCH`) and mismatched payloads
 *   (`409 ATTEMPT_ID_CONFLICT`) so completed attempts are never overwritten.
 * - Safely reconciles partial writes when `repos.attemptAnswers` is configured by
 *   creating ONLY missing answer rows on retry.
 * - Reports `status: 'saved'` only after all required records are persisted.
 */
export async function persistCompletedAttempt(
  input: {
    attempt: StudyAttemptRecord
    answers?: readonly StudyAttemptAnswerRecord[]
    lockOptions?: DistributedLockOptions
  },
  repos: StudyRepositories
): Promise<AttemptPersistenceSaved> {
  if (!repos.attempts) {
    throw new AttemptServiceError(
      'ATTEMPTS_NOT_CONFIGURED',
      503,
      'Study Attempts database is not configured.'
    )
  }

  const attemptsRepo = repos.attempts
  const answersRepo = repos.attemptAnswers
  const validAttempt = studyAttemptRecordSchema.parse(input.attempt)
  const validAnswers =
    answersRepo && Array.isArray(input.answers) && input.answers.length > 0
      ? input.answers.map((ans) => {
          const parsed = studyAttemptAnswerRecordSchema.parse(ans)
          if (
            parsed.attemptId !== validAttempt.attemptId ||
            parsed.userId !== validAttempt.userId
          ) {
            throw new AttemptServiceError(
              'ATTEMPT_ID_CONFLICT',
              409,
              'Answer record does not match attempt ownership.'
            )
          }
          return parsed
        })
      : []

  const lockKey = `study:lock:attempt:${validAttempt.attemptId}`

  return withDistributedLock(
    lockKey,
    async (lease) => {
      const existing = await attemptsRepo.findByAttemptId(validAttempt.attemptId)
      let duplicate = false

      if (existing) {
        if (existing.userId !== validAttempt.userId) {
          throw new AttemptServiceError(
            'ATTEMPT_USER_MISMATCH',
            403,
            'Attempt ID belongs to another user.'
          )
        }
        if (!attemptsMatch(existing, validAttempt)) {
          throw new AttemptServiceError(
            'ATTEMPT_ID_CONFLICT',
            409,
            'Attempt ID already exists with different results.'
          )
        }
        duplicate = true
      } else {
        lease.assertValid()
        const created = await attemptsRepo.createIfNotExists(validAttempt, {
          skipExistenceCheck: true,
        })
        duplicate = !created.created
      }

      // Persist optional per-question answer rows with safe partial-write recovery
      let answersSavedCount = 0
      if (answersRepo && validAnswers.length > 0) {
        const existingAnswers = await answersRepo.listByAttemptId(validAttempt.attemptId)
        const existingIds = new Set(existingAnswers.map((a) => a.answerRecordId))
        answersSavedCount = existingIds.size

        for (const ans of validAnswers) {
          if (existingIds.has(ans.answerRecordId)) continue
          lease.assertValid()
          await answersRepo.createIfNotExists(ans, { skipExistenceCheck: true })
          existingIds.add(ans.answerRecordId)
          answersSavedCount += 1
        }
      }

      return {
        status: 'saved',
        attemptId: validAttempt.attemptId,
        completedAt: existing?.completedAt || validAttempt.completedAt,
        duplicate,
        answersPersisted: Boolean(answersRepo && answersSavedCount > 0),
        answersSavedCount,
      }
    },
    input.lockOptions
  )
}

/**
 * Best-effort wrapper used right after server-side grading succeeds:
 * - Runs optional answer-record preparation (when `repos.attemptAnswers` is
 *   configured) inside the persistence boundary so optional question-lookup or
 *   answer-write failures can never turn a graded attempt into a 503 failure.
 * - On success: returns `{ status: 'saved', ... }`.
 * - On persistence failure: logs a safe structured error, preserves the graded
 *   response, and returns `{ status: 'failed', saveReceiptToken, retryable }` so
 *   the client can display the result and retry saving with the same `attemptId`.
 */
export async function tryPersistCompletedAttempt(
  input: {
    attempt: StudyAttemptRecord
    answers?: readonly StudyAttemptAnswerRecord[]
    /** Optional lazy answer builder invoked only when `repos.attemptAnswers` is configured */
    prepareAnswers?: () => Promise<readonly StudyAttemptAnswerRecord[]>
    /** Server-verified selection source embedded in retry receipt if `prepareAnswers` fails */
    practiceAnswerSource?: PracticeAnswerRetrySource
    sessionSecret?: string
    lockOptions?: DistributedLockOptions
  },
  repos: StudyRepositories
): Promise<AttemptPersistenceResult> {
  let resolvedAnswers: readonly StudyAttemptAnswerRecord[] | undefined = input.answers
  let answerPrepFailed = false

  try {
    if (repos.attemptAnswers && !resolvedAnswers && input.prepareAnswers) {
      try {
        resolvedAnswers = await input.prepareAnswers()
      } catch (prepErr) {
        answerPrepFailed = true
        throw prepErr
      }
    }

    return await persistCompletedAttempt(
      {
        attempt: input.attempt,
        answers: resolvedAnswers,
        lockOptions: input.lockOptions,
      },
      repos
    )
  } catch (err) {
    const errorCode = answerPrepFailed
      ? 'ANSWER_PREP_FAILED'
      : err instanceof AttemptServiceError ||
          err instanceof DistributedLockUnavailableError ||
          err instanceof DistributedLockLostError
        ? err.code
        : 'PERSISTENCE_FAILED'

    const retryable =
      errorCode !== 'ATTEMPT_USER_MISMATCH' && errorCode !== 'ATTEMPT_ID_CONFLICT'

    const e = (err && typeof err === 'object' ? err : {}) as {
      name?: string
      status?: number
      notionCode?: string
    }
    console.error('[study-attempts] persist_failed', {
      mode: input.attempt.mode,
      examId: input.attempt.examId,
      errorCode,
      errorName: typeof e.name === 'string' ? e.name : 'UnknownError',
      status: typeof e.status === 'number' ? e.status : undefined,
      notionCode: typeof e.notionCode === 'string' ? e.notionCode : undefined,
    })

    const hasPreparedAnswers = Boolean(
      repos.attemptAnswers && resolvedAnswers && resolvedAnswers.length > 0
    )
    const canEmbedPracticeSource = Boolean(
      repos.attemptAnswers && !hasPreparedAnswers && input.practiceAnswerSource
    )

    const saveReceiptToken =
      retryable && input.sessionSecret
        ? signAttemptSaveReceipt(
            {
              sub: input.attempt.userId,
              attempt: input.attempt,
              ...(hasPreparedAnswers ? { answers: [...resolvedAnswers!] } : {}),
              ...(canEmbedPracticeSource
                ? { practiceAnswerSource: input.practiceAnswerSource }
                : {}),
            },
            input.sessionSecret
          )
        : undefined

    return {
      status: 'failed',
      attemptId: input.attempt.attemptId,
      completedAt: input.attempt.completedAt,
      retryable,
      errorCode,
      ...(saveReceiptToken ? { saveReceiptToken } : {}),
    }
  }
}

export async function retryPersistAttemptFromReceipt(
  input: {
    userId: string
    saveReceiptToken: string
    sessionSecret: string
    nowSec?: number
    lockOptions?: DistributedLockOptions
  },
  repos: StudyRepositories
): Promise<AttemptPersistenceSaved> {
  const receipt = verifyAttemptSaveReceipt(
    input.saveReceiptToken,
    input.sessionSecret,
    input.nowSec
  )

  if (receipt.sub !== input.userId || receipt.attempt.userId !== input.userId) {
    throw new AttemptServiceError(
      'ATTEMPT_USER_MISMATCH',
      403,
      'This attempt belongs to a different account.'
    )
  }

  let resolvedAnswers = receipt.answers
  if (
    repos.attemptAnswers &&
    (!resolvedAnswers || resolvedAnswers.length === 0) &&
    receipt.practiceAnswerSource
  ) {
    const questions = await repos.questions.listByExamId(receipt.practiceAnswerSource.examId, {
      status: 'published',
    })
    resolvedAnswers = buildPracticeAttemptAnswerRecordsFromSelections({
      attemptId: receipt.attempt.attemptId,
      userId: input.userId,
      questions,
      selectionsByQuestionId: receipt.practiceAnswerSource.selectionsByQuestionId,
    })
  }

  return persistCompletedAttempt(
    {
      attempt: receipt.attempt,
      answers: resolvedAnswers,
      lockOptions: input.lockOptions,
    },
    repos
  )
}
