'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import type { StudyQuestionPrompt } from '../../../lib/study/types'
import type {
  GradedExamResult,
  StartedExamSession,
} from '../../../lib/study/services/exam-service'
import {
  createMockExamController,
  type ExamSubmitErrorCode,
  type MockExamController,
  type MockExamControllerState,
} from '../../../lib/study/exam-session'
import type { AttemptPersistenceResult } from '../../../lib/study/services/attempt-service'
import {
  createAttemptToastTracker,
  type StudyToastNotification,
} from '../../../lib/study/attempt-toast'
import { useStudyNavigation } from '../StudyNavigationContext'

const LEAVE_MOCK_EXAM_WARNING =
  'You have an active mock exam attempt in progress. Leaving this page will discard your current attempt. Previously completed exam summaries will not be affected.'

export interface UseMockExamSessionParams {
  examId: string
  userId: string
}

export interface MockExamSessionState {
  session: StartedExamSession | null
  result: GradedExamResult | null
  loading: boolean
  submitting: boolean
  error: string
  submitErrorCode: ExamSubmitErrorCode | null
  canRetrySubmit: boolean
  deadlineReached: boolean
  storageWarning: boolean
  attemptToast: StudyToastNotification | null
  confirmingRestart: boolean
  currentIdx: number
  currentQuestion: StudyQuestionPrompt | null
  answers: Record<string, string[]>
  flagged: Record<string, boolean>
  remainingSeconds: number
  answeredTotal: number
  canGoPrevious: boolean
  canGoNext: boolean

  // Actions
  startExam: () => Promise<void>
  requestRestart: () => void
  cancelRestart: () => void
  confirmRestart: () => Promise<void>
  handleSubmit: () => Promise<void>
  retrySaveResult: () => void
  retryAttemptSave: () => Promise<void>
  dismissAttemptToast: () => void
  toggleOption: (questionId: string, optionId: string, isMulti: boolean) => void
  toggleFlag: (questionId: string) => void
  selectQuestion: (index: number) => void
  goPrevious: () => void
  goNext: () => void
}

const INITIAL_UI_STATE: MockExamControllerState = {
  session: null,
  result: null,
  loading: true,
  submitting: false,
  error: '',
  submitErrorCode: null,
  canRetrySubmit: false,
  deadlineReached: false,
  storageWarning: false,
  attemptPersistence: null,
  retryingAttemptSave: false,
  currentIdx: 0,
  answers: {},
  flagged: {},
  remainingSeconds: 0,
}

/**
 * Owns the Mock Exam client lifecycle: starting a fresh randomized signed session,
 * running an absolute-deadline countdown timer resilient to background tabs
 * and sleep, triggering automatic expiry submission at most once, recovering
 * cleanly from HTTP 401 auth errors without losing answers, tracking answers
 * and flagged questions by stable internal option/question IDs, and submitting
 * to the server for grading and local summary recording.
 */
export function useMockExamSession({
  examId,
  userId,
}: UseMockExamSessionParams): MockExamSessionState {
  const [state, setState] = useState<MockExamControllerState>(INITIAL_UI_STATE)
  const [confirmingRestart, setConfirmingRestart] = useState(false)
  const [attemptToast, setAttemptToast] = useState<StudyToastNotification | null>(null)
  const controllerRef = useRef<MockExamController | null>(null)
  const toastTrackerRef = useRef(createAttemptToastTracker())
  const lastPersistenceRef = useRef<AttemptPersistenceResult | null>(null)
  const lastRetryingRef = useRef(false)
  const userIdRef = useRef(userId)
  userIdRef.current = userId
  const hasActiveUnfinishedAttemptRef = useRef(false)
  const { registerNavigationGuard } = useStudyNavigation()

  hasActiveUnfinishedAttemptRef.current = Boolean(state.session && !state.result)

  useEffect(() => {
    const ownerUserId = userIdRef.current
    const controller = createMockExamController({
      examId,
      expectedUserId: ownerUserId,
      onStateChange: (next) => {
        setState(next)

        if (!next.result) {
          if (lastPersistenceRef.current !== null || lastRetryingRef.current) {
            lastPersistenceRef.current = null
            lastRetryingRef.current = false
            toastTrackerRef.current.clearActiveToast()
            setAttemptToast(null)
          }
          return
        }

        if (next.attemptPersistence !== lastPersistenceRef.current) {
          lastPersistenceRef.current = next.attemptPersistence
          const updated = toastTrackerRef.current.reportPersistence(
            'mock_exam',
            next.attemptPersistence
          )
          setAttemptToast(updated)
        }

        if (next.retryingAttemptSave !== lastRetryingRef.current) {
          lastRetryingRef.current = next.retryingAttemptSave
          if (next.attemptPersistence?.attemptId) {
            setAttemptToast(
              toastTrackerRef.current.setRetrying(
                next.attemptPersistence.attemptId,
                next.retryingAttemptSave
              )
            )
          }
        }
      },
    })
    controllerRef.current = controller
    void controller.startExam()

    return () => {
      controller.dispose()
      if (controllerRef.current === controller) {
        controllerRef.current = null
      }
    }
  }, [examId])

  // Lightweight navigation guard + best-effort beforeunload warning while exam is active
  useEffect(() => {
    const unregister = registerNavigationGuard(() =>
      hasActiveUnfinishedAttemptRef.current ? LEAVE_MOCK_EXAM_WARNING : null
    )
    function handleBeforeUnload(event: BeforeUnloadEvent) {
      if (!hasActiveUnfinishedAttemptRef.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      unregister()
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [registerNavigationGuard])

  // Absolute-deadline countdown timer + tab visibility / device wake resync
  const activeSessionToken = state.session?.examToken ?? null
  const hasResult = Boolean(state.result)
  useEffect(() => {
    if (!activeSessionToken || hasResult) return
    const controller = controllerRef.current
    if (!controller) return

    let intervalId: ReturnType<typeof setInterval> | null = null

    const stopInterval = () => {
      if (intervalId !== null) {
        clearInterval(intervalId)
        intervalId = null
      }
    }

    const resync = () => {
      const outcome = controller.syncClock()
      if (outcome.shouldStopTimer) {
        stopInterval()
      }
    }

    // Immediate sync on mount/session activation
    const initial = controller.syncClock()
    if (!initial.shouldStopTimer) {
      intervalId = setInterval(resync, 1000)
    }

    const handleVisibilityChange = () => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        resync()
      }
    }

    document.addEventListener('visibilitychange', handleVisibilityChange)
    window.addEventListener('focus', resync)
    window.addEventListener('pageshow', resync)

    return () => {
      stopInterval()
      document.removeEventListener('visibilitychange', handleVisibilityChange)
      window.removeEventListener('focus', resync)
      window.removeEventListener('pageshow', resync)
    }
  }, [activeSessionToken, hasResult])

  const startExam = useCallback(async () => {
    setConfirmingRestart(false)
    await controllerRef.current?.startExam()
  }, [])

  const requestRestart = useCallback(() => {
    if (state.submitting) return
    setConfirmingRestart(true)
  }, [state.submitting])

  const cancelRestart = useCallback(() => {
    setConfirmingRestart(false)
  }, [])

  const confirmRestart = useCallback(async () => {
    setConfirmingRestart(false)
    await controllerRef.current?.startExam()
  }, [])

  const handleSubmit = useCallback(async () => {
    setConfirmingRestart(false)
    await controllerRef.current?.submitExam()
  }, [])

  const retrySaveResult = useCallback(() => {
    controllerRef.current?.retrySaveResult()
  }, [])

  const retryAttemptSave = useCallback(async () => {
    await controllerRef.current?.retryAttemptSave()
  }, [])

  const dismissAttemptToast = useCallback(() => {
    toastTrackerRef.current.dismiss()
    setAttemptToast(null)
  }, [])

  const toggleOption = useCallback(
    (questionId: string, optionId: string, isMulti: boolean) => {
      controllerRef.current?.toggleOption(questionId, optionId, isMulti)
    },
    []
  )

  const toggleFlag = useCallback((questionId: string) => {
    controllerRef.current?.toggleFlag(questionId)
  }, [])

  const selectQuestion = useCallback((index: number) => {
    controllerRef.current?.selectQuestion(index)
  }, [])

  const goPrevious = useCallback(() => {
    controllerRef.current?.goPrevious()
  }, [])

  const goNext = useCallback(() => {
    controllerRef.current?.goNext()
  }, [])

  const totalQuestions = state.session?.questions.length ?? 0
  const canGoPrevious = Boolean(state.session && !state.submitting && state.currentIdx > 0)
  const canGoNext = Boolean(
    state.session && !state.submitting && state.currentIdx < totalQuestions - 1
  )
  const currentQuestion = state.session?.questions[state.currentIdx] ?? null
  const answeredTotal = Object.values(state.answers).filter((a) => a.length > 0).length

  return {
    session: state.session,
    result: state.result,
    loading: state.loading,
    submitting: state.submitting,
    error: state.error,
    submitErrorCode: state.submitErrorCode,
    canRetrySubmit: state.canRetrySubmit,
    deadlineReached: state.deadlineReached,
    storageWarning: state.storageWarning,
    attemptToast,
    confirmingRestart,
    currentIdx: state.currentIdx,
    currentQuestion,
    answers: state.answers,
    flagged: state.flagged,
    remainingSeconds: state.remainingSeconds,
    answeredTotal,
    canGoPrevious,
    canGoNext,
    startExam,
    requestRestart,
    cancelRestart,
    confirmRestart,
    handleSubmit,
    retrySaveResult,
    retryAttemptSave,
    dismissAttemptToast,
    toggleOption,
    toggleFlag,
    selectQuestion,
    goPrevious,
    goNext,
  }
}
