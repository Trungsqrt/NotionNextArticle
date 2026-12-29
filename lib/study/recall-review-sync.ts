/**
 * lib/study/recall-review-sync.ts - Durable batched Active Recall review sync controller
 * ──────────────────────────────────────────────────────────────────────────────────────
 * Decouples Active Recall FSRS rating submission from card navigation by persisting
 * immutable review events in a versioned, user-scoped LocalStorage outbox and
 * synchronizing them to `POST /api/study/recall/review/batch` in ordered batches.
 *
 * Key guarantees:
 * - Never overwrites an earlier review event or coalesces distinct rating events.
 * - Persists every event to LocalStorage BEFORE reporting enqueue success; returns
 *   `{ ok: false, reason: 'storage_unavailable' }` when durable storage fails so the
 *   caller can fall back to the synchronous `/api/study/recall/review` endpoint.
 * - Strictly validates server `userId` and per-event `eventId` acknowledgements before
 *   removing any entry from the outbox; preserves failed and newly-added events.
 * - Reuses the exact same `eventId` on retries, applies bounded exponential backoff
 *   honoring `Retry-After` on transient failures, and never blindly retries permanent
 *   validation/conflict/account-mismatch errors.
 * - Pauses synchronization immediately on account mismatch so one user's pending
 *   reviews are never submitted under another account.
 */

import type { StudyRating } from './types'
import type { RecallQueueResponse } from './services/recall-service'
import {
  STUDY_STORAGE_VERSION,
  getDefaultStorage,
  isValidIso,
  normalizeId,
  safeReadJson,
  safeRemove,
  safeWriteJson,
  type StorageLike,
} from './local-progress/storage'
import { parseRetryAfterHeaderMs } from './bookmark-sync'

export const DEFAULT_RECALL_REVIEW_DEBOUNCE_MS = 250
export const DEFAULT_RECALL_REVIEW_MAX_COALESCE_WAIT_MS = 1000
export const DEFAULT_RECALL_REVIEW_BATCH_SIZE = 10
export const MAX_RECALL_REVIEW_BATCH_SIZE = 10
export const MAX_PENDING_RECALL_REVIEWS = 200

const VALID_RATINGS = new Set<StudyRating>(['again', 'hard', 'good', 'easy'])
const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504])
const TRANSIENT_EVENT_ERROR_CODES = new Set([
  'LOCK_UNAVAILABLE',
  'LOCK_LOST',
  'BOOKMARK_STORAGE_UNAVAILABLE',
  'PERSISTENCE_FAILED',
  'PRIOR_EVENT_FAILED',
])
const PERMANENT_EVENT_ERROR_CODES = new Set([
  'ACCOUNT_MISMATCH',
  'EVENT_ID_CONFLICT',
  'CONCURRENCY_CONFLICT',
  'QUESTION_NOT_AVAILABLE',
  'EXAM_NOT_AVAILABLE',
  'QUESTION_NOT_BOOKMARKED',
  'BOOKMARKS_NOT_CONFIGURED',
  'INVALID_PAYLOAD',
])

export type RecallReviewSyncStatus = 'idle' | 'saving' | 'saved' | 'not_synced'

export interface PendingRecallReviewEvent {
  readonly eventId: string
  readonly questionId: string
  readonly rating: StudyRating
  readonly expectedRevision: number
  readonly createdAt: string
}

export interface StoredPendingRecallReviewsV1 {
  version: 1
  userId: string
  events: PendingRecallReviewEvent[]
  updatedAt: string
}

export interface EnqueueRecallReviewInput {
  eventId: string
  questionId: string
  rating: StudyRating
  expectedRevision: number
  createdAt?: string
}

export type EnqueueRecallReviewResult =
  | { ok: true; event: PendingRecallReviewEvent }
  | {
      ok: false
      reason:
        | 'storage_unavailable'
        | 'queue_full'
        | 'invalid_event'
        | 'account_mismatch'
        | 'destroyed'
    }

export interface RecallReviewBatchEventResult {
  eventId: string
  ok: boolean
  duplicate?: boolean
  reconciled?: boolean
  revision?: number
  status?: number
  code?: string
  error?: string
}

export interface RecallReviewSyncSnapshot {
  status: RecallReviewSyncStatus
  pendingCount: number
  pendingEvents: readonly PendingRecallReviewEvent[]
  pendingQuestionIds: string[]
  inFlightCount: number
  accountMismatch: boolean
  errorMessage: string | null
  errorCode: string | null
}

export interface RecallReviewSyncControllerOptions {
  userId: string
  onStateChange?: (snapshot: RecallReviewSyncSnapshot) => void
  fetchImpl?: typeof fetch
  storage?: StorageLike | null
  /** Debounce window before flushing queued reviews (default: 250ms) */
  debounceMs?: number
  /** Maximum coalesce delay before flushing continuous ratings (default: 1000ms) */
  maxCoalesceWaitMs?: number
  /** Maximum events per batch request (default: 10, max: 10) */
  batchSize?: number
  /** Maximum pending events stored in LocalStorage outbox (default: 200) */
  maxQueueSize?: number
  /** Per-request timeout in ms (default: 15000ms) */
  timeoutMs?: number
  /** Maximum automatic retries for transient failures (default: 2 -> up to 3 attempts) */
  maxRetries?: number
  /** Base exponential backoff delay in ms when Retry-After is absent (default: 750ms) */
  retryBaseDelayMs?: number
  /** Maximum delay honored from Retry-After header in ms (default: 30000ms) */
  maxRetryAfterMs?: number
  sleepFn?: (ms: number, signal?: AbortSignal) => Promise<void>
}

export interface RecallReviewSyncController {
  getSnapshot(): RecallReviewSyncSnapshot
  getPendingQuestionIds(): Set<string>
  enqueue(input: EnqueueRecallReviewInput): EnqueueRecallReviewResult
  /** Recovers persisted pending events from LocalStorage and triggers flush if non-empty */
  recoverPending(): Promise<RecallReviewSyncSnapshot>
  /** Flushes the next batch (or awaits an in-flight batch) */
  flushNow(): Promise<RecallReviewSyncSnapshot>
  /** Drains all retryable pending batches until empty or blocked by error */
  flushAll(): Promise<RecallReviewSyncSnapshot>
  /** Explicit retry after transient failure or connectivity return */
  retry(): Promise<RecallReviewSyncSnapshot>
  /** Best-effort keepalive flush for visibilitychange/pagehide without assuming delivery */
  flushBestEffort(): void
  destroy(): void
}

interface ActiveRecallControllerHandle {
  controllerId: number
  reconcileExternalBatchOutcome: (
    confirmedIds: ReadonlySet<string>,
    accountMismatchMessage?: string
  ) => void
}

let globalRecallControllerSeq = 0
const activeRecallControllersByUser = new Map<string, ActiveRecallControllerHandle>()

export function getPendingRecallReviewsStorageKey(userId: string): string {
  return `study-v1:u:${encodeURIComponent(userId.trim())}:recall-review-pending`
}

function validatePendingEvent(raw: unknown): PendingRecallReviewEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>

  const eventId = normalizeId(obj.eventId)
  const questionId = normalizeId(obj.questionId)
  const rating = obj.rating
  const expectedRevision = obj.expectedRevision
  const createdAt = obj.createdAt

  if (!eventId || !questionId) return null
  if (typeof rating !== 'string' || !VALID_RATINGS.has(rating as StudyRating)) return null
  if (
    typeof expectedRevision !== 'number' ||
    !Number.isInteger(expectedRevision) ||
    expectedRevision < 0
  ) {
    return null
  }
  if (!isValidIso(createdAt)) return null

  return Object.freeze({
    eventId,
    questionId,
    rating: rating as StudyRating,
    expectedRevision,
    createdAt,
  })
}

export function readPendingRecallReviews(
  userId: string,
  storage: StorageLike | null = getDefaultStorage(),
  maxQueueSize: number = MAX_PENDING_RECALL_REVIEWS
): PendingRecallReviewEvent[] {
  const cleanUser = normalizeId(userId)
  if (!cleanUser || !storage) return []

  const parsed = safeReadJson(getPendingRecallReviewsStorageKey(cleanUser), storage)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []

  const record = parsed as Partial<StoredPendingRecallReviewsV1>
  if (
    record.version !== STUDY_STORAGE_VERSION ||
    normalizeId(record.userId) !== cleanUser ||
    !Array.isArray(record.events)
  ) {
    return []
  }

  const result: PendingRecallReviewEvent[] = []
  const seenIds = new Set<string>()
  const cap = Math.max(1, Math.min(MAX_PENDING_RECALL_REVIEWS, Math.floor(maxQueueSize)))

  for (const rawEntry of record.events) {
    if (result.length >= cap) break
    const valid = validatePendingEvent(rawEntry)
    if (!valid || seenIds.has(valid.eventId)) continue
    seenIds.add(valid.eventId)
    result.push(valid)
  }

  return result
}

export function writePendingRecallReviews(
  userId: string,
  events: readonly PendingRecallReviewEvent[],
  storage: StorageLike | null = getDefaultStorage(),
  nowIso: string = new Date().toISOString()
): boolean {
  const cleanUser = normalizeId(userId)
  if (!cleanUser || !storage) return false

  const key = getPendingRecallReviewsStorageKey(cleanUser)
  if (events.length === 0) {
    safeRemove(key, storage)
    return true
  }

  const sanitized: PendingRecallReviewEvent[] = []
  const seenIds = new Set<string>()
  for (const entry of events) {
    if (sanitized.length >= MAX_PENDING_RECALL_REVIEWS) break
    const valid = validatePendingEvent(entry)
    if (!valid || seenIds.has(valid.eventId)) continue
    seenIds.add(valid.eventId)
    sanitized.push(valid)
  }

  if (sanitized.length === 0) {
    safeRemove(key, storage)
    return true
  }

  const payload: StoredPendingRecallReviewsV1 = {
    version: STUDY_STORAGE_VERSION,
    userId: cleanUser,
    events: sanitized,
    updatedAt: nowIso,
  }

  return safeWriteJson(key, payload, storage)
}

/**
 * Filters questions with locally pending review events out of a server recall queue
 * response and adjusts due/new/total counts strictly for cards present in `response.items`.
 * Preserves `bookmarkedCount` because reviewing a card does not remove its bookmark.
 */
export function filterPendingReviewedRecallQueue(
  response: RecallQueueResponse,
  pendingQuestionIds: ReadonlySet<string>
): RecallQueueResponse {
  if (response.items.length === 0 || pendingQuestionIds.size === 0) {
    return response
  }

  const keptItems = []
  let removedDue = 0
  let removedNew = 0

  for (const item of response.items) {
    if (pendingQuestionIds.has(item.prompt.questionId)) {
      if (item.bucket === 'due') removedDue += 1
      else removedNew += 1
      continue
    }
    keptItems.push(item)
  }

  const totalRemoved = removedDue + removedNew
  if (totalRemoved === 0) {
    return response
  }

  return {
    ...response,
    items: keptItems,
    dueCount: Math.max(0, response.dueCount - removedDue),
    newCount: Math.max(0, response.newCount - removedNew),
    totalAvailable: Math.max(0, response.totalAvailable - totalRemoved),
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(new Error('Aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function validateBatchApiPayload(
  raw: unknown,
  expectedUserId: string,
  sentEventIds: ReadonlySet<string>
):
  | { ok: true; results: RecallReviewBatchEventResult[] }
  | { ok: false; code: string; message: string; accountMismatch: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      code: 'INVALID_RESPONSE',
      message: 'Invalid review sync response.',
      accountMismatch: false,
    }
  }

  const obj = raw as Record<string, unknown>
  if (typeof obj.userId !== 'string' || obj.userId.trim() !== expectedUserId) {
    return {
      ok: false,
      code: 'ACCOUNT_MISMATCH',
      message: 'Signed-in account changed. Reload the page to continue.',
      accountMismatch: true,
    }
  }

  if (!Array.isArray(obj.results)) {
    return {
      ok: false,
      code: 'INVALID_RESPONSE',
      message: 'Review sync response missing event acknowledgements.',
      accountMismatch: false,
    }
  }

  const validated: RecallReviewBatchEventResult[] = []
  const seen = new Set<string>()

  for (const item of obj.results) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return {
        ok: false,
        code: 'INVALID_RESPONSE',
        message: 'Review sync response contained malformed event result.',
        accountMismatch: false,
      }
    }
    const entry = item as Record<string, unknown>
    const eventId = normalizeId(entry.eventId)
    if (!eventId || typeof entry.ok !== 'boolean' || !sentEventIds.has(eventId) || seen.has(eventId)) {
      return {
        ok: false,
        code: 'INVALID_RESPONSE',
        message: 'Review sync response contained unrecognized event acknowledgement.',
        accountMismatch: false,
      }
    }
    seen.add(eventId)
    validated.push({
      eventId,
      ok: entry.ok,
      duplicate: typeof entry.duplicate === 'boolean' ? entry.duplicate : undefined,
      reconciled: typeof entry.reconciled === 'boolean' ? entry.reconciled : undefined,
      revision: typeof entry.revision === 'number' ? entry.revision : undefined,
      status: typeof entry.status === 'number' ? entry.status : undefined,
      code: typeof entry.code === 'string' ? entry.code : undefined,
      error: typeof entry.error === 'string' ? entry.error : undefined,
    })
  }

  return { ok: true, results: validated }
}

function isTransientEventFailure(result: RecallReviewBatchEventResult): boolean {
  if (result.code && PERMANENT_EVENT_ERROR_CODES.has(result.code)) {
    return false
  }
  if (result.code && TRANSIENT_EVENT_ERROR_CODES.has(result.code)) {
    return true
  }
  if (typeof result.status === 'number') {
    return TRANSIENT_HTTP_STATUSES.has(result.status)
  }
  return false
}

function describeEventFailure(result: RecallReviewBatchEventResult): string {
  if (result.code === 'ACCOUNT_MISMATCH') {
    return 'Signed-in account changed. Reload the page to continue.'
  }
  if (result.code === 'QUESTION_NOT_BOOKMARKED') {
    return 'A reviewed card was removed from Active Recall on another device or tab.'
  }
  if (result.code === 'CONCURRENCY_CONFLICT') {
    return 'A reviewed card was updated on another device or tab. Refresh the queue to continue.'
  }
  if (result.code === 'EVENT_ID_CONFLICT') {
    return 'A review event ID conflicted with a previous submission.'
  }
  return result.error || 'Some reviews could not be saved yet. Your progress is saved locally.'
}

export function createRecallReviewSyncController(
  options: RecallReviewSyncControllerOptions
): RecallReviewSyncController {
  const {
    userId,
    onStateChange,
    fetchImpl = (...args: Parameters<typeof fetch>) => fetch(...args),
    storage,
    debounceMs = DEFAULT_RECALL_REVIEW_DEBOUNCE_MS,
    maxCoalesceWaitMs = DEFAULT_RECALL_REVIEW_MAX_COALESCE_WAIT_MS,
    batchSize: rawBatchSize = DEFAULT_RECALL_REVIEW_BATCH_SIZE,
    maxQueueSize: rawMaxQueueSize = MAX_PENDING_RECALL_REVIEWS,
    timeoutMs = 15_000,
    maxRetries = 2,
    retryBaseDelayMs = 750,
    maxRetryAfterMs = 30_000,
    sleepFn = defaultSleep,
  } = options

  const cleanUserId = normalizeId(userId)
  const batchSize = Math.max(1, Math.min(MAX_RECALL_REVIEW_BATCH_SIZE, Math.floor(rawBatchSize)))
  const maxQueueSize = Math.max(1, Math.min(MAX_PENDING_RECALL_REVIEWS, Math.floor(rawMaxQueueSize)))
  const controllerId = ++globalRecallControllerSeq

  let pendingEvents: PendingRecallReviewEvent[] = []
  let status: RecallReviewSyncStatus = 'idle'
  let accountMismatch = false
  let errorMessage: string | null = null
  let errorCode: string | null = null
  let destroyed = false
  let inFlightPromise: Promise<RecallReviewSyncSnapshot> | null = null
  let inFlightCount = 0
  let debounceTimer: ReturnType<typeof setTimeout> | null = null
  let firstQueuedAtMs: number | null = null
  let autoFlushPaused = false

  function resolveStorage(): StorageLike | null {
    return storage !== undefined ? storage : getDefaultStorage()
  }

  function readStorageEvents(): PendingRecallReviewEvent[] {
    return readPendingRecallReviews(cleanUserId, resolveStorage(), maxQueueSize)
  }

  function writeStorageEvents(events: readonly PendingRecallReviewEvent[]): boolean {
    return writePendingRecallReviews(cleanUserId, events, resolveStorage())
  }

  function isActiveOwner(): boolean {
    return (
      !destroyed &&
      activeRecallControllersByUser.get(cleanUserId)?.controllerId === controllerId
    )
  }

  // Hydrate persisted outbox immediately on creation
  pendingEvents = readStorageEvents()

  function getPendingQuestionIds(): Set<string> {
    const ids = new Set<string>()
    for (const ev of pendingEvents) {
      ids.add(ev.questionId)
    }
    return ids
  }

  function getSnapshot(): RecallReviewSyncSnapshot {
    return {
      status,
      pendingCount: pendingEvents.length,
      pendingEvents: [...pendingEvents],
      pendingQuestionIds: Array.from(getPendingQuestionIds()),
      inFlightCount,
      accountMismatch,
      errorMessage,
      errorCode,
    }
  }

  function emit(): void {
    if (!isActiveOwner()) return
    onStateChange?.(getSnapshot())
  }

  function clearDebounceTimer(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    firstQueuedAtMs = null
  }

  function removeConfirmedFromStorageSafely(confirmedIds: ReadonlySet<string>): void {
    if (confirmedIds.size === 0) return
    const current = readStorageEvents()
    const remaining = current.filter((ev) => !confirmedIds.has(ev.eventId))
    if (remaining.length !== current.length) {
      writeStorageEvents(remaining)
    }
  }

  function applyConfirmedIds(confirmedIds: ReadonlySet<string>): void {
    if (confirmedIds.size === 0) return
    pendingEvents = pendingEvents.filter((ev) => !confirmedIds.has(ev.eventId))
    writeStorageEvents(pendingEvents)
  }

  function scheduleFlush(immediate: boolean = false): void {
    if (
      destroyed ||
      accountMismatch ||
      autoFlushPaused ||
      inFlightPromise !== null ||
      pendingEvents.length === 0
    ) {
      return
    }

    if (immediate || debounceMs <= 0 || pendingEvents.length >= batchSize) {
      clearDebounceTimer()
      void flushNow()
      return
    }

    const now = Date.now()
    if (firstQueuedAtMs === null) {
      firstQueuedAtMs = now
    }
    const elapsed = now - firstQueuedAtMs
    const remainingMaxWait = Math.max(0, maxCoalesceWaitMs - elapsed)
    const delay = Math.min(debounceMs, remainingMaxWait)

    if (debounceTimer) {
      clearTimeout(debounceTimer)
    }
    debounceTimer = setTimeout(() => {
      clearDebounceTimer()
      void flushNow()
    }, delay)
  }

  async function sendBatchOnce(
    batch: readonly PendingRecallReviewEvent[],
    keepalive: boolean = false
  ): Promise<
    | {
        ok: true
        results: RecallReviewBatchEventResult[]
      }
    | {
        ok: false
        status: number | null
        code: string
        message: string
        transient: boolean
        accountMismatch: boolean
        retryAfterMs: number | null
      }
  > {
    const attemptController = new AbortController()
    let timedOut = false
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      attemptController.abort()
    }, timeoutMs)

    const sentEventIds = new Set(batch.map((ev) => ev.eventId))

    try {
      const res = await fetchImpl('/api/study/recall/review/batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        ...(keepalive ? { keepalive: true } : {}),
        body: JSON.stringify({
          expectedUserId: cleanUserId,
          events: batch.map((ev) => ({
            questionId: ev.questionId,
            rating: ev.rating,
            eventId: ev.eventId,
            expectedRevision: ev.expectedRevision,
          })),
        }),
        signal: attemptController.signal,
      } as RequestInit)

      if (res.ok) {
        let parsedJson: unknown
        try {
          parsedJson = await res.json()
        } catch {
          return {
            ok: false,
            status: res.status,
            code: 'INVALID_RESPONSE',
            message: 'Could not verify review sync response.',
            transient: false,
            accountMismatch: false,
            retryAfterMs: null,
          }
        }
        const validated = validateBatchApiPayload(parsedJson, cleanUserId, sentEventIds)
        if (!validated.ok) {
          return {
            ok: false,
            status: res.status,
            code: validated.code,
            message: validated.message,
            transient: false,
            accountMismatch: validated.accountMismatch,
            retryAfterMs: null,
          }
        }
        return { ok: true, results: validated.results }
      }

      let serverCode: string | undefined
      let serverError: string | undefined
      try {
        const errJson = (await res.json()) as { code?: unknown; error?: unknown }
        if (typeof errJson?.code === 'string') serverCode = errJson.code
        if (typeof errJson?.error === 'string') serverError = errJson.error
      } catch {
        // Ignore non-JSON error body
      }

      const retryAfterMs = parseRetryAfterHeaderMs(
        res.headers?.get?.('retry-after') ?? null,
        maxRetryAfterMs
      )

      if (res.status === 403 && serverCode === 'ACCOUNT_MISMATCH') {
        return {
          ok: false,
          status: 403,
          code: 'ACCOUNT_MISMATCH',
          message: serverError || 'Signed-in account changed. Reload the page to continue.',
          transient: false,
          accountMismatch: true,
          retryAfterMs: null,
        }
      }

      const transient = TRANSIENT_HTTP_STATUSES.has(res.status)
      let message = serverError || 'Could not save your reviews yet.'
      if (res.status === 429) {
        message = 'Review sync is busy — your reviews are saved locally and will retry.'
      } else if (res.status === 401 || res.status === 403) {
        message = 'Session expired — sign in again to sync your saved reviews.'
      } else if (transient) {
        message = 'Unable to save reviews right now. Your progress is saved locally.'
      }

      return {
        ok: false,
        status: res.status,
        code: serverCode || (transient ? 'TRANSIENT_ERROR' : 'REQUEST_FAILED'),
        message,
        transient,
        accountMismatch: false,
        retryAfterMs,
      }
    } catch {
      return {
        ok: false,
        status: null,
        code: timedOut ? 'TIMEOUT' : 'NETWORK_ERROR',
        message: timedOut
          ? 'Review sync timed out — your progress is saved locally.'
          : 'Offline or unavailable — your reviews are saved locally.',
        transient: true,
        accountMismatch: false,
        retryAfterMs: null,
      }
    } finally {
      clearTimeout(timeoutTimer)
    }
  }

  async function executeSingleBatch(allowRetryLoop: boolean): Promise<RecallReviewSyncSnapshot> {
    if (accountMismatch || pendingEvents.length === 0) {
      return getSnapshot()
    }

    let currentBatch = pendingEvents.slice(0, batchSize)
    inFlightCount = currentBatch.length
    status = 'saving'
    errorMessage = null
    errorCode = null
    autoFlushPaused = false
    emit()

    let attempt = 0
    const allConfirmedIds = new Set<string>()

    while (currentBatch.length > 0) {
      const response = await sendBatchOnce(currentBatch, false)

      if (response.ok) {
        const confirmedInAttempt = new Set<string>()
        const failedInAttempt: RecallReviewBatchEventResult[] = []

        for (const item of response.results) {
          if (item.ok) {
            confirmedInAttempt.add(item.eventId)
            allConfirmedIds.add(item.eventId)
          } else {
            failedInAttempt.push(item)
          }
        }

        // Any sent event omitted from `results` is treated as unconfirmed (preserved!)
        const returnedIds = new Set(response.results.map((r) => r.eventId))
        for (const sent of currentBatch) {
          if (!returnedIds.has(sent.eventId)) {
            failedInAttempt.push({
              eventId: sent.eventId,
              ok: false,
              status: 503,
              code: 'UNCONFIRMED_EVENT',
              error: 'Review was not confirmed by server.',
            })
          }
        }

        // Reconcile confirmed IDs immediately
        if (confirmedInAttempt.size > 0) {
          if (isActiveOwner()) {
            applyConfirmedIds(confirmedInAttempt)
          } else {
            const currentOwner = activeRecallControllersByUser.get(cleanUserId)
            if (currentOwner && currentOwner.controllerId !== controllerId) {
              currentOwner.reconcileExternalBatchOutcome(confirmedInAttempt)
            } else {
              removeConfirmedFromStorageSafely(confirmedInAttempt)
            }
          }
        }

        if (failedInAttempt.length === 0) {
          // Entire batch confirmed!
          inFlightCount = 0
          if (!isActiveOwner()) return getSnapshot()

          if (pendingEvents.length > 0) {
            status = 'saving'
            errorMessage = null
            errorCode = null
            emit()
          } else {
            status = 'saved'
            errorMessage = null
            errorCode = null
            emit()
          }
          return getSnapshot()
        }

        // Check for account mismatch among per-event failures
        const mismatchFailure = failedInAttempt.find((f) => f.code === 'ACCOUNT_MISMATCH')
        if (mismatchFailure) {
          inFlightCount = 0
          const msg = describeEventFailure(mismatchFailure)
          if (isActiveOwner()) {
            accountMismatch = true
            autoFlushPaused = true
            status = 'not_synced'
            errorCode = 'ACCOUNT_MISMATCH'
            errorMessage = msg
            emit()
          } else {
            activeRecallControllersByUser
              .get(cleanUserId)
              ?.reconcileExternalBatchOutcome(new Set(), msg)
          }
          return getSnapshot()
        }

        // Check if any failure is permanent (never blindly retry permanent errors)
        const permanentFailure = failedInAttempt.find((f) => !isTransientEventFailure(f))
        if (permanentFailure || !allowRetryLoop || attempt >= maxRetries) {
          inFlightCount = 0
          const representative = permanentFailure || failedInAttempt[0]
          if (isActiveOwner()) {
            autoFlushPaused = true
            status = 'not_synced'
            errorCode = representative.code || 'SYNC_FAILED'
            errorMessage = describeEventFailure(representative)
            emit()
          }
          return getSnapshot()
        }

        // All remaining failures in this batch are transient: retry ONLY the unconfirmed events
        const failedIds = new Set(failedInAttempt.map((f) => f.eventId))
        currentBatch = currentBatch.filter((ev) => failedIds.has(ev.eventId))
        inFlightCount = currentBatch.length
        const delayMs = retryBaseDelayMs * Math.pow(2, attempt)
        attempt += 1
        try {
          await sleepFn(delayMs)
        } catch {
          break
        }
        continue
      }

      // Whole-request failure (non-200 HTTP, network error, timeout, or invalid response)
      if (response.accountMismatch) {
        inFlightCount = 0
        if (isActiveOwner()) {
          accountMismatch = true
          autoFlushPaused = true
          status = 'not_synced'
          errorCode = 'ACCOUNT_MISMATCH'
          errorMessage = response.message
          emit()
        } else {
          activeRecallControllersByUser
            .get(cleanUserId)
            ?.reconcileExternalBatchOutcome(new Set(), response.message)
        }
        return getSnapshot()
      }

      if (!response.transient || !allowRetryLoop || attempt >= maxRetries) {
        inFlightCount = 0
        if (isActiveOwner()) {
          autoFlushPaused = true
          status = 'not_synced'
          errorCode = response.code
          errorMessage = response.message
          emit()
        }
        return getSnapshot()
      }

      const delayMs = response.retryAfterMs ?? retryBaseDelayMs * Math.pow(2, attempt)
      attempt += 1
      try {
        await sleepFn(delayMs)
      } catch {
        break
      }
    }

    inFlightCount = 0
    return getSnapshot()
  }

  async function flushNow(): Promise<RecallReviewSyncSnapshot> {
    clearDebounceTimer()
    if (accountMismatch) return getSnapshot()

    if (inFlightPromise) {
      await inFlightPromise
      if (destroyed || accountMismatch || autoFlushPaused || pendingEvents.length === 0) {
        return getSnapshot()
      }
    }

    if (pendingEvents.length === 0) {
      return getSnapshot()
    }

    const run = executeSingleBatch(true).finally(() => {
      if (inFlightPromise === run) {
        inFlightPromise = null
      }
    })
    inFlightPromise = run
    const snap = await run

    // If more events remain after a successful batch (e.g. >10 queued or added while in flight),
    // schedule the next batch automatically.
    if (isActiveOwner() && !accountMismatch && !autoFlushPaused && pendingEvents.length > 0) {
      scheduleFlush(pendingEvents.length >= batchSize)
    }

    return snap
  }

  async function flushAll(): Promise<RecallReviewSyncSnapshot> {
    clearDebounceTimer()
    if (accountMismatch) return getSnapshot()

    autoFlushPaused = false
    while (!destroyed && !accountMismatch && pendingEvents.length > 0) {
      const beforeCount = pendingEvents.length
      if (inFlightPromise) {
        await inFlightPromise
      } else {
        const run = executeSingleBatch(true).finally(() => {
          if (inFlightPromise === run) {
            inFlightPromise = null
          }
        })
        inFlightPromise = run
        await run
      }

      if (autoFlushPaused || accountMismatch || status === 'not_synced') {
        break
      }
      if (pendingEvents.length >= beforeCount) {
        // Safety guard against infinite loops if no progress was made
        break
      }
    }

    return getSnapshot()
  }

  function enqueue(input: EnqueueRecallReviewInput): EnqueueRecallReviewResult {
    if (destroyed) {
      return { ok: false, reason: 'destroyed' }
    }
    if (accountMismatch) {
      return { ok: false, reason: 'account_mismatch' }
    }

    const valid = validatePendingEvent({
      eventId: input.eventId,
      questionId: input.questionId,
      rating: input.rating,
      expectedRevision: input.expectedRevision,
      createdAt: input.createdAt || new Date().toISOString(),
    })
    if (!valid) {
      return { ok: false, reason: 'invalid_event' }
    }

    const existing = pendingEvents.find((ev) => ev.eventId === valid.eventId)
    if (existing) {
      if (
        existing.questionId === valid.questionId &&
        existing.rating === valid.rating &&
        existing.expectedRevision === valid.expectedRevision
      ) {
        return { ok: true, event: existing }
      }
      return { ok: false, reason: 'invalid_event' }
    }

    if (pendingEvents.length >= maxQueueSize) {
      return { ok: false, reason: 'queue_full' }
    }

    const nextEvents = [...pendingEvents, valid]
    // Durable persistence MUST succeed before treating the event as safely queued
    if (!writeStorageEvents(nextEvents)) {
      return { ok: false, reason: 'storage_unavailable' }
    }

    pendingEvents = nextEvents
    autoFlushPaused = false
    status = 'saving'
    errorMessage = null
    errorCode = null
    emit()

    scheduleFlush(pendingEvents.length >= batchSize)
    return { ok: true, event: valid }
  }

  async function recoverPending(): Promise<RecallReviewSyncSnapshot> {
    if (!isActiveOwner() || accountMismatch) return getSnapshot()

    const stored = readStorageEvents()
    if (stored.length > 0) {
      const existingIds = new Set(pendingEvents.map((ev) => ev.eventId))
      const merged = [...pendingEvents]
      for (const ev of stored) {
        if (!existingIds.has(ev.eventId) && merged.length < maxQueueSize) {
          existingIds.add(ev.eventId)
          merged.push(ev)
        }
      }
      pendingEvents = merged
      emit()
    }

    if (pendingEvents.length > 0) {
      return flushAll()
    }
    return getSnapshot()
  }

  async function retry(): Promise<RecallReviewSyncSnapshot> {
    if (!isActiveOwner() || accountMismatch) return getSnapshot()
    autoFlushPaused = false
    if (pendingEvents.length === 0) {
      return recoverPending()
    }
    return flushAll()
  }

  function flushBestEffort(): void {
    if (accountMismatch || pendingEvents.length === 0 || inFlightPromise !== null) return
    clearDebounceTimer()

    // Best-effort single keepalive batch request; LocalStorage outbox remains the source of truth
    // and entries are ONLY removed if a validated response actually arrives.
    const batch = pendingEvents.slice(0, batchSize)
    const run = (async () => {
      inFlightCount = batch.length
      try {
        const res = await sendBatchOnce(batch, true)
        if (res.ok) {
          const confirmedIds = new Set(
            res.results.filter((r) => r.ok).map((r) => r.eventId)
          )
          if (confirmedIds.size > 0) {
            if (isActiveOwner()) {
              applyConfirmedIds(confirmedIds)
            } else {
              const currentOwner = activeRecallControllersByUser.get(cleanUserId)
              if (currentOwner && currentOwner.controllerId !== controllerId) {
                currentOwner.reconcileExternalBatchOutcome(confirmedIds)
              } else {
                removeConfirmedFromStorageSafely(confirmedIds)
              }
            }
          }
        }
      } finally {
        inFlightCount = 0
      }
      return getSnapshot()
    })().finally(() => {
      if (inFlightPromise === run) {
        inFlightPromise = null
      }
    })
    inFlightPromise = run
    void run
  }

  const handle: ActiveRecallControllerHandle = {
    controllerId,
    reconcileExternalBatchOutcome(confirmedIds, mismatchMessage) {
      if (!isActiveOwner()) return
      if (confirmedIds.size > 0) {
        applyConfirmedIds(confirmedIds)
      }
      if (mismatchMessage) {
        accountMismatch = true
        autoFlushPaused = true
        status = 'not_synced'
        errorCode = 'ACCOUNT_MISMATCH'
        errorMessage = mismatchMessage
      } else if (pendingEvents.length === 0 && !inFlightPromise) {
        status = 'saved'
        errorMessage = null
        errorCode = null
      }
      emit()
    },
  }
  if (cleanUserId) {
    activeRecallControllersByUser.set(cleanUserId, handle)
  }

  function destroy(): void {
    if (destroyed) return
    destroyed = true
    if (activeRecallControllersByUser.get(cleanUserId)?.controllerId === controllerId) {
      activeRecallControllersByUser.delete(cleanUserId)
    }
    const hadPendingDebounce = debounceTimer !== null
    clearDebounceTimer()
    if (hadPendingDebounce && !accountMismatch && pendingEvents.length > 0 && !inFlightPromise) {
      flushBestEffort()
    }
  }

  return {
    getSnapshot,
    getPendingQuestionIds,
    enqueue,
    recoverPending,
    flushNow,
    flushAll,
    retry,
    flushBestEffort,
    destroy,
  }
}
