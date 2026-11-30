'use client'

import { useEffect } from 'react'
import { shouldIgnoreStudyShortcut } from '../../../lib/study/keyboard'

export interface UsePracticeKeyboardShortcutsParams {
  enabled: boolean
  currentQuestionId: string | null
  currentGraded: boolean
  hasCurrentSelection: boolean
  isChecking: boolean
  isFinishing: boolean
  canGoPrevious: boolean
  canGoNext: boolean
  showFinishPractice: boolean
  canFinishPractice: boolean
  onPrevious: () => void
  onNext: () => void
  onCheckAnswer: (questionId: string) => void
  onFinishPractice: () => void
}

/**
 * Registers Practice Mode keyboard shortcuts consistent with optional Check Answer:
 * - ArrowLeft / ArrowRight: Previous / Next question
 * - Enter (Smart Enter): Next question (whether unanswered, answered-unchecked, or
 *   checked), or Finish Practice on the final question of the All view
 * - Space: Optional Check Answer when an unchecked selection is present
 */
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
      if (shouldIgnoreStudyShortcut(e)) return
      if (isFinishing) return

      if (e.key === 'ArrowLeft') {
        if (!canGoPrevious) return
        e.preventDefault()
        onPrevious()
        return
      }

      if (e.key === 'ArrowRight') {
        if (!canGoNext) return
        e.preventDefault()
        onNext()
        return
      }

      if (e.key === 'Enter') {
        if (canGoNext) {
          e.preventDefault()
          onNext()
        } else if (showFinishPractice && canFinishPractice && !isChecking) {
          e.preventDefault()
          onFinishPractice()
        }
        return
      }

      if (e.key === ' ') {
        if (!currentGraded && hasCurrentSelection && !isChecking) {
          e.preventDefault()
          onCheckAnswer(currentQuestionId!)
        }
      }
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
