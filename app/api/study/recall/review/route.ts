import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireStudyApiSession } from '../../../../../lib/study/auth/guard'
import {
  NO_STORE_PRIVATE_HEADERS,
  getClientIp,
  checkApiRateLimitAsync,
} from '../../../../../lib/study/auth/security'
import {
  createNotionStudyRepositories,
  ConcurrencyConflictError,
} from '../../../../../lib/study/repositories'
import {
  DistributedLockLostError,
  DistributedLockUnavailableError,
} from '../../../../../lib/study/concurrency/distributed-lock'
import { stableIdSchema, studyRatingSchema } from '../../../../../lib/study/schemas'
import {
  submitRecallReview,
  EventIdConflictError,
  RecallServiceError,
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

  try {
    const repos = createNotionStudyRepositories()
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
    if (err instanceof RecallServiceError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    if (err instanceof ConcurrencyConflictError) {
      return NextResponse.json(
        {
          error: 'This card was updated on another device or tab. Please refresh the queue.',
          code: err.code,
          expectedRevision: err.expectedRevision,
          actualRevision: err.actualRevision,
        },
        { status: 409, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    if (err instanceof DistributedLockLostError) {
      return NextResponse.json(
        {
          error: 'Review lock expired before completion. Please retry.',
          code: err.code,
        },
        { status: 409, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    if (err instanceof EventIdConflictError) {
      return NextResponse.json(
        {
          error: 'Review event ID conflicts with a previous submission.',
          code: err.code,
        },
        { status: 409, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    if (err instanceof DistributedLockUnavailableError) {
      return NextResponse.json(
        {
          error: 'Review synchronization is temporarily unavailable. Please retry.',
          code: err.code,
        },
        { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    return NextResponse.json(
      { error: 'Unable to save review right now.' },
      { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }
}
