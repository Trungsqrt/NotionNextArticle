'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import type { StudyRating } from '../../../lib/study/types'
import type {
  RecallQueueBucket,
  RecallQueueItem,
  RecallQueueMode,
  RecallQueueResponse,
  RecallUpcomingReviews,
  RevealedRecallAnswer,
} from '../../../lib/study/services/recall-service'
import {
  applyOptimisticRecallRemoval,
  computeRecallQueueFetchLimit,
  filterPendingRemovedRecallQueue,
  type RecallBookmarkSyncSummary,
  type RecallCounts,
  type RecallRemovalEntry,
} from '../../../lib/study/recall-removal'
import {
  createPendingFallbackReviewStore,
  createRecallCardRateGuard,
  createRecallReviewSyncController,
  filterPendingReviewedRecallQueue,
  submitFallbackRecallReviewWithRecovery,
  type PendingFallbackReviewStore,
  type RecallCardRateGuard,
  type RecallCardRateGuardState,
  type RecallReviewSyncController,
} from '../../../lib/study/recall-review-sync'
import { getBrowserTimeZone } from '../../../lib/study/timezone'
import { useRecallBookmarks } from './useRecallBookmarks'

export { createRecallCardRateGuard, type RecallCardRateGuard, type RecallCardRateGuardState }

export type RecallQueueStatus = 'loading' | 'refreshing' | 'error' | 'loaded'

const EMPTY_UPCOMING: RecallUpcomingReviews = {
  laterToday: 0,
  tomorrow: 0,
  next3Days: 0,
  next7Days: 0,
  later: 0,
}

export interface UseRecallSessionParams {
  userId: string
  examIdFilter: string
}

export interface RecallSessionState {
  // Queue & session progress
  queueMode: RecallQueueMode
  queue: RecallQueueItem[]
  counts: RecallCounts
  upcomingReviews: RecallUpcomingReviews
  upcomingTotal: number
  earlyRemainingCount: number
  currentIdx: number
  currentItem: RecallQueueItem | null
  completedCount: number
  queueStatus: RecallQueueStatus
  isRefreshing: boolean
  practiceHref: string

  // Active card interaction state
  showChoices: boolean
  revealed: RevealedRecallAnswer | null
  loadingReveal: boolean
  submittingRating: StudyRating | null
  hasPendingUncertainFallback: boolean
  error: string

  // Bookmark sync status across exams
  bookmarkSyncSummary: RecallBookmarkSyncSummary

  // Actions
  loadQueue: () => Promise<void>
  startEarlyReview: () => void
  returnToNormalQueue: () => void
  toggleChoices: () => void
  handleReveal: () => Promise<void>
  handleRate: (rating: StudyRating) => Promise<void>
  handleRemoveFromRecall: () => void
  retryBookmarkSync: () => void
  dismissError: () => void
}

/**
 * Coordinates the Active Recall review session: queue loading/refreshing with
 * stale-response guards, idempotent FSRS review submission, server answer
 * reveal, optimistic removal, and cross-exam bookmark sync recovery.
 */
export function useRecallSession({
  userId,
  examIdFilter,
}: UseRecallSessionParams): RecallSessionState {
  const [queueMode, setQueueMode] = useState<RecallQueueMode>('normal')
  const [queue, setQueue] = useState<RecallQueueItem[]>([])
  const [counts, setCounts] = useState<RecallCounts>({
    due: 0,
    newCards: 0,
    bookmarked: 0,
  })
  const [upcomingReviews, setUpcomingReviews] =
    useState<RecallUpcomingReviews>(EMPTY_UPCOMING)
  const [earlyRemainingCount, setEarlyRemainingCount] = useState(0)
  const [currentIdx, setCurrentIdx] = useState(0)
  const [completedCount, setCompletedCount] = useState(0)

  const [showChoices, setShowChoices] = useState(false)
  const [revealed, setRevealed] = useState<RevealedRecallAnswer | null>(null)
  const [queueStatus, setQueueStatus] = useState<RecallQueueStatus>('loading')
  const [loadingReveal, setLoadingReveal] = useState(false)
  const [submittingRating, setSubmittingRating] = useState<StudyRating | null>(null)
  const [error, setError] = useState('')
  const [cardViewId, setCardViewId] = useState(0)

  // Synchronous per-card-view rate lock + eventId/questionId identity guard (single source of truth)
  const cardRateGuardRef = useRef<RecallCardRateGuard>(createRecallCardRateGuard())
  // In-memory retention for uncertain synchronous fallback reviews (when LocalStorage is unavailable)
  const pendingFallbackStoreRef = useRef<PendingFallbackReviewStore>(
    createPendingFallbackReviewStore()
  )
  const [, setPendingFallbackVersion] = useState(0)
  const currentQuestionIdRef = useRef<string | null>(null)
  const queueModeRef = useRef<RecallQueueMode>('normal')
  // Session-scoped exclusion set preventing early-reviewed cards from reappearing
  // within the same early-review session on refresh or subsequent batch loads.
  const earlyCompletedQuestionIdsRef = useRef<Set<string>>(new Set())
  const hasLoadedOnceRef = useRef(false)
  const activeUserIdRef = useRef<string>(userId)
  const accountMismatchRef = useRef(false)

  // Separate request lifecycles: queue loads, answer reveals, and synchronous fallback
  // never cancel or interfere with background batched review synchronization.
  const queueAbortRef = useRef<AbortController | null>(null)
  const queueSeqRef = useRef(0)
  const revealAbortRef = useRef<AbortController | null>(null)
  const revealSeqRef = useRef(0)
  const revealLockRef = useRef(false)
  const syncFallbackAbortRef = useRef<AbortController | null>(null)
  const syncFallbackSeqRef = useRef(0)
  const reviewSyncRef = useRef<RecallReviewSyncController | null>(null)
  const reviewSyncUserIdRef = useRef<string>('')

  const {
    bookmarkSyncSummary,
    recoverPendingBookmarkOps,
    beginQueueRequest,
    getExcludedEntriesForRequest,
    enqueueRemoval,
    retryBookmarkSync,
  } = useRecallBookmarks({ userId, examIdFilter })

  const haltForAccountMismatch = useCallback((message?: string) => {
    accountMismatchRef.current = true
    pendingFallbackStoreRef.current.clearAllForAccountChange()
    setPendingFallbackVersion((v) => v + 1)
    queueAbortRef.current?.abort()
    revealAbortRef.current?.abort()
    syncFallbackAbortRef.current?.abort()
    queueSeqRef.current += 1
    revealSeqRef.current += 1
    syncFallbackSeqRef.current += 1
    revealLockRef.current = false
    hasLoadedOnceRef.current = false
    currentQuestionIdRef.current = null
    queueModeRef.current = 'normal'
    earlyCompletedQuestionIdsRef.current = new Set()
    setCardViewId(cardRateGuardRef.current.resetForNewCardView(null))
    setLoadingReveal(false)
    setSubmittingRating(null)
    setQueueMode('normal')
    setQueue([])
    setCounts({ due: 0, newCards: 0, bookmarked: 0 })
    setUpcomingReviews(EMPTY_UPCOMING)
    setEarlyRemainingCount(0)
    setCurrentIdx(0)
    setShowChoices(false)
    setRevealed(null)
    setQueueStatus('error')
    setError(
      message || 'Signed-in account changed in another tab. Reload the page to continue.'
    )
  }, [])

  const getOrCreateReviewSync = useCallback(
    (targetUserId: string): RecallReviewSyncController => {
      if (reviewSyncRef.current && reviewSyncUserIdRef.current === targetUserId) {
        return reviewSyncRef.current
      }
      reviewSyncRef.current?.destroy()
      const controller = createRecallReviewSyncController({
        userId: targetUserId,
        onStateChange: (snapshot) => {
          if (activeUserIdRef.current !== targetUserId) return
          if (snapshot.accountMismatch) {
            haltForAccountMismatch(snapshot.errorMessage || undefined)
            return
          }
          if (snapshot.status === 'not_synced' && snapshot.errorMessage) {
            setError(snapshot.errorMessage)
          }
        },
      })
      reviewSyncRef.current = controller
      reviewSyncUserIdRef.current = targetUserId
      return controller
    },
    [haltForAccountMismatch]
  )

  // Reset stale session state immediately if the server-rendered userId prop changes
  useEffect(() => {
    if (activeUserIdRef.current !== userId) {
      activeUserIdRef.current = userId
      accountMismatchRef.current = false
      pendingFallbackStoreRef.current.clearAllForAccountChange()
      setPendingFallbackVersion((v) => v + 1)
      hasLoadedOnceRef.current = false
      currentQuestionIdRef.current = null
      queueModeRef.current = 'normal'
      earlyCompletedQuestionIdsRef.current = new Set()
      queueAbortRef.current?.abort()
      revealAbortRef.current?.abort()
      syncFallbackAbortRef.current?.abort()
      queueSeqRef.current += 1
      revealSeqRef.current += 1
      syncFallbackSeqRef.current += 1
      revealLockRef.current = false
      setCardViewId(cardRateGuardRef.current.resetForNewCardView(null))
      setQueueMode('normal')
      setQueue([])
      setEarlyRemainingCount(0)
      setShowChoices(false)
      setRevealed(null)
      setError('')
    }
  }, [userId])

  // Manage RecallReviewSyncController lifecycle & passive browser flush/retry triggers per user
  useEffect(() => {
    const controller = getOrCreateReviewSync(userId)

    function handleOnline() {
      if (accountMismatchRef.current || activeUserIdRef.current !== userId) return
      void controller.retry()
    }
    function handleVisibilityChange() {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        controller.flushBestEffort()
      }
    }
    function handlePageHide() {
      controller.flushBestEffort()
    }

    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline)
      window.addEventListener('pagehide', handlePageHide)
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline)
        window.removeEventListener('pagehide', handlePageHide)
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
      controller.destroy()
      if (reviewSyncRef.current === controller) {
        reviewSyncRef.current = null
        reviewSyncUserIdRef.current = ''
      }
    }
  }, [userId, getOrCreateReviewSync])

  const loadQueueInternal = useCallback(
    async (options?: { skipPreFlush?: boolean; modeOverride?: RecallQueueMode }) => {
      if (accountMismatchRef.current) {
        // Avoid automatic retry loops with a stale userId prop; reload only on explicit user retry
        if (typeof window !== 'undefined') {
          window.location.reload()
        }
        return
      }

      // Abort in-flight queue load and answer reveal, but NEVER abort pending review sync
      queueAbortRef.current?.abort()
      revealAbortRef.current?.abort()
      revealSeqRef.current += 1
      revealLockRef.current = false
      setLoadingReveal(false)

      const controller = new AbortController()
      queueAbortRef.current = controller
      const seq = ++queueSeqRef.current
      const requestUserId = userId
      const scopeFilter = examIdFilter || undefined
      const activeMode: RecallQueueMode = options?.modeOverride ?? queueModeRef.current
      const reviewSync = getOrCreateReviewSync(requestUserId)

      // Discover & recover any persisted pending bookmark operations independently of the queue batch
      recoverPendingBookmarkOps()

      setQueueStatus(hasLoadedOnceRef.current ? 'refreshing' : 'loading')
      setError('')

      // Flush any locally pending review events before loading the server queue so
      // previously rated cards are not reintroduced as unreviewed.
      if (!options?.skipPreFlush && reviewSync.getSnapshot().pendingCount > 0) {
        await reviewSync.flushAll()
        if (
          controller.signal.aborted ||
          seq !== queueSeqRef.current ||
          activeUserIdRef.current !== requestUserId ||
          accountMismatchRef.current
        ) {
          return
        }
      }

      const requestSeq = beginQueueRequest()
      const excludedBeforeFetch = getExcludedEntriesForRequest(requestSeq, scopeFilter)
      const pendingReviewIdsBeforeFetch = reviewSync.getPendingQuestionIds()
      const earlyExcludedCount =
        activeMode === 'early' ? earlyCompletedQuestionIdsRef.current.size : 0
      const fetchLimit = computeRecallQueueFetchLimit(
        excludedBeforeFetch.length + pendingReviewIdsBeforeFetch.size + earlyExcludedCount
      )

      try {
        const params = new URLSearchParams({
          limit: String(fetchLimit),
          expectedUserId: requestUserId,
          timeZone: getBrowserTimeZone(),
        })
        if (activeMode === 'early') params.set('mode', 'early')
        if (examIdFilter) params.set('examId', examIdFilter)
        const res = await fetch(`/api/study/recall/queue?${params.toString()}`, {
          method: 'GET',
          cache: 'no-store',
          signal: controller.signal,
        })

        if (seq !== queueSeqRef.current || activeUserIdRef.current !== requestUserId) return

        if (res.status === 403) {
          const errBody = (await res.json().catch(() => null)) as {
            code?: string
            error?: string
          } | null
          if (errBody?.code === 'ACCOUNT_MISMATCH') {
            haltForAccountMismatch(errBody.error)
            return
          }
        }

        if (!res.ok) throw new Error('Unable to load due recall cards.')
        const rawData = (await res.json()) as RecallQueueResponse & { userId?: string }
        if (seq !== queueSeqRef.current || activeUserIdRef.current !== requestUserId) return
        if (rawData.userId !== undefined && rawData.userId !== requestUserId) {
          haltForAccountMismatch()
          return
        }

        // Combine tracker exclusions (including removals confirmed after this GET started)
        // with any pending removals currently stored locally across relevant exams.
        const trackerExcluded = getExcludedEntriesForRequest(requestSeq, scopeFilter)
        const latestPersistedRemovals = recoverPendingBookmarkOps()
        const mergedExcluded: RecallRemovalEntry[] = [
          ...latestPersistedRemovals,
          ...trackerExcluded,
        ]
        const withoutRemoved = filterPendingRemovedRecallQueue(rawData, mergedExcluded, {
          examIdFilter: scopeFilter,
        })
        // Never reintroduce questions whose review events are still pending locally,
        // or (in early-review mode) cards already completed in the current session.
        const excludedReviewedIds = new Set<string>(reviewSync.getPendingQuestionIds())
        if (activeMode === 'early') {
          for (const qId of earlyCompletedQuestionIdsRef.current) {
            excludedReviewedIds.add(qId)
          }
        }
        const data = filterPendingReviewedRecallQueue(withoutRemoved, excludedReviewedIds)

        hasLoadedOnceRef.current = true
        // Preserve any unresolved uncertain fallback review identities across queue reloads
        const nextFirstQuestionId = data.items[0]?.prompt.questionId ?? null
        currentQuestionIdRef.current = nextFirstQuestionId
        setCardViewId(cardRateGuardRef.current.resetForNewCardView(nextFirstQuestionId))
        setQueue(data.items)
        setCounts({
          due: data.dueCount,
          newCards: data.newCount,
          bookmarked: data.bookmarkedCount,
        })
        setUpcomingReviews(data.upcomingReviews || EMPTY_UPCOMING)
        setEarlyRemainingCount(activeMode === 'early' ? data.totalAvailable : 0)
        setCurrentIdx(0)
        setShowChoices(false)
        setRevealed(null)
        setQueueStatus('loaded')

        const latestReviewSnap = reviewSync.getSnapshot()
        if (
          latestReviewSnap.status === 'not_synced' &&
          latestReviewSnap.pendingCount > 0 &&
          latestReviewSnap.errorMessage
        ) {
          setError(latestReviewSnap.errorMessage)
        } else if (
          nextFirstQuestionId &&
          pendingFallbackStoreRef.current.hasForCard(requestUserId, nextFirstQuestionId)
        ) {
          setError(
            'A previous review for this card was not confirmed yet. Retry rating to reconcile it safely.'
          )
        }
      } catch (err) {
        if (
          controller.signal.aborted ||
          seq !== queueSeqRef.current ||
          activeUserIdRef.current !== requestUserId
        ) {
          return
        }
        setError(err instanceof Error ? err.message : 'Failed to load recall queue.')
        setQueueStatus(hasLoadedOnceRef.current ? 'loaded' : 'error')
      }
    },
    [
      userId,
      examIdFilter,
      getOrCreateReviewSync,
      recoverPendingBookmarkOps,
      beginQueueRequest,
      getExcludedEntriesForRequest,
      haltForAccountMismatch,
    ]
  )

  const loadQueue = useCallback(async () => {
    await loadQueueInternal()
  }, [loadQueueInternal])

  useEffect(() => {
    let cancelled = false
    hasLoadedOnceRef.current = false
    queueModeRef.current = 'normal'
    earlyCompletedQuestionIdsRef.current = new Set()
    setQueueMode('normal')
    setCompletedCount(0)
    setEarlyRemainingCount(0)
    const reviewSync = getOrCreateReviewSync(userId)

    void (async () => {
      // Recover persisted outbox and attempt sync before relying on a potentially stale queue
      await reviewSync.recoverPending()
      if (cancelled || activeUserIdRef.current !== userId || accountMismatchRef.current) {
        return
      }
      await loadQueueInternal({ skipPreFlush: true, modeOverride: 'normal' })
    })()

    return () => {
      cancelled = true
      queueAbortRef.current?.abort()
      revealAbortRef.current?.abort()
      syncFallbackAbortRef.current?.abort()
      queueSeqRef.current += 1
      revealSeqRef.current += 1
      syncFallbackSeqRef.current += 1
    }
  }, [userId, examIdFilter, getOrCreateReviewSync, loadQueueInternal])

  const currentItem = queue[currentIdx] || null
  currentQuestionIdRef.current = currentItem?.prompt.questionId ?? null

  // Release card rate guard lock ONLY after React commits the newly advanced cardViewId
  useEffect(() => {
    if (!submittingRating && cardRateGuardRef.current.getState().cardViewId === cardViewId) {
      cardRateGuardRef.current.onCardViewCommitted(cardViewId)
    }
  }, [cardViewId, submittingRating])

  /**
   * Shared UI/session transition invoked once a review is accepted (either
   * optimistically via the durable LocalStorage outbox or synchronously via the
   * single-review fallback endpoint).
   */
  const advanceAfterAcceptedReview = useCallback(
    (params: {
      questionId: string
      bucket: RecallQueueBucket
      nextIdx: number
      nextQuestionId: string | null
    }) => {
      // Cancel any in-flight reveal for the outgoing card without affecting review sync
      revealAbortRef.current?.abort()
      revealSeqRef.current += 1
      revealLockRef.current = false
      setLoadingReveal(false)

      // Track completed cards in early-review mode so they cannot reappear within this session
      if (queueModeRef.current === 'early' || params.bucket === 'upcoming') {
        earlyCompletedQuestionIdsRef.current.add(params.questionId)
        setEarlyRemainingCount((prev) => Math.max(0, prev - 1))
      }

      const nextViewId = cardRateGuardRef.current.commitOptimisticAdvance(params.nextQuestionId)
      currentQuestionIdRef.current = params.nextQuestionId

      setCompletedCount((c) => c + 1)
      setCounts((prev) => ({
        ...prev,
        due: params.bucket === 'due' ? Math.max(0, prev.due - 1) : prev.due,
        newCards: params.bucket === 'new' ? Math.max(0, prev.newCards - 1) : prev.newCards,
      }))
      setShowChoices(false)
      setRevealed(null)
      setError('')
      setCardViewId(nextViewId)
      setCurrentIdx(params.nextIdx)
    },
    []
  )

  const handleReveal = useCallback(async () => {
    if (
      accountMismatchRef.current ||
      !currentItem ||
      revealed ||
      loadingReveal ||
      revealLockRef.current ||
      queueStatus === 'refreshing'
    ) {
      return
    }

    revealLockRef.current = true
    revealAbortRef.current?.abort()
    const controller = new AbortController()
    revealAbortRef.current = controller
    const seq = ++revealSeqRef.current
    const queueSeqAtStart = queueSeqRef.current
    const requestUserId = userId
    const targetQuestionId = currentItem.prompt.questionId

    setLoadingReveal(true)
    setError('')

    try {
      const res = await fetch('/api/study/recall/reveal', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          questionId: targetQuestionId,
          expectedUserId: requestUserId,
        }),
        signal: controller.signal,
      })

      if (
        seq !== revealSeqRef.current ||
        queueSeqAtStart !== queueSeqRef.current ||
        activeUserIdRef.current !== requestUserId ||
        currentQuestionIdRef.current !== targetQuestionId
      ) {
        return
      }

      if (res.status === 403) {
        const errBody = (await res.json().catch(() => null)) as {
          code?: string
          error?: string
        } | null
        if (errBody?.code === 'ACCOUNT_MISMATCH') {
          haltForAccountMismatch(errBody.error)
          return
        }
      }

      if (!res.ok) throw new Error('Unable to reveal answer right now.')
      const data = (await res.json()) as RevealedRecallAnswer & { userId?: string }
      if (
        seq !== revealSeqRef.current ||
        queueSeqAtStart !== queueSeqRef.current ||
        activeUserIdRef.current !== requestUserId ||
        currentQuestionIdRef.current !== targetQuestionId
      ) {
        return
      }
      if (data.userId !== undefined && data.userId !== requestUserId) {
        haltForAccountMismatch()
        return
      }
      setRevealed(data)
      setShowChoices(true)
    } catch (err) {
      if (
        controller.signal.aborted ||
        seq !== revealSeqRef.current ||
        queueSeqAtStart !== queueSeqRef.current ||
        activeUserIdRef.current !== requestUserId ||
        currentQuestionIdRef.current !== targetQuestionId
      ) {
        return
      }
      setError(err instanceof Error ? err.message : 'Unable to reveal answer.')
    } finally {
      if (seq === revealSeqRef.current) {
        revealLockRef.current = false
        setLoadingReveal(false)
      }
    }
  }, [userId, currentItem, revealed, loadingReveal, queueStatus, haltForAccountMismatch])

  const handleRate = useCallback(
    async (rating: StudyRating) => {
      // Synchronously acquire the card-view guard BEFORE enqueueing or issuing any
      // network request so rapid duplicate clicks/keystrokes (even with different
      // ratings) cannot submit a second event before React commits the next card.
      const submission = cardRateGuardRef.current.beginSubmission({
        expectedCardViewId: cardViewId,
        questionId: currentItem?.prompt.questionId ?? null,
        isRevealed: Boolean(revealed),
        isRefreshing: queueStatus === 'refreshing',
        isAccountMismatch: accountMismatchRef.current,
        isSubmittingFallback: Boolean(submittingRating),
      })
      if (!submission.allowed || !currentItem) {
        return
      }

      const requestUserId = userId
      const queueSeqAtStart = queueSeqRef.current
      const questionId = currentItem.prompt.questionId
      const expectedRevision = currentItem.revision
      const bucket = currentItem.bucket
      const nextIdx = currentIdx + 1
      const reachedEnd = nextIdx >= queue.length
      const nextQuestionId = queue[nextIdx]?.prompt.questionId ?? null

      // If an earlier synchronous fallback review for this exact user & card had an
      // uncertain outcome, reuse its original eventId, rating, and expectedRevision so
      // we reconcile that exact ReviewEvent rather than creating a second FSRS review.
      const priorUncertain = pendingFallbackStoreRef.current.getForCard(
        requestUserId,
        questionId
      )
      const effectiveEventId = priorUncertain ? priorUncertain.eventId : submission.eventId
      const effectiveRating = priorUncertain ? priorUncertain.rating : rating
      const effectiveExpectedRevision = priorUncertain
        ? priorUncertain.expectedRevision
        : expectedRevision

      // Primary path: durably enqueue in user-scoped LocalStorage outbox and advance immediately
      let enqueued: ReturnType<RecallReviewSyncController['enqueue']>
      let reviewSync: RecallReviewSyncController
      try {
        reviewSync = getOrCreateReviewSync(requestUserId)
        enqueued = reviewSync.enqueue({
          eventId: effectiveEventId,
          questionId,
          rating: effectiveRating,
          expectedRevision: effectiveExpectedRevision,
        })
      } catch (err) {
        cardRateGuardRef.current.releaseOnFailure()
        setError(err instanceof Error ? err.message : 'Failed to save review.')
        return
      }

      if (enqueued.ok) {
        // Ownership of effectiveEventId transferred to durable LocalStorage outbox
        if (priorUncertain) {
          pendingFallbackStoreRef.current.resolve(requestUserId, questionId)
          setPendingFallbackVersion((v) => v + 1)
        }
        advanceAfterAcceptedReview({ questionId, bucket, nextIdx, nextQuestionId })

        // When reaching the end of the current batch, flush pending reviews BEFORE reloading
        // the queue so reviewed cards are never reintroduced as unreviewed.
        if (reachedEnd) {
          void (async () => {
            const snap = await reviewSync.flushAll()
            if (
              activeUserIdRef.current !== requestUserId ||
              accountMismatchRef.current ||
              queueSeqRef.current !== queueSeqAtStart
            ) {
              return
            }
            if (snap.pendingCount === 0 && !snap.accountMismatch && snap.status !== 'not_synced') {
              await loadQueueInternal({ skipPreFlush: true })
            } else {
              setError(
                snap.errorMessage ||
                  'Some reviews could not be saved yet. Your progress is saved locally — refresh to retry.'
              )
            }
          })()
        }
        return
      }

      if (enqueued.reason === 'account_mismatch') {
        haltForAccountMismatch()
        return
      }

      if (enqueued.reason === 'destroyed') {
        cardRateGuardRef.current.releaseOnFailure()
        return
      }

      // Safe fallback when durable LocalStorage outbox is unavailable or full:
      // submit synchronously via /api/study/recall/review with bounded idempotent
      // retry and strict eventId preservation on uncertain/post-append conflicts.
      pendingFallbackStoreRef.current.retain({
        userId: requestUserId,
        eventId: effectiveEventId,
        questionId,
        rating: effectiveRating,
        expectedRevision: effectiveExpectedRevision,
      })
      setPendingFallbackVersion((v) => v + 1)

      syncFallbackAbortRef.current?.abort()
      const controller = new AbortController()
      syncFallbackAbortRef.current = controller
      const seq = ++syncFallbackSeqRef.current

      setSubmittingRating(effectiveRating)
      setError('')

      try {
        const outcome = await submitFallbackRecallReviewWithRecovery({
          questionId,
          rating: effectiveRating,
          eventId: effectiveEventId,
          expectedRevision: effectiveExpectedRevision,
          expectedUserId: requestUserId,
          signal: controller.signal,
        })

        // Even if a queue reload happened while the fallback POST was in flight, a
        // confirmed server acknowledgement for the same user safely resolves the
        // retained fallback record without advancing the newly loaded queue.
        if (outcome.status === 'confirmed' && activeUserIdRef.current === requestUserId) {
          pendingFallbackStoreRef.current.resolve(requestUserId, questionId)
          setPendingFallbackVersion((v) => v + 1)
        }

        if (
          outcome.status === 'aborted' ||
          seq !== syncFallbackSeqRef.current ||
          queueSeqAtStart !== queueSeqRef.current ||
          activeUserIdRef.current !== requestUserId
        ) {
          return
        }

        if (outcome.status === 'account_mismatch') {
          haltForAccountMismatch(outcome.message)
          return
        }

        if (outcome.status === 'stale_before_append') {
          // Confirmed no ReviewEvent was persisted for this eventId: safe to clear and reload latest queue
          pendingFallbackStoreRef.current.resolve(requestUserId, questionId)
          setPendingFallbackVersion((v) => v + 1)
          setError(outcome.message)
          cardRateGuardRef.current.releaseOnFailure()
          setSubmittingRating(null)
          await loadQueueInternal()
          return
        }

        if (outcome.status === 'permanent_error') {
          pendingFallbackStoreRef.current.resolve(requestUserId, questionId)
          setPendingFallbackVersion((v) => v + 1)
          if (outcome.code === 'EVENT_ID_CONFLICT') {
            // Server definitively established this eventId belongs to a different payload:
            // rotate eventId ONLY here so a subsequent attempt does not loop on the same conflicting ID.
            cardRateGuardRef.current.rotateEventIdOnDefinitiveConflict()
          } else {
            cardRateGuardRef.current.releaseOnFailure()
          }
          setError(outcome.message)
          return
        }

        if (outcome.status === 'uncertain_retain_event') {
          // Retain pendingFallbackStoreRef entry and cardRateGuardRef's original eventId:
          // do NOT reload the queue, advance the card, or generate a replacement eventId!
          cardRateGuardRef.current.releaseOnFailure()
          setError(outcome.message)
          return
        }

        // Confirmed persisted & reconciled on server
        pendingFallbackStoreRef.current.resolve(requestUserId, questionId)
        setPendingFallbackVersion((v) => v + 1)
        advanceAfterAcceptedReview({ questionId, bucket, nextIdx, nextQuestionId })

        if (reachedEnd) {
          setSubmittingRating(null)
          await loadQueueInternal()
          return
        }
      } finally {
        if (seq === syncFallbackSeqRef.current) {
          if (cardRateGuardRef.current.getState().cardViewId === cardViewId) {
            cardRateGuardRef.current.releaseOnFailure()
          }
          setSubmittingRating(null)
        }
      }
    },
    [
      userId,
      cardViewId,
      currentItem,
      currentIdx,
      queue,
      revealed,
      submittingRating,
      queueStatus,
      getOrCreateReviewSync,
      advanceAfterAcceptedReview,
      loadQueueInternal,
      haltForAccountMismatch,
    ]
  )

  const handleRemoveFromRecall = useCallback(() => {
    if (
      accountMismatchRef.current ||
      !currentItem ||
      submittingRating ||
      cardRateGuardRef.current.getState().locked ||
      queueStatus === 'refreshing'
    ) {
      return
    }

    // Do not allow card removal to silently discard an unresolved uncertain fallback review
    if (pendingFallbackStoreRef.current.hasForCard(userId, currentItem.prompt.questionId)) {
      setError(
        'This card has an unconfirmed review. Please retry saving it before removing it from Active Recall.'
      )
      return
    }

    // Cancel any in-flight reveal for the removed card without touching review sync
    revealAbortRef.current?.abort()
    revealSeqRef.current += 1
    revealLockRef.current = false
    setLoadingReveal(false)

    const result = applyOptimisticRecallRemoval({ queue, currentIdx, counts })
    if (!result.removedItem) return

    const nextRemovedQuestionId = result.queue[result.currentIdx]?.prompt.questionId ?? null
    currentQuestionIdRef.current = nextRemovedQuestionId
    setCardViewId(cardRateGuardRef.current.resetForNewCardView(nextRemovedQuestionId))
    setQueue(result.queue)
    setCurrentIdx(result.currentIdx)
    setCounts(result.counts)
    setShowChoices(false)
    setRevealed(null)
    setError('')

    const { examId, questionId } = result.removedItem.prompt
    enqueueRemoval(examId, questionId, result.removedItem.bucket)

    const nextEarlyRemaining =
      queueModeRef.current === 'early'
        ? Math.max(0, earlyRemainingCount - 1)
        : earlyRemainingCount
    if (queueModeRef.current === 'early') {
      setEarlyRemainingCount(nextEarlyRemaining)
    }

    const shouldLoadMore =
      queueModeRef.current === 'early'
        ? result.reachedEndOfBatch && nextEarlyRemaining > 0
        : result.shouldRefreshMoreCards
    if (shouldLoadMore) {
      void loadQueueInternal()
    }
  }, [
    userId,
    currentItem,
    submittingRating,
    queueStatus,
    queue,
    currentIdx,
    counts,
    earlyRemainingCount,
    enqueueRemoval,
    loadQueueInternal,
  ])

  const switchQueueMode = useCallback(
    (nextMode: RecallQueueMode) => {
      if (
        accountMismatchRef.current ||
        submittingRating ||
        cardRateGuardRef.current.getState().locked ||
        queueStatus === 'refreshing' ||
        queueModeRef.current === nextMode
      ) {
        return
      }

      if (
        currentItem &&
        pendingFallbackStoreRef.current.hasForCard(userId, currentItem.prompt.questionId)
      ) {
        setError(
          'This card has an unconfirmed review. Please retry saving it before switching review modes.'
        )
        return
      }

      earlyCompletedQuestionIdsRef.current = new Set()
      queueModeRef.current = nextMode
      setQueueMode(nextMode)
      setCompletedCount(0)
      setEarlyRemainingCount(0)
      void loadQueueInternal({ modeOverride: nextMode })
    },
    [userId, currentItem, submittingRating, queueStatus, loadQueueInternal]
  )

  const startEarlyReview = useCallback(() => {
    switchQueueMode('early')
  }, [switchQueueMode])

  const returnToNormalQueue = useCallback(() => {
    switchQueueMode('normal')
  }, [switchQueueMode])

  const toggleChoices = useCallback(() => {
    setShowChoices((v) => !v)
  }, [])

  const dismissError = useCallback(() => {
    setError('')
  }, [])

  const isRefreshing = queueStatus === 'refreshing'
  const practiceHref = examIdFilter
    ? `/study/practice?examId=${encodeURIComponent(examIdFilter)}`
    : '/study/practice'
  const upcomingTotal =
    upcomingReviews.laterToday +
    upcomingReviews.tomorrow +
    upcomingReviews.next3Days +
    upcomingReviews.next7Days +
    upcomingReviews.later

  const hasPendingUncertainFallback = Boolean(
    currentItem &&
      pendingFallbackStoreRef.current.hasForCard(userId, currentItem.prompt.questionId)
  )

  return {
    queueMode,
    queue,
    counts,
    upcomingReviews,
    upcomingTotal,
    earlyRemainingCount,
    currentIdx,
    currentItem,
    completedCount,
    queueStatus,
    isRefreshing,
    practiceHref,
    showChoices,
    revealed,
    loadingReveal,
    submittingRating,
    hasPendingUncertainFallback,
    error,
    bookmarkSyncSummary,
    loadQueue,
    startEarlyReview,
    returnToNormalQueue,
    toggleChoices,
    handleReveal,
    handleRate,
    handleRemoveFromRecall,
    retryBookmarkSync,
    dismissError,
  }
}
