import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireStudyApiSession } from '../../../../../lib/study/auth/guard'
import {
  NO_STORE_PRIVATE_HEADERS,
  getClientIp,
  checkApiRateLimitAsync,
} from '../../../../../lib/study/auth/security'
import { createNotionStudyRepositories } from '../../../../../lib/study/repositories'
import { stableIdSchema, studyRatingSchema } from '../../../../../lib/study/schemas'
import {
  classifyRecallReviewError,
  submitRecallReview,
} from '../../../../../lib/study/services/recall-service'

export const dynamic = 'force-dynamic'

const reviewBodySchema = z.object({
  questionId: stableIdSchema,
  rating: studyRatingSchema,
  eventId: stableIdSchema,
  expectedRevision: z.number().int().min(0).optional(),
  expectedUserId: stableIdSchema.optional(),
})

export async function POST(request: Request) {
  const rate = await checkApiRateLimitAsync(
    getClientIp(request),
    'study-recall-review',
    120,
    60 * 1000
  )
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

  const parsed = reviewBodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid review payload' }, { status: 400, headers: NO_STORE_PRIVATE_HEADERS })
  }

  if (parsed.data.expectedUserId && parsed.data.expectedUserId !== guard.user.userId) {
    return NextResponse.json(
      {
        error: 'Signed-in account changed. Please refresh Active Recall.',
        code: 'ACCOUNT_MISMATCH',
      },
      { status: 403, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  let repos
  try {
    repos = createNotionStudyRepositories()
  } catch {
    return NextResponse.json(
      { error: 'Unable to save review right now.', code: 'PERSISTENCE_FAILED' },
      { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  try {
    const result = await submitRecallReview(
      {
        userId: guard.user.userId,
        questionId: parsed.data.questionId,
        rating: parsed.data.rating,
        eventId: parsed.data.eventId,
        expectedRevision: parsed.data.expectedRevision,
        expectedUserId: parsed.data.expectedUserId,
      },
      repos
    )
    return NextResponse.json(
      { ...result, userId: guard.user.userId },
      { status: 200, headers: NO_STORE_PRIVATE_HEADERS }
    )
  } catch (err) {
    const classified = await classifyRecallReviewError(
      {
        eventId: parsed.data.eventId,
        questionId: parsed.data.questionId,
        rating: parsed.data.rating,
      },
      guard.user.userId,
      err,
      repos
    )
    return NextResponse.json(
      {
        error: classified.error,
        code: classified.code,
        ...(classified.expectedRevision !== undefined
          ? { expectedRevision: classified.expectedRevision }
          : {}),
        ...(classified.actualRevision !== undefined
          ? { actualRevision: classified.actualRevision }
          : {}),
      },
      { status: classified.status, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }
}
