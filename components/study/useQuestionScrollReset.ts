'use client'

import { useEffect, useRef, type RefObject } from 'react'

/** Fixed global Header height (56px) plus calm top breathing space */
const TOP_CLEARANCE_PX = 72

/**
 * Resets viewport scroll back to the top of the question card when switching
 * questions, ONLY if the card top has scrolled above the fixed site header
 * (for example, after reading a long explanation). Avoids jarring jumps when
 * the question header is already comfortably visible.
 */
export function useQuestionScrollReset(
  containerRef: RefObject<HTMLElement>,
  questionKey: string | number | null
): void {
  const prevKeyRef = useRef<string | number | null>(questionKey)

  useEffect(() => {
    const prevKey = prevKeyRef.current
    prevKeyRef.current = questionKey
    if (prevKey === null || questionKey === null || prevKey === questionKey) {
      return
    }
    if (typeof window === 'undefined') return
    const el = containerRef.current
    if (!el) return

    const rect = el.getBoundingClientRect()
    if (rect.top < TOP_CLEARANCE_PX) {
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
      const targetTop = Math.max(0, window.scrollY + rect.top - TOP_CLEARANCE_PX)
      window.scrollTo({
        top: targetTop,
        behavior: reduced ? 'auto' : 'smooth',
      })
    }
  }, [containerRef, questionKey])
}
