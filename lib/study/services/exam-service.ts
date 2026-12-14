/**
 * lib/study/services/exam-service.ts - Timed CSA Mock Exam simulation
 * ────────────────────────────────────────────────────────────────────
 * Starts a timed exam session with an HMAC-signed `examToken` (never exposing
 * answer keys before submission) and grades the entire exam server-side on
 * submission, returning score, counts, topic breakdown, and post-exam review.
 */

import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'
import { DataIntegrityError, type StudyRepositories } from '../repositories'
import type { ExamCollection, StudyQuestion, StudyQuestionPrompt } from '../types'
import { studyQuestionSchema, toQuestionPrompt } from '../schemas'
import { gradeQuestionAnswer, type GradedQuestionResult } from './grading'
import {
  fisherYatesShuffle,
  reorderOptionFeedbackByOptionIds,
  reorderOptionsByIds,
  shouldPreserveOptionOrder,
  type RandomFn,
} from '../exam-shuffle'

export const DEFAULT_EXAM_DURATION_MINUTES = 90
export const EXAM_PASS_THRESHOLD_PERCENT = 70

export type ExamSubmissionErrorCode =
  | 'EXAM_TOKEN_INVALID'
  | 'EXAM_USER_MISMATCH'
  | 'EXAM_EXPIRED'
  | 'EXAM_UNAVAILABLE'
  | 'EXAM_QUESTIONS_MISSING'
  | 'EXAM_QUESTIONS_UNPUBLISHED'
  | 'EXAM_QUESTIONS_MISMATCH'
  | 'EXAM_QUESTIONS_CHANGED'
  | 'EXAM_QUESTIONS_INVALID'

export class ExamSubmissionError extends Error {
  readonly code: ExamSubmissionErrorCode
  readonly status: number

  constructor(code: ExamSubmissionErrorCode, status: number, message: string) {
    super(message)
    this.name = 'ExamSubmissionError'
    this.code = code
    this.status = status
  }
}

interface ExamTokenPayload {
  sub: string
  examId: string
  questionIds: string[]
  /** Per-question option ID order (parallel to `questionIds`) for consistent post-exam review */
  optionOrders?: string[][]
  /** Per-question `contentVersion` captured at exam start (parallel to `questionIds`) */
  contentVersions?: number[]
  iat: number
  exp: number
}

function defaultCryptoRandom(): number {
  return randomInt(0, 0x1_0000_0000) / 0x1_0000_0000
}

export interface StartedExamSession {
  exam: ExamCollection
  examToken: string
  startedAt: string
  expiresAt: string
  durationMinutes: number
  questions: StudyQuestionPrompt[]
}

export interface ExamTopicBreakdown {
  topic: string
  total: number
  correct: number
  incorrect: number
  skipped: number
  accuracyPercent: number
}

export interface ExamQuestionReviewItem extends GradedQuestionResult {
  prompt: StudyQuestionPrompt
}

export interface GradedExamResult {
  examId: string
  startedAt?: string
  submittedAt: string
  totalQuestions: number
  correctCount: number
  incorrectCount: number
  skippedCount: number
  scorePercent: number
  passed: boolean
  passThresholdPercent: number
  topicBreakdown: ExamTopicBreakdown[]
  reviewItems: ExamQuestionReviewItem[]
}

function signExamToken(payload: ExamTokenPayload, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const input = `exam1.${encoded}`
  const sig = createHmac('sha256', secret).update(input).digest().toString('base64url')
  return `${input}.${sig}`
}

function verifyExamToken(
  token: string,
  secret: string
): { ok: true; payload: ExamTokenPayload } | { ok: false; reason: string } {
  const parts = (token || '').split('.')
  if (parts.length !== 3 || parts[0] !== 'exam1') {
    return { ok: false, reason: 'malformed' }
  }
  const [, encoded, providedSig] = parts
  const expectedSig = createHmac('sha256', secret).update(`exam1.${encoded}`).digest()
  let providedBuf: Buffer
  try {
    providedBuf = Buffer.from(providedSig, 'base64url')
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (providedBuf.length !== expectedSig.length || !timingSafeEqual(providedBuf, expectedSig)) {
    return { ok: false, reason: 'invalid_signature' }
  }

  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as ExamTokenPayload
    if (
      !parsed ||
      typeof parsed.sub !== 'string' ||
      parsed.sub.trim().length === 0 ||
      typeof parsed.examId !== 'string' ||
      parsed.examId.trim().length === 0 ||
      !Array.isArray(parsed.questionIds) ||
      parsed.questionIds.length === 0 ||
      !parsed.questionIds.every((id) => typeof id === 'string' && id.trim().length > 0) ||
      new Set(parsed.questionIds).size !== parsed.questionIds.length ||
      typeof parsed.iat !== 'number' ||
      !Number.isFinite(parsed.iat) ||
      typeof parsed.exp !== 'number' ||
      !Number.isFinite(parsed.exp)
    ) {
      return { ok: false, reason: 'malformed' }
    }
    if (parsed.optionOrders !== undefined) {
      const validOptionOrders =
        Array.isArray(parsed.optionOrders) &&
        parsed.optionOrders.length === parsed.questionIds.length &&
        parsed.optionOrders.every(
          (order) =>
            Array.isArray(order) &&
            order.length > 0 &&
            order.every((optId) => typeof optId === 'string' && optId.trim().length > 0) &&
            new Set(order).size === order.length
        )
      if (!validOptionOrders) {
        return { ok: false, reason: 'malformed' }
      }
    }
    if (parsed.contentVersions !== undefined) {
      const validContentVersions =
        Array.isArray(parsed.contentVersions) &&
        parsed.contentVersions.length === parsed.questionIds.length &&
        parsed.contentVersions.every((ver) => typeof ver === 'number' && Number.isInteger(ver) && ver >= 1)
      if (!validContentVersions) {
        return { ok: false, reason: 'malformed' }
      }
    }
    return { ok: true, payload: parsed }
  } catch {
    return { ok: false, reason: 'malformed' }
  }
}

function hasMatchingOptionIds(
  question: StudyQuestion,
  expectedOptionOrder: readonly string[]
): boolean {
  if (question.options.length !== expectedOptionOrder.length) return false
  const expectedSet = new Set(expectedOptionOrder)
  if (expectedSet.size !== question.options.length) return false
  return question.options.every((opt) => expectedSet.has(opt.id))
}

export async function startExamSession(
  input: {
    userId: string
    examId: string
    durationMinutes?: number
    sessionSecret: string
    nowSec?: number
    /** Optional PRNG hook for deterministic unit tests; defaults to crypto randomness */
    random?: RandomFn
  },
  repos: StudyRepositories
): Promise<StartedExamSession | null> {
  const exam = await repos.exams.findByExamId(input.examId)
  if (!exam || exam.status !== 'published') return null

  const questions = await repos.questions.listByExamId(exam.examId, { status: 'published' })
  if (questions.length === 0) return null

  const rng = input.random ?? defaultCryptoRandom
  const shuffledQuestions = fisherYatesShuffle(questions, rng)
  const optionOrders: string[][] = []
  const contentVersions: number[] = []
  const shuffledPrompts: StudyQuestionPrompt[] = shuffledQuestions.map((question) => {
    const prompt = toQuestionPrompt(question)
    const orderedOptions = shouldPreserveOptionOrder(question)
      ? [...prompt.options]
      : fisherYatesShuffle(prompt.options, rng)
    optionOrders.push(orderedOptions.map((opt) => opt.id))
    contentVersions.push(question.contentVersion)
    return {
      ...prompt,
      options: orderedOptions,
    }
  })

  const durationMinutes = Math.min(
    Math.max(input.durationMinutes ?? DEFAULT_EXAM_DURATION_MINUTES, 5),
    180
  )
  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000)
  // Allow 10-minute grace window on server submission for network latency / auto-submit
  const expSec = nowSec + (durationMinutes + 10) * 60

  const token = signExamToken(
    {
      sub: input.userId,
      examId: exam.examId,
      questionIds: shuffledQuestions.map((q) => q.questionId),
      optionOrders,
      contentVersions,
      iat: nowSec,
      exp: expSec,
    },
    input.sessionSecret
  )

  return {
    exam,
    examToken: token,
    startedAt: new Date(nowSec * 1000).toISOString(),
    expiresAt: new Date((nowSec + durationMinutes * 60) * 1000).toISOString(),
    durationMinutes,
    questions: shuffledPrompts,
  }
}

export async function submitExamSession(
  input: {
    userId: string
    examToken: string
    answers: Record<string, string[]>
    sessionSecret: string
    nowSec?: number
  },
  repos: StudyRepositories
): Promise<GradedExamResult> {
  const verified = verifyExamToken(input.examToken, input.sessionSecret)
  if (!verified.ok) {
    throw new ExamSubmissionError('EXAM_TOKEN_INVALID', 400, 'Invalid exam session token')
  }

  const { payload } = verified
  if (payload.sub !== input.userId) {
    throw new ExamSubmissionError(
      'EXAM_USER_MISMATCH',
      403,
      'Exam session belongs to another user'
    )
  }

  const nowSec = input.nowSec ?? Math.floor(Date.now() / 1000)
  if (nowSec > payload.exp) {
    throw new ExamSubmissionError(
      'EXAM_EXPIRED',
      400,
      'Exam session has expired past the submission grace period. Please start a new attempt.'
    )
  }

  let exam: ExamCollection | null
  let fetchedQuestions: StudyQuestion[]
  try {
    ;[exam, fetchedQuestions] = await Promise.all([
      repos.exams.findByExamId(payload.examId, { bypassCache: true }),
      repos.questions.listByQuestionIds(payload.questionIds, { bypassCache: true }),
    ])
  } catch (err) {
    if (err instanceof DataIntegrityError) {
      throw new ExamSubmissionError(
        'EXAM_QUESTIONS_INVALID',
        409,
        'One or more questions in this exam contain invalid data and cannot be graded reliably. Please start a new attempt.'
      )
    }
    throw err
  }

  if (!exam || exam.status !== 'published') {
    throw new ExamSubmissionError(
      'EXAM_UNAVAILABLE',
      409,
      'This exam collection is no longer published and cannot be graded. Please return to Mock Exams.'
    )
  }

  const byId = new Map<string, StudyQuestion>()
  for (const q of fetchedQuestions) {
    if (byId.has(q.questionId)) {
      throw new ExamSubmissionError(
        'EXAM_QUESTIONS_INVALID',
        409,
        'Duplicate question records were found for this exam, so it cannot be graded reliably. Please start a new attempt.'
      )
    }
    byId.set(q.questionId, q)
  }

  // Validate every single question from the signed session before computing scores.
  // Never silently skip missing, unpublished, moved, invalid, or modified questions.
  const validatedQuestions: StudyQuestion[] = []
  for (let i = 0; i < payload.questionIds.length; i++) {
    const qId = payload.questionIds[i]
    const q = byId.get(qId)
    if (!q) {
      throw new ExamSubmissionError(
        'EXAM_QUESTIONS_MISSING',
        409,
        'Some questions from this exam session are no longer available, so the exam cannot be graded reliably. Please start a new attempt.'
      )
    }

    if (!studyQuestionSchema.safeParse(q).success) {
      throw new ExamSubmissionError(
        'EXAM_QUESTIONS_INVALID',
        409,
        'One or more questions in this exam are invalid and cannot be graded reliably. Please start a new attempt.'
      )
    }

    if (q.examId !== payload.examId) {
      throw new ExamSubmissionError(
        'EXAM_QUESTIONS_MISMATCH',
        409,
        'One or more questions no longer belong to this exam collection, so the exam cannot be graded reliably. Please start a new attempt.'
      )
    }

    if (q.status !== 'published') {
      throw new ExamSubmissionError(
        'EXAM_QUESTIONS_UNPUBLISHED',
        409,
        'One or more questions in this exam were unpublished or retired while your attempt was in progress, so it cannot be graded reliably. Please start a new attempt.'
      )
    }

    const expectedVersion = payload.contentVersions?.[i]
    if (expectedVersion !== undefined && q.contentVersion !== expectedVersion) {
      throw new ExamSubmissionError(
        'EXAM_QUESTIONS_CHANGED',
        409,
        'One or more questions were updated while your exam was in progress, so it cannot be graded reliably. Please start a new attempt.'
      )
    }

    const sessionOptionOrder = payload.optionOrders?.[i]
    if (sessionOptionOrder && !hasMatchingOptionIds(q, sessionOptionOrder)) {
      throw new ExamSubmissionError(
        'EXAM_QUESTIONS_CHANGED',
        409,
        'Answer options for one or more questions changed while your exam was in progress, so it cannot be graded reliably. Please start a new attempt.'
      )
    }

    validatedQuestions.push(q)
  }

  let correctCount = 0
  let incorrectCount = 0
  let skippedCount = 0
  const topicStats = new Map<string, { total: number; correct: number; incorrect: number; skipped: number }>()
  const reviewItems: ExamQuestionReviewItem[] = []

  for (let i = 0; i < validatedQuestions.length; i++) {
    const q = validatedQuestions[i]
    const qId = q.questionId

    const selected = Array.isArray(input.answers?.[qId]) ? input.answers[qId] : []
    const graded = gradeQuestionAnswer(q, selected)
    const sessionOptionOrder = payload.optionOrders?.[i]
    const basePrompt = toQuestionPrompt(q)
    const reviewPrompt: StudyQuestionPrompt = {
      ...basePrompt,
      options: reorderOptionsByIds(basePrompt.options, sessionOptionOrder),
    }

    const t = topicStats.get(q.topic) || { total: 0, correct: 0, incorrect: 0, skipped: 0 }
    t.total += 1

    if (graded.isSkipped) {
      skippedCount += 1
      t.skipped += 1
    } else if (graded.isCorrect) {
      correctCount += 1
      t.correct += 1
    } else {
      incorrectCount += 1
      t.incorrect += 1
    }

    topicStats.set(q.topic, t)
    reviewItems.push({
      ...graded,
      optionFeedback: reorderOptionFeedbackByOptionIds(graded.optionFeedback, sessionOptionOrder),
      prompt: reviewPrompt,
    })
  }

  const totalQuestions = payload.questionIds.length
  const scorePercent =
    totalQuestions > 0 ? Math.round((correctCount / totalQuestions) * 100) : 0

  const topicBreakdown: ExamTopicBreakdown[] = [...topicStats.entries()]
    .map(([topic, s]) => ({
      topic,
      total: s.total,
      correct: s.correct,
      incorrect: s.incorrect,
      skipped: s.skipped,
      accuracyPercent: s.total > 0 ? Math.round((s.correct / s.total) * 100) : 0,
    }))
    .sort((a, b) => a.topic.localeCompare(b.topic))

  return {
    examId: payload.examId,
    startedAt: new Date(payload.iat * 1000).toISOString(),
    submittedAt: new Date(nowSec * 1000).toISOString(),
    totalQuestions,
    correctCount,
    incorrectCount,
    skippedCount,
    scorePercent,
    passed: scorePercent >= EXAM_PASS_THRESHOLD_PERCENT,
    passThresholdPercent: EXAM_PASS_THRESHOLD_PERCENT,
    topicBreakdown,
    reviewItems,
  }
}
