import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireStudyApiSession } from '../../../../../lib/study/auth/guard'
import {
  NO_STORE_PRIVATE_HEADERS,
  getClientIp,
  checkApiRateLimit,
} from '../../../../../lib/study/auth/security'
import { getStudyAuthConfig } from '../../../../../lib/study/config'
import { createNotionStudyRepositories, DataIntegrityError } from '../../../../../lib/study/repositories'
import { stableIdSchema } from '../../../../../lib/study/schemas'
import {
  buildMockExamAttemptAnswerRecords,
  buildMockExamAttemptRecord,
  tryPersistCompletedAttempt,
} from '../../../../../lib/study/services/attempt-service'
import {
  ExamSubmissionError,
  submitExamSession,
} from '../../../../../lib/study/services/exam-service'

export const dynamic = 'force-dynamic'

const submitBodySchema = z.object({
  examToken: z.string().min(20).max(20000),
  answers: z.record(z.string(), z.array(z.string().trim().min(1).max(16)).max(10)),
  expectedUserId: stableIdSchema.optional(),
  attemptId: stableIdSchema.optional(),
})

export async function POST(request: Request) {
  const rate = checkApiRateLimit(getClientIp(request), 'study-exam-submit', 30, 60 * 1000)
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: { ...NO_STORE_PRIVATE_HEADERS, 'Retry-After': String(rate.retryAfterSec) } }
    )
  }

  const guard = await requireStudyApiSession(request)
  if (!guard.ok) return guard.response

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400, headers: NO_STORE_PRIVATE_HEADERS })
  }

  const parsed = submitBodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid exam submission payload' }, { status: 400, headers: NO_STORE_PRIVATE_HEADERS })
  }

  if (parsed.data.expectedUserId && parsed.data.expectedUserId !== guard.user.userId) {
    return NextResponse.json(
      {
        error:
          'This exam belongs to a different account. Sign in with the original account in a new tab, or start a new exam.',
        code: 'EXAM_USER_MISMATCH',
      },
      { status: 403, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  try {
    const authConfig = getStudyAuthConfig()
    const repos = createNotionStudyRepositories()
    const graded = await submitExamSession(
      {
        userId: guard.user.userId,
        examToken: parsed.data.examToken,
        answers: parsed.data.answers,
        sessionSecret: authConfig.sessionSecret,
      },
      repos
    )

    const attempt = buildMockExamAttemptRecord({
      attemptId: parsed.data.attemptId,
      userId: guard.user.userId,
      graded,
    })
    const answerRecords = repos.attemptAnswers
      ? buildMockExamAttemptAnswerRecords({
          attemptId: attempt.attemptId,
          userId: guard.user.userId,
          graded,
        })
      : undefined

    const persistence = await tryPersistCompletedAttempt(
      {
        attempt,
        answers: answerRecords,
        sessionSecret: authConfig.sessionSecret,
      },
      repos
    )

    return NextResponse.json(
      {
        ...graded,
        userId: guard.user.userId,
        attemptId: attempt.attemptId,
        persistence,
      },
      { status: 200, headers: NO_STORE_PRIVATE_HEADERS }
    )
  } catch (err) {
    if (err instanceof ExamSubmissionError) {
      return NextResponse.json(
        {
          error:
            err.code === 'EXAM_USER_MISMATCH'
              ? 'This exam belongs to a different account. Sign in with the original account in a new tab, or start a new exam.'
              : err.message,
          code: err.code,
        },
        { status: err.status, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    if (err instanceof DataIntegrityError) {
      return NextResponse.json(
        {
          error:
            'One or more questions in this exam contain invalid data and cannot be graded reliably. Please start a new attempt.',
          code: 'EXAM_QUESTIONS_INVALID',
        },
        { status: 409, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    const msg = err instanceof Error ? err.message : ''
    if (msg.includes('another user')) {
      return NextResponse.json(
        { error: 'Forbidden', code: 'EXAM_USER_MISMATCH' },
        { status: 403, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    if (msg.includes('Invalid exam') || msg.includes('expired')) {
      return NextResponse.json(
        {
          error: msg,
          code: msg.includes('expired') ? 'EXAM_EXPIRED' : 'EXAM_TOKEN_INVALID',
        },
        { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    return NextResponse.json(
      { error: 'Unable to grade exam right now.' },
      { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }
}
