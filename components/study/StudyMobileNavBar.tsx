'use client'

import type { ReactNode } from 'react'

export function NavPrevIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M15 18l-6-6 6-6" />
    </svg>
  )
}

export function NavNextIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M9 6l6 6-6 6" />
    </svg>
  )
}

export function NavCheckIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M5 13l4 4L19 7" />
    </svg>
  )
}

export function NavFinishIcon({ className = 'w-5 h-5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M4 12.5l4 4L15.5 7" />
      <path d="M10.5 16.5l1.5 1.5L20 8" />
    </svg>
  )
}

export const MOBILE_NAV_BTN_SECONDARY =
  'w-12 h-12 inline-flex items-center justify-center shrink-0 rounded-zen border border-rice-paper-400/80 dark:border-tea-slate-50/60 bg-rice-paper-100/90 dark:bg-tea-slate-300/75 text-ink-700 dark:text-sage-200 hover:border-matcha-500 active:scale-[0.97] disabled:opacity-35 disabled:cursor-not-allowed transition-all duration-150 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60'

export const MOBILE_NAV_BTN_CHECK =
  'w-12 h-12 inline-flex items-center justify-center shrink-0 rounded-zen border border-matcha-500/75 bg-matcha-50/90 dark:bg-matcha-900/35 text-matcha-700 dark:text-matcha-300 hover:bg-matcha-100/90 dark:hover:bg-matcha-900/55 active:scale-[0.97] disabled:opacity-35 disabled:cursor-not-allowed transition-all duration-150 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60'

export const MOBILE_NAV_BTN_PRIMARY =
  'w-12 h-12 inline-flex items-center justify-center shrink-0 rounded-zen bg-matcha-500 hover:bg-matcha-600 dark:bg-matcha-600 dark:hover:bg-matcha-500 text-white shadow-zen-sm active:scale-[0.97] disabled:opacity-35 disabled:cursor-not-allowed transition-all duration-150 motion-reduce:transition-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60'

/**
 * Compact, centered fixed bottom action bar for one-handed mobile navigation
 * across Practice Mode, Mock Exam, and Result Review. Hidden on `sm:`+ where
 * the desktop sticky top navigation bar is displayed.
 */
export function StudyMobileNavBar({
  ariaLabel,
  children,
}: {
  ariaLabel: string
  children: ReactNode
}) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="sm:hidden fixed inset-x-0 bottom-0 z-30 bg-rice-paper-50/95 dark:bg-tea-slate-200/95 backdrop-blur-md border-t border-rice-paper-400/70 dark:border-tea-slate-50/50 px-4 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgba(32,36,28,0.06)] dark:shadow-[0_-4px_16px_rgba(0,0,0,0.3)]"
    >
      <div className="flex items-center justify-center gap-3">{children}</div>
    </div>
  )
}
