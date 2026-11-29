'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import type { StudyQuestionPrompt } from '../../../lib/study/types'
import type {
  GradedExamResult,
  StartedExamSession,
} from '../../../lib/study/services/exam-service'
import { saveMockExamResult } from '../../../lib/study/local-progress'
import {
  createMockExamController,
  type ExamSubmitErrorCode,
  type MockExamController,
  type MockExamControllerState,
} from '../../../lib/study/exam-session'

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
  handleSubmit: () => Promise<void>
  retrySaveResult: () => void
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
  currentIdx: 0,
  answers: {},
  flagged: {},
  remainingSeconds: 0,
}

/**
 * Owns the Mock Exam client lifecycle: starting a randomized signed session,
 * running an absolute-deadline countdown timer resilient to background tabs
 * and sleep, triggering automatic expiry submission at most once, tracking
 * answers and flagged questions by stable internal option/question IDs, and
 * submitting to the server for grading and local summary recording.
 */
export function useMockExamSession({
  examId,
  userId,
}: UseMockExamSessionParams): MockExamSessionState {
  const [state, setState] = useState<MockExamControllerState>(INITIAL_UI_STATE)
  const controllerRef = useRef<MockExamController | null>(null)
  const userIdRef = useRef(userId)
  userIdRef.current = userId

  useEffect(() => {
    const controller = createMockExamController({
      examId,
      onRecordResult: (graded) =>
        saveMockExamResult(userIdRef.current, examId, graded, undefined, graded.submittedAt)
          .persisted,
      onStateChange: (next) => {
        setState(next)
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
    await controllerRef.current?.startExam()
  }, [])

  const handleSubmit = useCallback(async () => {
    await controllerRef.current?.submitExam()
  }, [])

  const retrySaveResult = useCallback(() => {
    controllerRef.current?.retrySaveResult()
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
    currentIdx: state.currentIdx,
    currentQuestion,
    answers: state.answers,
    flagged: state.flagged,
    remainingSeconds: state.remainingSeconds,
    answeredTotal,
    canGoPrevious,
    canGoNext,
    startExam,
    handleSubmit,
    retrySaveResult,
    toggleOption,
    toggleFlag,
    selectQuestion,
    goPrevious,
    goNext,
  }
}
