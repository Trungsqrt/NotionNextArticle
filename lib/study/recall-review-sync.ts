/**
 * lib/study/recall-review-sync.ts - Durable batched Active Recall review sync controller
 * ──────────────────────────────────────────────────────────────────────────────────────
 * Decouples Active Recall FSRS rating submission from card navigation by persisting
 * immutable review events as independent, event-scoped LocalStorage records and
 * synchronizing them to `POST /api/study/recall/review/batch` in ordered batches.
 *
 * Key guarantees:
 * - Cross-tab data integrity: each review event is written under its own user+event
 *   scoped key (`study-v1:u:<encodedUserId>:recall-review:<encodedEventId>`). Adding
 *   an event never rewrites other tabs' events, and acknowledging an event deletes
 *   ONLY that confirmed event's key.
 * - Backward-compatible legacy migration: safely migrates any pending events from
 *   the legacy V1 array key (`study-v1:u:<encodedUserId>:recall-review-pending`)
 *   idempotently, verifying each new key before removing the legacy envelope.
 * - Cross-tab visibility: listens for `storage` events (and optional `BroadcastChannel`
 *   notifications) and always reconciles against persisted storage as source of truth.
 * - Conflict recovery: distinguishes pre-append stale revisions
 *   (`REVISION_STALE_BEFORE_APPEND`, paused for safe user recovery) from post-append
 *   reconciliation conflicts (`EVENT_PERSISTED_RECONCILIATION_REQUIRED`) and uncertain
 *   outcomes (`CONFLICT_OUTCOME_UNCERTAIN`), allowing bounded idempotent retries with
 *   the original `eventId` until CardState is confirmed consistent.
 * - Cross-batch revision chaining: persists the updated `expectedRevision` onto the
 *   immediate next unresolved event for the same question before retrying or sending
 *   the next batch, without updating later events past an unresolved earlier event.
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

const MAX_SCANNED_STORAGE_KEYS = 4000
const BROADCAST_CHANNEL_NAME = 'study-recall-review-sync-v1'

const VALID_RATINGS = new Set<StudyRating>(['again', 'hard', 'good', 'easy'])
const TRANSIENT_HTTP_STATUSES = new Set([429, 500, 502, 503, 504])
const TRANSIENT_EVENT_ERROR_CODES = new Set([
  'EVENT_PERSISTED_RECONCILIATION_REQUIRED',
  'CONFLICT_OUTCOME_UNCERTAIN',
  'CONCURRENCY_CONFLICT',
  'LOCK_CONTENTION',
  'LOCK_UNAVAILABLE',
  'LOCK_LOST',
  'BOOKMARK_STORAGE_UNAVAILABLE',
  'PERSISTENCE_FAILED',
  'PRIOR_EVENT_FAILED',
  'UNCONFIRMED_EVENT',
])
const PERMANENT_EVENT_ERROR_CODES = new Set([
  'ACCOUNT_MISMATCH',
  'EVENT_ID_CONFLICT',
  'REVISION_STALE_BEFORE_APPEND',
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

export interface StoredPendingRecallReviewEventV1 {
  version: 1
  userId: string
  event: PendingRecallReviewEvent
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

export interface StorageEventTargetLike {
  addEventListener(type: 'storage', listener: (event: { key: string | null }) => void): void
  removeEventListener(type: 'storage', listener: (event: { key: string | null }) => void): void
}

export interface RecallReviewSyncControllerOptions {
  userId: string
  onStateChange?: (snapshot: RecallReviewSyncSnapshot) => void
  fetchImpl?: typeof fetch
  storage?: StorageLike | null
  /** Optional target for `storage` events (defaults to `globalThis.window` when available) */
  storageEventTarget?: StorageEventTargetLike | null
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
  /** Reconciles in-memory state with persisted event-scoped LocalStorage records */
  syncFromStorage(): RecallReviewSyncSnapshot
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

interface BroadcastChannelLike {
  postMessage(message: unknown): void
  addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  removeEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
  close(): void
}

type BroadcastChannelCtor = new (name: string) => BroadcastChannelLike

interface ActiveRecallControllerHandle {
  controllerId: number
  reconcileExternalBatchOutcome: (
    confirmedIds: ReadonlySet<string>,
    confirmedRevisionByQuestion: ReadonlyMap<string, number>,
    accountMismatchMessage?: string
  ) => void
}

let globalRecallControllerSeq = 0
const activeRecallControllersByUser = new Map<string, ActiveRecallControllerHandle>()

/** Legacy V1 array-envelope storage key (retained for safe backward-compatible migration) */
export function getPendingRecallReviewsStorageKey(userId: string): string {
  return `study-v1:u:${encodeURIComponent(userId.trim())}:recall-review-pending`
}

/** Per-user key prefix for independent event-scoped review records */
export function getPendingRecallReviewEventPrefix(userId: string): string {
  return `study-v1:u:${encodeURIComponent(userId.trim())}:recall-review:`
}

/** Event-scoped storage key for an individual pending review event */
export function getPendingRecallReviewEventStorageKey(
  userId: string,
  eventId: string
): string {
  return `${getPendingRecallReviewEventPrefix(userId)}${encodeURIComponent(eventId.trim())}`
}

function comparePendingEvents(a: PendingRecallReviewEvent, b: PendingRecallReviewEvent): number {
  const aMs = Date.parse(a.createdAt)
  const bMs = Date.parse(b.createdAt)
  if (Number.isFinite(aMs) && Number.isFinite(bMs) && aMs !== bMs) {
    return aMs - bMs
  }
  return a.eventId.localeCompare(b.eventId)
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

function validateStoredEventRecord(
  raw: unknown,
  expectedUserId: string,
  expectedEventId?: string
): PendingRecallReviewEvent | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Partial<StoredPendingRecallReviewEventV1>
  if (record.version !== STUDY_STORAGE_VERSION) return null
  if (normalizeId(record.userId) !== expectedUserId) return null
  const validEvent = validatePendingEvent(record.event)
  if (!validEvent) return null
  if (expectedEventId && validEvent.eventId !== expectedEventId) return null
  return validEvent
}

function listUserEventStorageKeys(userId: string, storage: StorageLike): string[] {
  if (typeof storage.length !== 'number' || typeof storage.key !== 'function') {
    return []
  }

  const prefix = getPendingRecallReviewEventPrefix(userId)
  const keys: string[] = []
  let totalKeys = 0
  try {
    totalKeys = Math.min(Math.max(0, storage.length), MAX_SCANNED_STORAGE_KEYS)
  } catch {
    return []
  }

  for (let i = 0; i < totalKeys; i++) {
    let rawKey: string | null = null
    try {
      rawKey = storage.key(i)
    } catch {
      continue
    }
    if (rawKey && rawKey.startsWith(prefix)) {
      keys.push(rawKey)
    }
  }
  return keys
}

export function writePendingRecallReviewEvent(
  userId: string,
  event: PendingRecallReviewEvent,
  storage: StorageLike | null = getDefaultStorage()
): boolean {
  const cleanUser = normalizeId(userId)
  const valid = validatePendingEvent(event)
  if (!cleanUser || !valid || !storage) return false

  const key = getPendingRecallReviewEventStorageKey(cleanUser, valid.eventId)
  const record: StoredPendingRecallReviewEventV1 = {
    version: STUDY_STORAGE_VERSION,
    userId: cleanUser,
    event: valid,
  }
  return safeWriteJson(key, record, storage)
}

export function removePendingRecallReviewEvents(
  userId: string,
  eventIds: Iterable<string>,
  storage: StorageLike | null = getDefaultStorage()
): void {
  const cleanUser = normalizeId(userId)
  if (!cleanUser || !storage) return

  for (const rawId of eventIds) {
    const cleanId = normalizeId(rawId)
    if (!cleanId) continue
    safeRemove(getPendingRecallReviewEventStorageKey(cleanUser, cleanId), storage)
  }
}

/**
 * Safely and idempotently migrates any legacy V1 array-envelope pending events
 * (`study-v1:u:<encodedUserId>:recall-review-pending`) into independent event-scoped
 * records. Verifies each migrated record is readable before deleting the legacy key;
 * retains the legacy envelope intact if any write or verification fails.
 */
export function migrateLegacyPendingRecallReviews(
  userId: string,
  storage: StorageLike | null = getDefaultStorage(),
  maxQueueSize: number = MAX_PENDING_RECALL_REVIEWS
): { migrated: number; failed: boolean; retainedLegacyEvents: PendingRecallReviewEvent[] } {
  const cleanUser = normalizeId(userId)
  if (!cleanUser || !storage) {
    return { migrated: 0, failed: false, retainedLegacyEvents: [] }
  }

  const legacyKey = getPendingRecallReviewsStorageKey(cleanUser)
  const parsed = safeReadJson(legacyKey, storage)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { migrated: 0, failed: false, retainedLegacyEvents: [] }
  }

  const record = parsed as Partial<StoredPendingRecallReviewsV1>
  if (
    record.version !== STUDY_STORAGE_VERSION ||
    normalizeId(record.userId) !== cleanUser ||
    !Array.isArray(record.events)
  ) {
    return { migrated: 0, failed: false, retainedLegacyEvents: [] }
  }

  const cap = Math.max(1, Math.min(MAX_PENDING_RECALL_REVIEWS, Math.floor(maxQueueSize)))
  const validLegacyEvents: PendingRecallReviewEvent[] = []
  const seenIds = new Set<string>()
  for (const rawEntry of record.events) {
    if (validLegacyEvents.length >= cap) break
    const valid = validatePendingEvent(rawEntry)
    if (!valid || seenIds.has(valid.eventId)) continue
    seenIds.add(valid.eventId)
    validLegacyEvents.push(valid)
  }

  let migrated = 0
  let allVerified = true

  for (const ev of validLegacyEvents) {
    const eventKey = getPendingRecallReviewEventStorageKey(cleanUser, ev.eventId)
    const existing = validateStoredEventRecord(safeReadJson(eventKey, storage), cleanUser, ev.eventId)
    if (existing) {
      // Already migrated (e.g., by another concurrent tab): idempotent no-op
      continue
    }

    const wrote = writePendingRecallReviewEvent(cleanUser, ev, storage)
    if (!wrote) {
      allVerified = false
      continue
    }

    const verified = validateStoredEventRecord(safeReadJson(eventKey, storage), cleanUser, ev.eventId)
    if (!verified) {
      allVerified = false
      continue
    }
    migrated += 1
  }

  if (allVerified) {
    safeRemove(legacyKey, storage)
    return { migrated, failed: false, retainedLegacyEvents: [] }
  }

  // Retain the legacy envelope intact so no pending review data is discarded
  return { migrated, failed: true, retainedLegacyEvents: validLegacyEvents }
}

export function readPendingRecallReviews(
  userId: string,
  storage: StorageLike | null = getDefaultStorage(),
  maxQueueSize: number = MAX_PENDING_RECALL_REVIEWS
): PendingRecallReviewEvent[] {
  const cleanUser = normalizeId(userId)
  if (!cleanUser || !storage) return []

  const cap = Math.max(1, Math.min(MAX_PENDING_RECALL_REVIEWS, Math.floor(maxQueueSize)))

  // Migrate legacy V1 envelope safely before scanning event-scoped keys
  const migration = migrateLegacyPendingRecallReviews(cleanUser, storage, cap)

  const eventsById = new Map<string, PendingRecallReviewEvent>()
  const prefix = getPendingRecallReviewEventPrefix(cleanUser)
  const keys = listUserEventStorageKeys(cleanUser, storage)

  for (const key of keys) {
    const encodedId = key.slice(prefix.length)
    if (!encodedId) continue
    let decodedId = ''
    try {
      decodedId = decodeURIComponent(encodedId)
    } catch {
      continue
    }
    const cleanEventId = normalizeId(decodedId)
    if (!cleanEventId || eventsById.has(cleanEventId)) continue

    const parsed = safeReadJson(key, storage)
    const valid = validateStoredEventRecord(parsed, cleanUser, cleanEventId)
    if (!valid) continue
    eventsById.set(valid.eventId, valid)
  }

  // If legacy migration could not complete (e.g. quota exceeded), merge retained legacy
  // events so they remain visible and recoverable without duplicates.
  if (migration.failed) {
    for (const ev of migration.retainedLegacyEvents) {
      if (!eventsById.has(ev.eventId)) {
        eventsById.set(ev.eventId, ev)
      }
    }
  }

  const ordered = Array.from(eventsById.values()).sort(comparePendingEvents)
  return ordered.slice(0, cap)
}

/**
 * Writes a collection of events as independent event-scoped records.
 * Provided for test/setup compatibility; runtime enqueue/ack paths operate on
 * individual event keys so concurrent tabs never overwrite each other.
 */
export function writePendingRecallReviews(
  userId: string,
  events: readonly PendingRecallReviewEvent[],
  storage: StorageLike | null = getDefaultStorage()
): boolean {
  const cleanUser = normalizeId(userId)
  if (!cleanUser || !storage) return false

  if (events.length === 0) {
    const existingKeys = listUserEventStorageKeys(cleanUser, storage)
    for (const key of existingKeys) {
      safeRemove(key, storage)
    }
    safeRemove(getPendingRecallReviewsStorageKey(cleanUser), storage)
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

  let allOk = true
  for (const ev of sanitized) {
    if (!writePendingRecallReviewEvent(cleanUser, ev, storage)) {
      allOk = false
    }
  }
  return allOk
}

/**
 * Updates ONLY the immediate next unresolved pending event for each question whose
 * earlier review was confirmed with `newRevision`, persisting the updated record to
 * its event-scoped storage key BEFORE any retry or subsequent batch.
 * Never updates later events past an unresolved earlier event for the same question.
 */
function persistChainedRevisionsForNextEvents(
  userId: string,
  confirmedRevisionByQuestion: ReadonlyMap<string, number>,
  storage: StorageLike | null,
  maxQueueSize: number
): void {
  if (!storage || confirmedRevisionByQuestion.size === 0) return

  const orderedRemaining = readPendingRecallReviews(userId, storage, maxQueueSize)
  const updatedQuestions = new Set<string>()

  for (const ev of orderedRemaining) {
    if (updatedQuestions.has(ev.questionId)) continue
    const confirmedRev = confirmedRevisionByQuestion.get(ev.questionId)
    if (confirmedRev === undefined) continue

    updatedQuestions.add(ev.questionId)
    if (ev.expectedRevision === confirmedRev) continue

    const updatedEvent: PendingRecallReviewEvent = Object.freeze({
      eventId: ev.eventId,
      questionId: ev.questionId,
      rating: ev.rating,
      expectedRevision: confirmedRev,
      createdAt: ev.createdAt,
    })
    writePendingRecallReviewEvent(userId, updatedEvent, storage)
  }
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
  if (result.code === 'REVISION_STALE_BEFORE_APPEND') {
    return 'A reviewed card was updated on another device or tab. Refresh the queue to review the latest card state.'
  }
  if (result.code === 'EVENT_PERSISTED_RECONCILIATION_REQUIRED') {
    return 'Your review was recorded and is waiting for card state reconciliation. Retry to finish syncing.'
  }
  if (result.code === 'CONFLICT_OUTCOME_UNCERTAIN' || result.code === 'CONCURRENCY_CONFLICT') {
    return 'Could not confirm whether your review finished syncing. Your review is saved locally — retry to reconcile.'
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
    storageEventTarget,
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
  const userEventPrefix = cleanUserId ? getPendingRecallReviewEventPrefix(cleanUserId) : ''
  const legacyStorageKey = cleanUserId ? getPendingRecallReviewsStorageKey(cleanUserId) : ''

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

  function isActiveOwner(): boolean {
    return (
      !destroyed &&
      activeRecallControllersByUser.get(cleanUserId)?.controllerId === controllerId
    )
  }

  // Optional cross-tab BroadcastChannel for fast change notifications (never source of truth)
  let broadcastChannel: BroadcastChannelLike | null = null
  const bcCtor = (globalThis as unknown as { BroadcastChannel?: BroadcastChannelCtor })
    .BroadcastChannel
  if (cleanUserId && typeof bcCtor === 'function') {
    try {
      broadcastChannel = new bcCtor(BROADCAST_CHANNEL_NAME)
      ;(broadcastChannel as unknown as { unref?: () => void }).unref?.()
    } catch {
      broadcastChannel = null
    }
  }

  function notifyOtherTabs(): void {
    if (!broadcastChannel || !cleanUserId) return
    try {
      broadcastChannel.postMessage({
        type: 'recall-review-storage-changed',
        userId: cleanUserId,
        senderId: controllerId,
      })
    } catch {
      // Ignore BroadcastChannel posting errors
    }
  }

  // Hydrate persisted event-scoped outbox immediately on creation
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
    if (destroyed) return
    onStateChange?.(getSnapshot())
  }

  function clearDebounceTimer(): void {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
      debounceTimer = null
    }
    firstQueuedAtMs = null
  }

  function eventsSignature(list: readonly PendingRecallReviewEvent[]): string {
    return list.map((e) => `${e.eventId}@${e.expectedRevision}`).join('|')
  }

  /**
   * Reconciles in-memory `pendingEvents` against persisted LocalStorage records.
   * Always treats persisted storage as the authoritative source of truth so another
   * tab's enqueue, migration, or acknowledgement is reflected without lost updates.
   */
  function syncFromStorage(): RecallReviewSyncSnapshot {
    if (destroyed) return getSnapshot()
    const prevSig = eventsSignature(pendingEvents)
    const fresh = readStorageEvents()
    const nextSig = eventsSignature(fresh)

    if (prevSig !== nextSig) {
      pendingEvents = fresh
      if (pendingEvents.length === 0 && !inFlightPromise && !accountMismatch) {
        status = 'saved'
        errorMessage = null
        errorCode = null
        autoFlushPaused = false
      }
      emit()
    }
    return getSnapshot()
  }

  function removeConfirmedFromStorageSafely(
    confirmedIds: ReadonlySet<string>,
    confirmedRevisionByQuestion: ReadonlyMap<string, number>
  ): void {
    if (confirmedIds.size === 0) return
    const store = resolveStorage()
    removePendingRecallReviewEvents(cleanUserId, confirmedIds, store)
    persistChainedRevisionsForNextEvents(
      cleanUserId,
      confirmedRevisionByQuestion,
      store,
      maxQueueSize
    )
    notifyOtherTabs()
  }

  function applyConfirmedIds(
    confirmedIds: ReadonlySet<string>,
    confirmedRevisionByQuestion: ReadonlyMap<string, number>
  ): void {
    if (confirmedIds.size === 0) return
    const store = resolveStorage()
    // Remove ONLY the exact storage keys for confirmed eventIds — never rewrite other events
    removePendingRecallReviewEvents(cleanUserId, confirmedIds, store)
    // Persist chained expectedRevision onto the immediate next unresolved event per question
    persistChainedRevisionsForNextEvents(
      cleanUserId,
      confirmedRevisionByQuestion,
      store,
      maxQueueSize
    )
    // Refresh in-memory snapshot from persisted storage so concurrent tabs' events stay intact
    pendingEvents = readStorageEvents()
    notifyOtherTabs()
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
    // Reconcile from storage before reading the next batch so cross-tab events &
    // persisted revision updates are always respected.
    pendingEvents = readStorageEvents()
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

    while (currentBatch.length > 0) {
      const response = await sendBatchOnce(currentBatch, false)

      if (response.ok) {
        const sentByEventId = new Map(currentBatch.map((ev) => [ev.eventId, ev]))
        const confirmedInAttempt = new Set<string>()
        const confirmedRevisionByQuestion = new Map<string, number>()
        const failedInAttempt: RecallReviewBatchEventResult[] = []

        for (const item of response.results) {
          if (item.ok) {
            confirmedInAttempt.add(item.eventId)
            const sentEv = sentByEventId.get(item.eventId)
            if (sentEv && typeof item.revision === 'number' && Number.isInteger(item.revision)) {
              confirmedRevisionByQuestion.set(sentEv.questionId, item.revision)
            }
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

        // Reconcile confirmed IDs and persist chained revisions immediately
        if (confirmedInAttempt.size > 0) {
          if (!destroyed) {
            applyConfirmedIds(confirmedInAttempt, confirmedRevisionByQuestion)
          } else {
            const currentOwner = activeRecallControllersByUser.get(cleanUserId)
            if (currentOwner && currentOwner.controllerId !== controllerId) {
              currentOwner.reconcileExternalBatchOutcome(
                confirmedInAttempt,
                confirmedRevisionByQuestion
              )
            } else {
              removeConfirmedFromStorageSafely(confirmedInAttempt, confirmedRevisionByQuestion)
            }
          }
        }

        if (failedInAttempt.length === 0) {
          inFlightCount = 0
          if (destroyed) return getSnapshot()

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
          if (!destroyed) {
            accountMismatch = true
            autoFlushPaused = true
            status = 'not_synced'
            errorCode = 'ACCOUNT_MISMATCH'
            errorMessage = msg
            emit()
          } else {
            activeRecallControllersByUser
              .get(cleanUserId)
              ?.reconcileExternalBatchOutcome(new Set(), new Map(), msg)
          }
          return getSnapshot()
        }

        // Check if any failure is permanent (e.g. REVISION_STALE_BEFORE_APPEND, EVENT_ID_CONFLICT)
        const permanentFailure = failedInAttempt.find((f) => !isTransientEventFailure(f))
        if (permanentFailure || !allowRetryLoop || attempt >= maxRetries) {
          inFlightCount = 0
          const representative = permanentFailure || failedInAttempt[0]
          if (!destroyed) {
            autoFlushPaused = true
            status = 'not_synced'
            errorCode = representative.code || 'SYNC_FAILED'
            errorMessage = describeEventFailure(representative)
            emit()
          }
          return getSnapshot()
        }

        // All remaining failures in this batch are transient/reconcilable:
        // Reload those failed events from updated `pendingEvents` so any persisted
        // chained revision (from an earlier confirmed event in this batch) is applied!
        const failedIds = new Set(failedInAttempt.map((f) => f.eventId))
        pendingEvents = readStorageEvents()
        currentBatch = pendingEvents.filter((ev) => failedIds.has(ev.eventId))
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
        if (!destroyed) {
          accountMismatch = true
          autoFlushPaused = true
          status = 'not_synced'
          errorCode = 'ACCOUNT_MISMATCH'
          errorMessage = response.message
          emit()
        } else {
          activeRecallControllersByUser
            .get(cleanUserId)
            ?.reconcileExternalBatchOutcome(new Set(), new Map(), response.message)
        }
        return getSnapshot()
      }

      if (!response.transient || !allowRetryLoop || attempt >= maxRetries) {
        inFlightCount = 0
        if (!destroyed) {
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
      if (destroyed || accountMismatch || autoFlushPaused) {
        return getSnapshot()
      }
      pendingEvents = readStorageEvents()
      if (pendingEvents.length === 0) {
        return getSnapshot()
      }
    }

    pendingEvents = readStorageEvents()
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

    if (!destroyed && !accountMismatch && !autoFlushPaused && pendingEvents.length > 0) {
      scheduleFlush(pendingEvents.length >= batchSize)
    }

    return snap
  }

  async function flushAll(): Promise<RecallReviewSyncSnapshot> {
    clearDebounceTimer()
    if (accountMismatch) return getSnapshot()

    autoFlushPaused = false
    pendingEvents = readStorageEvents()

    while (!destroyed && !accountMismatch && pendingEvents.length > 0) {
      const beforeSig = eventsSignature(pendingEvents)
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

      pendingEvents = readStorageEvents()
      if (autoFlushPaused || accountMismatch || status === 'not_synced') {
        break
      }
      if (eventsSignature(pendingEvents) === beforeSig) {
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

    // Read latest persisted events so queue-cap and duplicate checks reflect all tabs
    const currentStored = readStorageEvents()
    const existing = currentStored.find((ev) => ev.eventId === valid.eventId)
    if (existing) {
      if (
        existing.questionId === valid.questionId &&
        existing.rating === valid.rating &&
        existing.expectedRevision === valid.expectedRevision
      ) {
        pendingEvents = currentStored
        return { ok: true, event: existing }
      }
      return { ok: false, reason: 'invalid_event' }
    }

    if (currentStored.length >= maxQueueSize) {
      pendingEvents = currentStored
      return { ok: false, reason: 'queue_full' }
    }

    // Persist ONLY this event's independent key — never rewrite other tabs' events!
    if (!writePendingRecallReviewEvent(cleanUserId, valid, resolveStorage())) {
      return { ok: false, reason: 'storage_unavailable' }
    }

    pendingEvents = readStorageEvents()
    autoFlushPaused = false
    status = 'saving'
    errorMessage = null
    errorCode = null
    emit()
    notifyOtherTabs()

    scheduleFlush(pendingEvents.length >= batchSize)
    return { ok: true, event: valid }
  }

  async function recoverPending(): Promise<RecallReviewSyncSnapshot> {
    if (destroyed || accountMismatch) return getSnapshot()

    const prevSig = eventsSignature(pendingEvents)
    pendingEvents = readStorageEvents()
    if (eventsSignature(pendingEvents) !== prevSig) {
      emit()
    }

    if (pendingEvents.length > 0) {
      return flushAll()
    }
    return getSnapshot()
  }

  async function retry(): Promise<RecallReviewSyncSnapshot> {
    if (destroyed || accountMismatch) return getSnapshot()
    autoFlushPaused = false
    pendingEvents = readStorageEvents()
    if (pendingEvents.length === 0) {
      return getSnapshot()
    }
    return flushAll()
  }

  function flushBestEffort(): void {
    if (accountMismatch || inFlightPromise !== null) return
    pendingEvents = readStorageEvents()
    if (pendingEvents.length === 0) return
    clearDebounceTimer()

    const batch = pendingEvents.slice(0, batchSize)
    const sentByEventId = new Map(batch.map((ev) => [ev.eventId, ev]))
    const run = (async () => {
      inFlightCount = batch.length
      try {
        const res = await sendBatchOnce(batch, true)
        if (res.ok) {
          const confirmedIds = new Set<string>()
          const confirmedRevisionByQuestion = new Map<string, number>()
          for (const r of res.results) {
            if (r.ok) {
              confirmedIds.add(r.eventId)
              const sentEv = sentByEventId.get(r.eventId)
              if (sentEv && typeof r.revision === 'number' && Number.isInteger(r.revision)) {
                confirmedRevisionByQuestion.set(sentEv.questionId, r.revision)
              }
            }
          }
          if (confirmedIds.size > 0) {
            if (!destroyed) {
              applyConfirmedIds(confirmedIds, confirmedRevisionByQuestion)
            } else {
              const currentOwner = activeRecallControllersByUser.get(cleanUserId)
              if (currentOwner && currentOwner.controllerId !== controllerId) {
                currentOwner.reconcileExternalBatchOutcome(
                  confirmedIds,
                  confirmedRevisionByQuestion
                )
              } else {
                removeConfirmedFromStorageSafely(confirmedIds, confirmedRevisionByQuestion)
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

  // Cross-tab `storage` event listener + BroadcastChannel listener (always reconcile from storage)
  const globalWindow = (globalThis as unknown as { window?: StorageEventTargetLike }).window
  const resolvedEventTarget: StorageEventTargetLike | null =
    storageEventTarget !== undefined
      ? storageEventTarget
      : globalWindow && typeof globalWindow.addEventListener === 'function'
        ? globalWindow
        : null

  const handleStorageEvent = (event: { key: string | null }) => {
    if (destroyed || !cleanUserId) return
    if (
      event.key === null ||
      event.key === legacyStorageKey ||
      event.key.startsWith(userEventPrefix)
    ) {
      syncFromStorage()
    }
  }

  if (resolvedEventTarget && cleanUserId) {
    resolvedEventTarget.addEventListener('storage', handleStorageEvent)
  }

  const handleBroadcastMessage = (event: { data: unknown }) => {
    if (destroyed || !cleanUserId) return
    const data = event.data as { type?: unknown; userId?: unknown; senderId?: unknown } | null
    if (
      data &&
      data.type === 'recall-review-storage-changed' &&
      data.userId === cleanUserId &&
      data.senderId !== controllerId
    ) {
      // Treat cross-tab messages strictly as notifications; always reconcile from persisted storage
      syncFromStorage()
    }
  }

  if (broadcastChannel) {
    broadcastChannel.addEventListener('message', handleBroadcastMessage)
  }

  const handle: ActiveRecallControllerHandle = {
    controllerId,
    reconcileExternalBatchOutcome(confirmedIds, confirmedRevisionByQuestion, mismatchMessage) {
      if (!isActiveOwner()) return
      if (confirmedIds.size > 0) {
        applyConfirmedIds(confirmedIds, confirmedRevisionByQuestion)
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
    if (resolvedEventTarget && cleanUserId) {
      resolvedEventTarget.removeEventListener('storage', handleStorageEvent)
    }
    if (broadcastChannel) {
      broadcastChannel.removeEventListener('message', handleBroadcastMessage)
      try {
        broadcastChannel.close()
      } catch {
        // Ignore close errors
      }
      broadcastChannel = null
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
    syncFromStorage,
    enqueue,
    recoverPending,
    flushNow,
    flushAll,
    retry,
    flushBestEffort,
    destroy,
  }
}
