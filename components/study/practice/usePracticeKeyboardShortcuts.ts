'use client'

import { useEffect } from 'react'
import {
  handlePracticeKeyDown,
  type PracticeKeyDownParams,
} from '../../../lib/study/keyboard'

export interface UsePracticeKeyboardShortcutsParams extends PracticeKeyDownParams {
  enabled: boolean
}

export function usePracticeKeyboardShortcuts({
  enabled,
  currentQuestionId,
  currentGraded,
  hasCurrentSelection,
  isChecking,
  isFinishing,
  canGoPrevious,
  canGoNext,
  showFinishPractice,
  canFinishPractice,
  onPrevious,
  onNext,
  onCheckAnswer,
  onFinishPractice,
}: UsePracticeKeyboardShortcutsParams) {
  useEffect(() => {
    if (!enabled || !currentQuestionId) {
      return
    }

    function onKeyDown(e: KeyboardEvent) {
      handlePracticeKeyDown(e, {
        currentQuestionId,
        currentGraded,
        hasCurrentSelection,
        isChecking,
        isFinishing,
        canGoPrevious,
        canGoNext,
        showFinishPractice,
        canFinishPractice,
        onPrevious,
        onNext,
        onCheckAnswer,
        onFinishPractice,
      })
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [
    enabled,
    currentQuestionId,
    currentGraded,
    hasCurrentSelection,
    isChecking,
    isFinishing,
    canGoPrevious,
    canGoNext,
    showFinishPractice,
    canFinishPractice,
    onPrevious,
    onNext,
    onCheckAnswer,
    onFinishPractice,
  ])
}
