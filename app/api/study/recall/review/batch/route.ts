import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireStudyApiSession } from '../../../../../../lib/study/auth/guard'
import {
  NO_STORE_PRIVATE_HEADERS,
  getClientIp,
  checkApiRateLimitAsync,
} from '../../../../../../lib/study/auth/security'
import {
  createNotionStudyRepositories,
  ConcurrencyConflictError,
} from '../../../../../../lib/study/repositories'
import {
  DistributedLockLostError,
  DistributedLockUnavailableError,
} from '../../../../../../lib/study/concurrency/distributed-lock'
import { stableIdSchema, studyRatingSchema } from '../../../../../../lib/study/schemas'
import {
  submitRecallReview,
  EventIdConflictError,
  RecallServiceError,
} from '../../../../../../lib/study/services/recall-service'

export const dynamic = 'force-dynamic'

const MAX_BATCH_EVENTS = 10

const batchReviewEventSchema = z.object({
  questionId: stableIdSchema,
  rating: studyRatingSchema,
  eventId: stableIdSchema,
  expectedRevision: z.number().int().min(0).optional(),
})

const batchReviewBodySchema = z.object({
  expectedUserId: stableIdSchema.optional(),
  events: z.array(batchReviewEventSchema).min(1).max(MAX_BATCH_EVENTS),
})

interface BatchEventSuccessResult {
  eventId: string
  ok: true
  duplicate: boolean
  reconciled: boolean
  revision: number
}

interface BatchEventFailureResult {
  eventId: string
  ok: false
  status: number
  code: string
  error: string
  expectedRevision?: number
  actualRevision?: number
}

type BatchEventResult = BatchEventSuccessResult | BatchEventFailureResult

function mapEventError(eventId: string, err: unknown): BatchEventFailureResult {
  if (err instanceof RecallServiceError) {
    return {
      eventId,
      ok: false,
      status: err.status,
      code: err.code,
      error: err.message,
    }
  }
  if (err instanceof ConcurrencyConflictError) {
    return {
      eventId,
      ok: false,
      status: 409,
      code: err.code,
      error: 'This card was updated on another device or tab. Please refresh the queue.',
      expectedRevision: err.expectedRevision,
      actualRevision: err.actualRevision,
    }
  }
  if (err instanceof DistributedLockLostError) {
    return {
      eventId,
      ok: false,
      status: 409,
      code: err.code,
      error: 'Review lock expired before completion. Please retry.',
    }
  }
  if (err instanceof EventIdConflictError) {
    return {
      eventId,
      ok: false,
      status: 409,
      code: err.code,
      error: 'Review event ID conflicts with a previous submission.',
    }
  }
  if (err instanceof DistributedLockUnavailableError) {
    return {
      eventId,
      ok: false,
      status: 503,
      code: err.code,
      error: 'Review synchronization is temporarily unavailable. Please retry.',
    }
  }
  return {
    eventId,
    ok: false,
    status: 503,
    code: 'PERSISTENCE_FAILED',
    error: 'Unable to save review right now.',
  }
}

export async function POST(request: Request) {
  const rate = await checkApiRateLimitAsync(
    getClientIp(request),
    'study-recall-review-batch',
    60,
    60 * 1000
  )
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many requests' },
      {
        status: 429,
        headers: { ...NO_STORE_PRIVATE_HEADERS, 'Retry-After': String(rate.retryAfterSec) },
      }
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

  const parsed = batchReviewBodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid batch review payload' },
      { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
    )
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
    // Instantiate Notion repositories once per batch to avoid redundant setup
    repos = createNotionStudyRepositories()
  } catch {
    return NextResponse.json(
      { error: 'Unable to save reviews right now.' },
      { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  const results: BatchEventResult[] = []
  const latestRevisionByQuestion = new Map<string, number>()
  const failedQuestionIds = new Set<string>()

  // Process events strictly sequentially in arrival order to respect Notion throttling
  // and guarantee deterministic same-question revision chaining.
  for (const item of parsed.data.events) {
    if (failedQuestionIds.has(item.questionId)) {
      results.push({
        eventId: item.eventId,
        ok: false,
        status: 409,
        code: 'PRIOR_EVENT_FAILED',
        error: 'Skipped because an earlier review for this question failed.',
      })
      continue
    }

    const chainedRevision = latestRevisionByQuestion.has(item.questionId)
      ? latestRevisionByQuestion.get(item.questionId)!
      : item.expectedRevision

    try {
      const outcome = await submitRecallReview(
        {
          userId: guard.user.userId,
          questionId: item.questionId,
          rating: item.rating,
          eventId: item.eventId,
          expectedRevision: chainedRevision,
          expectedUserId: parsed.data.expectedUserId,
        },
        repos
      )
      latestRevisionByQuestion.set(item.questionId, outcome.cardState.revision)
      results.push({
        eventId: item.eventId,
        ok: true,
        duplicate: outcome.duplicate,
        reconciled: outcome.reconciled,
        revision: outcome.cardState.revision,
      })
    } catch (err) {
      failedQuestionIds.add(item.questionId)
      results.push(mapEventError(item.eventId, err))
    }
  }

  return NextResponse.json(
    {
      userId: guard.user.userId,
      results,
    },
    { status: 200, headers: NO_STORE_PRIVATE_HEADERS }
  )
}
