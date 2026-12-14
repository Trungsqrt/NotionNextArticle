'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import type { ExamCollection, StudyQuestionPrompt } from '../../../lib/study/types'
import type {
  GradedPracticeSubmission,
  PracticeCheckedAnswerResult,
  PracticeExamPayload,
  VerifiedCheckedQuestionRef,
} from '../../../lib/study/services/practice-service'
import {
  computePracticeCompletionSummary,
  shouldShowFinishPracticeFooter,
  shouldShowUnansweredPrompt,
  type PracticeCompletionSummary,
} from '../../../lib/study/practice-completion'
import {
  buildPracticeExamUrl,
  resolveExternalParamExamSwitch,
  resolvePracticeRetryAction,
  resolveValidExamId,
  shouldShowViewSummaryButton,
  type PracticeError,
} from '../../../lib/study/practice-state'
import type {
  BookmarkSyncSnapshot,
  BookmarkTransientFeedbackPhase,
} from '../../../lib/study/bookmark-sync'
import type { AttemptPersistenceResult } from '../../../lib/study/services/attempt-service'
import {
  createAttemptToastTracker,
  type StudyToastNotification,
} from '../../../lib/study/attempt-toast'
import { useStudyNavigation } from '../StudyNavigationContext'
import { usePracticeBookmarks } from './usePracticeBookmarks'
import type {
  LegacyBookmarkImportCandidate,
  PracticeFetchStatus,
  PracticeFilter,
  PracticeResultEntry,
} from './types'

const AUTH_RECOVERY_MESSAGE =
  'Your login session is no longer valid. Please sign in again in a new tab, then return here and retry. Do not refresh this page or your current attempt will be lost.'

const ACCOUNT_MISMATCH_MESSAGE =
  'Your signed-in account changed. Sign in with your original account in a new tab and retry, or reload this page to start a new attempt.'

const LEAVE_PRACTICE_WARNING =
  'You have an unfinished practice attempt in progress. Leaving this page will discard your current attempt. Your bookmarks and completed summaries will not be affected.'

function generatePracticeAttemptId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `practice-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export interface UsePracticeSessionParams {
  exams: ExamCollection[]
  userId: string
  paramExamId: string
}

export interface PracticeSessionState {
  // Exam selection & fetch status
  activeExamId: string
  displayedExamId: string
  currentExamTitle: string
  payload: PracticeExamPayload | null
  fetchStatus: PracticeFetchStatus
  isInitialLoading: boolean
  isSwitching: boolean
  isInitialError: boolean
  practiceError: PracticeError | null

  // Questions, filters & navigation
  allQuestions: StudyQuestionPrompt[]
  filteredQuestions: StudyQuestionPrompt[]
  filter: PracticeFilter
  safeIndex: number
  currentQ: StudyQuestionPrompt | null
  currentGraded: boolean
  hasCurrentSelection: boolean
  canGoPrevious: boolean
  canGoNext: boolean

  // Answers, grading & completion
  selections: Record<string, string[]>
  results: Record<string, PracticeResultEntry>
  checkingId: string | null
  isFinishing: boolean
  hasFinishedAttempt: boolean
  isCompleted: boolean
  summary: PracticeCompletionSummary
  hasActiveProgress: boolean
  confirmingStartOver: boolean
  showViewSummary: boolean
  showFinishPractice: boolean
  canFinishPractice: boolean
  showUnansweredPrompt: boolean

  // Bookmarks, legacy import & attempt persistence toast
  bookmarks: Record<string, boolean>
  bookmarkSync: BookmarkSyncSnapshot
  bookmarkFeedbackPhase: BookmarkTransientFeedbackPhase
  legacyImportCandidate: LegacyBookmarkImportCandidate | null
  importingLegacy: boolean
  legacyImportError: string | null
  attemptToast: StudyToastNotification | null

  // Actions
  selectExam: (examId: string) => void
  retryLoadActiveExam: () => void
  retryError: () => void
  dismissError: () => void
  retrySaveAttempt: () => Promise<void>
  dismissAttemptToast: () => void
  selectFilter: (nextFilter: PracticeFilter) => void
  openSummary: () => void
  toggleOption: (questionId: string, optionId: string, isMulti: boolean) => void
  checkAnswer: (questionId: string, overrideSelected?: string[]) => Promise<void>
  goPrevious: () => void
  goNext: () => void
  finishPractice: () => Promise<void>
  goToFirstUnanswered: () => void
  reviewIncorrect: () => void
  reviewBookmarked: () => void
  reviewAllQuestions: () => void
  requestStartOver: () => void
  cancelStartOver: () => void
  confirmStartOver: () => void
  restartPractice: () => void
  toggleBookmark: (questionId: string) => void
  bookmarkQuestions: (questionIds: readonly string[]) => void
  retryBookmarkSync: () => void
  importLegacyBookmarks: (examId: string, questionIds: string[]) => Promise<void>
  dismissLegacyImport: () => void
}

/**
 * Coordinates Practice Mode's simplified fresh-attempt lifecycle:
 * - Always starts a fresh in-memory attempt on mount or exam switch (no auto-resume).
 * - Makes Check Answer optional so users can select, skip, and navigate freely.
 * - Grades remaining unchecked answers in a single batch call on Finish Practice.
 * - Preserves the active attempt across transient network and HTTP 401 auth errors.
 * - Persists only completed Practice summaries to localStorage (with Task C warning).
 */
export function usePracticeSession({
  exams,
  userId,
  paramExamId,
}: UsePracticeSessionParams): PracticeSessionState {
  const initialExamId = resolveValidExamId(paramExamId, exams)
  const { registerNavigationGuard } = useStudyNavigation()

  const [activeExamId, setActiveExamId] = useState(initialExamId)
  const [pendingExamId, setPendingExamId] = useState<string | null>(null)
  const [payload, setPayload] = useState<PracticeExamPayload | null>(null)
  const [fetchStatus, setFetchStatus] = useState<PracticeFetchStatus>(
    initialExamId ? 'loading' : 'idle'
  )
  const [practiceError, setPracticeError] = useState<PracticeError | null>(null)

  const [filter, setFilter] = useState<PracticeFilter>('all')
  const [currentIndex, setCurrentIndex] = useState(0)
  const [selections, setSelections] = useState<Record<string, string[]>>({})
  const [results, setResults] = useState<Record<string, PracticeResultEntry>>({})
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [isFinishing, setIsFinishing] = useState(false)
  const [hasFinishedAttempt, setHasFinishedAttempt] = useState(false)
  const [isCompleted, setIsCompleted] = useState(false)
  const [confirmingStartOver, setConfirmingStartOver] = useState(false)
  const [attemptToast, setAttemptToast] = useState<StudyToastNotification | null>(null)

  // Mirrors & monotonic concurrency guards preventing stale responses from
  // clobbering newer exam switches, restarts, or grading requests.
  const attemptIdRef = useRef<string>(generatePracticeAttemptId())
  const attemptStartedAtRef = useRef<string>(new Date().toISOString())
  const pendingSaveReceiptRef = useRef<string | null>(null)
  const attemptRetryInFlightRef = useRef(false)
  const toastTrackerRef = useRef(createAttemptToastTracker())
  const activeExamIdRef = useRef(initialExamId)
  const pendingExamIdRef = useRef<string | null>(null)
  const lastHandledParamExamIdRef = useRef(paramExamId.trim())
  const payloadRef = useRef<PracticeExamPayload | null>(null)
  const examAbortRef = useRef<AbortController | null>(null)
  const examLoadSeqRef = useRef(0)
  const sessionVersionRef = useRef(0)
  const gradingAbortRef = useRef<AbortController | null>(null)
  const gradingSeqRef = useRef(0)
  const gradingLockRef = useRef(false)
  const hasUnsavedActiveAttemptRef = useRef(false)

  const isCurrentSession = useCallback((sessionVersion: number, examId: string) => {
    return sessionVersionRef.current === sessionVersion && activeExamIdRef.current === examId
  }, [])

  const getCurrentSessionVersion = useCallback(() => sessionVersionRef.current, [])

  const resetAttemptTracking = useCallback(() => {
    attemptIdRef.current = generatePracticeAttemptId()
    attemptStartedAtRef.current = new Date().toISOString()
    pendingSaveReceiptRef.current = null
    attemptRetryInFlightRef.current = false
    toastTrackerRef.current.clearActiveToast()
    setAttemptToast(null)
  }, [])

  const bookmarksApi = usePracticeBookmarks({
    userId,
    activeExamId,
    payload,
    isCurrentSession,
    getCurrentSessionVersion,
  })
  const { bookmarks, initializeForExam, setActiveQuestion, destroy: destroyBookmarks } =
    bookmarksApi

  const loadExam = useCallback(
    async (examId: string, options?: { syncUrlOnSuccess?: boolean }) => {
      if (!examId || !exams.some((ex) => ex.examId === examId)) return

      examAbortRef.current?.abort()

      const controller = new AbortController()
      examAbortRef.current = controller
      const seq = ++examLoadSeqRef.current
      const hasExisting = payloadRef.current !== null

      if (hasExisting) {
        pendingExamIdRef.current = examId
        setPendingExamId(examId)
        setFetchStatus('switching')
      } else {
        activeExamIdRef.current = examId
        pendingExamIdRef.current = null
        setActiveExamId(examId)
        setPendingExamId(null)
        setFetchStatus('loading')
      }
      setPracticeError(null)
      setConfirmingStartOver(false)

      try {
        const practiceRes = await fetch(`/api/study/practice/${encodeURIComponent(examId)}`, {
          cache: 'no-store',
          signal: controller.signal,
        })

        if (seq !== examLoadSeqRef.current) return

        if (practiceRes.status === 401) {
          throw Object.assign(new Error(AUTH_RECOVERY_MESSAGE), { authRequired: true })
        }
        if (!practiceRes.ok) throw new Error('Unable to load practice questions.')
        const data = (await practiceRes.json()) as PracticeExamPayload
        if (seq !== examLoadSeqRef.current) return

        // Commit the fresh attempt atomically and abort any in-flight grading request
        gradingAbortRef.current?.abort()
        gradingLockRef.current = false
        gradingSeqRef.current += 1
        setCheckingId(null)
        setIsFinishing(false)
        sessionVersionRef.current += 1

        const validQuestionIds = new Set(data.questions.map((q) => q.questionId))
        const controllerSession = sessionVersionRef.current

        const { controller: syncController } = initializeForExam({
          examId,
          validQuestionIds,
          sessionVersion: controllerSession,
        })

        activeExamIdRef.current = examId
        pendingExamIdRef.current = null
        payloadRef.current = data
        resetAttemptTracking()

        setActiveExamId(examId)
        setPendingExamId(null)
        setPayload(data)
        setSelections({})
        setResults({})
        setFilter('all')
        setCurrentIndex(0)
        setHasFinishedAttempt(false)
        setIsCompleted(false)
        setConfirmingStartOver(false)
        setPracticeError(null)
        setFetchStatus('loaded')

        // Independently hydrate server bookmarks (and replay any locally persisted pending ops)
        void syncController.loadFromServer()

        if (options?.syncUrlOnSuccess && typeof window !== 'undefined') {
          lastHandledParamExamIdRef.current = examId
          const nextUrl = buildPracticeExamUrl(window.location.href, examId)
          window.history.replaceState(window.history.state, '', nextUrl)
        }
      } catch (err) {
        if (controller.signal.aborted || seq !== examLoadSeqRef.current) return

        pendingExamIdRef.current = null
        setPendingExamId(null)
        const authRequired = Boolean(
          err && typeof err === 'object' && 'authRequired' in err && err.authRequired
        )

        if (hasExisting) {
          const targetTitle = exams.find((ex) => ex.examId === examId)?.title
          const message = authRequired
            ? AUTH_RECOVERY_MESSAGE
            : targetTitle
              ? `Unable to switch to "${targetTitle}". Your current practice attempt was preserved.`
              : 'Unable to switch exams right now. Your current practice attempt was preserved.'
          setPracticeError({
            kind: 'load_exam',
            examId,
            isSwitch: true,
            message,
            authRequired,
          })
          setFetchStatus('loaded')
        } else {
          setPracticeError({
            kind: 'load_exam',
            examId,
            isSwitch: false,
            message: err instanceof Error ? err.message : 'Failed to load practice set.',
            authRequired,
          })
          setFetchStatus('error')
        }
      }
    },
    [exams, initializeForExam, resetAttemptTracking]
  )

  // Initial exam load on mount + abort/cleanup on unmount
  useEffect(() => {
    if (initialExamId) {
      void loadExam(initialExamId, { syncUrlOnSuccess: false })
    }
    return () => {
      examAbortRef.current?.abort()
      gradingAbortRef.current?.abort()
      destroyBookmarks()
      examLoadSeqRef.current += 1
      gradingSeqRef.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // React only to external URL examId changes (direct links / navigation / history),
  // never overriding an intentional dropdown selection.
  useEffect(() => {
    const externalTarget = resolveExternalParamExamSwitch({
      paramExamId,
      lastHandledParamExamId: lastHandledParamExamIdRef.current,
      activeExamId: activeExamIdRef.current,
      pendingExamId: pendingExamIdRef.current,
      exams,
    })
    lastHandledParamExamIdRef.current = paramExamId.trim()
    if (externalTarget) {
      void loadExam(externalTarget, { syncUrlOnSuccess: false })
    }
  }, [paramExamId, exams, loadExam])

  // Lightweight navigation guard + best-effort beforeunload warning for active unfinished attempts
  useEffect(() => {
    const unregister = registerNavigationGuard(() =>
      hasUnsavedActiveAttemptRef.current ? LEAVE_PRACTICE_WARNING : null
    )
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      if (!hasUnsavedActiveAttemptRef.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      unregister()
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [registerNavigationGuard])

  const selectExam = useCallback(
    (nextExamId: string) => {
      if (!nextExamId || !exams.some((ex) => ex.examId === nextExamId)) return

      if (nextExamId === activeExamIdRef.current && payloadRef.current !== null) {
        if (pendingExamIdRef.current !== null) {
          examAbortRef.current?.abort()
          examLoadSeqRef.current += 1
          pendingExamIdRef.current = null
          setPendingExamId(null)
          setFetchStatus('loaded')
        }
        setPracticeError((prev) => (prev?.kind === 'load_exam' ? null : prev))
        return
      }

      if (hasUnsavedActiveAttemptRef.current && typeof window !== 'undefined') {
        const confirmed = window.confirm(
          'Your current practice attempt will be reset when switching exam collections. Your bookmarks, completed results, and Active Recall history will not be affected.'
        )
        if (!confirmed) return
      }

      void loadExam(nextExamId, { syncUrlOnSuccess: true })
    },
    [exams, loadExam]
  )

  const toggleOption = useCallback(
    (questionId: string, optionId: string, isMulti: boolean) => {
      if (
        results[questionId] ||
        checkingId === questionId ||
        isFinishing ||
        fetchStatus === 'switching'
      ) {
        return
      }
      setPracticeError((prev) =>
        prev?.kind === 'check_answer' && prev.questionId === questionId ? null : prev
      )
      setSelections((prev) => {
        const curr = prev[questionId] || []
        const nextForQuestion = !isMulti
          ? [optionId]
          : curr.includes(optionId)
            ? curr.filter((id) => id !== optionId)
            : [...curr, optionId]
        const next = { ...prev }
        if (nextForQuestion.length === 0) {
          delete next[questionId]
        } else {
          next[questionId] = nextForQuestion
        }
        return next
      })
    },
    [results, checkingId, isFinishing, fetchStatus]
  )

  const checkAnswer = useCallback(
    async (questionId: string, overrideSelected?: string[]) => {
      const selected = overrideSelected ?? selections[questionId] ?? []
      if (
        selected.length === 0 ||
        Boolean(results[questionId]) ||
        gradingLockRef.current ||
        checkingId !== null ||
        isFinishing ||
        fetchStatus === 'switching'
      ) {
        return
      }

      gradingLockRef.current = true
      gradingAbortRef.current?.abort()
      const controller = new AbortController()
      gradingAbortRef.current = controller
      const seq = ++gradingSeqRef.current
      const sessionAtStart = sessionVersionRef.current

      setCheckingId(questionId)
      setPracticeError(null)

      try {
        const res = await fetch('/api/study/practice/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            questionId,
            selectedOptionIds: selected,
            expectedUserId: userId,
          }),
          signal: controller.signal,
        })

        if (seq !== gradingSeqRef.current || sessionAtStart !== sessionVersionRef.current) return

        if (res.status === 401) {
          setPracticeError({
            kind: 'check_answer',
            questionId,
            selectedOptionIds: [...selected],
            message: AUTH_RECOVERY_MESSAGE,
            authRequired: true,
          })
          return
        }

        if (res.status === 403) {
          const errBody = (await res.json().catch(() => null)) as {
            code?: string
            error?: string
          } | null
          if (errBody?.code === 'ACCOUNT_MISMATCH') {
            setPracticeError({
              kind: 'check_answer',
              questionId,
              selectedOptionIds: [...selected],
              message: errBody.error || ACCOUNT_MISMATCH_MESSAGE,
              authRequired: true,
              accountMismatch: true,
            })
            return
          }
        }

        if (!res.ok) throw new Error('Unable to check answer right now.')
        const graded = (await res.json()) as PracticeCheckedAnswerResult & { userId?: string }
        if (seq !== gradingSeqRef.current || sessionAtStart !== sessionVersionRef.current) return

        if (graded.userId !== undefined && graded.userId !== userId) {
          setPracticeError({
            kind: 'check_answer',
            questionId,
            selectedOptionIds: [...selected],
            message: ACCOUNT_MISMATCH_MESSAGE,
            authRequired: true,
            accountMismatch: true,
          })
          return
        }

        setResults((prev) => ({
          ...prev,
          [questionId]: { ...graded, restored: false },
        }))
      } catch (err) {
        if (
          controller.signal.aborted ||
          seq !== gradingSeqRef.current ||
          sessionAtStart !== sessionVersionRef.current
        ) {
          return
        }
        setPracticeError({
          kind: 'check_answer',
          questionId,
          selectedOptionIds: [...selected],
          message: err instanceof Error ? err.message : 'Failed to check answer.',
        })
      } finally {
        if (seq === gradingSeqRef.current) {
          gradingLockRef.current = false
          setCheckingId(null)
        }
      }
    },
    [selections, results, checkingId, isFinishing, fetchStatus, userId]
  )

  const finishPractice = useCallback(async () => {
    const currentPayload = payloadRef.current
    if (
      !currentPayload ||
      currentPayload.exam.examId !== activeExamIdRef.current ||
      gradingLockRef.current ||
      checkingId !== null ||
      isFinishing ||
      fetchStatus === 'switching'
    ) {
      return
    }

    const examId = currentPayload.exam.examId

    gradingLockRef.current = true
    gradingAbortRef.current?.abort()
    const controller = new AbortController()
    gradingAbortRef.current = controller
    const seq = ++gradingSeqRef.current
    const sessionAtStart = sessionVersionRef.current
    const attemptId = attemptIdRef.current
    const startedAt = attemptStartedAtRef.current

    setIsFinishing(true)
    setPracticeError(null)
    setConfirmingStartOver(false)

    // Build compact payload: unchecked selections + verified already-checked metadata
    const answersToGrade: Record<string, string[]> = {}
    const alreadyChecked: Record<string, VerifiedCheckedQuestionRef> = {}
    const questionVersionById = new Map(
      currentPayload.questions.map((q) => [q.questionId, q.contentVersion])
    )

    for (const q of currentPayload.questions) {
      const qId = q.questionId
      const existing = results[qId]
      const currentSel = selections[qId] || []
      if (existing && !existing.isSkipped) {
        alreadyChecked[qId] = {
          selectedOptionIds: existing.selectedOptionIds,
          contentVersion: existing.contentVersion ?? questionVersionById.get(qId) ?? 1,
        }
      } else if (currentSel.length > 0) {
        answersToGrade[qId] = [...currentSel]
      }
    }

    try {
      const res = await fetch('/api/study/practice/finish', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          examId,
          expectedUserId: userId,
          attemptId,
          startedAt,
          answers: answersToGrade,
          alreadyChecked,
        }),
        signal: controller.signal,
      })

      if (seq !== gradingSeqRef.current || sessionAtStart !== sessionVersionRef.current) return

      if (res.status === 401) {
        setPracticeError({
          kind: 'finish_practice',
          examId,
          message: AUTH_RECOVERY_MESSAGE,
          authRequired: true,
        })
        return
      }

      if (res.status === 403) {
        const errBody = (await res.json().catch(() => null)) as {
          code?: string
          error?: string
        } | null
        if (errBody?.code === 'ACCOUNT_MISMATCH') {
          setPracticeError({
            kind: 'finish_practice',
            examId,
            message: errBody.error || ACCOUNT_MISMATCH_MESSAGE,
            authRequired: true,
            accountMismatch: true,
          })
          return
        }
      }

      if (!res.ok) {
        const errBody = (await res.json().catch(() => null)) as { error?: string } | null
        throw new Error(
          errBody?.error || 'Unable to finish and grade your practice attempt right now.'
        )
      }

      const gradedBatch = (await res.json()) as GradedPracticeSubmission & {
        userId?: string
        attemptId?: string
        persistence?: AttemptPersistenceResult
      }
      if (seq !== gradingSeqRef.current || sessionAtStart !== sessionVersionRef.current) return

      if (gradedBatch.userId !== undefined && gradedBatch.userId !== userId) {
        setPracticeError({
          kind: 'finish_practice',
          examId,
          message: ACCOUNT_MISMATCH_MESSAGE,
          authRequired: true,
          accountMismatch: true,
        })
        return
      }

      const mergedResults: Record<string, PracticeResultEntry> = { ...results }
      for (const [qId, item] of Object.entries(gradedBatch.results)) {
        mergedResults[qId] = { ...item, restored: false }
      }

      setResults(mergedResults)
      setHasFinishedAttempt(true)
      setIsCompleted(true)

      if (gradedBatch.persistence) {
        if (gradedBatch.persistence.status === 'saved') {
          pendingSaveReceiptRef.current = null
        } else {
          pendingSaveReceiptRef.current = gradedBatch.persistence.saveReceiptToken ?? null
        }
        const nextToast = toastTrackerRef.current.reportPersistence(
          'practice',
          gradedBatch.persistence
        )
        setAttemptToast(nextToast)
      }
    } catch (err) {
      if (
        controller.signal.aborted ||
        seq !== gradingSeqRef.current ||
        sessionAtStart !== sessionVersionRef.current
      ) {
        return
      }
      setPracticeError({
        kind: 'finish_practice',
        examId,
        message:
          err instanceof Error
            ? err.message
            : 'Unable to finish and grade your practice attempt right now.',
      })
    } finally {
      if (seq === gradingSeqRef.current) {
        gradingLockRef.current = false
        setIsFinishing(false)
      }
    }
  }, [results, selections, checkingId, isFinishing, fetchStatus, userId])

  const retryError = useCallback(() => {
    const action = resolvePracticeRetryAction(practiceError, selections)
    if (!action) return
    if (action.type === 'check_answer') {
      void checkAnswer(action.questionId, action.selectedOptionIds)
    } else if (action.type === 'finish_practice') {
      void finishPractice()
    } else {
      void loadExam(action.examId, { syncUrlOnSuccess: action.isSwitch })
    }
  }, [practiceError, selections, checkAnswer, finishPractice, loadExam])

  const retryLoadActiveExam = useCallback(() => {
    void loadExam(activeExamId, { syncUrlOnSuccess: false })
  }, [activeExamId, loadExam])

  const dismissError = useCallback(() => {
    setPracticeError(null)
  }, [])

  // Derived view state
  const isInitialLoading = fetchStatus === 'loading'
  const isSwitching = fetchStatus === 'switching'
  const isInitialError = fetchStatus === 'error' && !payload

  const allQuestions = payload?.questions || []
  const summary = computePracticeCompletionSummary(allQuestions, results, bookmarks, selections)

  const hasActiveProgress =
    summary.answeredCount > 0 || summary.checkedCount > 0 || currentIndex > 0
  hasUnsavedActiveAttemptRef.current = Boolean(
    payload && !hasFinishedAttempt && !isCompleted && (summary.answeredCount > 0 || summary.checkedCount > 0)
  )

  const filteredQuestions = allQuestions.filter((q) => {
    const res = results[q.questionId]
    if (filter === 'incorrect') return Boolean(res && !res.isSkipped && res.isCorrect === false)
    if (filter === 'bookmarked') return Boolean(bookmarks[q.questionId])
    return true
  })

  const safeIndex = Math.min(currentIndex, Math.max(0, filteredQuestions.length - 1))
  const currentQ = filteredQuestions[safeIndex] || null
  const currentQuestionId = currentQ?.questionId ?? null

  useEffect(() => {
    setActiveQuestion(currentQuestionId)
  }, [currentQuestionId, setActiveQuestion])

  const currentGraded = currentQ ? Boolean(results[currentQ.questionId]) : false
  const hasCurrentSelection = currentQ ? (selections[currentQ.questionId] || []).length > 0 : false
  const canGoPrevious = safeIndex > 0 && !isSwitching && !isFinishing
  const canGoNext = safeIndex < filteredQuestions.length - 1 && !isSwitching && !isFinishing

  const showFinishPractice = shouldShowFinishPracticeFooter({
    filter,
    safeIndex,
    filteredLength: filteredQuestions.length,
  })
  const canFinishPractice =
    Boolean(payload && allQuestions.length > 0) &&
    !isSwitching &&
    !isFinishing &&
    checkingId === null

  const showUnansweredPrompt = shouldShowUnansweredPrompt({
    filter,
    safeIndex,
    filteredLength: filteredQuestions.length,
    remainingUnansweredCount: summary.remainingUnansweredCount,
    firstUnansweredIndex: summary.firstUnansweredIndex,
  })

  const showViewSummary = shouldShowViewSummaryButton({
    allGraded: summary.allGraded,
    isCompleted,
    isInitialLoading,
    hasFinishedSummary: hasFinishedAttempt,
  })

  const selectFilter = useCallback((nextFilter: PracticeFilter) => {
    setIsCompleted(false)
    setFilter(nextFilter)
    setCurrentIndex(0)
  }, [])

  const openSummary = useCallback(() => {
    setIsCompleted(true)
  }, [])

  const goPrevious = useCallback(() => {
    if (!canGoPrevious) return
    setCurrentIndex((i) => Math.max(0, i - 1))
  }, [canGoPrevious])

  const goNext = useCallback(() => {
    if (!canGoNext) return
    setCurrentIndex((i) => Math.min(filteredQuestions.length - 1, i + 1))
  }, [canGoNext, filteredQuestions.length])

  const retrySaveAttempt = useCallback(async () => {
    const token = pendingSaveReceiptRef.current
    if (!token || attemptRetryInFlightRef.current) return

    const attemptId = attemptIdRef.current
    const sessionAtStart = sessionVersionRef.current
    attemptRetryInFlightRef.current = true
    setAttemptToast(toastTrackerRef.current.setRetrying(attemptId, true))

    try {
      const res = await fetch('/api/study/attempts/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          saveReceiptToken: token,
          expectedUserId: userId,
        }),
      })

      if (sessionAtStart !== sessionVersionRef.current) return

      const body = (await res.json().catch(() => null)) as {
        persistence?: AttemptPersistenceResult
        code?: string
        error?: string
      } | null

      if (res.ok && body?.persistence?.status === 'saved') {
        pendingSaveReceiptRef.current = null
        setAttemptToast(toastTrackerRef.current.reportPersistence('practice', body.persistence))
        return
      }

      const failedPersistence =
        body?.persistence?.status === 'failed' ? body.persistence : null
      const retryable =
        failedPersistence?.retryable ??
        (res.status !== 400 && res.status !== 403 && res.status !== 409)
      if (!retryable) {
        pendingSaveReceiptRef.current = null
      }

      setAttemptToast(
        toastTrackerRef.current.reportPersistence('practice', {
          status: 'failed',
          attemptId,
          completedAt: failedPersistence?.completedAt || new Date().toISOString(),
          errorCode: failedPersistence?.errorCode || body?.code || 'PERSISTENCE_FAILED',
          retryable,
          saveReceiptToken: retryable ? token : undefined,
        })
      )
    } catch {
      if (sessionAtStart !== sessionVersionRef.current) return
      setAttemptToast(
        toastTrackerRef.current.reportPersistence('practice', {
          status: 'failed',
          attemptId,
          completedAt: new Date().toISOString(),
          errorCode: 'NETWORK_ERROR',
          retryable: true,
          saveReceiptToken: token,
        })
      )
    } finally {
      if (sessionAtStart === sessionVersionRef.current) {
        attemptRetryInFlightRef.current = false
      }
    }
  }, [userId])

  const dismissAttemptToast = useCallback(() => {
    toastTrackerRef.current.dismiss()
    setAttemptToast(null)
  }, [])

  const goToFirstUnanswered = useCallback(() => {
    if (summary.firstUnansweredIndex < 0 || isSwitching || isFinishing) return
    setFilter('all')
    setCurrentIndex(summary.firstUnansweredIndex)
  }, [summary.firstUnansweredIndex, isSwitching, isFinishing])

  const reviewIncorrect = useCallback(() => {
    if (summary.incorrectCount === 0 || isSwitching || isFinishing) return
    setIsCompleted(false)
    setFilter('incorrect')
    setCurrentIndex(0)
  }, [summary.incorrectCount, isSwitching, isFinishing])

  const reviewBookmarked = useCallback(() => {
    if (summary.bookmarkedCount === 0 || isSwitching || isFinishing) return
    setIsCompleted(false)
    setFilter('bookmarked')
    setCurrentIndex(0)
  }, [summary.bookmarkedCount, isSwitching, isFinishing])

  const reviewAllQuestions = useCallback(() => {
    if (isSwitching || isFinishing) return
    setIsCompleted(false)
    setFilter('all')
    setCurrentIndex(0)
  }, [isSwitching, isFinishing])

  const restartPractice = useCallback(() => {
    if (isSwitching) return
    // Abort any in-flight Check Answer or Finish Practice request and bump session
    // counters so stale grading responses cannot apply to the fresh attempt.
    // Intentionally keep the bookmark sync controller and completed summaries intact.
    gradingAbortRef.current?.abort()
    gradingLockRef.current = false
    gradingSeqRef.current += 1
    sessionVersionRef.current += 1
    resetAttemptTracking()
    setCheckingId(null)
    setIsFinishing(false)
    setPracticeError(null)
    setConfirmingStartOver(false)
    setSelections({})
    setResults({})
    setFilter('all')
    setCurrentIndex(0)
    setHasFinishedAttempt(false)
    setIsCompleted(false)
  }, [isSwitching, resetAttemptTracking])

  const requestStartOver = useCallback(() => {
    if (isSwitching || isFinishing) return
    setConfirmingStartOver(true)
  }, [isSwitching, isFinishing])

  const cancelStartOver = useCallback(() => {
    setConfirmingStartOver(false)
  }, [])

  const confirmStartOver = useCallback(() => {
    restartPractice()
  }, [restartPractice])

  const displayedExamId = pendingExamId || activeExamId
  const currentExamTitle =
    payload?.exam.title ||
    exams.find((ex) => ex.examId === activeExamId)?.title ||
    'Practice Set'

  return {
    activeExamId,
    displayedExamId,
    currentExamTitle,
    payload,
    fetchStatus,
    isInitialLoading,
    isSwitching,
    isInitialError,
    practiceError,
    allQuestions,
    filteredQuestions,
    filter,
    safeIndex,
    currentQ,
    currentGraded,
    hasCurrentSelection,
    canGoPrevious,
    canGoNext,
    selections,
    results,
    checkingId,
    isFinishing,
    hasFinishedAttempt,
    isCompleted,
    summary,
    hasActiveProgress,
    confirmingStartOver,
    showViewSummary,
    showFinishPractice,
    canFinishPractice,
    showUnansweredPrompt,
    bookmarks,
    bookmarkSync: bookmarksApi.bookmarkSync,
    bookmarkFeedbackPhase: bookmarksApi.bookmarkFeedbackPhase,
    legacyImportCandidate: bookmarksApi.legacyImportCandidate,
    importingLegacy: bookmarksApi.importingLegacy,
    legacyImportError: bookmarksApi.legacyImportError,
    attemptToast,
    selectExam,
    retryLoadActiveExam,
    retryError,
    dismissError,
    retrySaveAttempt,
    dismissAttemptToast,
    selectFilter,
    openSummary,
    toggleOption,
    checkAnswer,
    goPrevious,
    goNext,
    finishPractice,
    goToFirstUnanswered,
    reviewIncorrect,
    reviewBookmarked,
    reviewAllQuestions,
    requestStartOver,
    cancelStartOver,
    confirmStartOver,
    restartPractice,
    toggleBookmark: bookmarksApi.toggleBookmark,
    bookmarkQuestions: bookmarksApi.bookmarkQuestions,
    retryBookmarkSync: bookmarksApi.retryBookmarkSync,
    importLegacyBookmarks: bookmarksApi.importLegacyBookmarks,
    dismissLegacyImport: bookmarksApi.dismissLegacyImport,
  }
}
