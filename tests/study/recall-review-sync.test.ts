import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { StorageLike } from '../../lib/study/local-progress/storage'
import type { RecallQueueResponse } from '../../lib/study/services/recall-service'
import type { StudyQuestion } from '../../lib/study/types'
import {
  createRecallReviewSyncController,
  filterPendingReviewedRecallQueue,
  getPendingRecallReviewsStorageKey,
  readPendingRecallReviews,
  writePendingRecallReviews,
  type RecallReviewSyncSnapshot,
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

    // Now test permanent CONCURRENCY_CONFLICT: must NOT blindly retry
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
            results: [{ eventId: 'rev-conf-1', ok: false, status: 409, code: 'CONCURRENCY_CONFLICT' }],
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

    assert.equal(conflictCalls, 1, 'permanent 409 conflict must not be blindly retried')
    assert.equal(controller2.getSnapshot().status, 'not_synced')
    assert.equal(controller2.getSnapshot().errorCode, 'CONCURRENCY_CONFLICT')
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
})
