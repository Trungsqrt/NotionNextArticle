/**
 * lib/study/services/attempt-service.ts - Idempotent persistence for completed Study attempts
 * ────────────────────────────────────────────────────────────────────────────────────────────
 * Persists one immutable aggregated summary record per completed Practice or Mock Exam
 * attempt to Notion (`Study Attempts`) with:
 * - Server-derived authenticated `userId` enforcement (never trusting client input).
 * - Distributed per-attempt locking (`withDistributedLock`) to prevent duplicate rows.
 * - Strict idempotency by `attemptId` comparing all immutable fields (never overwrites
 *   an existing completed attempt with different results or timestamps).
 * - Explicit `completedAt` preservation across delayed retries via HMAC-SHA256 signed
 *   retry receipts (`saveReceiptToken`).
 */

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import type { StudyRepositories } from '../repositories'
import type { StudyAttemptRecord } from '../types'
import { studyAttemptRecordSchema } from '../schemas'
import {
  DistributedLockLostError,
  DistributedLockUnavailableError,
  withDistributedLock,
  type DistributedLockOptions,
} from '../concurrency/distributed-lock'
import type { GradedExamResult } from './exam-service'
import type { GradedPracticeSubmission } from './practice-service'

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

interface AttemptSaveReceiptPayload {
  sub: string
  attempt: StudyAttemptRecord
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

  return {
    sub: obj.sub,
    attempt: parsedAttempt.data,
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
    isoInstantsEqual(a.completedAt, b.completedAt) &&
    a.totalQuestions === b.totalQuestions &&
    a.correctAnswers === b.correctAnswers &&
    a.incorrectAnswers === b.incorrectAnswers &&
    a.skippedQuestions === b.skippedQuestions &&
    a.scorePercent === b.scorePercent
  )
}

export function buildPracticeAttemptRecord(params: {
  attemptId?: string
  userId: string
  completedAt: string
  submission: GradedPracticeSubmission
}): StudyAttemptRecord {
  return studyAttemptRecordSchema.parse({
    attemptId: (params.attemptId || randomUUID()).trim(),
    userId: params.userId,
    examId: params.submission.examId,
    mode: 'practice',
    completedAt: params.completedAt,
    totalQuestions: params.submission.totalQuestions,
    correctAnswers: params.submission.correctCount,
    incorrectAnswers: params.submission.incorrectCount,
    skippedQuestions: params.submission.skippedCount,
    scorePercent: params.submission.accuracyPercent,
  })
}

export function buildMockExamAttemptRecord(params: {
  attemptId?: string
  userId: string
  graded: GradedExamResult
}): StudyAttemptRecord {
  return studyAttemptRecordSchema.parse({
    attemptId: (params.attemptId || randomUUID()).trim(),
    userId: params.userId,
    examId: params.graded.examId,
    mode: 'mock_exam',
    completedAt: params.graded.submittedAt,
    totalQuestions: params.graded.totalQuestions,
    correctAnswers: params.graded.correctCount,
    incorrectAnswers: params.graded.incorrectCount,
    skippedQuestions: params.graded.skippedCount,
    scorePercent: params.graded.scorePercent,
  })
}

/**
 * Persists a single immutable completed Practice or Mock Exam attempt record
 * idempotently under a per-attempt distributed lock.
 *
 * Guarantees:
 * - Never duplicates an existing `attemptId`.
 * - Rejects cross-user reuse (`403 ATTEMPT_USER_MISMATCH`) and mismatched payloads
 *   or timestamps (`409 ATTEMPT_ID_CONFLICT`) so completed attempts are never overwritten.
 */
export async function persistCompletedAttempt(
  input: {
    attempt: StudyAttemptRecord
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
  const validAttempt = studyAttemptRecordSchema.parse(input.attempt)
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

      return {
        status: 'saved',
        attemptId: validAttempt.attemptId,
        completedAt: existing?.completedAt || validAttempt.completedAt,
        duplicate,
      }
    },
    input.lockOptions
  )
}

/**
 * Best-effort wrapper used right after server-side grading succeeds:
 * - On success: returns `{ status: 'saved', ... }`.
 * - On persistence failure: logs a safe structured error, preserves the graded
 *   response, and returns `{ status: 'failed', saveReceiptToken, retryable }` so
 *   the client can display the result and retry saving with the same `attemptId`
 *   and original `completedAt`.
 */
export async function tryPersistCompletedAttempt(
  input: {
    attempt: StudyAttemptRecord
    sessionSecret?: string
    lockOptions?: DistributedLockOptions
  },
  repos: StudyRepositories
): Promise<AttemptPersistenceResult> {
  try {
    return await persistCompletedAttempt(
      {
        attempt: input.attempt,
        lockOptions: input.lockOptions,
      },
      repos
    )
  } catch (err) {
    const errorCode =
      err instanceof AttemptServiceError ||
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

    const saveReceiptToken =
      retryable && input.sessionSecret
        ? signAttemptSaveReceipt(
            {
              sub: input.attempt.userId,
              attempt: input.attempt,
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

  return persistCompletedAttempt(
    {
      attempt: receipt.attempt,
      lockOptions: input.lockOptions,
    },
    repos
  )
}
