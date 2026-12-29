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
  type StudyRepositories,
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

async function mapEventError(
  item: {
    eventId: string
    questionId: string
    rating: string
  },
  userId: string,
  err: unknown,
  repos: StudyRepositories
): Promise<BatchEventFailureResult> {
  const { eventId } = item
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
    // Lock acquisition timeout from withDistributedLock uses sentinel (-1, -1):
    // classify as transient lock contention rather than a pre-append stale revision.
    if (err.expectedRevision === -1 && err.actualRevision === -1) {
      return {
        eventId,
        ok: false,
        status: 503,
        code: 'LOCK_CONTENTION',
        error: 'Review is temporarily locked by another request. Please retry.',
      }
    }

    // Distinguish conflict BEFORE ReviewEvent append vs AFTER ReviewEvent append
    // without exposing sensitive details about other users' events.
    try {
      const existingEvent = await repos.reviewEvents.findByEventId(eventId)
      const validExpectedRev =
        Number.isSafeInteger(err.expectedRevision) && err.expectedRevision >= 0
          ? err.expectedRevision
          : undefined
      const validActualRev =
        Number.isSafeInteger(err.actualRevision) && err.actualRevision >= 0
          ? err.actualRevision
          : undefined

      if (existingEvent) {
        if (
          existingEvent.userId === userId &&
          existingEvent.questionId === item.questionId &&
          existingEvent.rating === item.rating
        ) {
          return {
            eventId,
            ok: false,
            status: 409,
            code: 'EVENT_PERSISTED_RECONCILIATION_REQUIRED',
            error: 'Review was recorded and requires card state reconciliation. Retrying.',
            expectedRevision: validExpectedRev,
            actualRevision: validActualRev,
          }
        }
        return {
          eventId,
          ok: false,
          status: 409,
          code: 'EVENT_ID_CONFLICT',
          error: 'Review event ID conflicts with a previous submission.',
        }
      }

      return {
        eventId,
        ok: false,
        status: 409,
        code: 'REVISION_STALE_BEFORE_APPEND',
        error: 'This card was updated on another device or tab. Please refresh the queue.',
        expectedRevision: validExpectedRev,
        actualRevision: validActualRev,
      }
    } catch {
      // Checking event existence failed: treat outcome as uncertain/transient so the
      // client retains the original eventId and can safely retry idempotently.
      return {
        eventId,
        ok: false,
        status: 503,
        code: 'CONFLICT_OUTCOME_UNCERTAIN',
        error: 'Could not verify whether your review was saved. Please retry.',
      }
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
      results.push(await mapEventError(item, guard.user.userId, err, repos))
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
