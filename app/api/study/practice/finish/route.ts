import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireStudyApiSession } from '../../../../../lib/study/auth/guard'
import {
  NO_STORE_PRIVATE_HEADERS,
  getClientIp,
  checkApiRateLimit,
} from '../../../../../lib/study/auth/security'
import { getStudyAuthConfig } from '../../../../../lib/study/config'
import { createNotionStudyRepositories } from '../../../../../lib/study/repositories'
import { isoDateTimeSchema, stableIdSchema } from '../../../../../lib/study/schemas'
import {
  buildPracticeAttemptAnswerRecords,
  buildPracticeAttemptRecord,
  tryPersistCompletedAttempt,
} from '../../../../../lib/study/services/attempt-service'
import {
  PracticeServiceError,
  gradePracticeSubmission,
} from '../../../../../lib/study/services/practice-service'

export const dynamic = 'force-dynamic'

const checkedRefSchema = z.object({
  selectedOptionIds: z.array(z.string().trim().min(1).max(16)).min(1).max(10),
  contentVersion: z.number().int().min(1),
})

const finishBodySchema = z.object({
  examId: stableIdSchema,
  attemptId: stableIdSchema.optional(),
  startedAt: isoDateTimeSchema.optional(),
  expectedUserId: stableIdSchema.optional(),
  answers: z
    .record(z.string(), z.array(z.string().trim().min(1).max(16)).max(10))
    .default({}),
  alreadyChecked: z.record(z.string(), checkedRefSchema).optional(),
})

export async function POST(request: Request) {
  const rate = checkApiRateLimit(getClientIp(request), 'study-practice-finish', 30, 60 * 1000)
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
    return NextResponse.json(
      { error: 'Invalid request body' },
      { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  const parsed = finishBodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid practice submission payload' },
      { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  let repos
  let summary
  try {
    repos = createNotionStudyRepositories()
    summary = await gradePracticeSubmission(
      {
        userId: guard.user.userId,
        examId: parsed.data.examId,
        expectedUserId: parsed.data.expectedUserId,
        answers: parsed.data.answers,
        alreadyChecked: parsed.data.alreadyChecked,
      },
      repos
    )
  } catch (err) {
    if (err instanceof PracticeServiceError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    return NextResponse.json(
      { error: 'Unable to finish and grade practice right now.' },
      { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  // Once grading succeeds, always return the graded result even if optional
  // answer preparation or database persistence encounters an error.
  const completedAt = new Date().toISOString()
  const attempt = buildPracticeAttemptRecord({
    attemptId: parsed.data.attemptId,
    userId: guard.user.userId,
    startedAt: parsed.data.startedAt,
    completedAt,
    submission: summary,
  })

  const checkedSelections: Record<string, string[]> = {}
  if (parsed.data.alreadyChecked) {
    for (const [qId, ref] of Object.entries(parsed.data.alreadyChecked)) {
      checkedSelections[qId] = [...ref.selectedOptionIds]
    }
  }
  const verifiedSelectionsByQuestionId: Record<string, string[]> = { ...checkedSelections }
  for (const [qId, gradedItem] of Object.entries(summary.results)) {
    verifiedSelectionsByQuestionId[qId] = [...gradedItem.selectedOptionIds]
  }

  let sessionSecret: string | undefined
  try {
    sessionSecret = getStudyAuthConfig().sessionSecret
  } catch {
    sessionSecret = undefined
  }

  const persistence = await tryPersistCompletedAttempt(
    {
      attempt,
      sessionSecret,
      practiceAnswerSource: repos.attemptAnswers
        ? {
            examId: summary.examId,
            selectionsByQuestionId: verifiedSelectionsByQuestionId,
          }
        : undefined,
      prepareAnswers: repos.attemptAnswers
        ? async () => {
            const questions = await repos.questions.listByExamId(summary.examId, {
              status: 'published',
            })
            return buildPracticeAttemptAnswerRecords({
              attemptId: attempt.attemptId,
              userId: guard.user.userId,
              questions,
              submission: summary,
              alreadyCheckedSelections: checkedSelections,
            })
          }
        : undefined,
    },
    repos
  )

  return NextResponse.json(
    {
      ...summary,
      userId: guard.user.userId,
      attemptId: attempt.attemptId,
      persistence,
    },
    { status: 200, headers: NO_STORE_PRIVATE_HEADERS }
  )
}
