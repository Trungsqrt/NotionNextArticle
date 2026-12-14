'use client'

import { useEffect } from 'react'
import type { StudyToastNotification } from '../../lib/study/attempt-toast'
import { ZenPendingDot } from './StudySkeletons'

const SUCCESS_AUTO_DISMISS_MS = 4000

export interface StudyToastProps {
  toast: StudyToastNotification | null
  onDismiss: () => void
  onRetry?: () => void
}

/**
 * Minimal, temporary, non-blocking Wabi-Sabi toast notification for completed
 * Practice and Mock Exam persistence status.
 */
export default function StudyToast({ toast, onDismiss, onRetry }: StudyToastProps) {
  useEffect(() => {
    if (!toast || toast.variant !== 'success') return
    const timer = setTimeout(() => {
      onDismiss()
    }, SUCCESS_AUTO_DISMISS_MS)
    return () => clearTimeout(timer)
  }, [toast, onDismiss])

  if (!toast) return null

  const isSuccess = toast.variant === 'success'

  return (
    <div className="fixed z-40 bottom-20 sm:bottom-6 inset-x-4 sm:left-auto sm:right-6 sm:max-w-sm pointer-events-none flex justify-center sm:justify-end">
      <div
        role={isSuccess ? 'status' : 'alert'}
        aria-live={isSuccess ? 'polite' : 'assertive'}
        className={[
          'pointer-events-auto w-full sm:w-auto rounded-zen px-4 py-3 shadow-zen-md backdrop-blur-md border text-xs flex items-center justify-between gap-3 animate-study-feedback',
          isSuccess
            ? 'bg-rice-paper-50/95 dark:bg-tea-slate-200/95 border-matcha-400/75 dark:border-matcha-600/60 text-ink-700 dark:text-sage-100'
            : 'bg-rice-paper-50/95 dark:bg-tea-slate-200/95 border-earth-rust/55 dark:border-earth-rust/65 text-[#7A4932] dark:text-[#E2BBA2]',
        ].join(' ')}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          {isSuccess ? (
            <svg
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="w-4 h-4 text-matcha-600 dark:text-matcha-400 shrink-0"
              aria-hidden="true"
            >
              <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
            </svg>
          ) : (
            <span
              className="inline-block w-2 h-2 rounded-full bg-earth-rust shrink-0"
              aria-hidden="true"
            />
          )}
          <span className="leading-snug">{toast.message}</span>
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {!isSuccess && toast.canRetry && onRetry && (
            <button
              type="button"
              disabled={Boolean(toast.retrying)}
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[4px] font-medium bg-rice-paper-100 dark:bg-tea-slate-300/80 text-ink-700 dark:text-sage-100 border border-earth-rust/45 hover:border-matcha-500 disabled:opacity-55 transition-colors duration-150 motion-reduce:transition-none"
            >
              {toast.retrying && <ZenPendingDot />}
              <span>{toast.retrying ? 'Saving…' : 'Retry'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={onDismiss}
            aria-label="Dismiss notification"
            className="p-1 rounded-[4px] text-ink-400 dark:text-sage-400 hover:text-ink-700 dark:hover:text-sage-100 transition-colors duration-150 motion-reduce:transition-none"
          >
            <svg
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              className="w-3.5 h-3.5"
              aria-hidden="true"
            >
              <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  )
}
