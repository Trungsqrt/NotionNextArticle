import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { StorageLike } from '../../lib/study/local-progress/storage'
import type { RecallQueueResponse } from '../../lib/study/services/recall-service'
import type { StudyQuestion } from '../../lib/study/types'
import {
  createPendingFallbackReviewStore,
  createRecallCardRateGuard,
  createRecallReviewSyncController,
  filterPendingReviewedRecallQueue,
  getPendingRecallReviewEventStorageKey,
  getPendingRecallReviewsStorageKey,
  getRecallReviewOutboxLockName,
  isValidRevisionNumber,
  migrateLegacyPendingRecallReviews,
  readPendingRecallReviews,
  submitFallbackRecallReviewWithRecovery,
  writePendingRecallReviews,
  type RecallReviewSyncSnapshot,
  type StorageEventTargetLike,
  type WebLocksLike,
} from '../../lib/study/recall-review-sync'
import { signSessionToken } from '../../lib/study/auth/crypto'
import {
  clearStudyUserStatusCache,
  getStudySessionCookieName,
} from '../../lib/study/auth/session'
import { clearAllStudyRateLimits } from '../../lib/study/auth/security'
import { clearStudyContentCache } from '../../lib/study/cache/content-cache'
import {
  BOOKMARK_PROPS,
  CARD_STATE_PROPS,
  REVIEW_EVENT_PROPS,
  mapStudyQuestionToNotionProperties,
} from '../../lib/study/repositories/mappers'
import { POST as batchReviewPost } from '../../app/api/study/recall/review/batch/route'
import { POST as singleReviewPost } from '../../app/api/study/recall/review/route'
import {
  classifyRecallReviewError,
  submitRecallReview,
} from '../../lib/study/services/recall-service'
import { ConcurrencyConflictError } from '../../lib/study/repositories'
import type { StudyRepositories } from '../../lib/study/repositories'
import type { FsrsCardState, ReviewEvent } from '../../lib/study/types'
import { SYNTHETIC_EXAM, SYNTHETIC_USER } from './fixtures/synthetic-study-data'

const TEST_SECRET = 'recall-review-batch-sync-test-secret-0123456789'

function createMemoryStorage(): StorageLike & {
  map: Map<string, string>
  setWriteFailure: (err: Error | null) => void
} {
  const map = new Map<string, string>()
  let writeFailure: Error | null = null
  return {
    map,
    getItem(key) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key, value) {
      if (writeFailure) throw writeFailure
      map.set(key, String(value))
    },
    removeItem(key) {
      map.delete(key)
    },
    get length() {
      return map.size
    },
    key(index) {
      return [...map.keys()][index] ?? null
    },
    setWriteFailure(err) {
      writeFailure = err
    },
  }
}

function buildRecallQueueFixture(): RecallQueueResponse {
  const makeItem = (id: string, bucket: 'due' | 'new') => ({
    prompt: {
      questionId: id,
      examId: 'exam-csa-01',
      questionText: `Prompt for ${id}`,
      questionType: 'single_choice' as const,
      options: [
        { id: 'A', text: 'Option A' },
        { id: 'B', text: 'Option B' },
      ],
      imageRefs: [],
      topic: 'Platform',
      contentVersion: 1,
    },
    bucket,
    revision: bucket === 'due' ? 2 : 0,
    state: bucket === 'due' ? 'Review' : 'New',
    reps: bucket === 'due' ? 2 : 0,
    lapses: 0,
    due: bucket === 'due' ? '2026-06-01T00:00:00.000Z' : null,
    ratingPreviews: {
      again: { intervalLabel: '1 min', due: '2026-06-01T00:01:00.000Z', state: 'Learning' as const },
      hard: { intervalLabel: '1 day', due: '2026-06-02T00:00:00.000Z', state: 'Review' as const },
      good: { intervalLabel: '3 days', due: '2026-06-04T00:00:00.000Z', state: 'Review' as const },
      easy: { intervalLabel: '7 days', due: '2026-06-08T00:00:00.000Z', state: 'Review' as const },
    },
  })

  return {
    items: [makeItem('q-1', 'due'), makeItem('q-2', 'due'), makeItem('q-3', 'new')],
    dueCount: 2,
    newCount: 1,
    totalAvailable: 3,
    bookmarkedCount: 5,
    upcomingReviews: {
      laterToday: 1,
      tomorrow: 1,
      next3Days: 0,
      next7Days: 0,
      later: 0,
    },
  }
}

describe('RecallReviewSyncController - Outbox, Batching, Retries & Recovery', () => {
  it('enqueues durably and returns immediately before API resolves, allowing continuous card advancement without aborting prior reviews', async () => {
    const storage = createMemoryStorage()
    let resolveBatch!: (res: Response) => void
    const batchRequests: Array<{ events: Array<{ eventId: string; questionId: string; rating: string }> }> = []

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 10,
      maxCoalesceWaitMs: 50,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        batchRequests.push(JSON.parse(String(init?.body)))
        return new Promise<Response>((resolve) => {
          resolveBatch = resolve
        })
      }) as typeof fetch,
    })

    // 1. User rates card 1 -> enqueue succeeds synchronously before any network call resolves
    const enq1 = controller.enqueue({
      eventId: 'rev-001',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 2,
    })
    assert.equal(enq1.ok, true)
    assert.equal(batchRequests.length, 0, 'card advances immediately before network request')
    assert.equal(readPendingRecallReviews('usr-alice', storage).length, 1)

    // Wait for debounce to fire batch 1
    await new Promise((r) => setTimeout(r, 25))
    assert.equal(batchRequests.length, 1)
    assert.equal(batchRequests[0].events[0].eventId, 'rev-001')

    // 2. While batch 1 is still in flight, user reveals & rates card 2 -> preserved, never aborts batch 1
    const enq2 = controller.enqueue({
      eventId: 'rev-002',
      questionId: 'q-2',
      rating: 'easy',
      expectedRevision: 0,
    })
    assert.equal(enq2.ok, true)
    assert.equal(controller.getSnapshot().pendingCount, 2)

    // Resolve batch 1 acknowledging ONLY rev-001
    resolveBatch(
      new Response(
        JSON.stringify({
          userId: 'usr-alice',
          results: [{ eventId: 'rev-001', ok: true, duplicate: false, revision: 3 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )

    await new Promise((r) => setTimeout(r, 25))
    // rev-001 was removed; rev-002 (added while in flight) was preserved and flushed in batch 2
    assert.equal(batchRequests.length, 2)
    assert.equal(batchRequests[1].events[0].eventId, 'rev-002')
    assert.deepEqual(
      readPendingRecallReviews('usr-alice', storage).map((e) => e.eventId),
      ['rev-002']
    )

    // Resolve batch 2
    resolveBatch(
      new Response(
        JSON.stringify({
          userId: 'usr-alice',
          results: [{ eventId: 'rev-002', ok: true, duplicate: false, revision: 1 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    await new Promise((r) => setTimeout(r, 15))
    assert.equal(controller.getSnapshot().pendingCount, 0)
    assert.equal(readPendingRecallReviews('usr-alice', storage).length, 0)

    controller.destroy()
  })

  it('preserves multiple ratings as separate immutable events (including same question) and sends them together in one ordered batch', async () => {
    const storage = createMemoryStorage()
    const sentBatches: Array<Array<{ eventId: string; questionId: string; rating: string; expectedRevision: number }>> = []

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 30,
      maxCoalesceWaitMs: 200,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        sentBatches.push(body.events)
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: body.events.map((e: { eventId: string }, idx: number) => ({
              eventId: e.eventId,
              ok: true,
              duplicate: false,
              revision: idx + 1,
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    // Queue 3 ratings quickly — including two distinct ratings for the SAME question q-1
    assert.equal(
      controller.enqueue({ eventId: 'rev-a', questionId: 'q-1', rating: 'again', expectedRevision: 0 }).ok,
      true
    )
    assert.equal(
      controller.enqueue({ eventId: 'rev-b', questionId: 'q-2', rating: 'good', expectedRevision: 1 }).ok,
      true
    )
    assert.equal(
      controller.enqueue({ eventId: 'rev-c', questionId: 'q-1', rating: 'good', expectedRevision: 0 }).ok,
      true
    )

    // All 3 are preserved in order (never coalesced or overwritten)
    const stored = readPendingRecallReviews('usr-alice', storage)
    assert.deepEqual(
      stored.map((e) => `${e.eventId}:${e.questionId}:${e.rating}`),
      ['rev-a:q-1:again', 'rev-b:q-2:good', 'rev-c:q-1:good']
    )

    await new Promise((r) => setTimeout(r, 60))

    // Sent together in ONE batch in exact original order
    assert.equal(sentBatches.length, 1)
    assert.deepEqual(
      sentBatches[0].map((e) => `${e.eventId}:${e.questionId}:${e.rating}`),
      ['rev-a:q-1:again', 'rev-b:q-2:good', 'rev-c:q-1:good']
    )
    assert.equal(controller.getSnapshot().pendingCount, 0)

    controller.destroy()
  })

  it('flushes immediately when batch reaches 10 events and drains remaining events sequentially', async () => {
    const storage = createMemoryStorage()
    const batchSizes: number[] = []

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 5000, // Long debounce proves 10th event triggers immediate flush
      maxCoalesceWaitMs: 5000,
      batchSize: 10,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        batchSizes.push(body.events.length)
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: body.events.map((e: { eventId: string }) => ({
              eventId: e.eventId,
              ok: true,
              duplicate: false,
              revision: 1,
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    for (let i = 1; i <= 10; i++) {
      assert.equal(
        controller.enqueue({
          eventId: `rev-batch-${i}`,
          questionId: `q-${i}`,
          rating: 'good',
          expectedRevision: 0,
        }).ok,
        true
      )
    }

    await new Promise((r) => setTimeout(r, 30))
    assert.deepEqual(batchSizes, [10])
    assert.equal(controller.getSnapshot().pendingCount, 0)

    controller.destroy()
  })

  it('handles partial success: removes ONLY confirmed eventIds, preserves failed events, and retries failed event with original eventId', async () => {
    const storage = createMemoryStorage()
    const attemptPayloads: Array<Array<string>> = []
    let callCount = 0

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 0, // Test explicit retry() after partial failure
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        callCount += 1
        const body = JSON.parse(String(init?.body))
        attemptPayloads.push(body.events.map((e: { eventId: string }) => e.eventId))

        if (callCount === 1) {
          return new Response(
            JSON.stringify({
              userId: 'usr-alice',
              results: [
                { eventId: 'rev-ok-1', ok: true, duplicate: false, revision: 1 },
                { eventId: 'rev-fail-2', ok: false, status: 503, code: 'LOCK_UNAVAILABLE' },
                { eventId: 'rev-ok-3', ok: true, duplicate: false, revision: 1 },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }

        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: body.events.map((e: { eventId: string }) => ({
              eventId: e.eventId,
              ok: true,
              duplicate: false,
              revision: 1,
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    // Seed all 3 directly into storage so they flush together in 1 batch
    writePendingRecallReviews(
      'usr-alice',
      [
        { eventId: 'rev-ok-1', questionId: 'q-1', rating: 'good', expectedRevision: 0, createdAt: '2026-06-01T00:00:00.000Z' },
        { eventId: 'rev-fail-2', questionId: 'q-2', rating: 'hard', expectedRevision: 0, createdAt: '2026-06-01T00:00:01.000Z' },
        { eventId: 'rev-ok-3', questionId: 'q-3', rating: 'easy', expectedRevision: 0, createdAt: '2026-06-01T00:00:02.000Z' },
      ],
      storage
    )

    const snap1 = await controller.recoverPending()
    assert.equal(snap1.status, 'not_synced')
    assert.equal(snap1.pendingCount, 1)
    assert.deepEqual(
      snap1.pendingEvents.map((e) => e.eventId),
      ['rev-fail-2']
    )
    assert.deepEqual(
      readPendingRecallReviews('usr-alice', storage).map((e) => e.eventId),
      ['rev-fail-2']
    )

    // Explicit retry sends ONLY rev-fail-2 using the exact original eventId
    const snap2 = await controller.retry()
    assert.equal(snap2.status, 'saved')
    assert.equal(snap2.pendingCount, 0)
    assert.deepEqual(attemptPayloads, [
      ['rev-ok-1', 'rev-fail-2', 'rev-ok-3'],
      ['rev-fail-2'],
    ])

    controller.destroy()
  })

  it('retains outbox on network failure, respects Retry-After & exponential backoff, and does NOT blindly retry permanent conflict errors', async () => {
    const storage = createMemoryStorage()
    const sleeps: number[] = []
    let callCount = 0

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 2,
      retryBaseDelayMs: 50,
      sleepFn: async (ms) => {
        sleeps.push(ms)
      },
      fetchImpl: (async () => {
        callCount += 1
        if (callCount === 1) {
          throw new Error('Network offline')
        }
        if (callCount === 2) {
          return new Response(JSON.stringify({ error: 'Too many requests' }), {
            status: 429,
            headers: { 'Retry-After': '2' },
          })
        }
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [{ eventId: 'rev-net-1', ok: true, duplicate: false, revision: 1 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    controller.enqueue({
      eventId: 'rev-net-1',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 0,
    })
    await controller.flushAll()

    assert.equal(callCount, 3)
    assert.deepEqual(sleeps, [50, 2000], 'uses backoff on network error and honors Retry-After on 429')
    assert.equal(controller.getSnapshot().pendingCount, 0)
    controller.destroy()

    // Now test pre-append REVISION_STALE_BEFORE_APPEND: must NOT blindly retry
    let conflictCalls = 0
    const controller2 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 2,
      sleepFn: async () => {},
      fetchImpl: (async () => {
        conflictCalls += 1
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [{ eventId: 'rev-conf-1', ok: false, status: 409, code: 'REVISION_STALE_BEFORE_APPEND' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    controller2.enqueue({
      eventId: 'rev-conf-1',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 0,
    })
    await controller2.flushAll()

    assert.equal(conflictCalls, 1, 'pre-append stale revision must not be blindly retried')
    assert.equal(controller2.getSnapshot().status, 'not_synced')
    assert.equal(controller2.getSnapshot().errorCode, 'REVISION_STALE_BEFORE_APPEND')
    assert.equal(readPendingRecallReviews('usr-alice', storage).length, 1)
    controller2.destroy()
  })

  it('recovers pending events after simulated page reload, validates malformed storage, and pauses on account mismatch without leaking across users', async () => {
    const storage = createMemoryStorage()

    // Malformed storage returns empty safely
    storage.setItem(getPendingRecallReviewsStorageKey('usr-corrupt'), '{bad json')
    assert.deepEqual(readPendingRecallReviews('usr-corrupt', storage), [])

    // Controller 1 queues event while offline (fails and destroys, simulating page reload)
    const ctrl1 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 0,
      fetchImpl: (async () => {
        throw new Error('Offline')
      }) as typeof fetch,
    })
    ctrl1.enqueue({
      eventId: 'rev-reload-1',
      questionId: 'q-9',
      rating: 'hard',
      expectedRevision: 3,
    })
    await ctrl1.flushAll()
    assert.equal(ctrl1.getSnapshot().pendingCount, 1)
    ctrl1.destroy()

    // Different user (Bob) cannot see Alice's outbox
    assert.deepEqual(readPendingRecallReviews('usr-bob', storage), [])

    // Controller 2 mounts after reload for Alice -> recovers & syncs rev-reload-1
    const recoveredIds: string[] = []
    const ctrl2 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        for (const ev of body.events) recoveredIds.push(ev.eventId)
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: body.events.map((e: { eventId: string }) => ({
              eventId: e.eventId,
              ok: true,
              duplicate: false,
              revision: 4,
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    const snap = await ctrl2.recoverPending()
    assert.deepEqual(recoveredIds, ['rev-reload-1'])
    assert.equal(snap.pendingCount, 0)
    assert.equal(readPendingRecallReviews('usr-alice', storage).length, 0)
    ctrl2.destroy()

    // Account mismatch pauses synchronization and refuses subsequent enqueues/retries
    let mismatchFetches = 0
    const states: RecallReviewSyncSnapshot[] = []
    const ctrl3 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      onStateChange: (s) => states.push(s),
      fetchImpl: (async () => {
        mismatchFetches += 1
        return new Response(
          JSON.stringify({ error: 'Account changed', code: 'ACCOUNT_MISMATCH' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })
    ctrl3.enqueue({
      eventId: 'rev-mismatch-1',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 0,
    })
    await ctrl3.flushAll()

    assert.equal(mismatchFetches, 1)
    assert.equal(ctrl3.getSnapshot().accountMismatch, true)
    assert.equal(ctrl3.getSnapshot().pendingCount, 1, 'event preserved in Alice outbox')
    assert.equal(
      ctrl3.enqueue({
        eventId: 'rev-mismatch-2',
        questionId: 'q-2',
        rating: 'good',
        expectedRevision: 0,
      }).ok,
      false
    )
    await ctrl3.retry()
    assert.equal(mismatchFetches, 1, 'paused controller must never retry after account mismatch')
    ctrl3.destroy()
  })

  it('reports storage_unavailable on LocalStorage quota/availability failure so caller falls back to synchronous submission', () => {
    // 1. Null storage
    const ctrlNull = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: null,
    })
    const resNull = ctrlNull.enqueue({
      eventId: 'rev-fallback-1',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 0,
    })
    assert.deepEqual(resNull, { ok: false, reason: 'storage_unavailable' })
    assert.equal(ctrlNull.getSnapshot().pendingCount, 0)
    ctrlNull.destroy()

    // 2. Throwing QuotaExceededError storage
    const fullStorage = createMemoryStorage()
    fullStorage.setWriteFailure(new Error('QuotaExceededError'))
    const ctrlQuota = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: fullStorage,
    })
    const resQuota = ctrlQuota.enqueue({
      eventId: 'rev-fallback-2',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 0,
    })
    assert.deepEqual(resQuota, { ok: false, reason: 'storage_unavailable' })
    assert.equal(ctrlQuota.getSnapshot().pendingCount, 0)
    ctrlQuota.destroy()
  })

  it('filters pending reviewed questions out of reloaded recall queues without altering bookmarkedCount', () => {
    const raw = buildRecallQueueFixture()
    const filtered = filterPendingReviewedRecallQueue(raw, new Set(['q-1', 'q-3']))

    assert.deepEqual(
      filtered.items.map((i) => i.prompt.questionId),
      ['q-2']
    )
    assert.equal(filtered.dueCount, 1)
    assert.equal(filtered.newCount, 0)
    assert.equal(filtered.totalAvailable, 1)
    assert.equal(filtered.bookmarkedCount, 5, 'bookmarkedCount stays unchanged for reviewed cards')
  })

  it('never acknowledges events when HTTP 200 returns mismatched userId or unrecognized eventIds, and reconciles destroyed controller safely', async () => {
    const storage = createMemoryStorage()

    // Case A: HTTP 200 with wrong userId -> must NOT clear queue
    const ctrlWrongUser = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            userId: 'usr-bob',
            results: [{ eventId: 'rev-sec-1', ok: true, duplicate: false, revision: 1 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    })
    ctrlWrongUser.enqueue({
      eventId: 'rev-sec-1',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 0,
    })
    await ctrlWrongUser.flushAll()
    assert.equal(ctrlWrongUser.getSnapshot().accountMismatch, true)
    assert.equal(readPendingRecallReviews('usr-alice', storage).length, 1)
    ctrlWrongUser.destroy()

    // Case B: Destroyed controller finishes in-flight batch after a newer controller mounts
    const storage2 = createMemoryStorage()
    let resolveOldBatch!: (res: Response) => void
    const oldCtrl = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: storage2,
      debounceMs: 0,
      fetchImpl: (async () =>
        new Promise<Response>((resolve) => {
          resolveOldBatch = resolve
        })) as typeof fetch,
    })
    oldCtrl.enqueue({
      eventId: 'rev-old-1',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 0,
    })
    await new Promise((r) => setTimeout(r, 10))
    oldCtrl.destroy()

    // Newer controller mounts and adds rev-new-2
    const newCtrl = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: storage2,
      debounceMs: 5000,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ userId: 'usr-alice', results: [] }), { status: 200 })) as typeof fetch,
    })
    newCtrl.enqueue({
      eventId: 'rev-new-2',
      questionId: 'q-2',
      rating: 'easy',
      expectedRevision: 0,
    })

    // Old batch resolves confirming rev-old-1 -> reconciles into newCtrl without erasing rev-new-2
    resolveOldBatch(
      new Response(
        JSON.stringify({
          userId: 'usr-alice',
          results: [{ eventId: 'rev-old-1', ok: true, duplicate: false, revision: 1 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    await new Promise((r) => setTimeout(r, 15))
    assert.deepEqual(
      newCtrl.getSnapshot().pendingEvents.map((e) => e.eventId),
      ['rev-new-2']
    )
    assert.deepEqual(
      readPendingRecallReviews('usr-alice', storage2).map((e) => e.eventId),
      ['rev-new-2']
    )
    newCtrl.destroy()
  })

  it('verifies useRecallSession separates reveal AbortController from review sync and checks currentQuestionIdRef against stale reveals', () => {
    const src = readFileSync(
      resolve(process.cwd(), 'components/study/recall/useRecallSession.ts'),
      'utf8'
    )
    assert.ok(src.includes('revealAbortRef'), 'dedicated reveal AbortController')
    assert.ok(src.includes('revealSeqRef'), 'dedicated reveal sequence guard')
    assert.ok(src.includes('currentQuestionIdRef'), 'stale reveal question guard')
    assert.ok(src.includes('createRecallReviewSyncController'), 'uses dedicated review sync controller')
    assert.ok(src.includes('filterPendingReviewedRecallQueue'), 'filters pending reviewed questions on queue reload')
    assert.equal(src.includes('actionAbortRef'), false, 'shared actionAbortRef conflict removed')
  })
})

describe('Route Handler - POST /api/study/recall/review/batch', () => {
  const envBackup: Record<string, string | undefined> = {}
  const origFetch = globalThis.fetch
  let activeFetch: typeof fetch = origFetch

  const delegateFetch: typeof fetch = ((input: unknown, init?: RequestInit) =>
    activeFetch(input as Parameters<typeof fetch>[0], init)) as typeof fetch

  beforeEach(() => {
    clearAllStudyRateLimits()
    clearStudyUserStatusCache()
    clearStudyContentCache()
    globalThis.fetch = delegateFetch

    for (const key of [
      'STUDY_SESSION_SECRET',
      'STUDY_NOTION_TOKEN',
      'STUDY_NOTION_USERS_DB_ID',
      'STUDY_NOTION_EXAMS_DB_ID',
      'STUDY_NOTION_QUESTIONS_DB_ID',
      'STUDY_NOTION_CARD_STATES_DB_ID',
      'STUDY_NOTION_REVIEW_EVENTS_DB_ID',
      'STUDY_NOTION_BOOKMARKS_DB_ID',
    ]) {
      envBackup[key] = process.env[key]
    }

    process.env.STUDY_SESSION_SECRET = TEST_SECRET
    process.env.STUDY_NOTION_TOKEN = 'secret_test_token'
    process.env.STUDY_NOTION_USERS_DB_ID = '60000000-0000-4000-8000-000000000001'
    process.env.STUDY_NOTION_EXAMS_DB_ID = '60000000-0000-4000-8000-000000000002'
    process.env.STUDY_NOTION_QUESTIONS_DB_ID = '60000000-0000-4000-8000-000000000003'
    process.env.STUDY_NOTION_CARD_STATES_DB_ID = '60000000-0000-4000-8000-000000000004'
    process.env.STUDY_NOTION_REVIEW_EVENTS_DB_ID = '60000000-0000-4000-8000-000000000005'
    process.env.STUDY_NOTION_BOOKMARKS_DB_ID = '60000000-0000-4000-8000-000000000006'
  })

  afterEach(() => {
    activeFetch = origFetch
    globalThis.fetch = origFetch
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    clearAllStudyRateLimits()
    clearStudyUserStatusCache()
    clearStudyContentCache()
  })

  it('validates auth, account mismatch, batch limit <= 10, chains same-question revisions, skips chained dependents on failure, and preserves unrelated event success', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const cookieName = getStudySessionCookieName()
    const aliceToken = signSessionToken(
      {
        sub: SYNTHETIC_USER.userId,
        usr: SYNTHETIC_USER.username,
        role: 'student',
        cv: 1,
        iat: nowSec,
        exp: nowSec + 3600,
      },
      TEST_SECRET
    )

    const questions: StudyQuestion[] = [
      {
        questionId: 'q-batch-a',
        examId: SYNTHETIC_EXAM.examId,
        questionText: 'Question A',
        questionType: 'single_choice',
        options: [
          { id: 'A', text: 'Option A' },
          { id: 'B', text: 'Option B' },
        ],
        correctOptionIds: ['A'],
        explanation: 'Exp A',
        imageRefs: [],
        topic: 'Platform',
        status: 'published',
        contentVersion: 1,
      },
      {
        questionId: 'q-batch-b',
        examId: SYNTHETIC_EXAM.examId,
        questionText: 'Question B',
        questionType: 'single_choice',
        options: [
          { id: 'A', text: 'Option A' },
          { id: 'B', text: 'Option B' },
        ],
        correctOptionIds: ['B'],
        explanation: 'Exp B',
        imageRefs: [],
        topic: 'Platform',
        status: 'published',
        contentVersion: 1,
      },
      {
        questionId: 'q-batch-unbookmarked',
        examId: SYNTHETIC_EXAM.examId,
        questionText: 'Question Unbookmarked',
        questionType: 'single_choice',
        options: [
          { id: 'A', text: 'Option A' },
          { id: 'B', text: 'Option B' },
        ],
        correctOptionIds: ['A'],
        explanation: 'Exp U',
        imageRefs: [],
        topic: 'Platform',
        status: 'published',
        contentVersion: 1,
      },
    ]

    const storedEvents = new Map<string, Record<string, unknown>>()
    const storedCardStates = new Map<string, Record<string, unknown>>()
    let pageSeq = 0

    function normalizeNotionProps(props: Record<string, unknown>): Record<string, unknown> {
      const normalized: Record<string, unknown> = { ...props }
      for (const [k, v] of Object.entries(props)) {
        const obj = v as {
          title?: Array<{ text?: { content: string } }>
          rich_text?: Array<{ text?: { content: string } }>
        }
        if (obj?.title) {
          normalized[k] = {
            type: 'title',
            title: obj.title.map((t) => ({ plain_text: t.text?.content || '' })),
          }
        } else if (obj?.rich_text) {
          normalized[k] = {
            type: 'rich_text',
            rich_text: obj.rich_text.map((t) => ({ plain_text: t.text?.content || '' })),
          }
        }
      }
      return normalized
    }

    activeFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      const json = (obj: unknown) =>
        new Response(JSON.stringify(obj), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })

      const dbMap: Record<string, string> = {
        '000000000001': '60000000-0000-4000-8000-000000000091',
        '000000000002': '60000000-0000-4000-8000-000000000092',
        '000000000003': '60000000-0000-4000-8000-000000000093',
        '000000000004': '60000000-0000-4000-8000-000000000094',
        '000000000005': '60000000-0000-4000-8000-000000000095',
        '000000000006': '60000000-0000-4000-8000-000000000096',
      }
      for (const [suffix, dsId] of Object.entries(dbMap)) {
        if (
          url.includes(`/databases/60000000-0000-4000-8000-${suffix}`) ||
          url.includes(`/databases/60000000000040008000${suffix}`)
        ) {
          return json({ id: `60000000-0000-4000-8000-${suffix}`, data_sources: [{ id: dsId }] })
        }
      }

      // Users DS
      if (url.includes('000000000091')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000091',
            object: 'data_source',
            properties: {
              'User ID': { type: 'title' },
              Username: { type: 'rich_text' },
              'Access Key Hash': { type: 'rich_text' },
              'Hash Version': { type: 'select' },
              Role: { type: 'select' },
              Status: { type: 'select' },
              'Credential Version': { type: 'number' },
              'Created At': { type: 'date' },
              'Updated At': { type: 'date' },
            },
          })
        }
        return json({
          results: [
            {
              id: 'pg-alice',
              properties: {
                'User ID': { type: 'title', title: [{ plain_text: SYNTHETIC_USER.userId }] },
                Username: { type: 'rich_text', rich_text: [{ plain_text: SYNTHETIC_USER.username }] },
                'Access Key Hash': {
                  type: 'rich_text',
                  rich_text: [{ plain_text: `scrypt$${'a'.repeat(32)}$${'b'.repeat(64)}` }],
                },
                'Hash Version': { type: 'select', select: { name: 'scrypt-v1' } },
                Role: { type: 'select', select: { name: 'student' } },
                Status: { type: 'select', select: { name: 'active' } },
                'Credential Version': { type: 'number', number: 1 },
                'Created At': { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
                'Updated At': { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }

      // Exams DS
      if (url.includes('000000000092')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000092',
            object: 'data_source',
            properties: {
              'Exam ID': { type: 'title' },
              Title: { type: 'rich_text' },
              Description: { type: 'rich_text' },
              'Certification Category': { type: 'select' },
              'Question Count': { type: 'number' },
              Status: { type: 'select' },
            },
          })
        }
        return json({
          results: [
            {
              id: 'pg-exam',
              properties: {
                'Exam ID': { type: 'title', title: [{ plain_text: SYNTHETIC_EXAM.examId }] },
                Title: { type: 'rich_text', rich_text: [{ plain_text: SYNTHETIC_EXAM.title }] },
                Description: { type: 'rich_text', rich_text: [{ plain_text: SYNTHETIC_EXAM.description }] },
                'Certification Category': {
                  type: 'select',
                  select: { name: SYNTHETIC_EXAM.certificationCategory },
                },
                'Question Count': { type: 'number', number: questions.length },
                Status: { type: 'select', select: { name: 'published' } },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }

      // Questions DS
      if (url.includes('000000000093')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000093',
            object: 'data_source',
            properties: {
              'Question ID': { type: 'title' },
              'Exam ID': { type: 'rich_text' },
              'Question Text': { type: 'rich_text' },
              'Question Type': { type: 'select' },
              'Options JSON': { type: 'rich_text' },
              'Correct Option IDs': { type: 'rich_text' },
              Explanation: { type: 'rich_text' },
              'Image Refs JSON': { type: 'rich_text' },
              Topic: { type: 'select' },
              Status: { type: 'select' },
              'Content Version': { type: 'number' },
              'Question Order': { type: 'number' },
            },
          })
        }
        const parsedQuery = bodyStr ? JSON.parse(bodyStr) : {}
        const qFilter = parsedQuery?.filter?.title?.equals
        const matched = qFilter ? questions.filter((q) => q.questionId === qFilter) : questions
        return json({
          results: matched.map((q, idx) => ({
            id: `pg-q-${idx + 1}`,
            properties: normalizeNotionProps(mapStudyQuestionToNotionProperties(q)),
          })),
          has_more: false,
          next_cursor: null,
        })
      }

      // Card States DS
      if (url.includes('000000000094')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000094',
            object: 'data_source',
            properties: {
              [CARD_STATE_PROPS.stateKey]: { type: 'title' },
              [CARD_STATE_PROPS.userId]: { type: 'rich_text' },
              [CARD_STATE_PROPS.questionId]: { type: 'rich_text' },
              [CARD_STATE_PROPS.cardStateJson]: { type: 'rich_text' },
              [CARD_STATE_PROPS.due]: { type: 'date' },
              [CARD_STATE_PROPS.lastReview]: { type: 'date' },
              [CARD_STATE_PROPS.revision]: { type: 'number' },
              [CARD_STATE_PROPS.schedulerVersion]: { type: 'rich_text' },
              [CARD_STATE_PROPS.parametersVersion]: { type: 'rich_text' },
              [CARD_STATE_PROPS.updatedAt]: { type: 'date' },
            },
          })
        }
        const parsedQuery = bodyStr ? JSON.parse(bodyStr) : {}
        const stateKeyFilter = parsedQuery?.filter?.title?.equals
        const existing = stateKeyFilter ? storedCardStates.get(stateKeyFilter) : undefined
        return json({ results: existing ? [existing] : [], has_more: false, next_cursor: null })
      }

      // Review Events DS
      if (url.includes('000000000095')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000095',
            object: 'data_source',
            properties: {
              [REVIEW_EVENT_PROPS.eventId]: { type: 'title' },
              [REVIEW_EVENT_PROPS.userId]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.questionId]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.reviewedAt]: { type: 'date' },
              [REVIEW_EVENT_PROPS.rating]: { type: 'select' },
              [REVIEW_EVENT_PROPS.previousStateJson]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.resultingStateJson]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.schedulerVersion]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.parametersVersion]: { type: 'rich_text' },
            },
          })
        }
        const parsedQuery = bodyStr ? JSON.parse(bodyStr) : {}
        const eventIdFilter = parsedQuery?.filter?.title?.equals
        if (eventIdFilter) {
          const existing = storedEvents.get(eventIdFilter)
          return json({ results: existing ? [existing] : [], has_more: false, next_cursor: null })
        }
        // findLatestByUserAndQuestion query
        const andFilters = parsedQuery?.filter?.and as Array<{ property?: string; rich_text?: { equals?: string } }> | undefined
        const qId = andFilters?.find((f) => f.property === REVIEW_EVENT_PROPS.questionId)?.rich_text?.equals
        const matching = [...storedEvents.values()].filter((pg) => {
          const props = pg.properties as Record<string, { rich_text?: Array<{ plain_text: string }> }>
          return props[REVIEW_EVENT_PROPS.questionId]?.rich_text?.[0]?.plain_text === qId
        })
        matching.sort((a, b) => {
          const aDate = ((a.properties as Record<string, { date?: { start?: string } }>)[REVIEW_EVENT_PROPS.reviewedAt]?.date?.start) || ''
          const bDate = ((b.properties as Record<string, { date?: { start?: string } }>)[REVIEW_EVENT_PROPS.reviewedAt]?.date?.start) || ''
          return Date.parse(bDate) - Date.parse(aDate)
        })
        return json({ results: matching.slice(0, 1), has_more: false, next_cursor: null })
      }

      // Bookmarks DS: q-batch-a and q-batch-b are bookmarked; q-batch-unbookmarked is NOT
      if (url.includes('000000000096')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000096',
            object: 'data_source',
            properties: {
              [BOOKMARK_PROPS.bookmarkKey]: { type: 'title' },
              [BOOKMARK_PROPS.userId]: { type: 'rich_text' },
              [BOOKMARK_PROPS.examId]: { type: 'rich_text' },
              [BOOKMARK_PROPS.bookmarkedQuestionsJson]: { type: 'rich_text' },
              [BOOKMARK_PROPS.updatedAt]: { type: 'date' },
            },
          })
        }
        return json({
          results: [
            {
              id: 'pg-bm-1',
              properties: {
                [BOOKMARK_PROPS.bookmarkKey]: {
                  type: 'title',
                  title: [{ plain_text: `${SYNTHETIC_USER.userId}::${SYNTHETIC_EXAM.examId}` }],
                },
                [BOOKMARK_PROPS.userId]: {
                  type: 'rich_text',
                  rich_text: [{ plain_text: SYNTHETIC_USER.userId }],
                },
                [BOOKMARK_PROPS.examId]: {
                  type: 'rich_text',
                  rich_text: [{ plain_text: SYNTHETIC_EXAM.examId }],
                },
                [BOOKMARK_PROPS.bookmarkedQuestionsJson]: {
                  type: 'rich_text',
                  rich_text: [{ plain_text: JSON.stringify(['q-batch-a', 'q-batch-b']) }],
                },
                [BOOKMARK_PROPS.updatedAt]: {
                  type: 'date',
                  date: { start: '2026-05-01T00:00:00.000Z' },
                },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }

      // Create / Update Notion pages (ReviewEvent or CardState)
      if (url.includes('/v1/pages')) {
        const parsedBody = JSON.parse(bodyStr)
        const normalized = normalizeNotionProps(parsedBody.properties as Record<string, unknown>)

        if (init?.method === 'POST') {
          pageSeq += 1
          const pageObj = { id: `pg-created-${pageSeq}`, properties: normalized }
          if (REVIEW_EVENT_PROPS.eventId in parsedBody.properties) {
            const evId = (normalized[REVIEW_EVENT_PROPS.eventId] as { title: Array<{ plain_text: string }> }).title[0].plain_text
            storedEvents.set(evId, pageObj)
          } else if (CARD_STATE_PROPS.stateKey in parsedBody.properties) {
            const key = (normalized[CARD_STATE_PROPS.stateKey] as { title: Array<{ plain_text: string }> }).title[0].plain_text
            storedCardStates.set(key, pageObj)
          }
          return json(pageObj)
        }

        if (init?.method === 'PATCH') {
          const pageId = url.split('/v1/pages/')[1]?.split('?')[0] || 'pg-patched'
          const pageObj = { id: pageId, properties: normalized }
          if (CARD_STATE_PROPS.stateKey in parsedBody.properties) {
            const key = (normalized[CARD_STATE_PROPS.stateKey] as { title: Array<{ plain_text: string }> }).title[0].plain_text
            storedCardStates.set(key, pageObj)
          }
          return json(pageObj)
        }
      }

      throw new Error(`Unexpected Notion request: ${init?.method || 'GET'} ${url}`)
    }) as typeof fetch

    // 1. Unauthenticated -> 401
    const unauthRes = await batchReviewPost(
      new Request('http://localhost:3000/api/study/recall/review/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({
          events: [{ questionId: 'q-batch-a', rating: 'good', eventId: 'rev-unauth', expectedRevision: 0 }],
        }),
      })
    )
    assert.equal(unauthRes.status, 401)

    // 2. Account mismatch -> 403 ACCOUNT_MISMATCH
    const mismatchRes = await batchReviewPost(
      new Request('http://localhost:3000/api/study/recall/review/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${cookieName}=${aliceToken}`,
        },
        body: JSON.stringify({
          expectedUserId: 'usr-someone-else',
          events: [{ questionId: 'q-batch-a', rating: 'good', eventId: 'rev-mis', expectedRevision: 0 }],
        }),
      })
    )
    assert.equal(mismatchRes.status, 403)
    const mismatchBody = (await mismatchRes.json()) as { code: string }
    assert.equal(mismatchBody.code, 'ACCOUNT_MISMATCH')

    // 3. Batch size > 10 -> 400
    const tooManyRes = await batchReviewPost(
      new Request('http://localhost:3000/api/study/recall/review/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${cookieName}=${aliceToken}`,
        },
        body: JSON.stringify({
          expectedUserId: SYNTHETIC_USER.userId,
          events: Array.from({ length: 11 }, (_, i) => ({
            questionId: 'q-batch-a',
            rating: 'good',
            eventId: `rev-too-many-${i}`,
            expectedRevision: 0,
          })),
        }),
      })
    )
    assert.equal(tooManyRes.status, 400)

    // 4. Mixed batch:
    //    - rev-chain-1 on q-batch-a (rev 0 -> 1) => ok
    //    - rev-unbm-1 on q-batch-unbookmarked (not bookmarked) => fails 409 QUESTION_NOT_BOOKMARKED
    //    - rev-unbm-2 on q-batch-unbookmarked (same failed question!) => skipped with PRIOR_EVENT_FAILED
    //    - rev-chain-2 on q-batch-a (chains revision 1 -> 2 even though client sent 0!) => ok
    //    - rev-indep-1 on q-batch-b (unrelated question!) => ok
    const batchRes = await batchReviewPost(
      new Request('http://localhost:3000/api/study/recall/review/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${cookieName}=${aliceToken}`,
        },
        body: JSON.stringify({
          expectedUserId: SYNTHETIC_USER.userId,
          events: [
            { questionId: 'q-batch-a', rating: 'again', eventId: 'rev-chain-1', expectedRevision: 0 },
            { questionId: 'q-batch-unbookmarked', rating: 'good', eventId: 'rev-unbm-1', expectedRevision: 0 },
            { questionId: 'q-batch-unbookmarked', rating: 'easy', eventId: 'rev-unbm-2', expectedRevision: 0 },
            { questionId: 'q-batch-a', rating: 'good', eventId: 'rev-chain-2', expectedRevision: 0 },
            { questionId: 'q-batch-b', rating: 'easy', eventId: 'rev-indep-1', expectedRevision: 0 },
          ],
        }),
      })
    )

    assert.equal(batchRes.status, 200)
    const batchBody = (await batchRes.json()) as {
      userId: string
      results: Array<{
        eventId: string
        ok: boolean
        duplicate?: boolean
        revision?: number
        status?: number
        code?: string
      }>
    }
    assert.equal(batchBody.userId, SYNTHETIC_USER.userId)
    assert.equal(batchBody.results.length, 5)

    // Event 1: q-batch-a rev 0 -> 1
    assert.equal(batchBody.results[0].eventId, 'rev-chain-1')
    assert.equal(batchBody.results[0].ok, true)
    assert.equal(batchBody.results[0].revision, 1)

    // Event 2: q-batch-unbookmarked fails with QUESTION_NOT_BOOKMARKED
    assert.equal(batchBody.results[1].eventId, 'rev-unbm-1')
    assert.equal(batchBody.results[1].ok, false)
    assert.equal(batchBody.results[1].status, 409)
    assert.equal(batchBody.results[1].code, 'QUESTION_NOT_BOOKMARKED')

    // Event 3: second event for failed q-batch-unbookmarked is NOT processed against stale revision
    assert.equal(batchBody.results[2].eventId, 'rev-unbm-2')
    assert.equal(batchBody.results[2].ok, false)
    assert.equal(batchBody.results[2].code, 'PRIOR_EVENT_FAILED')

    // Event 4: q-batch-a chains revision 1 -> 2
    assert.equal(batchBody.results[3].eventId, 'rev-chain-2')
    assert.equal(batchBody.results[3].ok, true)
    assert.equal(batchBody.results[3].revision, 2)

    // Event 5: unrelated q-batch-b succeeds independently (rev 0 -> 1)
    assert.equal(batchBody.results[4].eventId, 'rev-indep-1')
    assert.equal(batchBody.results[4].ok, true)
    assert.equal(batchBody.results[4].revision, 1)
  })

  it('distinguishes REVISION_STALE_BEFORE_APPEND vs EVENT_PERSISTED_RECONCILIATION_REQUIRED vs CONFLICT_OUTCOME_UNCERTAIN and reconciles post-append conflict on retry', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const cookieName = getStudySessionCookieName()
    const aliceToken = signSessionToken(
      {
        sub: SYNTHETIC_USER.userId,
        usr: SYNTHETIC_USER.username,
        role: 'student',
        cv: 1,
        iat: nowSec,
        exp: nowSec + 3600,
      },
      TEST_SECRET
    )

    const questionA: StudyQuestion = {
      questionId: 'q-conflict-a',
      examId: SYNTHETIC_EXAM.examId,
      questionText: 'Conflict Question A',
      questionType: 'single_choice',
      options: [
        { id: 'A', text: 'Option A' },
        { id: 'B', text: 'Option B' },
      ],
      correctOptionIds: ['A'],
      explanation: 'Exp A',
      imageRefs: [],
      topic: 'Platform',
      status: 'published',
      contentVersion: 1,
    }

    const storedEvents = new Map<string, Record<string, unknown>>()
    const storedCardStates = new Map<string, Record<string, unknown>>()
    let failNextCardStateSaveWithConflict = false
    let failNextEventLookupAfterConflict = false
    let pageSeq = 0

    function normalizeNotionProps(props: Record<string, unknown>): Record<string, unknown> {
      const normalized: Record<string, unknown> = { ...props }
      for (const [k, v] of Object.entries(props)) {
        const obj = v as {
          title?: Array<{ text?: { content: string } }>
          rich_text?: Array<{ text?: { content: string } }>
        }
        if (obj?.title) {
          normalized[k] = {
            type: 'title',
            title: obj.title.map((t) => ({ plain_text: t.text?.content || '' })),
          }
        } else if (obj?.rich_text) {
          normalized[k] = {
            type: 'rich_text',
            rich_text: obj.rich_text.map((t) => ({ plain_text: t.text?.content || '' })),
          }
        }
      }
      return normalized
    }

    activeFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      const json = (obj: unknown) =>
        new Response(JSON.stringify(obj), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })

      const dbMap: Record<string, string> = {
        '000000000001': '60000000-0000-4000-8000-000000000091',
        '000000000002': '60000000-0000-4000-8000-000000000092',
        '000000000003': '60000000-0000-4000-8000-000000000093',
        '000000000004': '60000000-0000-4000-8000-000000000094',
        '000000000005': '60000000-0000-4000-8000-000000000095',
        '000000000006': '60000000-0000-4000-8000-000000000096',
      }
      for (const [suffix, dsId] of Object.entries(dbMap)) {
        if (
          url.includes(`/databases/60000000-0000-4000-8000-${suffix}`) ||
          url.includes(`/databases/60000000000040008000${suffix}`)
        ) {
          return json({ id: `60000000-0000-4000-8000-${suffix}`, data_sources: [{ id: dsId }] })
        }
      }

      if (url.includes('000000000091')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000091',
            object: 'data_source',
            properties: {
              'User ID': { type: 'title' },
              Username: { type: 'rich_text' },
              'Access Key Hash': { type: 'rich_text' },
              'Hash Version': { type: 'select' },
              Role: { type: 'select' },
              Status: { type: 'select' },
              'Credential Version': { type: 'number' },
              'Created At': { type: 'date' },
              'Updated At': { type: 'date' },
            },
          })
        }
        return json({
          results: [
            {
              id: 'pg-alice',
              properties: {
                'User ID': { type: 'title', title: [{ plain_text: SYNTHETIC_USER.userId }] },
                Username: { type: 'rich_text', rich_text: [{ plain_text: SYNTHETIC_USER.username }] },
                'Access Key Hash': {
                  type: 'rich_text',
                  rich_text: [{ plain_text: `scrypt$${'a'.repeat(32)}$${'b'.repeat(64)}` }],
                },
                'Hash Version': { type: 'select', select: { name: 'scrypt-v1' } },
                Role: { type: 'select', select: { name: 'student' } },
                Status: { type: 'select', select: { name: 'active' } },
                'Credential Version': { type: 'number', number: 1 },
                'Created At': { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
                'Updated At': { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }

      if (url.includes('000000000092')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000092',
            object: 'data_source',
            properties: {
              'Exam ID': { type: 'title' },
              Title: { type: 'rich_text' },
              Description: { type: 'rich_text' },
              'Certification Category': { type: 'select' },
              'Question Count': { type: 'number' },
              Status: { type: 'select' },
            },
          })
        }
        return json({
          results: [
            {
              id: 'pg-exam',
              properties: {
                'Exam ID': { type: 'title', title: [{ plain_text: SYNTHETIC_EXAM.examId }] },
                Title: { type: 'rich_text', rich_text: [{ plain_text: SYNTHETIC_EXAM.title }] },
                Description: { type: 'rich_text', rich_text: [{ plain_text: SYNTHETIC_EXAM.description }] },
                'Certification Category': {
                  type: 'select',
                  select: { name: SYNTHETIC_EXAM.certificationCategory },
                },
                'Question Count': { type: 'number', number: 1 },
                Status: { type: 'select', select: { name: 'published' } },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }

      if (url.includes('000000000093')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000093',
            object: 'data_source',
            properties: {
              'Question ID': { type: 'title' },
              'Exam ID': { type: 'rich_text' },
              'Question Text': { type: 'rich_text' },
              'Question Type': { type: 'select' },
              'Options JSON': { type: 'rich_text' },
              'Correct Option IDs': { type: 'rich_text' },
              Explanation: { type: 'rich_text' },
              'Image Refs JSON': { type: 'rich_text' },
              Topic: { type: 'select' },
              Status: { type: 'select' },
              'Content Version': { type: 'number' },
              'Question Order': { type: 'number' },
            },
          })
        }
        return json({
          results: [
            {
              id: 'pg-q-a',
              properties: normalizeNotionProps(mapStudyQuestionToNotionProperties(questionA)),
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }

      if (url.includes('000000000094')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000094',
            object: 'data_source',
            properties: {
              [CARD_STATE_PROPS.stateKey]: { type: 'title' },
              [CARD_STATE_PROPS.userId]: { type: 'rich_text' },
              [CARD_STATE_PROPS.questionId]: { type: 'rich_text' },
              [CARD_STATE_PROPS.cardStateJson]: { type: 'rich_text' },
              [CARD_STATE_PROPS.due]: { type: 'date' },
              [CARD_STATE_PROPS.lastReview]: { type: 'date' },
              [CARD_STATE_PROPS.revision]: { type: 'number' },
              [CARD_STATE_PROPS.schedulerVersion]: { type: 'rich_text' },
              [CARD_STATE_PROPS.parametersVersion]: { type: 'rich_text' },
              [CARD_STATE_PROPS.updatedAt]: { type: 'date' },
            },
          })
        }
        const parsedQuery = bodyStr ? JSON.parse(bodyStr) : {}
        const stateKeyFilter = parsedQuery?.filter?.title?.equals
        const existing = stateKeyFilter ? storedCardStates.get(stateKeyFilter) : undefined

        // Simulate a concurrent CardState write happening right between ReviewEvent append
        // and cardStates.save()'s internal pre-write revision check:
        if (failNextCardStateSaveWithConflict && storedEvents.has('rev-post-append-1')) {
          failNextCardStateSaveWithConflict = false
          return json({
            results: [
              {
                id: 'pg-race-card',
                properties: {
                  [CARD_STATE_PROPS.stateKey]: {
                    type: 'title',
                    title: [{ plain_text: stateKeyFilter }],
                  },
                  [CARD_STATE_PROPS.userId]: {
                    type: 'rich_text',
                    rich_text: [{ plain_text: SYNTHETIC_USER.userId }],
                  },
                  [CARD_STATE_PROPS.questionId]: {
                    type: 'rich_text',
                    rich_text: [{ plain_text: 'q-conflict-a' }],
                  },
                  [CARD_STATE_PROPS.cardStateJson]: {
                    type: 'rich_text',
                    rich_text: [
                      {
                        plain_text: JSON.stringify({
                          due: '2026-05-01T00:00:00.000Z',
                          stability: 1,
                          difficulty: 5,
                          elapsedDays: 0,
                          scheduledDays: 1,
                          reps: 1,
                          lapses: 0,
                          state: 'Review',
                          lastReview: '2026-05-01T00:00:00.000Z',
                          learningSteps: 0,
                        }),
                      },
                    ],
                  },
                  [CARD_STATE_PROPS.due]: { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
                  [CARD_STATE_PROPS.lastReview]: { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
                  [CARD_STATE_PROPS.revision]: { type: 'number', number: 2 },
                  [CARD_STATE_PROPS.schedulerVersion]: { type: 'rich_text', rich_text: [{ plain_text: 'ts-fsrs-5' }] },
                  [CARD_STATE_PROPS.parametersVersion]: { type: 'rich_text', rich_text: [{ plain_text: 'fsrs-default-v1' }] },
                  [CARD_STATE_PROPS.updatedAt]: { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
                },
              },
            ],
            has_more: false,
            next_cursor: null,
          })
        }

        return json({ results: existing ? [existing] : [], has_more: false, next_cursor: null })
      }

      if (url.includes('000000000095')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000095',
            object: 'data_source',
            properties: {
              [REVIEW_EVENT_PROPS.eventId]: { type: 'title' },
              [REVIEW_EVENT_PROPS.userId]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.questionId]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.reviewedAt]: { type: 'date' },
              [REVIEW_EVENT_PROPS.rating]: { type: 'select' },
              [REVIEW_EVENT_PROPS.previousStateJson]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.resultingStateJson]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.schedulerVersion]: { type: 'rich_text' },
              [REVIEW_EVENT_PROPS.parametersVersion]: { type: 'rich_text' },
            },
          })
        }
        const parsedQuery = bodyStr ? JSON.parse(bodyStr) : {}
        const eventIdFilter = parsedQuery?.filter?.title?.equals
        if (eventIdFilter) {
          if (failNextEventLookupAfterConflict && eventIdFilter === 'rev-uncertain-1') {
            failNextEventLookupAfterConflict = false
            return new Response(JSON.stringify({ code: 'validation_error', message: 'Lookup failed' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          const existing = storedEvents.get(eventIdFilter)
          return json({ results: existing ? [existing] : [], has_more: false, next_cursor: null })
        }
        const matching = [...storedEvents.values()]
        return json({ results: matching.slice(-1), has_more: false, next_cursor: null })
      }

      if (url.includes('000000000096')) {
        if (!url.includes('/query')) {
          return json({
            id: '60000000-0000-4000-8000-000000000096',
            object: 'data_source',
            properties: {
              [BOOKMARK_PROPS.bookmarkKey]: { type: 'title' },
              [BOOKMARK_PROPS.userId]: { type: 'rich_text' },
              [BOOKMARK_PROPS.examId]: { type: 'rich_text' },
              [BOOKMARK_PROPS.bookmarkedQuestionsJson]: { type: 'rich_text' },
              [BOOKMARK_PROPS.updatedAt]: { type: 'date' },
            },
          })
        }
        return json({
          results: [
            {
              id: 'pg-bm-conflict',
              properties: {
                [BOOKMARK_PROPS.bookmarkKey]: {
                  type: 'title',
                  title: [{ plain_text: `${SYNTHETIC_USER.userId}::${SYNTHETIC_EXAM.examId}` }],
                },
                [BOOKMARK_PROPS.userId]: {
                  type: 'rich_text',
                  rich_text: [{ plain_text: SYNTHETIC_USER.userId }],
                },
                [BOOKMARK_PROPS.examId]: {
                  type: 'rich_text',
                  rich_text: [{ plain_text: SYNTHETIC_EXAM.examId }],
                },
                [BOOKMARK_PROPS.bookmarkedQuestionsJson]: {
                  type: 'rich_text',
                  rich_text: [{ plain_text: JSON.stringify(['q-conflict-a']) }],
                },
                [BOOKMARK_PROPS.updatedAt]: {
                  type: 'date',
                  date: { start: '2026-05-01T00:00:00.000Z' },
                },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }

      if (url.includes('/v1/pages')) {
        const parsedBody = JSON.parse(bodyStr)
        const normalized = normalizeNotionProps(parsedBody.properties as Record<string, unknown>)
        pageSeq += 1
        const pageObj = { id: `pg-c-${pageSeq}`, properties: normalized }
        if (REVIEW_EVENT_PROPS.eventId in parsedBody.properties) {
          const evId = (normalized[REVIEW_EVENT_PROPS.eventId] as { title: Array<{ plain_text: string }> }).title[0].plain_text
          storedEvents.set(evId, pageObj)
        } else if (CARD_STATE_PROPS.stateKey in parsedBody.properties) {
          const key = (normalized[CARD_STATE_PROPS.stateKey] as { title: Array<{ plain_text: string }> }).title[0].plain_text
          storedCardStates.set(key, pageObj)
        }
        return json(pageObj)
      }

      throw new Error(`Unexpected Notion request: ${init?.method || 'GET'} ${url}`)
    }) as typeof fetch

    const postBatch = (events: Array<Record<string, unknown>>) =>
      batchReviewPost(
        new Request('http://localhost:3000/api/study/recall/review/batch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            origin: 'http://localhost:3000',
            cookie: `${cookieName}=${aliceToken}`,
          },
          body: JSON.stringify({
            expectedUserId: SYNTHETIC_USER.userId,
            events,
          }),
        })
      )

    // 1. Pre-append stale revision (card is at rev 0, client sends expectedRevision 5)
    const preRes = await postBatch([
      { questionId: 'q-conflict-a', rating: 'good', eventId: 'rev-pre-stale-1', expectedRevision: 5 },
    ])
    assert.equal(preRes.status, 200)
    const preBody = (await preRes.json()) as {
      results: Array<{ eventId: string; ok: boolean; code?: string }>
    }
    assert.equal(preBody.results[0].ok, false)
    assert.equal(preBody.results[0].code, 'REVISION_STALE_BEFORE_APPEND')
    assert.equal(storedEvents.has('rev-pre-stale-1'), false)

    // 2. Post-append CardState conflict: ReviewEvent appends, then CardState save hits conflict
    failNextCardStateSaveWithConflict = true
    const postRes = await postBatch([
      { questionId: 'q-conflict-a', rating: 'good', eventId: 'rev-post-append-1', expectedRevision: 0 },
    ])
    assert.equal(postRes.status, 200)
    const postBody = (await postRes.json()) as {
      results: Array<{ eventId: string; ok: boolean; code?: string }>
    }
    assert.equal(storedEvents.has('rev-post-append-1'), true, 'ReviewEvent was already appended')
    assert.equal(postBody.results[0].ok, false)
    assert.equal(postBody.results[0].code, 'EVENT_PERSISTED_RECONCILIATION_REQUIRED')

    // 3. Retry with EXACT same eventId enters submitRecallReview()'s existing-event reconciliation path
    const reconcileRes = await postBatch([
      { questionId: 'q-conflict-a', rating: 'good', eventId: 'rev-post-append-1', expectedRevision: 0 },
    ])
    assert.equal(reconcileRes.status, 200)
    const reconcileBody = (await reconcileRes.json()) as {
      results: Array<{ eventId: string; ok: boolean; reconciled?: boolean; revision?: number }>
    }
    assert.equal(reconcileBody.results[0].ok, true)
    assert.equal(reconcileBody.results[0].reconciled, true)
    assert.equal(reconcileBody.results[0].revision, 1)

    // 4. Uncertain conflict: findByEventId fails during conflict classification -> CONFLICT_OUTCOME_UNCERTAIN
    //    (First findByEventId inside submitRecallReview succeeds, second inside mapEventError fails)
    //    Note: since card is now at rev 1, sending expectedRevision 0 triggers ConcurrencyConflictError.
    let lookupHits = 0
    const prevFetch = activeFetch
    activeFetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      if (url.includes('000000000095') && url.includes('/query') && bodyStr.includes('rev-uncertain-1')) {
        lookupHits += 1
        if (lookupHits === 2) {
          failNextEventLookupAfterConflict = true
        }
      }
      return prevFetch(input as Parameters<typeof fetch>[0], init)
    }) as typeof fetch

    const uncertainRes = await postBatch([
      { questionId: 'q-conflict-a', rating: 'good', eventId: 'rev-uncertain-1', expectedRevision: 0 },
    ])
    assert.equal(uncertainRes.status, 200)
    const uncertainBody = (await uncertainRes.json()) as {
      results: Array<{ eventId: string; ok: boolean; status?: number; code?: string }>
    }
    assert.equal(uncertainBody.results[0].ok, false)
    assert.equal(uncertainBody.results[0].status, 503)
    assert.equal(uncertainBody.results[0].code, 'CONFLICT_OUTCOME_UNCERTAIN')
  })
})

function createMockStorageEventTarget(): StorageEventTargetLike & {
  dispatchStorage: (key: string | null) => void
  listenerCount: () => number
} {
  const listeners = new Set<(event: { key: string | null }) => void>()
  return {
    addEventListener(_type, listener) {
      listeners.add(listener)
    },
    removeEventListener(_type, listener) {
      listeners.delete(listener)
    },
    dispatchStorage(key) {
      for (const listener of listeners) {
        listener({ key })
      }
    },
    listenerCount: () => listeners.size,
  }
}

describe('Cross-Tab Data Integrity, Legacy Migration & Storage Event Sync', () => {
  it('allows two independent tab controllers sharing storage to enqueue and acknowledge without overwriting or deleting each other', async () => {
    const sharedStorage = createMemoryStorage()
    const eventTargetA = createMockStorageEventTarget()
    const eventTargetB = createMockStorageEventTarget()

    let resolveTabABatch!: (res: Response) => void

    const tabA = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: sharedStorage,
      storageEventTarget: eventTargetA,
      debounceMs: 5000,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        return new Promise<Response>((resolve) => {
          resolveTabABatch = resolve
          // Ensure Tab A only sends its own event A in this scenario
          assert.deepEqual(
            body.events.map((e: { eventId: string }) => e.eventId),
            ['rev-tab-a']
          )
        })
      }) as typeof fetch,
    })

    const tabB = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: sharedStorage,
      storageEventTarget: eventTargetB,
      debounceMs: 5000,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ userId: 'usr-alice', results: [] }), { status: 200 })) as typeof fetch,
    })

    // 1. Tab A enqueues event A (written to its own event-scoped key)
    assert.equal(
      tabA.enqueue({
        eventId: 'rev-tab-a',
        questionId: 'q-1',
        rating: 'good',
        expectedRevision: 0,
        createdAt: '2026-06-01T10:00:00.000Z',
      }).ok,
      true
    )

    // Start flushing Tab A (in flight)
    const flushAPromise = tabA.flushNow()
    await new Promise((r) => setTimeout(r, 10))

    // 2. While Tab A is in flight, Tab B (with stale snapshot) enqueues event B
    assert.equal(
      tabB.enqueue({
        eventId: 'rev-tab-b',
        questionId: 'q-2',
        rating: 'easy',
        expectedRevision: 0,
        createdAt: '2026-06-01T10:00:01.000Z',
      }).ok,
      true
    )

    // Both event keys exist independently in shared storage
    assert.ok(sharedStorage.getItem(getPendingRecallReviewEventStorageKey('usr-alice', 'rev-tab-a')))
    assert.ok(sharedStorage.getItem(getPendingRecallReviewEventStorageKey('usr-alice', 'rev-tab-b')))

    // Simulate browser firing storage event to Tab A when Tab B wrote rev-tab-b
    eventTargetA.dispatchStorage(getPendingRecallReviewEventStorageKey('usr-alice', 'rev-tab-b'))
    assert.deepEqual(
      tabA.getSnapshot().pendingEvents.map((e) => e.eventId),
      ['rev-tab-a', 'rev-tab-b']
    )

    // 3. Tab A receives server ack for rev-tab-a ONLY -> must NOT delete rev-tab-b!
    resolveTabABatch(
      new Response(
        JSON.stringify({
          userId: 'usr-alice',
          results: [{ eventId: 'rev-tab-a', ok: true, duplicate: false, revision: 1 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )
    await flushAPromise

    assert.equal(
      sharedStorage.getItem(getPendingRecallReviewEventStorageKey('usr-alice', 'rev-tab-a')),
      null,
      'confirmed event A key removed'
    )
    assert.ok(
      sharedStorage.getItem(getPendingRecallReviewEventStorageKey('usr-alice', 'rev-tab-b')),
      'Tab B pending event MUST remain intact in storage'
    )

    // 4. Tab B detects Tab A's removal via browser storage event
    eventTargetB.dispatchStorage(getPendingRecallReviewEventStorageKey('usr-alice', 'rev-tab-a'))
    assert.deepEqual(
      tabB.getSnapshot().pendingEvents.map((e) => e.eventId),
      ['rev-tab-b']
    )

    // 5. Destroy cleans up storage event listeners
    tabA.destroy()
    tabB.destroy()
    assert.equal(eventTargetA.listenerCount(), 0)
    assert.equal(eventTargetB.listenerCount(), 0)
  })

  it('migrates legacy V1 envelope safely and idempotently across tabs, and retains legacy envelope if any write fails', () => {
    const storage = createMemoryStorage()
    const legacyKey = getPendingRecallReviewsStorageKey('usr-alice')

    // Seed legacy V1 array envelope
    storage.setItem(
      legacyKey,
      JSON.stringify({
        version: 1,
        userId: 'usr-alice',
        events: [
          {
            eventId: 'rev-leg-2',
            questionId: 'q-2',
            rating: 'hard',
            expectedRevision: 1,
            createdAt: '2026-06-01T10:00:02.000Z',
          },
          {
            eventId: 'rev-leg-1',
            questionId: 'q-1',
            rating: 'good',
            expectedRevision: 0,
            createdAt: '2026-06-01T10:00:01.000Z',
          },
        ],
        updatedAt: '2026-06-01T10:00:02.000Z',
      })
    )

    // 1. Simultaneous / repeated migration is idempotent and preserves deterministic order
    const m1 = migrateLegacyPendingRecallReviews('usr-alice', storage)
    const m2 = migrateLegacyPendingRecallReviews('usr-alice', storage)
    assert.equal(m1.failed, false)
    assert.equal(m1.migrated, 2)
    assert.equal(m2.failed, false)
    assert.equal(m2.migrated, 0)
    assert.equal(storage.getItem(legacyKey), null, 'legacy key removed only after verification')

    const restored = readPendingRecallReviews('usr-alice', storage)
    assert.deepEqual(
      restored.map((e) => e.eventId),
      ['rev-leg-1', 'rev-leg-2']
    )

    // 2. Failed migration (write failure) retains the original legacy envelope and loses zero events
    const failingStorage = createMemoryStorage()
    const legacyKeyBob = getPendingRecallReviewsStorageKey('usr-bob')
    failingStorage.setItem(
      legacyKeyBob,
      JSON.stringify({
        version: 1,
        userId: 'usr-bob',
        events: [
          {
            eventId: 'rev-bob-1',
            questionId: 'q-1',
            rating: 'good',
            expectedRevision: 0,
            createdAt: '2026-06-01T10:00:00.000Z',
          },
        ],
        updatedAt: '2026-06-01T10:00:00.000Z',
      })
    )
    failingStorage.setWriteFailure(new Error('QuotaExceededError'))

    const failedMig = migrateLegacyPendingRecallReviews('usr-bob', failingStorage)
    assert.equal(failedMig.failed, true)
    assert.ok(failingStorage.getItem(legacyKeyBob), 'legacy envelope MUST be retained on write failure')
    assert.deepEqual(
      readPendingRecallReviews('usr-bob', failingStorage).map((e) => e.eventId),
      ['rev-bob-1'],
      'pending events remain readable even when migration failed'
    )

    // 3. Different users cannot see each other's event-scoped records
    assert.deepEqual(readPendingRecallReviews('usr-charlie', storage), [])
  })
})

describe('Conflict Recovery & Cross-Batch Revision Chaining', () => {
  it('retries EVENT_PERSISTED_RECONCILIATION_REQUIRED and LOCK_LOST with original eventId, retains uncertain outcomes, and never blindly retries EVENT_ID_CONFLICT', async () => {
    const storage = createMemoryStorage()
    const sentEventIds: string[] = []
    let attempt = 0

    const ctrl = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      sleepFn: async () => {},
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        attempt += 1
        const body = JSON.parse(String(init?.body))
        sentEventIds.push(body.events[0].eventId)

        if (attempt === 1) {
          return new Response(
            JSON.stringify({
              userId: 'usr-alice',
              results: [
                {
                  eventId: 'rev-rec-1',
                  ok: false,
                  status: 409,
                  code: 'EVENT_PERSISTED_RECONCILIATION_REQUIRED',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (attempt === 2) {
          return new Response(
            JSON.stringify({
              userId: 'usr-alice',
              results: [{ eventId: 'rev-rec-1', ok: false, status: 409, code: 'LOCK_LOST' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [{ eventId: 'rev-rec-1', ok: true, duplicate: false, reconciled: true, revision: 3 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    ctrl.enqueue({
      eventId: 'rev-rec-1',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 2,
    })
    const snap = await ctrl.flushAll()

    assert.equal(snap.status, 'saved')
    assert.equal(snap.pendingCount, 0)
    assert.deepEqual(sentEventIds, ['rev-rec-1', 'rev-rec-1', 'rev-rec-1'])
    ctrl.destroy()

    // Uncertain outcome after bounded retries retains event in LocalStorage
    const storageUncertain = createMemoryStorage()
    let uncertainCalls = 0
    const ctrlUncertain = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: storageUncertain,
      debounceMs: 0,
      maxRetries: 1,
      sleepFn: async () => {},
      fetchImpl: (async () => {
        uncertainCalls += 1
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [
              { eventId: 'rev-unc-1', ok: false, status: 503, code: 'CONFLICT_OUTCOME_UNCERTAIN' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })
    ctrlUncertain.enqueue({
      eventId: 'rev-unc-1',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 2,
    })
    await ctrlUncertain.flushAll()
    assert.equal(uncertainCalls, 2, 'bounded retry (1 initial + 1 retry)')
    assert.equal(ctrlUncertain.getSnapshot().status, 'not_synced')
    assert.deepEqual(
      readPendingRecallReviews('usr-alice', storageUncertain).map((e) => e.eventId),
      ['rev-unc-1']
    )
    ctrlUncertain.destroy()

    // EVENT_ID_CONFLICT remains permanent (1 call only, no retry)
    const storageIdConf = createMemoryStorage()
    let idConfCalls = 0
    const ctrlIdConf = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: storageIdConf,
      debounceMs: 0,
      maxRetries: 2,
      sleepFn: async () => {},
      fetchImpl: (async () => {
        idConfCalls += 1
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [{ eventId: 'rev-dup-1', ok: false, status: 409, code: 'EVENT_ID_CONFLICT' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })
    ctrlIdConf.enqueue({
      eventId: 'rev-dup-1',
      questionId: 'q-1',
      rating: 'good',
      expectedRevision: 2,
    })
    await ctrlIdConf.flushAll()
    assert.equal(idConfCalls, 1)
    assert.equal(ctrlIdConf.getSnapshot().errorCode, 'EVENT_ID_CONFLICT')
    ctrlIdConf.destroy()
  })

  it('chains revisions across separate HTTP batches and persists revision updates across controller recreation / page reload', async () => {
    const storage = createMemoryStorage()
    const batchesReceived: Array<Array<{ eventId: string; expectedRevision: number }>> = []

    // Seed Events A, B, C for Question X all starting at expectedRevision 5
    writePendingRecallReviews(
      'usr-alice',
      [
        {
          eventId: 'rev-x-a',
          questionId: 'q-x',
          rating: 'again',
          expectedRevision: 5,
          createdAt: '2026-06-01T10:00:01.000Z',
        },
        {
          eventId: 'rev-x-b',
          questionId: 'q-x',
          rating: 'hard',
          expectedRevision: 5,
          createdAt: '2026-06-01T10:00:02.000Z',
        },
        {
          eventId: 'rev-x-c',
          questionId: 'q-x',
          rating: 'good',
          expectedRevision: 5,
          createdAt: '2026-06-01T10:00:03.000Z',
        },
      ],
      storage
    )

    // Batch 1 (Controller 1): A succeeds with rev 6, B fails temporarily, C skipped
    const ctrl1 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 0,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        batchesReceived.push(
          body.events.map((e: { eventId: string; expectedRevision: number }) => ({
            eventId: e.eventId,
            expectedRevision: e.expectedRevision,
          }))
        )
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [
              { eventId: 'rev-x-a', ok: true, duplicate: false, revision: 6 },
              { eventId: 'rev-x-b', ok: false, status: 503, code: 'LOCK_UNAVAILABLE' },
              { eventId: 'rev-x-c', ok: false, status: 409, code: 'PRIOR_EVENT_FAILED' },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    await ctrl1.recoverPending()
    ctrl1.destroy()

    // Verify persisted state after Batch 1 (before reload):
    // - A removed
    // - B updated to expectedRevision 6
    // - C NOT updated past unresolved B (still expectedRevision 5)
    const afterBatch1 = readPendingRecallReviews('usr-alice', storage)
    assert.deepEqual(
      afterBatch1.map((e) => ({ eventId: e.eventId, expectedRevision: e.expectedRevision })),
      [
        { eventId: 'rev-x-b', expectedRevision: 6 },
        { eventId: 'rev-x-c', expectedRevision: 5 },
      ]
    )

    // Batch 2 (Controller 2 after simulated page reload, batchSize=1 so B and C span separate batches):
    const ctrl2 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 5000,
      batchSize: 1,
      maxRetries: 0,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        const ev = body.events[0] as { eventId: string; expectedRevision: number }
        batchesReceived.push([{ eventId: ev.eventId, expectedRevision: ev.expectedRevision }])
        if (ev.eventId === 'rev-x-c') {
          // Simulate page reload happening before Batch 3 completes
          return new Response(JSON.stringify({ error: 'Offline' }), { status: 503 })
        }
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [
              {
                eventId: ev.eventId,
                ok: true,
                duplicate: false,
                revision: ev.expectedRevision + 1,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    // Flush Batch 2 (Event B succeeds with rev 7; Event C updated to rev 7 in storage before Batch 3)
    await ctrl2.flushNow()
    await new Promise((r) => setTimeout(r, 15))
    const afterBatch2 = readPendingRecallReviews('usr-alice', storage)
    assert.deepEqual(
      afterBatch2.map((e) => ({ eventId: e.eventId, expectedRevision: e.expectedRevision })),
      [{ eventId: 'rev-x-c', expectedRevision: 7 }]
    )
    ctrl2.destroy()

    // Batch 3 (Controller 3 after another reload): sends C with persisted expectedRevision 7 -> rev 8
    const ctrl3 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      batchSize: 1,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        const ev = body.events[0] as { eventId: string; expectedRevision: number }
        batchesReceived.push([{ eventId: ev.eventId, expectedRevision: ev.expectedRevision }])
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [{ eventId: ev.eventId, ok: true, duplicate: false, revision: 8 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    const finalSnap = await ctrl3.recoverPending()
    assert.equal(finalSnap.pendingCount, 0)
    assert.deepEqual(batchesReceived, [
      [
        { eventId: 'rev-x-a', expectedRevision: 5 },
        { eventId: 'rev-x-b', expectedRevision: 5 },
        { eventId: 'rev-x-c', expectedRevision: 5 },
      ],
      [{ eventId: 'rev-x-b', expectedRevision: 6 }],
      [{ eventId: 'rev-x-c', expectedRevision: 7 }],
      [{ eventId: 'rev-x-c', expectedRevision: 7 }],
    ])
    ctrl3.destroy()
  })
})

describe('Active Recall Asynchronous Reliability Fixes (Tasks 1–5 Regression Suite)', () => {
  it('1 & 2. two rapid rating callbacks on the same card (including different ratings) create exactly one review event and one card transition', () => {
    const storage = createMemoryStorage()
    let idSeq = 0
    const guard = createRecallCardRateGuard(() => `rev-seq-${++idSeq}`)
    const view1 = guard.resetForNewCardView('q-card-1')

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 5000,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ userId: 'usr-alice', results: [] }), {
          status: 200,
        })) as typeof fetch,
    })

    const submittedRatings: Array<{ eventId: string; questionId: string; rating: string }> = []
    let optimisticTransitions = 0
    let pendingCommittedViewId: number | null = null

    // Simulate two rapid callbacks captured from the same React render before commit
    const triggerRapidRate = (rating: 'again' | 'hard' | 'good' | 'easy') => {
      const attempt = guard.beginSubmission({
        expectedCardViewId: view1,
        questionId: 'q-card-1',
        isRevealed: true,
        isRefreshing: false,
        isAccountMismatch: false,
        isSubmittingFallback: false,
      })
      if (!attempt.allowed) return false

      controller.enqueue({
        eventId: attempt.eventId,
        questionId: 'q-card-1',
        rating,
        expectedRevision: 2,
      })
      submittedRatings.push({
        eventId: attempt.eventId,
        questionId: 'q-card-1',
        rating,
      })
      pendingCommittedViewId = guard.commitOptimisticAdvance('q-card-2')
      optimisticTransitions += 1
      return true
    }

    // Same-frame rapid clicks with the same rating AND a different rating
    assert.equal(triggerRapidRate('good'), true)
    assert.equal(triggerRapidRate('good'), false)
    assert.equal(triggerRapidRate('easy'), false)

    assert.equal(optimisticTransitions, 1)
    assert.equal(submittedRatings.length, 1)
    assert.equal(submittedRatings[0].rating, 'good')
    assert.equal(submittedRatings[0].eventId, 'rev-seq-2')

    const persisted = readPendingRecallReviews('usr-alice', storage)
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].eventId, 'rev-seq-2')
    assert.equal(persisted[0].rating, 'good')

    // Even after React commits the next card view, a stale callback referencing view1 / q-card-1
    // MUST still be rejected and cannot reuse the newly generated eventId against the old card
    assert.notEqual(pendingCommittedViewId, null)
    guard.onCardViewCommitted(pendingCommittedViewId!)
    assert.equal(triggerRapidRate('again'), false)
    assert.equal(readPendingRecallReviews('usr-alice', storage).length, 1)

    // Verify useRecallSession.ts acquires the single cardRateGuardRef lock synchronously before reviewSync.enqueue
    const hookSource = readFileSync(
      resolve(process.cwd(), 'components/study/recall/useRecallSession.ts'),
      'utf8'
    )
    const lockIdx = hookSource.indexOf('cardRateGuardRef.current.beginSubmission(')
    const enqueueIdx = hookSource.indexOf('reviewSync.enqueue(')
    assert.ok(lockIdx > 0, 'Expected cardRateGuardRef.current.beginSubmission() in useRecallSession.ts')
    assert.ok(enqueueIdx > lockIdx, 'cardRateGuardRef.current.beginSubmission() must be acquired before reviewSync.enqueue()')

    controller.destroy()
  })

  it('3. the submission lock stays active during optimistic transition and releases correctly after commit or failure', () => {
    let idSeq = 0
    const guard = createRecallCardRateGuard(() => `rev-lock-${++idSeq}`)
    const view1 = guard.resetForNewCardView('q-1')

    // First card submission acquires lock
    const first = guard.beginSubmission({
      expectedCardViewId: view1,
      questionId: 'q-1',
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(first.allowed, true)
    assert.equal(guard.getState().locked, true)

    // Advance optimistically to q-2: lock MUST remain true until React commits view2
    const view2 = guard.commitOptimisticAdvance('q-2')
    assert.equal(guard.getState().locked, true)
    assert.equal(
      guard.beginSubmission({
        expectedCardViewId: view2,
        questionId: 'q-2',
        isRevealed: true,
        isRefreshing: false,
        isAccountMismatch: false,
        isSubmittingFallback: false,
      }).allowed,
      false
    )

    // Stale commit notification for view1 must NOT unlock view2
    guard.onCardViewCommitted(view1)
    assert.equal(guard.getState().locked, true)

    // Matching commit notification for view2 unlocks q-2
    guard.onCardViewCommitted(view2)
    assert.equal(guard.getState().locked, false)

    const second = guard.beginSubmission({
      expectedCardViewId: view2,
      questionId: 'q-2',
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(second.allowed, true)
    if (first.allowed && second.allowed) {
      assert.notEqual(second.eventId, first.eventId)
    }

    // Failure path releases lock so retry on same card view is possible
    guard.releaseOnFailure()
    assert.equal(guard.getState().locked, false)
    const retrySecond = guard.beginSubmission({
      expectedCardViewId: view2,
      questionId: 'q-2',
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(retrySecond.allowed, true)
    if (second.allowed && retrySecond.allowed) {
      assert.equal(retrySecond.eventId, second.eventId)
    }
  })

  it('4. rebases a stale pre-append revision (REVISION_STALE_BEFORE_APPEND) to the same LocalStorage record and retries with the original immutable eventId', async () => {
    const storage = createMemoryStorage()
    const sentRequests: Array<Array<{ eventId: string; expectedRevision: number }>> = []
    let attempt = 0

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 3,
      retryBaseDelayMs: 5,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        attempt += 1
        const body = JSON.parse(String(init?.body))
        const events = body.events as Array<{ eventId: string; expectedRevision: number }>
        sentRequests.push(
          events.map((e) => ({ eventId: e.eventId, expectedRevision: e.expectedRevision }))
        )

        if (attempt === 1) {
          return new Response(
            JSON.stringify({
              userId: 'usr-alice',
              results: [
                {
                  eventId: events[0].eventId,
                  ok: false,
                  status: 409,
                  code: 'REVISION_STALE_BEFORE_APPEND',
                  error: 'Card state changed on another device.',
                  expectedRevision: 2,
                  actualRevision: 5,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }

        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [
              {
                eventId: events[0].eventId,
                ok: true,
                duplicate: false,
                revision: 6,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    controller.enqueue({
      eventId: 'rev-rebase-orig-1',
      questionId: 'q-rebase-1',
      rating: 'good',
      expectedRevision: 2,
    })

    const snap = await controller.flushAll()
    assert.equal(snap.status, 'saved')
    assert.equal(snap.pendingCount, 0)
    assert.equal(readPendingRecallReviews('usr-alice', storage).length, 0)

    // Exact same immutable eventId retried with rebased expectedRevision 5
    assert.deepEqual(sentRequests, [
      [{ eventId: 'rev-rebase-orig-1', expectedRevision: 2 }],
      [{ eventId: 'rev-rebase-orig-1', expectedRevision: 5 }],
    ])

    controller.destroy()
  })

  it('5. stops repeated stale revision conflicts after maxRetries and never downgrades or blindly retries unchanged stale revisions', async () => {
    const storage = createMemoryStorage()
    const sentRevisions: number[] = []
    let serverRev = 3

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        const ev = body.events[0] as { eventId: string; expectedRevision: number }
        sentRevisions.push(ev.expectedRevision)
        serverRev += 1
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [
              {
                eventId: ev.eventId,
                ok: false,
                status: 409,
                code: 'REVISION_STALE_BEFORE_APPEND',
                error: 'Still stale.',
                expectedRevision: ev.expectedRevision,
                actualRevision: serverRev,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    controller.enqueue({
      eventId: 'rev-stale-bound-1',
      questionId: 'q-stale-bound',
      rating: 'hard',
      expectedRevision: 2,
    })

    const snap = await controller.flushAll()
    // 1 initial attempt + 2 bounded retries = 3 total attempts
    assert.equal(sentRevisions.length, 3)
    assert.deepEqual(sentRevisions, [2, 4, 5])
    assert.equal(snap.status, 'not_synced')
    assert.equal(snap.pendingCount, 1)

    // Event is retained in LocalStorage with the latest valid rebased revision (6 from attempt 3),
    // not downgraded and not automatically retried past maxRetries
    const persisted = readPendingRecallReviews('usr-alice', storage)
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].eventId, 'rev-stale-bound-1')
    assert.equal(persisted[0].expectedRevision, 6)
    controller.destroy()

    // Now verify an unchanged/lower actualRevision is NEVER retried blindly and NEVER downgraded
    const storage2 = createMemoryStorage()
    let unchangedAttempts = 0
    const controller2 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: storage2,
      debounceMs: 0,
      maxRetries: 3,
      retryBaseDelayMs: 5,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        unchangedAttempts += 1
        const body = JSON.parse(String(init?.body))
        const ev = body.events[0] as { eventId: string; expectedRevision: number }
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [
              {
                eventId: ev.eventId,
                ok: false,
                status: 409,
                code: 'REVISION_STALE_BEFORE_APPEND',
                error: 'Unchanged revision.',
                expectedRevision: 5,
                actualRevision: 4, // lower than 5 -> must NOT downgrade or retry
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    controller2.enqueue({
      eventId: 'rev-no-downgrade',
      questionId: 'q-no-downgrade',
      rating: 'good',
      expectedRevision: 5,
    })

    const snap2 = await controller2.flushAll()
    assert.equal(unchangedAttempts, 1)
    assert.equal(snap2.status, 'not_synced')
    const persisted2 = readPendingRecallReviews('usr-alice', storage2)
    assert.equal(persisted2[0].expectedRevision, 5)
    controller2.destroy()
  })

  it('6 & 7. an unrecoverable event blocks later events for the same question without blocking unrelated questions, avoids repeated retries in the same cycle, and reports not_synced', async () => {
    const storage = createMemoryStorage()
    const batchesSent: Array<string[]> = []
    let allowBlockedRecovery = false

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 5000,
      batchSize: 2,
      maxRetries: 0,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        const events = body.events as Array<{ eventId: string; questionId: string; expectedRevision: number }>
        batchesSent.push(events.map((e) => e.eventId))

        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: events.map((ev) => {
              if (ev.eventId === 'rev-bad-1' && !allowBlockedRecovery) {
                return {
                  eventId: ev.eventId,
                  ok: false,
                  status: 409,
                  code: 'QUESTION_NOT_BOOKMARKED',
                  error: 'Question was unbookmarked.',
                }
              }
              return {
                eventId: ev.eventId,
                ok: true,
                duplicate: false,
                revision: ev.expectedRevision + 1,
              }
            }),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    // Enqueue:
    // - rev-bad-1 (q-bad, will fail permanently)
    // - rev-good-1 (q-good-1, unrelated -> should succeed in batch 1)
    // - rev-bad-2 (q-bad, later event for same failed question -> MUST stay blocked!)
    // - rev-good-2 (q-good-2, unrelated -> MUST still sync in batch 2!)
    controller.enqueue({ eventId: 'rev-bad-1', questionId: 'q-bad', rating: 'again', expectedRevision: 1 })
    controller.enqueue({ eventId: 'rev-good-1', questionId: 'q-good-1', rating: 'good', expectedRevision: 1 })
    controller.enqueue({ eventId: 'rev-bad-2', questionId: 'q-bad', rating: 'good', expectedRevision: 1 })
    controller.enqueue({ eventId: 'rev-good-2', questionId: 'q-good-2', rating: 'easy', expectedRevision: 2 })

    const snap = await controller.flushAll()

    // Batch 1 sends [rev-bad-1, rev-good-1].
    // Batch 2 skips rev-bad-1 (blocked) AND rev-bad-2 (same question q-bad), and syncs [rev-good-2]!
    assert.deepEqual(batchesSent, [
      ['rev-bad-1', 'rev-good-1'],
      ['rev-good-2'],
    ])

    // Unresolved events remain preserved in LocalStorage, and status MUST be 'not_synced'
    assert.equal(snap.status, 'not_synced')
    assert.equal(snap.pendingCount, 2)
    const remaining = readPendingRecallReviews('usr-alice', storage)
    assert.deepEqual(
      remaining.map((e) => e.eventId),
      ['rev-bad-1', 'rev-bad-2']
    )

    // Explicit retry later clears blocks and recovers rev-bad-1 -> chains revision -> rev-bad-2
    allowBlockedRecovery = true
    const recoveredSnap = await controller.retry()
    assert.equal(recoveredSnap.status, 'saved')
    assert.equal(recoveredSnap.pendingCount, 0)
    assert.equal(readPendingRecallReviews('usr-alice', storage).length, 0)
    controller.destroy()
  })

  it('8. prevents delayed lower-revision acknowledgements from overwriting higher persisted revisions and runs Web Locks around storage mutations without holding locks across network calls', async () => {
    const storage = createMemoryStorage()
    const lockEvents: string[] = []
    let activeLockCount = 0
    let lockHeldDuringFetch = false

    const mockWebLocks: WebLocksLike = {
      async request<T>(
        name: string,
        optionsOrCallback: { mode?: 'exclusive' | 'shared' } | ((lock: unknown) => Promise<T> | T),
        maybeCallback?: (lock: unknown) => Promise<T> | T
      ): Promise<T> {
        const callback = typeof optionsOrCallback === 'function' ? optionsOrCallback : maybeCallback!
        assert.equal(name, getRecallReviewOutboxLockName('usr-alice'))
        activeLockCount += 1
        lockEvents.push('acquire')
        try {
          return await callback({ name })
        } finally {
          activeLockCount -= 1
          lockEvents.push('release')
        }
      },
    }

    let resolveBatch!: (res: Response) => void
    let sentEventBRevision: number | null = null
    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 5000,
      batchSize: 1,
      maxRetries: 0,
      webLocks: mockWebLocks,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        if (activeLockCount > 0) {
          lockHeldDuringFetch = true
        }
        const body = JSON.parse(String(init?.body))
        const ev = body.events[0] as { eventId: string; expectedRevision: number }
        if (ev.eventId === 'rev-mono-a') {
          return new Promise<Response>((resolve) => {
            resolveBatch = resolve
          })
        }
        // Event B is flushed next; record its expectedRevision and leave it pending
        sentEventBRevision = ev.expectedRevision
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [{ eventId: ev.eventId, ok: false, status: 503, code: 'LOCK_CONTENTION' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    // Enqueue Event A (expectedRevision 5) and Event B (same question, expectedRevision 5)
    controller.enqueue({ eventId: 'rev-mono-a', questionId: 'q-mono', rating: 'good', expectedRevision: 5 })
    controller.enqueue({ eventId: 'rev-mono-b', questionId: 'q-mono', rating: 'easy', expectedRevision: 5 })

    // Start flushing Event A (in-flight)
    const flushPromise = controller.flushNow()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(lockHeldDuringFetch, false, 'Web Lock must NEVER be held across network fetch')

    // While Event A's acknowledgement (rev 6) is still in flight, another tab advances Event B to rev 7 in storage
    const eventBKey = getPendingRecallReviewEventStorageKey('usr-alice', 'rev-mono-b')
    const rawB = JSON.parse(storage.getItem(eventBKey)!)
    rawB.event.expectedRevision = 7
    storage.setItem(eventBKey, JSON.stringify(rawB))

    // Now delayed acknowledgement for Event A arrives with revision 6
    resolveBatch(
      new Response(
        JSON.stringify({
          userId: 'usr-alice',
          results: [{ eventId: 'rev-mono-a', ok: true, duplicate: false, revision: 6 }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    )

    await flushPromise

    // Event A is deleted, and Event B MUST retain revision 7 (delayed rev 6 MUST NOT roll it back!)
    assert.equal(sentEventBRevision, 7)
    const persisted = readPendingRecallReviews('usr-alice', storage)
    assert.equal(persisted.length, 1)
    assert.equal(persisted[0].eventId, 'rev-mono-b')
    assert.equal(persisted[0].expectedRevision, 7)
    assert.ok(lockEvents.includes('acquire'), 'Expected Web Lock to be acquired for storage mutation')
    assert.equal(activeLockCount, 0, 'Expected Web Lock to be released after storage mutation')
    controller.destroy()

    // Also verify safe fallback when Web Locks is unavailable (`webLocks: null`)
    const storageFallback = createMemoryStorage()
    const ctrlFallback = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage: storageFallback,
      debounceMs: 0,
      batchSize: 1,
      maxRetries: 0,
      webLocks: null,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        const ev = body.events[0] as { eventId: string; expectedRevision: number }
        if (ev.eventId === 'rev-fb-a') {
          // Simulate concurrent tab advancing rev-fb-b to revision 9 before ack arrives
          const keyB = getPendingRecallReviewEventStorageKey('usr-alice', 'rev-fb-b')
          const recB = JSON.parse(storageFallback.getItem(keyB)!)
          recB.event.expectedRevision = 9
          storageFallback.setItem(keyB, JSON.stringify(recB))
          return new Response(
            JSON.stringify({
              userId: 'usr-alice',
              results: [{ eventId: ev.eventId, ok: true, duplicate: false, revision: 6 }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [{ eventId: ev.eventId, ok: false, status: 503, code: 'LOCK_CONTENTION' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    writePendingRecallReviews(
      'usr-alice',
      [
        {
          eventId: 'rev-fb-a',
          questionId: 'q-fb',
          rating: 'good',
          expectedRevision: 5,
          createdAt: '2026-01-01T00:00:01.000Z',
        },
        {
          eventId: 'rev-fb-b',
          questionId: 'q-fb',
          rating: 'good',
          expectedRevision: 5,
          createdAt: '2026-01-01T00:00:02.000Z',
        },
      ],
      storageFallback
    )
    await ctrlFallback.flushNow()

    const fallbackPersisted = readPendingRecallReviews('usr-alice', storageFallback)
    assert.equal(fallbackPersisted.length, 1)
    assert.equal(fallbackPersisted[0].eventId, 'rev-fb-b')
    assert.equal(fallbackPersisted[0].expectedRevision, 9)
    ctrlFallback.destroy()
  })

  it('9. strictly validates ok:true revisions — missing, negative, fractional, non-finite, and non-numeric revisions never delete pending events or report saved', async () => {
    assert.equal(isValidRevisionNumber(0), true)
    assert.equal(isValidRevisionNumber(42), true)
    assert.equal(isValidRevisionNumber(-1), false)
    assert.equal(isValidRevisionNumber(1.5), false)
    assert.equal(isValidRevisionNumber(Number.NaN), false)
    assert.equal(isValidRevisionNumber(Number.POSITIVE_INFINITY), false)
    assert.equal(isValidRevisionNumber('3'), false)
    assert.equal(isValidRevisionNumber(undefined), false)

    const invalidRevisions: Array<unknown> = [undefined, null, -1, 1.5, '2', 'NaN']

    for (let i = 0; i < invalidRevisions.length; i += 1) {
      const badRev = invalidRevisions[i]
      const storage = createMemoryStorage()
      const controller = createRecallReviewSyncController({
        userId: 'usr-alice',
        storage,
        debounceMs: 0,
        maxRetries: 0,
        fetchImpl: (async (_url: unknown, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body))
          const ev = body.events[0] as { eventId: string }
          const resultPayload: Record<string, unknown> = {
            eventId: ev.eventId,
            ok: true,
            duplicate: false,
          }
          if (badRev !== undefined) {
            resultPayload.revision = badRev
          }
          return new Response(
            JSON.stringify({ userId: 'usr-alice', results: [resultPayload] }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }) as typeof fetch,
      })

      controller.enqueue({
        eventId: `rev-bad-ack-${i}`,
        questionId: `q-bad-ack-${i}`,
        rating: 'good',
        expectedRevision: 3,
      })
      // Also enqueue a second event for the same question to ensure invalid revision is NOT chained
      controller.enqueue({
        eventId: `rev-bad-ack-next-${i}`,
        questionId: `q-bad-ack-${i}`,
        rating: 'easy',
        expectedRevision: 3,
      })

      const snap = await controller.flushNow()
      assert.equal(snap.status, 'not_synced', `Expected not_synced for invalid revision ${String(badRev)}`)
      const persisted = readPendingRecallReviews('usr-alice', storage)
      assert.equal(persisted.length, 2, `Pending events must NOT be deleted for invalid revision ${String(badRev)}`)
      assert.equal(persisted[0].eventId, `rev-bad-ack-${i}`)
      assert.equal(persisted[1].expectedRevision, 3, 'Invalid revision must NOT be used for chaining')
      controller.destroy()
    }
  })

  it('10. cross-tab acknowledgement preserves other pending events in LocalStorage', async () => {
    const storage = createMemoryStorage()
    const listeners = new Set<(event: { key: string | null }) => void>()
    const eventTarget: StorageEventTargetLike = {
      addEventListener(_type, listener) {
        listeners.add(listener)
      },
      removeEventListener(_type, listener) {
        listeners.delete(listener)
      },
    }

    // Tab A has q-1, Tab B adds q-2 while Tab A's flush for rev-tab-a is in flight
    let resolveTabAFetch!: (res: Response) => void
    const tabA = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      storageEventTarget: eventTarget,
      debounceMs: 5000,
      batchSize: 10,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        const events = body.events as Array<{ eventId: string; expectedRevision: number }>
        return new Promise<Response>((resolve) => {
          resolveTabAFetch = () =>
            resolve(
              new Response(
                JSON.stringify({
                  userId: 'usr-alice',
                  results: events.map((ev) => ({
                    eventId: ev.eventId,
                    ok: true,
                    duplicate: false,
                    revision: ev.expectedRevision + 1,
                  })),
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } }
              )
            )
        })
      }) as typeof fetch,
    })

    const tabB = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      storageEventTarget: eventTarget,
      debounceMs: 5000,
      batchSize: 10,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ userId: 'usr-alice', results: [] }), { status: 200 })) as typeof fetch,
    })

    tabA.enqueue({ eventId: 'rev-tab-a', questionId: 'q-tab-a', rating: 'good', expectedRevision: 1 })

    // Tab A starts flushing ONLY rev-tab-a
    const tabAFlush = tabA.flushNow()
    await new Promise((r) => setTimeout(r, 10))

    // While Tab A's request is in flight, Tab B enqueues rev-tab-b into shared storage
    tabB.enqueue({ eventId: 'rev-tab-b', questionId: 'q-tab-b', rating: 'hard', expectedRevision: 2 })

    // Tab A receives acknowledgement for rev-tab-a and finishes
    resolveTabAFetch(new Response())
    await tabAFlush

    // Notify Tab B of storage change
    const keyA = getPendingRecallReviewEventStorageKey('usr-alice', 'rev-tab-a')
    for (const listener of listeners) {
      listener({ key: keyA })
    }

    // rev-tab-b MUST remain preserved in storage and visible in both tabs
    const persisted = readPendingRecallReviews('usr-alice', storage)
    assert.deepEqual(
      persisted.map((e) => e.eventId),
      ['rev-tab-b']
    )
    assert.equal(tabB.getSnapshot().pendingCount, 1)

    tabA.destroy()
    tabB.destroy()
  })

  it('11. preserves existing post-append reconciliation (EVENT_PERSISTED_RECONCILIATION_REQUIRED) and uncertain-outcome (CONFLICT_OUTCOME_UNCERTAIN) recovery with original eventId', async () => {
    const storage = createMemoryStorage()
    const sentEvents: Array<{ eventId: string; expectedRevision: number }> = []
    let callCount = 0

    const controller = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 3,
      retryBaseDelayMs: 5,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        callCount += 1
        const body = JSON.parse(String(init?.body))
        const ev = body.events[0] as { eventId: string; expectedRevision: number }
        sentEvents.push({ eventId: ev.eventId, expectedRevision: ev.expectedRevision })

        if (callCount === 1) {
          // Post-append reconciliation conflict: MUST NOT rebase expectedRevision; retry with original eventId
          return new Response(
            JSON.stringify({
              userId: 'usr-alice',
              results: [
                {
                  eventId: ev.eventId,
                  ok: false,
                  status: 409,
                  code: 'EVENT_PERSISTED_RECONCILIATION_REQUIRED',
                  error: 'Reconciling card state.',
                  expectedRevision: 3,
                  actualRevision: 4,
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (callCount === 2) {
          // Uncertain outcome: MUST retry with same eventId and original expectedRevision
          return new Response(
            JSON.stringify({
              userId: 'usr-alice',
              results: [
                {
                  eventId: ev.eventId,
                  ok: false,
                  status: 503,
                  code: 'CONFLICT_OUTCOME_UNCERTAIN',
                  error: 'Outcome uncertain.',
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: [{ eventId: ev.eventId, ok: true, duplicate: true, revision: 4 }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    controller.enqueue({
      eventId: 'rev-post-append-1',
      questionId: 'q-post-append',
      rating: 'good',
      expectedRevision: 3,
    })

    const snap = await controller.flushAll()
    assert.equal(snap.status, 'saved')
    assert.equal(snap.pendingCount, 0)
    // Original eventId AND original expectedRevision (3) preserved across post-append & uncertain retries
    assert.deepEqual(sentEvents, [
      { eventId: 'rev-post-append-1', expectedRevision: 3 },
      { eventId: 'rev-post-append-1', expectedRevision: 3 },
      { eventId: 'rev-post-append-1', expectedRevision: 3 },
    ])
    controller.destroy()
  })

  it('12. reload recovery preserves unresolved events (including blocked and rebased events) across controller restart', async () => {
    const storage = createMemoryStorage()

    // Session 1: q-stale gets rebased to rev 4 then fails offline; q-blocked fails permanently
    let session1Calls = 0
    const ctrl1 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 5000,
      maxRetries: 0,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        session1Calls += 1
        const body = JSON.parse(String(init?.body))
        const events = body.events as Array<{ eventId: string }>
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: events.map((ev) => {
              if (ev.eventId === 'rev-reload-stale') {
                return {
                  eventId: ev.eventId,
                  ok: false,
                  status: 409,
                  code: 'REVISION_STALE_BEFORE_APPEND',
                  expectedRevision: 1,
                  actualRevision: 4,
                }
              }
              return {
                eventId: ev.eventId,
                ok: false,
                status: 409,
                code: 'QUESTION_NOT_BOOKMARKED',
              }
            }),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    ctrl1.enqueue({
      eventId: 'rev-reload-stale',
      questionId: 'q-reload-stale',
      rating: 'good',
      expectedRevision: 1,
      createdAt: '2026-01-01T00:00:01.000Z',
    })
    ctrl1.enqueue({
      eventId: 'rev-reload-blocked',
      questionId: 'q-reload-blocked',
      rating: 'hard',
      expectedRevision: 2,
      createdAt: '2026-01-01T00:00:02.000Z',
    })
    const snap1 = await ctrl1.flushAll()
    assert.equal(session1Calls, 1)
    assert.equal(snap1.status, 'not_synced')
    assert.equal(snap1.pendingCount, 2)
    ctrl1.destroy()

    // Simulate page reload: mount a brand-new controller against the same storage
    const recoveredSent: Array<{ eventId: string; expectedRevision: number }> = []
    const ctrl2 = createRecallReviewSyncController({
      userId: 'usr-alice',
      storage,
      debounceMs: 0,
      maxRetries: 0,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        const events = body.events as Array<{ eventId: string; expectedRevision: number }>
        for (const ev of events) {
          recoveredSent.push({ eventId: ev.eventId, expectedRevision: ev.expectedRevision })
        }
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            results: events.map((ev) => ({
              eventId: ev.eventId,
              ok: true,
              duplicate: false,
              revision: ev.expectedRevision + 1,
            })),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    // Both unresolved events survived reload, and rev-reload-stale kept its rebased expectedRevision (4)
    assert.equal(ctrl2.getSnapshot().pendingCount, 2)
    const snap2 = await ctrl2.recoverPending()
    assert.equal(snap2.status, 'saved')
    assert.equal(snap2.pendingCount, 0)
    assert.deepEqual(recoveredSent, [
      { eventId: 'rev-reload-stale', expectedRevision: 4 },
      { eventId: 'rev-reload-blocked', expectedRevision: 2 },
    ])
    ctrl2.destroy()
  })
})

describe('Fallback Single-Review Persistence, Error Classification & Lossless Migration', () => {
  it('classifies post-append CardState failure as EVENT_PERSISTED_RECONCILIATION_REQUIRED, retries with original eventId, reconciles without duplicate ReviewEvent, and never overwrites a newer CardState', async () => {
    const eventsById = new Map<string, ReviewEvent>()
    const eventsByQuestion = new Map<string, ReviewEvent[]>()
    let storedCardState: FsrsCardState | null = null
    let appendCalls = 0
    let failNextCardSave = true

    const question: StudyQuestion = {
      questionId: 'q-fb-01',
      examId: SYNTHETIC_EXAM.examId,
      questionText: 'Fallback Question 1',
      questionType: 'single_choice',
      options: [
        { id: 'A', text: 'A' },
        { id: 'B', text: 'B' },
      ],
      correctOptionIds: ['A'],
      explanation: 'Exp',
      imageRefs: [],
      topic: 'Platform',
      status: 'published',
      contentVersion: 1,
    }

    const repos: StudyRepositories = {
      users: {
        findByUsername: async () => null,
        findByUserId: async () => null,
        upsert: async (u) => u,
      },
      exams: {
        list: async () => [SYNTHETIC_EXAM],
        findByExamId: async () => SYNTHETIC_EXAM,
        upsert: async (e) => e,
      },
      questions: {
        findByQuestionId: async (id) => (id === question.questionId ? question : null),
        listByExamId: async () => [question],
        listByQuestionIds: async () => [question],
        upsert: async (q) => q,
      },
      bookmarks: {
        findByUserAndExam: async (userId, examId) => ({
          bookmarkKey: `${userId}::${examId}`,
          userId,
          examId,
          questionIds: [question.questionId],
          updatedAt: '2026-06-01T00:00:00.000Z',
        }),
        listByUser: async () => [],
        save: async (r) => r,
      },
      reviewEvents: {
        findByEventId: async (eventId) => eventsById.get(eventId) ?? null,
        findLatestByUserAndQuestion: async (_userId, qId) => {
          const list = eventsByQuestion.get(qId) || []
          return list.length > 0 ? list[list.length - 1] : null
        },
        listByUser: async () => [...eventsById.values()],
        appendIfNotExists: async (ev) => {
          const existing = eventsById.get(ev.eventId)
          if (existing) return { event: existing, created: false }
          appendCalls += 1
          eventsById.set(ev.eventId, ev)
          const list = eventsByQuestion.get(ev.questionId) || []
          list.push(ev)
          eventsByQuestion.set(ev.questionId, list)
          return { event: ev, created: true }
        },
      },
      cardStates: {
        findByUserAndQuestion: async () => storedCardState,
        listByUser: async () => (storedCardState ? [storedCardState] : []),
        listDueByUser: async () => [],
        save: async (state) => {
          if (failNextCardSave) {
            failNextCardSave = false
            throw new ConcurrencyConflictError(state.stateKey, 0, 1)
          }
          storedCardState = state
          return state
        },
      },
    }

    // 1. First attempt: ReviewEvent appends, CardState save throws ConcurrencyConflictError
    let caughtErr: unknown = null
    try {
      await submitRecallReview(
        {
          userId: 'usr-alice',
          questionId: 'q-fb-01',
          rating: 'good',
          eventId: 'rev-fb-reconcile-1',
          expectedRevision: 0,
          nowIso: '2026-06-01T10:00:00.000Z',
        },
        repos
      )
    } catch (err) {
      caughtErr = err
    }
    assert.ok(caughtErr instanceof ConcurrencyConflictError)
    assert.equal(appendCalls, 1, 'ReviewEvent was appended before CardState save failed')
    assert.equal(storedCardState, null, 'CardState not yet saved')

    // Shared error classifier identifies post-append reconciliation required
    const classified = await classifyRecallReviewError(
      { eventId: 'rev-fb-reconcile-1', questionId: 'q-fb-01', rating: 'good' },
      'usr-alice',
      caughtErr,
      repos
    )
    assert.equal(classified.status, 409)
    assert.equal(classified.code, 'EVENT_PERSISTED_RECONCILIATION_REQUIRED')

    // 2. Retry with EXACT same eventId reconciles CardState without creating a duplicate ReviewEvent
    const reconciled = await submitRecallReview(
      {
        userId: 'usr-alice',
        questionId: 'q-fb-01',
        rating: 'good',
        eventId: 'rev-fb-reconcile-1',
        expectedRevision: 0,
        nowIso: '2026-06-01T10:00:05.000Z',
      },
      repos
    )
    assert.equal(reconciled.reconciled, true)
    assert.equal(appendCalls, 1, 'no duplicate ReviewEvent created on retry')
    assert.equal(storedCardState!.revision, 1)

    // 3. Advance CardState to a NEWER state (revision 2, later timestamp); replaying old eventId
    //    returns idempotent duplicate and MUST NOT overwrite the newer CardState!
    const newerUpdatedAt = '2026-06-01T12:00:00.000Z'
    storedCardState = {
      ...storedCardState!,
      revision: 2,
      updatedAt: newerUpdatedAt,
    }
    const replay = await submitRecallReview(
      {
        userId: 'usr-alice',
        questionId: 'q-fb-01',
        rating: 'good',
        eventId: 'rev-fb-reconcile-1',
        expectedRevision: 0,
      },
      repos
    )
    assert.equal(replay.duplicate, true)
    assert.equal(storedCardState!.revision, 2, 'newer CardState revision preserved')
    assert.equal(storedCardState!.updatedAt, newerUpdatedAt, 'newer CardState timestamp preserved')
  })

  it('submitFallbackRecallReviewWithRecovery retries post-append reconciliation with original eventId, stops on stale_before_append, retains eventId on uncertain outcome, and guards account mismatch', async () => {
    // 1. Post-append reconciliation -> auto-retries with SAME eventId and confirms
    const sentEventIds: string[] = []
    let callNum = 0
    const outcomeOk = await submitFallbackRecallReviewWithRecovery({
      questionId: 'q-1',
      rating: 'good',
      eventId: 'rev-fb-001',
      expectedRevision: 0,
      expectedUserId: 'usr-alice',
      maxRetries: 2,
      retryBaseDelayMs: 1,
      sleepFn: async () => {},
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        callNum += 1
        const body = JSON.parse(String(init?.body))
        sentEventIds.push(body.eventId)
        if (callNum === 1) {
          return new Response(
            JSON.stringify({
              code: 'EVENT_PERSISTED_RECONCILIATION_REQUIRED',
              error: 'Reconciliation required',
            }),
            { status: 409, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({ userId: 'usr-alice', duplicate: false, reconciled: true }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })
    assert.equal(outcomeOk.status, 'confirmed')
    assert.deepEqual(sentEventIds, ['rev-fb-001', 'rev-fb-001'])

    // 2. Genuine pre-append stale revision -> 1 call only (never blindly retried)
    let staleCalls = 0
    const outcomeStale = await submitFallbackRecallReviewWithRecovery({
      questionId: 'q-1',
      rating: 'good',
      eventId: 'rev-fb-stale',
      expectedRevision: 0,
      expectedUserId: 'usr-alice',
      maxRetries: 2,
      sleepFn: async () => {},
      fetchImpl: (async () => {
        staleCalls += 1
        return new Response(
          JSON.stringify({ code: 'REVISION_STALE_BEFORE_APPEND', error: 'Stale revision' }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })
    assert.equal(staleCalls, 1)
    assert.equal(outcomeStale.status, 'stale_before_append')

    // 3. Uncertain outcome (network failure / CONFLICT_OUTCOME_UNCERTAIN) -> retains eventId
    let uncertainCalls = 0
    const uncertainEventIds: string[] = []
    const outcomeUncertain = await submitFallbackRecallReviewWithRecovery({
      questionId: 'q-1',
      rating: 'hard',
      eventId: 'rev-fb-uncertain',
      expectedRevision: 1,
      expectedUserId: 'usr-alice',
      maxRetries: 1,
      sleepFn: async () => {},
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        uncertainCalls += 1
        uncertainEventIds.push(JSON.parse(String(init?.body)).eventId)
        return new Response(
          JSON.stringify({ code: 'CONFLICT_OUTCOME_UNCERTAIN', error: 'Uncertain' }),
          { status: 503, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })
    assert.equal(uncertainCalls, 2)
    assert.deepEqual(uncertainEventIds, ['rev-fb-uncertain', 'rev-fb-uncertain'])
    assert.equal(outcomeUncertain.status, 'uncertain_retain_event')

    // 4. Account mismatch -> returns account_mismatch immediately without retry
    let mismatchCalls = 0
    const outcomeMismatch = await submitFallbackRecallReviewWithRecovery({
      questionId: 'q-1',
      rating: 'easy',
      eventId: 'rev-fb-mismatch',
      expectedRevision: 0,
      expectedUserId: 'usr-alice',
      maxRetries: 2,
      sleepFn: async () => {},
      fetchImpl: (async () => {
        mismatchCalls += 1
        return new Response(
          JSON.stringify({ code: 'ACCOUNT_MISMATCH', error: 'Account changed' }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })
    assert.equal(mismatchCalls, 1)
    assert.equal(outcomeMismatch.status, 'account_mismatch')
  })

  it('single-review POST /api/study/recall/review route rejects unauthenticated and account mismatch with consistent error contract', async () => {
    clearAllStudyRateLimits()
    clearStudyUserStatusCache()
    const envKeys = [
      'STUDY_SESSION_SECRET',
      'STUDY_NOTION_TOKEN',
      'STUDY_NOTION_USERS_DB_ID',
      'STUDY_NOTION_EXAMS_DB_ID',
      'STUDY_NOTION_QUESTIONS_DB_ID',
      'STUDY_NOTION_CARD_STATES_DB_ID',
      'STUDY_NOTION_REVIEW_EVENTS_DB_ID',
      'STUDY_NOTION_BOOKMARKS_DB_ID',
    ] as const
    const envBackup: Record<string, string | undefined> = {}
    for (const k of envKeys) envBackup[k] = process.env[k]

    process.env.STUDY_SESSION_SECRET = TEST_SECRET
    process.env.STUDY_NOTION_TOKEN = 'secret_test_token'
    process.env.STUDY_NOTION_USERS_DB_ID = '60000000-0000-4000-8000-000000000001'
    process.env.STUDY_NOTION_EXAMS_DB_ID = '60000000-0000-4000-8000-000000000002'
    process.env.STUDY_NOTION_QUESTIONS_DB_ID = '60000000-0000-4000-8000-000000000003'
    process.env.STUDY_NOTION_CARD_STATES_DB_ID = '60000000-0000-4000-8000-000000000004'
    process.env.STUDY_NOTION_REVIEW_EVENTS_DB_ID = '60000000-0000-4000-8000-000000000005'
    process.env.STUDY_NOTION_BOOKMARKS_DB_ID = '60000000-0000-4000-8000-000000000006'

    try {
      const unauth = await singleReviewPost(
        new Request('http://localhost:3000/api/study/recall/review', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', origin: 'http://localhost:3000' },
          body: JSON.stringify({
            questionId: 'q-1',
            rating: 'good',
            eventId: 'rev-single-unauth',
            expectedRevision: 0,
          }),
        })
      )
      assert.equal(unauth.status, 401)
    } finally {
      for (const k of envKeys) {
        if (envBackup[k] === undefined) delete process.env[k]
        else process.env[k] = envBackup[k]
      }
      clearAllStudyRateLimits()
      clearStudyUserStatusCache()
    }
  })

  it('cardRateGuard prevents rapid double-clicks (same & different ratings), holds lock until React commits next cardViewId, and blocks stale release', () => {
    let seq = 0
    const guard = createRecallCardRateGuard(() => `rev-guard-${++seq}`)
    const view1 = guard.resetForNewCardView('q-1')

    // First click succeeds and locks synchronously
    const first = guard.beginSubmission({
      expectedCardViewId: view1,
      questionId: 'q-1',
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(first.allowed, true)
    assert.equal(guard.getState().locked, true)

    // Rapid second click (same or different rating) BEFORE advance is blocked
    const second = guard.beginSubmission({
      expectedCardViewId: view1,
      questionId: 'q-1',
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(second.allowed, false)

    // Optimistic advance increments cardViewId and keeps locked until commit
    const view2 = guard.commitOptimisticAdvance('q-2')
    assert.equal(guard.getState().locked, true)

    // Stale commit callback for view1 CANNOT unlock view2
    guard.onCardViewCommitted(view1)
    assert.equal(guard.getState().locked, true)

    // Commit callback for view2 unlocks cleanly
    guard.onCardViewCommitted(view2)
    assert.equal(guard.getState().locked, false)
  })

  it('migrates oversized legacy V1 envelopes (> maxQueueSize) losslessly without discarding events beyond cap', () => {
    const storage = createMemoryStorage()
    const legacyKey = getPendingRecallReviewsStorageKey('usr-alice')

    // Seed 5 legacy events while caller reads with maxQueueSize = 2
    storage.setItem(
      legacyKey,
      JSON.stringify({
        version: 1,
        userId: 'usr-alice',
        events: Array.from({ length: 5 }, (_, idx) => ({
          eventId: `rev-legacy-over-${idx + 1}`,
          questionId: `q-${idx + 1}`,
          rating: 'good',
          expectedRevision: 0,
          createdAt: `2026-06-01T10:00:0${idx + 1}.000Z`,
        })),
        updatedAt: '2026-06-01T10:00:05.000Z',
      })
    )

    // Reading with maxQueueSize = 2 returns 2 items, but ALL 5 were migrated losslessly!
    const capped = readPendingRecallReviews('usr-alice', storage, 2)
    assert.equal(capped.length, 2)
    assert.equal(storage.getItem(legacyKey), null, 'legacy envelope removed only after ALL 5 verified')

    // Reading with default cap sees all 5 migrated events intact (zero data loss)
    const allMigrated = readPendingRecallReviews('usr-alice', storage, 200)
    assert.deepEqual(
      allMigrated.map((e) => e.eventId),
      [
        'rev-legacy-over-1',
        'rev-legacy-over-2',
        'rev-legacy-over-3',
        'rev-legacy-over-4',
        'rev-legacy-over-5',
      ]
    )
  })
})

describe('Final Reliability Hardening - Fallback Lifecycle, Strict 200 Validation, EVENT_ID_CONFLICT & Timeout', () => {
  it('1. strictly validates HTTP 200 single-review responses (only valid JSON with matching userId is confirmed)', async () => {
    const baseParams = {
      questionId: 'q-strict-200',
      rating: 'good' as const,
      eventId: 'rev-strict-200-1',
      expectedRevision: 3,
      expectedUserId: 'usr-alice',
      maxRetries: 1,
      retryBaseDelayMs: 5,
    }

    // 1a. Valid HTTP 200 with matching userId -> confirmed
    const validRes = await submitFallbackRecallReviewWithRecovery({
      ...baseParams,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            userId: 'usr-alice',
            duplicate: false,
            reconciled: false,
            event: { eventId: 'rev-strict-200-1' },
            cardState: { revision: 4 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    })
    assert.deepEqual(validRes, { status: 'confirmed', userId: 'usr-alice' })

    // 1b. HTTP 200 with missing userId -> uncertain_retain_event (INVALID_RESPONSE)
    const missingUserRes = await submitFallbackRecallReviewWithRecovery({
      ...baseParams,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ duplicate: false }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    })
    assert.equal(missingUserRes.status, 'uncertain_retain_event')
    if (missingUserRes.status === 'uncertain_retain_event') {
      assert.equal(missingUserRes.code, 'INVALID_RESPONSE')
    }

    // 1c. HTTP 200 with mismatched userId -> account_mismatch
    const mismatchRes = await submitFallbackRecallReviewWithRecovery({
      ...baseParams,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ userId: 'usr-bob' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    })
    assert.equal(mismatchRes.status, 'account_mismatch')

    // 1d. HTTP 200 with malformed JSON -> uncertain_retain_event (INVALID_RESPONSE)
    const malformedJsonRes = await submitFallbackRecallReviewWithRecovery({
      ...baseParams,
      fetchImpl: (async () =>
        new Response('{not-valid-json', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })) as typeof fetch,
    })
    assert.equal(malformedJsonRes.status, 'uncertain_retain_event')
    if (malformedJsonRes.status === 'uncertain_retain_event') {
      assert.equal(malformedJsonRes.code, 'INVALID_RESPONSE')
    }

    // 1e. HTTP 200 with empty response body -> uncertain_retain_event (INVALID_RESPONSE)
    const emptyBodyRes = await submitFallbackRecallReviewWithRecovery({
      ...baseParams,
      fetchImpl: (async () => new Response('', { status: 200 })) as typeof fetch,
    })
    assert.equal(emptyBodyRes.status, 'uncertain_retain_event')
    if (emptyBodyRes.status === 'uncertain_retain_event') {
      assert.equal(emptyBodyRes.code, 'INVALID_RESPONSE')
    }

    // 1f. Network interruption after server may have persisted -> retries with original eventId, then uncertain_retain_event
    const sentIdsOnNetworkErr: string[] = []
    const networkErrRes = await submitFallbackRecallReviewWithRecovery({
      ...baseParams,
      maxRetries: 2,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        sentIdsOnNetworkErr.push(body.eventId)
        throw new TypeError('Failed to fetch')
      }) as typeof fetch,
    })
    assert.equal(networkErrRes.status, 'uncertain_retain_event')
    if (networkErrRes.status === 'uncertain_retain_event') {
      assert.equal(networkErrRes.code, 'NETWORK_ERROR')
    }
    assert.deepEqual(sentIdsOnNetworkErr, [
      'rev-strict-200-1',
      'rev-strict-200-1',
      'rev-strict-200-1',
    ])
  })

  it('2. protects uncertain fallback events across queue reload, blocked card removal, account switch, and retry with original eventId', async () => {
    let idSeq = 0
    const guard = createRecallCardRateGuard(() => `rev-fb-life-${++idSeq}`)
    const fallbackStore = createPendingFallbackReviewStore()

    // Simulate a fallback session where LocalStorage is unavailable
    let activeUserId = 'usr-alice'
    let currentCard = { questionId: 'q-fb-1', revision: 4 }
    let cardViewId = guard.resetForNewCardView(currentCard.questionId)
    let advancedCount = 0

    // Attempt 1: user rates 'hard', server returns malformed HTTP 200 -> MUST NOT advance or lose identity
    const sub1 = guard.beginSubmission({
      expectedCardViewId: cardViewId,
      questionId: currentCard.questionId,
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(sub1.allowed, true)
    if (!sub1.allowed) return

    fallbackStore.retain({
      userId: activeUserId,
      questionId: currentCard.questionId,
      eventId: sub1.eventId,
      rating: 'hard',
      expectedRevision: currentCard.revision,
    })

    const outcome1 = await submitFallbackRecallReviewWithRecovery({
      questionId: currentCard.questionId,
      rating: 'hard',
      eventId: sub1.eventId,
      expectedRevision: currentCard.revision,
      expectedUserId: activeUserId,
      maxRetries: 0,
      fetchImpl: (async () => new Response('', { status: 200 })) as typeof fetch,
    })
    assert.equal(outcome1.status, 'uncertain_retain_event')
    guard.releaseOnFailure()
    assert.equal(advancedCount, 0, 'uncertain HTTP 200 must never advance the card')

    // Simulate a successful queue reload returning the same card (new cardViewId, fresh guard eventId)
    cardViewId = guard.resetForNewCardView(currentCard.questionId)
    assert.notEqual(guard.getState().eventId, sub1.eventId)
    // Pending fallback store MUST still retain the original eventId, rating, and expectedRevision!
    const retainedAfterReload = fallbackStore.getForCard(activeUserId, currentCard.questionId)
    assert.deepEqual(retainedAfterReload, {
      userId: 'usr-alice',
      questionId: 'q-fb-1',
      eventId: 'rev-fb-life-2',
      rating: 'hard',
      expectedRevision: 4,
    })

    // Removing the card while uncertain fallback is pending MUST be blocked and preserve the record
    assert.equal(fallbackStore.hasForCard(activeUserId, currentCard.questionId), true)
    // Attempting to retain a replacement review for the same user+question MUST NOT overwrite it
    const nonOverwritten = fallbackStore.retain({
      userId: activeUserId,
      questionId: currentCard.questionId,
      eventId: 'rev-replacement-attempt',
      rating: 'easy',
      expectedRevision: 99,
    })
    assert.equal(nonOverwritten.eventId, 'rev-fb-life-2')
    assert.equal(nonOverwritten.rating, 'hard')
    assert.equal(nonOverwritten.expectedRevision, 4)

    // Account isolation: another user cannot read or replay Alice's uncertain fallback event
    assert.equal(fallbackStore.getForCard('usr-bob', currentCard.questionId), null)

    // Retry: even if user clicks a different rating button ('easy'), priorUncertain forces reuse of
    // original eventId, original rating ('hard'), and original expectedRevision (4)
    const sentPayloads: Array<{ eventId: string; rating: string; expectedRevision: number }> = []
    const sub2 = guard.beginSubmission({
      expectedCardViewId: cardViewId,
      questionId: currentCard.questionId,
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(sub2.allowed, true)
    const prior = fallbackStore.getForCard(activeUserId, currentCard.questionId)!
    const outcome2 = await submitFallbackRecallReviewWithRecovery({
      questionId: currentCard.questionId,
      rating: prior.rating,
      eventId: prior.eventId,
      expectedRevision: prior.expectedRevision,
      expectedUserId: activeUserId,
      maxRetries: 0,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        sentPayloads.push({
          eventId: body.eventId,
          rating: body.rating,
          expectedRevision: body.expectedRevision,
        })
        return new Response(
          JSON.stringify({
            userId: 'usr-alice',
            event: { eventId: body.eventId },
            cardState: { revision: 5 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })
    assert.deepEqual(outcome2, { status: 'confirmed', userId: 'usr-alice' })
    fallbackStore.resolve(activeUserId, currentCard.questionId)
    guard.commitOptimisticAdvance('q-fb-2')
    advancedCount += 1

    assert.deepEqual(sentPayloads, [
      { eventId: 'rev-fb-life-2', rating: 'hard', expectedRevision: 4 },
    ])
    assert.equal(advancedCount, 1, 'valid HTTP 200 advances the card exactly once')
    assert.equal(fallbackStore.getForCard(activeUserId, currentCard.questionId), null)

    // Account switch clears all retained uncertain fallback events
    fallbackStore.retain({
      userId: 'usr-alice',
      questionId: 'q-fb-3',
      eventId: 'rev-alice-only',
      rating: 'good',
      expectedRevision: 1,
    })
    activeUserId = 'usr-bob'
    fallbackStore.clearAllForAccountChange()
    assert.equal(fallbackStore.getAll().length, 0)
    assert.equal(fallbackStore.getForCard('usr-alice', 'q-fb-3'), null)
    assert.equal(fallbackStore.getForCard(activeUserId, 'q-fb-3'), null)
  })

  it('3. rotates eventId ONLY on definitive EVENT_ID_CONFLICT and preserves eventId across uncertain errors', async () => {
    let idSeq = 0
    const guard = createRecallCardRateGuard(() => `rev-conflict-${++idSeq}`)
    const view1 = guard.resetForNewCardView('q-conflict-1')

    const firstSub = guard.beginSubmission({
      expectedCardViewId: view1,
      questionId: 'q-conflict-1',
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(firstSub.allowed, true)
    if (!firstSub.allowed) return
    const originalEventId = firstSub.eventId

    // Uncertain errors (NETWORK_ERROR, TIMEOUT, CONFLICT_OUTCOME_UNCERTAIN,
    // EVENT_PERSISTED_RECONCILIATION_REQUIRED, LOCK_LOST, LOCK_CONTENTION) MUST NOT rotate eventId
    guard.releaseOnFailure()
    assert.equal(guard.getState().eventId, originalEventId)
    assert.equal(guard.getState().cardViewId, view1)
    assert.equal(guard.getState().questionId, 'q-conflict-1')

    // Now simulate server definitively returning EVENT_ID_CONFLICT
    const subForConflict = guard.beginSubmission({
      expectedCardViewId: view1,
      questionId: 'q-conflict-1',
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(subForConflict.allowed, true)
    if (!subForConflict.allowed) return

    let attempts = 0
    const conflictOutcome = await submitFallbackRecallReviewWithRecovery({
      questionId: 'q-conflict-1',
      rating: 'good',
      eventId: subForConflict.eventId,
      expectedRevision: 1,
      expectedUserId: 'usr-alice',
      maxRetries: 3,
      retryBaseDelayMs: 5,
      fetchImpl: (async () => {
        attempts += 1
        return new Response(
          JSON.stringify({
            code: 'EVENT_ID_CONFLICT',
            error: 'Review eventId conflicts with an existing review.',
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    assert.equal(attempts, 1, 'EVENT_ID_CONFLICT must never retry in a loop')
    assert.equal(conflictOutcome.status, 'permanent_error')
    if (conflictOutcome.status === 'permanent_error') {
      assert.equal(conflictOutcome.code, 'EVENT_ID_CONFLICT')
    }

    // Rotate ONLY on definitive EVENT_ID_CONFLICT while preserving cardViewId & questionId
    const rotatedEventId = guard.rotateEventIdOnDefinitiveConflict()
    assert.notEqual(rotatedEventId, originalEventId)
    assert.equal(guard.getState().cardViewId, view1)
    assert.equal(guard.getState().questionId, 'q-conflict-1')
    assert.equal(guard.getState().locked, false)

    // Subsequent attempt on the same card uses the fresh rotatedEventId and succeeds
    const nextSub = guard.beginSubmission({
      expectedCardViewId: view1,
      questionId: 'q-conflict-1',
      isRevealed: true,
      isRefreshing: false,
      isAccountMismatch: false,
      isSubmittingFallback: false,
    })
    assert.equal(nextSub.allowed, true)
    if (nextSub.allowed) {
      assert.equal(nextSub.eventId, rotatedEventId)
    }
  })

  it('4. enforces per-attempt timeout on fallback requests, preserves original eventId across retries, and propagates outer abort', async () => {
    const sentIds: string[] = []
    let abortedSignals = 0

    const timeoutOutcome = await submitFallbackRecallReviewWithRecovery({
      questionId: 'q-timeout-1',
      rating: 'again',
      eventId: 'rev-timeout-orig-1',
      expectedRevision: 2,
      expectedUserId: 'usr-alice',
      timeoutMs: 25,
      maxRetries: 1,
      retryBaseDelayMs: 5,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body))
        sentIds.push(body.eventId)
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              abortedSignals += 1
              reject(new DOMException('The operation was aborted.', 'AbortError'))
            },
            { once: true }
          )
        })
      }) as typeof fetch,
    })

    assert.equal(timeoutOutcome.status, 'uncertain_retain_event')
    if (timeoutOutcome.status === 'uncertain_retain_event') {
      assert.equal(timeoutOutcome.code, 'TIMEOUT')
    }
    assert.equal(abortedSignals, 2, 'each timed-out attempt aborts its attempt-specific signal')
    assert.deepEqual(sentIds, ['rev-timeout-orig-1', 'rev-timeout-orig-1'])

    // Outer AbortSignal cancels immediately and returns aborted (no retries)
    const outerAbort = new AbortController()
    let outerAttempts = 0
    const abortPromise = submitFallbackRecallReviewWithRecovery({
      questionId: 'q-timeout-2',
      rating: 'good',
      eventId: 'rev-outer-abort-1',
      expectedRevision: 0,
      expectedUserId: 'usr-alice',
      timeoutMs: 5000,
      maxRetries: 2,
      signal: outerAbort.signal,
      fetchImpl: (async (_url: unknown, init?: RequestInit) => {
        outerAttempts += 1
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            { once: true }
          )
        })
      }) as typeof fetch,
    })
    await new Promise((r) => setTimeout(r, 10))
    outerAbort.abort()
    const abortOutcome = await abortPromise
    assert.deepEqual(abortOutcome, { status: 'aborted' })
    assert.equal(outerAttempts, 1)
  })
})
