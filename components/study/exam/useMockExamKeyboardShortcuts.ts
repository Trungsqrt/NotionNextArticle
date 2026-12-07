'use client'

import { useEffect } from 'react'
import {
  handleMockExamKeyDown,
  type MockExamKeyDownParams,
} from '../../../lib/study/keyboard'

export interface UseMockExamKeyboardShortcutsParams extends MockExamKeyDownParams {
  enabled: boolean
}

export function useMockExamKeyboardShortcuts({
  enabled,
  canGoPrevious,
  canGoNext,
  onPrevious,
  onNext,
}: UseMockExamKeyboardShortcutsParams): void {
  useEffect(() => {
    if (!enabled) return

    function onKeyDown(e: KeyboardEvent) {
      handleMockExamKeyDown(e, {
        canGoPrevious,
        canGoNext,
        onPrevious,
        onNext,
      })
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [enabled, canGoPrevious, canGoNext, onPrevious, onNext])
}
