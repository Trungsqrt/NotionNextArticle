/**
 * lib/study/services/recall-service.ts - Active Recall + FSRS orchestration
 * ──────────────────────────────────────────────────────────────────────────
 * Coordinates due/new queue selection, explicit answer revelation, idempotent
 * review submission (`eventId`), optimistic concurrency checks (`expectedRevision`),
 * partial-failure reconciliation, server-authoritative bookmark/publication
 * eligibility checks, cross-account protection (`expectedUserId`), and `ts-fsrs`
 * scheduling.
 *
 * Persistence & Concurrency Architecture Note:
 * Notion does NOT provide native atomic compare-and-swap (CAS) or multi-database
 * ACID transactions. This service layers five safeguards:
 *   1. Shared distributed per-card lease lock (`withDistributedLock` ->
 *      `study:lock:card:${userId}::${questionId}`) combining an in-process mutex
 *      with an Upstash Redis lease, periodic Lua `PEXPIRE` heartbeat renewal,
 *      pre-write `lease.assertValid()` checks, and fail-closed Redis handling.
 *   2. Append-first `ReviewEvent` (immutable source of truth for idempotency).
 *   3. Pre-review reconciliation via indexed `findLatestByUserAndQuestion` for
 *      both missing and stale `FsrsCardState` records under the same held lease.
 *   4. `expectedRevision` + monotonic `updatedAt` checks (409 Conflict when
 *      reconciliation or another tab advances the card's revision).
 *   5. Server-authoritative published-question, published-exam, and bookmark
 *      eligibility verification before accepting any new review.
 *
 * Remaining Consistency Limitations:
 * - Redis lease locks + pre-write ownership assertions do NOT provide full ACID
 *   atomicity or fencing tokens in Notion across `ReviewEvent` and `FsrsCardState`.
 *   A severe process stall between `lease.assertValid()` and Notion's HTTP commit,
 *   or an uncertain HTTP timeout where Notion commits after the client disconnects,
 *   relies on `eventId` idempotency and `findLatestByUserAndQuestion` reconciliation
 *   on the next interaction.
 * - Bookmark mutations lock per `(userId, examId)` while FSRS reviews lock per
 *   `(userId, questionId)`. If a user unbookmarks a card concurrently right after
 *   `submitRecallReview` verifies the bookmark and before `ReviewEvent` commits,
 *   that in-flight review completes cleanly; this is benign because unbookmarking
 *   intentionally preserves FSRS state and review history while excluding the card
 *   from subsequent `getRecallQueue` loads.
 */

import type { StudyRepositories } from '../repositories'
import { ConcurrencyConflictError } from '../repositories'
import type {
  FsrsCardState,
  ReviewEvent,
  StudyQuestion,
  StudyQuestionPrompt,
  StudyRating,
} from '../types'
import { buildCardStateKey, toQuestionPrompt } from '../schemas'
import {
  DistributedLockLostError,
  DistributedLockUnavailableError,
  withDistributedLock,
  type DistributedLockLease,
  type DistributedLockOptions,
} from '../concurrency/distributed-lock'
import {
  previewAllRatings,
  scheduleCardReview,
  type RatingPreviewMap,
} from '../fsrs/scheduler'
import type { OptionFeedbackItem } from './grading'
import { listAllUserBookmarks } from './bookmark-service'
import { createUpcomingReviewBucketClassifier } from '../timezone'

export type RecallServiceErrorCode =
  | 'ACCOUNT_MISMATCH'
  | 'QUESTION_NOT_AVAILABLE'
  | 'EXAM_NOT_AVAILABLE'
  | 'QUESTION_NOT_BOOKMARKED'
  | 'BOOKMARKS_NOT_CONFIGURED'
  | 'BOOKMARK_STORAGE_UNAVAILABLE'

export class RecallServiceError extends Error {
  readonly status: number
  readonly code: RecallServiceErrorCode

  constructor(message: string, status: number, code: RecallServiceErrorCode) {
    super(message)
    this.name = 'RecallServiceError'
    this.status = status
    this.code = code
  }
}

export class EventIdConflictError extends Error {
  readonly code = 'EVENT_ID_CONFLICT'
  constructor(
    public readonly eventId: string,
    public readonly reason: string
  ) {
    super(`Review eventId "${eventId}" conflicts with an existing review: ${reason}`)
    this.name = 'EventIdConflictError'
  }
}

/**
 * Validates optional client-supplied `expectedUserId` against the authenticated
 * server session user ID. Never uses `expectedUserId` as the authoritative identity.
 * When `expectedUserId` is omitted (`undefined`), the request proceeds under
 * `authenticatedUserId` for backward compatibility with server/CLI callers.
 */
export function verifyExpectedRecallUser(
  authenticatedUserId: string,
  expectedUserId?: string
): void {
  if (expectedUserId === undefined) return
  if (typeof expectedUserId !== 'string' || expectedUserId.trim() !== authenticatedUserId) {
    throw new RecallServiceError(
      'Signed-in account changed. Please refresh Active Recall.',
      403,
      'ACCOUNT_MISMATCH'
    )
  }
}

function buildCardLockKey(cardKey: string): string {
  return `study:lock:card:${cardKey}`
}

function doesCardMatchEventResult(state: FsrsCardState, event: ReviewEvent): boolean {
  return (
    state.updatedAt === event.reviewedAt &&
    state.due === event.resultingState.due &&
    state.card.reps === event.resultingState.reps &&
    state.card.lapses === event.resultingState.lapses &&
    state.card.state === event.resultingState.state
  )
}

function isStateStaleRelativeToEvent(
  state: FsrsCardState | null,
  event: ReviewEvent
): boolean {
  if (!state) return true
  const stateMs = Date.parse(state.updatedAt)
  const eventMs = Date.parse(event.reviewedAt)
  if (Number.isNaN(stateMs) || Number.isNaN(eventMs)) return false
  if (stateMs < eventMs) return true
  if (stateMs > eventMs) return false
  // Same-millisecond timestamp: only treat as stale if CardState does not yet
  // reflect the event's resulting transition and has fewer completed reps.
  return !doesCardMatchEventResult(state, event) && state.card.reps < event.resultingState.reps
}

async function saveReconciledCardStateUnderLease(params: {
  cardKey: string
  userId: string
  questionId: string
  existingState: FsrsCardState | null
  authoritativeEvent: ReviewEvent
  repos: StudyRepositories
  lease: DistributedLockLease
}): Promise<FsrsCardState> {
  const { cardKey, userId, questionId, existingState, authoritativeEvent, repos, lease } = params
  const baseRevision = existingState?.revision ?? 0
  lease.assertValid()
  return repos.cardStates.save(
    {
      stateKey: cardKey,
      userId,
      questionId,
      card: authoritativeEvent.resultingState,
      due: authoritativeEvent.resultingState.due,
      lastReview: authoritativeEvent.resultingState.lastReview,
      revision: baseRevision + 1,
      schedulerVersion: authoritativeEvent.schedulerVersion,
      parametersVersion: authoritativeEvent.parametersVersion,
      updatedAt: authoritativeEvent.reviewedAt,
    },
    { expectedRevision: baseRevision }
  )
}

async function reconcileCardStateUnderLease(
  userId: string,
  questionId: string,
  repos: StudyRepositories,
  lease: DistributedLockLease,
  preloaded?: {
    existingState: FsrsCardState | null
    latestEvent: ReviewEvent | null
  }
): Promise<{ state: FsrsCardState | null; reconciled: boolean }> {
  const cardKey = buildCardStateKey(userId, questionId)
  const [existingState, latestEvent] = preloaded
    ? [preloaded.existingState, preloaded.latestEvent]
    : await Promise.all([
      repos.cardStates.findByUserAndQuestion(userId, questionId),
      repos.reviewEvents.findLatestByUserAndQuestion(userId, questionId),
    ])

  if (!latestEvent || !isStateStaleRelativeToEvent(existingState, latestEvent)) {
    return { state: existingState, reconciled: false }
  }

  const reconciledState = await saveReconciledCardStateUnderLease({
    cardKey,
    userId,
    questionId,
    existingState,
    authoritativeEvent: latestEvent,
    repos,
    lease,
  })
  return { state: reconciledState, reconciled: true }
}

/**
 * Deterministic, idempotent reconciliation for a single (userId, questionId) card.
 * Uses O(1) indexed lookup (`findLatestByUserAndQuestion`) so it works for users
 * with thousands of reviews without scanning full history. Never overwrites a
 * newer card state with an older review event.
 */
export async function reconcileCardStateForQuestion(
  userId: string,
  questionId: string,
  repos: StudyRepositories,
  lockOptions?: DistributedLockOptions
): Promise<{ state: FsrsCardState | null; reconciled: boolean }> {
  const cardKey = buildCardStateKey(userId, questionId)
  return withDistributedLock(
    buildCardLockKey(cardKey),
    (lease) => reconcileCardStateUnderLease(userId, questionId, repos, lease),
    lockOptions
  )
}

export type RecallQueueMode = 'normal' | 'early'

export type RecallQueueBucket = 'due' | 'new' | 'upcoming'

export interface RecallQueueItem {
  prompt: StudyQuestionPrompt
  bucket: RecallQueueBucket
  revision: number
  state: string
  reps: number
  lapses: number
  due: string | null
  ratingPreviews: RatingPreviewMap
}

export interface RecallUpcomingReviews {
  laterToday: number
  tomorrow: number
  next3Days: number
  next7Days: number
  later: number
}

export interface RecallQueueResponse {
  mode?: RecallQueueMode
  items: RecallQueueItem[]
  dueCount: number
  newCount: number
  totalAvailable: number
  bookmarkedCount: number
  upcomingReviews: RecallUpcomingReviews
}

const MAX_BOOKMARK_IDS_PER_REQUEST = 500
const MAX_QUESTION_ID_LENGTH = 128

function normalizeBookmarkedIds(ids?: readonly string[]): Set<string> {
  const set = new Set<string>()
  if (!Array.isArray(ids)) return set
  for (const raw of ids) {
    if (set.size >= MAX_BOOKMARK_IDS_PER_REQUEST) break
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (trimmed.length > 0 && trimmed.length <= MAX_QUESTION_ID_LENGTH) {
      set.add(trimmed)
    }
  }
  return set
}

export interface RevealedRecallAnswer {
  questionId: string
  correctOptionIds: string[]
  explanation: string
  optionFeedback: OptionFeedbackItem[]
}

export interface SubmitRecallReviewResult {
  duplicate: boolean
  reconciled: boolean
  cardState: FsrsCardState
  event: ReviewEvent
  intervalLabel: string
}

export async function getRecallQueue(
  userId: string,
  repos: StudyRepositories,
  options?: {
    examId?: string
    limit?: number
    mode?: RecallQueueMode
    nowIso?: string
    bookmarkedQuestionIds?: readonly string[]
    expectedUserId?: string
    /** Optional client IANA timezone for local calendar-day bucketing of upcomingReviews; defaults to UTC */
    timeZone?: string
  }
): Promise<RecallQueueResponse> {
  verifyExpectedRecallUser(userId, options?.expectedUserId)
  const queueMode: RecallQueueMode = options?.mode === 'early' ? 'early' : 'normal'
  const nowIso = options?.nowIso || new Date().toISOString()
  const nowMs = Date.parse(nowIso)
  const limit = Math.min(Math.max(options?.limit ?? 20, 1), 100)
  const upcomingReviews: RecallUpcomingReviews = {
    laterToday: 0,
    tomorrow: 0,
    next3Days: 0,
    next7Days: 0,
    later: 0,
  }

  // Bookmark-only Active Recall: never auto-include unbookmarked published questions.
  // Use server-side Study Bookmarks by default when `bookmarkedQuestionIds` is not explicitly supplied.
  let rawBookmarkedIds: readonly string[] | undefined = options?.bookmarkedQuestionIds
  let bookmarksByExam: Record<string, string[]> | null = null
  if (rawBookmarkedIds === undefined && repos.bookmarks) {
    const loaded = await listAllUserBookmarks(userId, repos, { examId: options?.examId })
    rawBookmarkedIds = loaded.questionIds
    bookmarksByExam = loaded.bookmarksByExam
  }

  const bookmarkedSet = normalizeBookmarkedIds(rawBookmarkedIds)
  if (bookmarkedSet.size === 0) {
    return {
      mode: queueMode,
      items: [],
      dueCount: 0,
      newCount: 0,
      totalAvailable: 0,
      bookmarkedCount: 0,
      upcomingReviews,
    }
  }

  // Restrict exam & question loading strictly to published exam collections that contain bookmarks
  const bookmarkedExamIds = bookmarksByExam
    ? Object.keys(bookmarksByExam).filter((id) => (bookmarksByExam![id]?.length ?? 0) > 0)
    : null

  const loadRelevantPublishedExams = async () => {
    if (options?.examId) {
      if (bookmarkedExamIds && !bookmarkedExamIds.includes(options.examId)) {
        return []
      }
      const exam = await repos.exams.findByExamId(options.examId)
      return exam && exam.status === 'published' ? [exam] : []
    }
    if (bookmarkedExamIds && bookmarkedExamIds.length === 1) {
      const exam = await repos.exams.findByExamId(bookmarkedExamIds[0])
      return exam && exam.status === 'published' ? [exam] : []
    }
    const published = await repos.exams.list({ status: 'published' })
    if (!bookmarkedExamIds) return published
    const allowedExamSet = new Set(bookmarkedExamIds)
    return published.filter((exam) => allowedExamSet.has(exam.examId))
  }

  // Only read published exams with bookmarks and current card states - never scan full review history
  const [exams, userStates] = await Promise.all([
    loadRelevantPublishedExams(),
    repos.cardStates.listByUser(userId),
  ])

  if (exams.length === 0) {
    return {
      mode: queueMode,
      items: [],
      dueCount: 0,
      newCount: 0,
      totalAvailable: 0,
      bookmarkedCount: 0,
      upcomingReviews,
    }
  }

  const stateByQuestion = new Map<string, FsrsCardState>()
  for (const st of userStates) {
    stateByQuestion.set(st.questionId, st)
  }

  // Load questions only from published exams containing bookmarks (reuses published content cache)
  const questionLists = await Promise.all(
    exams.map((exam) => repos.questions.listByExamId(exam.examId, { status: 'published' }))
  )
  const allQuestions: StudyQuestion[] = questionLists.flat()

  // Validate bookmarked question IDs against published questions in the selected exam scope,
  // strictly before applying queue limits and computing rating previews.
  const bookmarkedByExamSets = bookmarksByExam
    ? new Map(
      Object.entries(bookmarksByExam).map(([eId, qIds]) => [eId, normalizeBookmarkedIds(qIds)])
    )
    : null
  const bookmarkedQuestions = allQuestions.filter((q) =>
    bookmarkedByExamSets
      ? Boolean(bookmarkedByExamSets.get(q.examId)?.has(q.questionId))
      : bookmarkedSet.has(q.questionId)
  )

  const { classify: classifyDue } = createUpcomingReviewBucketClassifier(
    nowMs,
    options?.timeZone
  )

  const dueEntries: Array<{ question: StudyQuestion; state: FsrsCardState; dueMs: number }> = []
  const newEntries: Array<{ question: StudyQuestion }> = []
  const upcomingEntries: Array<{ question: StudyQuestion; state: FsrsCardState; dueMs: number }> = []

  for (const q of bookmarkedQuestions) {
    const st = stateByQuestion.get(q.questionId)
    if (!st || st.card.reps === 0 || st.card.state === 'New') {
      newEntries.push({ question: q })
    } else {
      const dueMs = Date.parse(st.due)
      if (!Number.isNaN(dueMs)) {
        const bucket = classifyDue(dueMs)
        if (bucket === 'due') {
          dueEntries.push({ question: q, state: st, dueMs })
        } else {
          upcomingReviews[bucket] += 1
          upcomingEntries.push({ question: q, state: st, dueMs })
        }
      }
    }
  }

  const items: RecallQueueItem[] = []

  if (queueMode === 'early') {
    // Voluntary early-review queue: ONLY previously reviewed bookmarked cards whose due date
    // is strictly in the future, ordered earliest due date first.
    upcomingEntries.sort((a, b) => a.dueMs - b.dueMs)
    const selectedUpcoming = upcomingEntries.slice(0, limit)

    for (const entry of selectedUpcoming) {
      const ratingPreviews = await previewAllRatings({
        cardId: entry.question.questionId,
        current: entry.state.card,
        nowIso,
      })
      items.push({
        prompt: toQuestionPrompt(entry.question),
        bucket: 'upcoming',
        revision: entry.state.revision,
        state: entry.state.card.state,
        reps: entry.state.card.reps,
        lapses: entry.state.card.lapses,
        due: entry.state.due,
        ratingPreviews,
      })
    }

    return {
      mode: 'early',
      items,
      dueCount: dueEntries.length,
      newCount: newEntries.length,
      totalAvailable: upcomingEntries.length,
      bookmarkedCount: bookmarkedQuestions.length,
      upcomingReviews,
    }
  }

  // Normal scheduled queue: due cards ordered earliest due first, followed by bookmarked new cards
  dueEntries.sort((a, b) => a.dueMs - b.dueMs)

  const selectedDue = dueEntries.slice(0, limit)
  const remainingSlots = Math.max(0, limit - selectedDue.length)
  const selectedNew = newEntries.slice(0, remainingSlots)

  for (const entry of selectedDue) {
    const ratingPreviews = await previewAllRatings({
      cardId: entry.question.questionId,
      current: entry.state.card,
      nowIso,
    })
    items.push({
      prompt: toQuestionPrompt(entry.question),
      bucket: 'due',
      revision: entry.state.revision,
      state: entry.state.card.state,
      reps: entry.state.card.reps,
      lapses: entry.state.card.lapses,
      due: entry.state.due,
      ratingPreviews,
    })
  }

  for (const entry of selectedNew) {
    const existingNew = stateByQuestion.get(entry.question.questionId) || null
    const ratingPreviews = await previewAllRatings({
      cardId: entry.question.questionId,
      current: existingNew?.card || null,
      nowIso,
    })
    items.push({
      prompt: toQuestionPrompt(entry.question),
      bucket: 'new',
      revision: existingNew?.revision ?? 0,
      state: 'New',
      reps: 0,
      lapses: 0,
      due: null,
      ratingPreviews,
    })
  }

  return {
    mode: 'normal',
    items,
    dueCount: dueEntries.length,
    newCount: newEntries.length,
    totalAvailable: dueEntries.length + newEntries.length,
    bookmarkedCount: bookmarkedQuestions.length,
    upcomingReviews,
  }
}

export async function revealRecallAnswer(
  questionId: string,
  repos: StudyRepositories,
  options?: {
    authenticatedUserId?: string
    expectedUserId?: string
  }
): Promise<RevealedRecallAnswer | null> {
  if (options?.authenticatedUserId !== undefined) {
    verifyExpectedRecallUser(options.authenticatedUserId, options.expectedUserId)
  }

  const question = await repos.questions.findByQuestionId(questionId)
  if (!question || question.status !== 'published') return null

  const exam = await repos.exams.findByExamId(question.examId)
  if (!exam || exam.status !== 'published') return null

  const optionFeedback: OptionFeedbackItem[] = question.options
    .filter((o) => typeof o.feedback === 'string' && o.feedback.trim().length > 0)
    .map((o) => ({ optionId: o.id, feedback: o.feedback!.trim() }))

  return {
    questionId: question.questionId,
    correctOptionIds: [...question.correctOptionIds],
    explanation: question.explanation,
    optionFeedback,
  }
}

export async function submitRecallReview(
  input: {
    userId: string
    questionId: string
    rating: StudyRating
    eventId: string
    expectedRevision?: number
    expectedUserId?: string
    nowIso?: string
    lockOptions?: DistributedLockOptions
  },
  repos: StudyRepositories
): Promise<SubmitRecallReviewResult> {
  verifyExpectedRecallUser(input.userId, input.expectedUserId)

  const cardKey = buildCardStateKey(input.userId, input.questionId)
  return withDistributedLock(
    buildCardLockKey(cardKey),
    async (lease) => {
      const nowIso = input.nowIso || new Date().toISOString()

      // 1. Read existingEvent, storedState, latestEvent (indexed pageSize=1), and question (warm cache)
      //    together under the held card lease so both duplicate retries and stale/missing CardState
      //    recovery execute without nested lock acquisition.
      const [existingEvent, storedState, latestEvent, question] = await Promise.all([
        repos.reviewEvents.findByEventId(input.eventId),
        repos.cardStates.findByUserAndQuestion(input.userId, input.questionId),
        repos.reviewEvents.findLatestByUserAndQuestion(input.userId, input.questionId),
        repos.questions.findByQuestionId(input.questionId),
      ])

      if (existingEvent) {
        if (existingEvent.userId !== input.userId) {
          throw new EventIdConflictError(input.eventId, 'event belongs to another user')
        }
        if (
          existingEvent.questionId !== input.questionId ||
          existingEvent.rating !== input.rating
        ) {
          throw new EventIdConflictError(
            input.eventId,
            'eventId was already used for a different question or rating'
          )
        }

        // Preserve idempotent recovery of previously accepted reviews even if the
        // question was subsequently unbookmarked. Pick the newest authoritative event
        // so a stale retry can NEVER overwrite a newer card state.
        const authoritativeEvent =
          latestEvent && Date.parse(latestEvent.reviewedAt) >= Date.parse(existingEvent.reviewedAt)
            ? latestEvent
            : existingEvent

        if (isStateStaleRelativeToEvent(storedState, authoritativeEvent)) {
          const reconciledState = await saveReconciledCardStateUnderLease({
            cardKey,
            userId: input.userId,
            questionId: authoritativeEvent.questionId,
            existingState: storedState,
            authoritativeEvent,
            repos,
            lease,
          })
          return {
            duplicate: false,
            reconciled: true,
            cardState: reconciledState,
            event: existingEvent,
            intervalLabel: '',
          }
        }

        return {
          duplicate: true,
          reconciled: false,
          cardState: storedState!,
          event: existingEvent,
          intervalLabel: '',
        }
      }

      // 2. Reconcile any missing or stale CardState from the latest committed ReviewEvent
      //    BEFORE evaluating expectedRevision or computing a new FSRS transition.
      const reconciliation = await reconcileCardStateUnderLease(
        input.userId,
        input.questionId,
        repos,
        lease,
        { existingState: storedState, latestEvent }
      )
      const effectiveState = reconciliation.state
      const currentRevision = effectiveState?.revision ?? 0

      // If reconciliation (or another tab/device) advanced the revision away from
      // what the client expected, return a 409 conflict so the client refreshes
      // rather than silently submitting a review against a different card state.
      if (
        typeof input.expectedRevision === 'number' &&
        input.expectedRevision !== currentRevision
      ) {
        throw new ConcurrencyConflictError(
          cardKey,
          input.expectedRevision,
          currentRevision
        )
      }

      // Never allow an older review timestamp to overwrite a newer persisted card state
      if (effectiveState && Date.parse(nowIso) < Date.parse(effectiveState.updatedAt)) {
        throw new ConcurrencyConflictError(cardKey, currentRevision, currentRevision)
      }

      // 3. Enforce server-authoritative Active Recall eligibility before accepting a NEW review:
      //    published question + published parent exam + active user bookmark.
      if (!question || question.status !== 'published') {
        throw new RecallServiceError(
          'Question not found or unavailable.',
          404,
          'QUESTION_NOT_AVAILABLE'
        )
      }

      const exam = await repos.exams.findByExamId(question.examId)
      if (!exam || exam.status !== 'published') {
        throw new RecallServiceError(
          'Exam collection not found or unavailable.',
          404,
          'EXAM_NOT_AVAILABLE'
        )
      }

      if (!repos.bookmarks) {
        throw new RecallServiceError(
          'Study Bookmarks database is not configured.',
          503,
          'BOOKMARKS_NOT_CONFIGURED'
        )
      }

      let bookmarkRecord
      try {
        bookmarkRecord = await repos.bookmarks.findByUserAndExam(input.userId, question.examId)
      } catch {
        throw new RecallServiceError(
          'Unable to verify bookmark status right now.',
          503,
          'BOOKMARK_STORAGE_UNAVAILABLE'
        )
      }

      if (!bookmarkRecord || !bookmarkRecord.questionIds.includes(question.questionId)) {
        throw new RecallServiceError(
          'Question is not bookmarked for Active Recall.',
          409,
          'QUESTION_NOT_BOOKMARKED'
        )
      }

      // 4. Compute next FSRS-6 state using ts-fsrs from the authoritative reconciled state
      const scheduled = await scheduleCardReview({
        cardId: input.questionId,
        previous: effectiveState?.card ?? null,
        rating: input.rating,
        nowIso,
      })

      // 5. Verify lease validity and append immutable ReviewEvent FIRST
      const reviewEvent: ReviewEvent = {
        eventId: input.eventId,
        userId: input.userId,
        questionId: input.questionId,
        reviewedAt: nowIso,
        rating: input.rating,
        previousState: scheduled.previous,
        resultingState: scheduled.resulting,
        schedulerVersion: scheduled.schedulerVersion,
        parametersVersion: scheduled.parametersVersion,
      }

      lease.assertValid()
      const appended = await repos.reviewEvents.appendIfNotExists(reviewEvent, {
        skipExistenceCheck: true,
      })
      if (!appended.created) {
        if (
          appended.event.userId !== input.userId ||
          appended.event.questionId !== input.questionId ||
          appended.event.rating !== input.rating
        ) {
          throw new EventIdConflictError(
            input.eventId,
            'concurrent submission reused eventId with different payload'
          )
        }
        const latestState = await repos.cardStates.findByUserAndQuestion(
          input.userId,
          input.questionId
        )
        if (latestState && !isStateStaleRelativeToEvent(latestState, appended.event)) {
          return {
            duplicate: true,
            reconciled: false,
            cardState: latestState,
            event: appended.event,
            intervalLabel: '',
          }
        }
      }

      // 6. Verify lease validity and persist updated FSRS card state with incremented revision
      const effectiveResulting = appended.event.resultingState
      const effectiveReviewedAt = appended.event.reviewedAt
      const nextCardState: FsrsCardState = {
        stateKey: cardKey,
        userId: input.userId,
        questionId: input.questionId,
        card: effectiveResulting,
        due: effectiveResulting.due,
        lastReview: effectiveResulting.lastReview,
        revision: currentRevision + 1,
        schedulerVersion: appended.event.schedulerVersion,
        parametersVersion: appended.event.parametersVersion,
        updatedAt: effectiveReviewedAt,
      }

      lease.assertValid()
      const savedState = await repos.cardStates.save(nextCardState, {
        expectedRevision: currentRevision,
      })

      return {
        duplicate: !appended.created,
        reconciled: reconciliation.reconciled || !appended.created,
        cardState: savedState,
        event: appended.event,
        intervalLabel: scheduled.intervalLabel,
      }
    },
    input.lockOptions
  )
}

export interface ClassifiedRecallReviewError {
  status: number
  code: string
  error: string
  expectedRevision?: number
  actualRevision?: number
}

/**
 * Shared server-side error classification for both single-event (`/api/study/recall/review`)
 * and batch (`/api/study/recall/review/batch`) endpoints.
 *
 * Crucially distinguishes `ConcurrencyConflictError` into:
 * - `LOCK_CONTENTION` (503) for distributed lock acquisition timeouts (-1, -1)
 * - `EVENT_PERSISTED_RECONCILIATION_REQUIRED` (409) when `ReviewEvent` was already appended
 *   for this user/question/rating and only CardState reconciliation is needed
 * - `EVENT_ID_CONFLICT` (409) when `eventId` exists for a different user/question/rating
 *   (without leaking any details about other users' events)
 * - `REVISION_STALE_BEFORE_APPEND` (409) when no `ReviewEvent` exists and revision is stale
 * - `CONFLICT_OUTCOME_UNCERTAIN` (503) when verifying event existence itself fails
 */
export async function classifyRecallReviewError(
  item: {
    eventId: string
    questionId: string
    rating: string
  },
  userId: string,
  err: unknown,
  repos: StudyRepositories
): Promise<ClassifiedRecallReviewError> {
  if (err instanceof RecallServiceError) {
    return {
      status: err.status,
      code: err.code,
      error: err.message,
    }
  }
  if (err instanceof ConcurrencyConflictError) {
    if (err.expectedRevision === -1 && err.actualRevision === -1) {
      return {
        status: 503,
        code: 'LOCK_CONTENTION',
        error: 'Review is temporarily locked by another request. Please retry.',
      }
    }

    try {
      const existingEvent = await repos.reviewEvents.findByEventId(item.eventId)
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
            status: 409,
            code: 'EVENT_PERSISTED_RECONCILIATION_REQUIRED',
            error: 'Review was recorded and requires card state reconciliation. Retrying.',
            expectedRevision: validExpectedRev,
            actualRevision: validActualRev,
          }
        }
        return {
          status: 409,
          code: 'EVENT_ID_CONFLICT',
          error: 'Review event ID conflicts with a previous submission.',
        }
      }

      return {
        status: 409,
        code: 'REVISION_STALE_BEFORE_APPEND',
        error: 'This card was updated on another device or tab. Please refresh the queue.',
        expectedRevision: validExpectedRev,
        actualRevision: validActualRev,
      }
    } catch {
      return {
        status: 503,
        code: 'CONFLICT_OUTCOME_UNCERTAIN',
        error: 'Could not verify whether your review was saved. Please retry.',
      }
    }
  }
  if (err instanceof DistributedLockLostError) {
    return {
      status: 409,
      code: err.code,
      error: 'Review lock expired before completion. Please retry.',
    }
  }
  if (err instanceof EventIdConflictError) {
    return {
      status: 409,
      code: err.code,
      error: 'Review event ID conflicts with a previous submission.',
    }
  }
  if (err instanceof DistributedLockUnavailableError) {
    return {
      status: 503,
      code: err.code,
      error: 'Review synchronization is temporarily unavailable. Please retry.',
    }
  }
  return {
    status: 503,
    code: 'PERSISTENCE_FAILED',
    error: 'Unable to save review right now.',
  }
}
