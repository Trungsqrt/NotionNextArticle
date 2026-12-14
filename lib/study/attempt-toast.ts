/**
 * lib/study/attempt-toast.ts - Pure attempt-persistence toast state & deduplication
 * ──────────────────────────────────────────────────────────────────────────────────
 * Guarantees:
 * - Never emits a success toast before confirmed server persistence (`status === 'saved'`).
 * - Never emits duplicate success toasts for the same `attemptId` across re-renders,
 *   repeated callbacks, or idempotent duplicate API responses.
 * - Replaces an error toast with the single success toast once retry succeeds.
 */

import type { StudyAttemptMode } from './types'
import type { AttemptPersistenceResult } from './services/attempt-service'

export const PRACTICE_SAVE_SUCCESS_MESSAGE = 'Practice result saved successfully.'
export const MOCK_EXAM_SAVE_SUCCESS_MESSAGE = 'Mock Exam result saved successfully.'
export const ATTEMPT_SAVE_FAILURE_MESSAGE =
  'Your result is ready, but saving failed. Please try again.'

let dashboardNeedsRefresh = false

/**
 * In-memory (non-LocalStorage) signal set after a completed attempt is confirmed
 * saved in Notion, ensuring client-side navigation back to `/study` bypasses any
 * stale Next.js router cache and fetches fresh server progress.
 */
export function markStudyDashboardStale(): void {
  dashboardNeedsRefresh = true
}

export function consumeStudyDashboardStale(): boolean {
  const stale = dashboardNeedsRefresh
  dashboardNeedsRefresh = false
  return stale
}

export interface StudyToastNotification {
  id: string
  variant: 'success' | 'error'
  message: string
  attemptId: string
  canRetry?: boolean
  retrying?: boolean
}

export function getAttemptSuccessToastMessage(mode: StudyAttemptMode): string {
  return mode === 'practice'
    ? PRACTICE_SAVE_SUCCESS_MESSAGE
    : MOCK_EXAM_SAVE_SUCCESS_MESSAGE
}

export interface AttemptToastTracker {
  getToast(): StudyToastNotification | null
  hasNotifiedSaved(attemptId: string): boolean
  reportPersistence(
    mode: StudyAttemptMode,
    persistence: AttemptPersistenceResult | null | undefined
  ): StudyToastNotification | null
  setRetrying(attemptId: string, retrying: boolean): StudyToastNotification | null
  dismiss(): void
  clearActiveToast(): void
}

export function createAttemptToastTracker(): AttemptToastTracker {
  const notifiedSavedAttemptIds = new Set<string>()
  let activeToast: StudyToastNotification | null = null

  return {
    getToast: () => activeToast,

    hasNotifiedSaved: (attemptId: string) => notifiedSavedAttemptIds.has(attemptId),

    reportPersistence(
      mode: StudyAttemptMode,
      persistence: AttemptPersistenceResult | null | undefined
    ): StudyToastNotification | null {
      if (!persistence || !persistence.attemptId) {
        return activeToast
      }

      if (persistence.status === 'saved') {
        markStudyDashboardStale()
        if (notifiedSavedAttemptIds.has(persistence.attemptId)) {
          // Already confirmed & toasted for this attemptId: clear any stale error without re-toasting
          if (activeToast?.variant === 'error' && activeToast.attemptId === persistence.attemptId) {
            activeToast = null
          }
          return activeToast
        }
        notifiedSavedAttemptIds.add(persistence.attemptId)
        activeToast = {
          id: `saved:${persistence.attemptId}`,
          variant: 'success',
          message: getAttemptSuccessToastMessage(mode),
          attemptId: persistence.attemptId,
        }
        return activeToast
      }

      // Failure path: never downgrade an already-saved attempt back to error
      if (notifiedSavedAttemptIds.has(persistence.attemptId)) {
        return activeToast
      }

      activeToast = {
        id: `error:${persistence.attemptId}`,
        variant: 'error',
        message: ATTEMPT_SAVE_FAILURE_MESSAGE,
        attemptId: persistence.attemptId,
        canRetry: Boolean(persistence.retryable && persistence.saveReceiptToken),
        retrying: false,
      }
      return activeToast
    },

    setRetrying(attemptId: string, retrying: boolean): StudyToastNotification | null {
      if (activeToast && activeToast.variant === 'error' && activeToast.attemptId === attemptId) {
        activeToast = { ...activeToast, retrying }
      }
      return activeToast
    },

    dismiss(): void {
      activeToast = null
    },

    clearActiveToast(): void {
      activeToast = null
    },
  }
}
