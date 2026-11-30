import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireStudyApiSession } from '../../../../../lib/study/auth/guard'
import {
  NO_STORE_PRIVATE_HEADERS,
  getClientIp,
  checkApiRateLimit,
} from '../../../../../lib/study/auth/security'
import { createNotionStudyRepositories } from '../../../../../lib/study/repositories'
import { stableIdSchema } from '../../../../../lib/study/schemas'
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

  try {
    const repos = createNotionStudyRepositories()
    const summary = await gradePracticeSubmission(
      {
        userId: guard.user.userId,
        examId: parsed.data.examId,
        expectedUserId: parsed.data.expectedUserId,
        answers: parsed.data.answers,
        alreadyChecked: parsed.data.alreadyChecked,
      },
      repos
    )
    return NextResponse.json(
      { ...summary, userId: guard.user.userId },
      { status: 200, headers: NO_STORE_PRIVATE_HEADERS }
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
}
