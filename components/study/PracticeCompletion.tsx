'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { StudyQuestionPrompt } from '../../lib/study/types'
import type { BookmarkSyncSnapshot } from '../../lib/study/bookmark-sync'
import {
  buildActiveRecallExamHref,
  buildPracticeReviewItems,
  getDefaultReviewFilter,
  type ResultReviewFilter,
} from '../../lib/study/result-review'
import { StudyLink } from './StudyNavigationContext'
import ResultReviewSection from './ResultReviewSection'
import type { PracticeResultEntry } from './practice/types'

export interface PracticeCompletionProps {
  examId: string
  examTitle: string
  accuracyPercent: number
  answeredCount: number
  totalQuestions: number
  correctCount: number
  incorrectCount: number
  skippedCount: number
  bookmarkedCount: number
  questions: readonly StudyQuestionPrompt[]
  results: Readonly<Record<string, PracticeResultEntry>>
  bookmarkSync: BookmarkSyncSnapshot
  onToggleBookmark: (questionId: string) => void
  onBookmarkAllIncorrect: (questionIds: readonly string[]) => void
  onRetryBookmarkSync: () => void
  onRestart: () => void
  disabled?: boolean
}

const RING_SIZE = 120
const RING_STROKE = 7
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

function scrollToSection(el: HTMLElement | null): void {
  if (!el || typeof window === 'undefined') return
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
}

export default function PracticeCompletion({
  examId,
  examTitle,
  accuracyPercent,
  answeredCount,
  totalQuestions,
  correctCount,
  incorrectCount,
  skippedCount,
  bookmarkedCount,
  questions,
  results,
  bookmarkSync,
  onToggleBookmark,
  onBookmarkAllIncorrect,
  onRetryBookmarkSync,
  onRestart,
  disabled = false,
}: PracticeCompletionProps) {
  const reviewItems = useMemo(
    () => buildPracticeReviewItems(questions, results),
    [questions, results]
  )

  const [activeFilter, setActiveFilter] = useState<ResultReviewFilter>(() =>
    getDefaultReviewFilter({ incorrect: incorrectCount, skipped: skippedCount })
  )
  const [reviewIndex, setReviewIndex] = useState(0)
  const reviewSectionRef = useRef<HTMLElement>(null)

  // Reset default filter & position when switching exams
  useEffect(() => {
    setActiveFilter(
      getDefaultReviewFilter({ incorrect: incorrectCount, skipped: skippedCount })
    )
    setReviewIndex(0)
  }, [examId, incorrectCount, skippedCount])

  const handleSelectFilter = useCallback((nextFilter: ResultReviewFilter) => {
    setActiveFilter(nextFilter)
    setReviewIndex(0)
  }, [])

  const handleMetricFilterClick = useCallback((nextFilter: ResultReviewFilter) => {
    setActiveFilter(nextFilter)
    setReviewIndex(0)
    scrollToSection(reviewSectionRef.current)
  }, [])

  const clampedAccuracy = Math.max(0, Math.min(100, accuracyPercent))
  const strokeDashoffset =
    RING_CIRCUMFERENCE - (clampedAccuracy / 100) * RING_CIRCUMFERENCE
  const activeRecallHref = buildActiveRecallExamHref(examId)

  return (
    <div className="space-y-8 animate-study-feedback">
      <section
        aria-label="Practice completed summary"
        aria-busy={disabled || undefined}
        className={[
          'rounded-card p-6 sm:p-10 bg-rice-paper-50/95 dark:bg-tea-slate-200/70',
          'border border-rice-paper-400/75 dark:border-tea-slate-50/50 shadow-zen-sm',
          'space-y-8 transition-opacity duration-150 ease-zen motion-reduce:transition-none',
          disabled ? 'opacity-60' : 'opacity-100',
        ].join(' ')}
      >
        {/* ── Calm Header ── */}
        <header className="text-center space-y-2 max-w-lg mx-auto">
          <p className="text-[0.72rem] uppercase tracking-[0.18em] font-medium text-matcha-600 dark:text-matcha-400 m-0">
            {examTitle}
          </p>
          <h2 className="font-serif text-2xl sm:text-3xl font-medium text-ink-700 dark:text-sage-100 m-0">
            Practice Completed
          </h2>
          <p className="font-serif italic text-[0.95rem] text-ink-500 dark:text-sage-400 m-0">
            Small steps, lasting knowledge.
          </p>
        </header>

        {/* ── Circular Accuracy Indicator ── */}
        <div className="flex flex-col items-center gap-2">
          <div
            role="img"
            aria-label={`Practice accuracy: ${clampedAccuracy}%`}
            className="relative w-32 h-32 flex items-center justify-center"
          >
            <svg
              viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
              className="w-full h-full -rotate-90"
              aria-hidden="true"
            >
              <circle
                cx={RING_SIZE / 2}
                cy={RING_SIZE / 2}
                r={RING_RADIUS}
                fill="none"
                strokeWidth={RING_STROKE}
                className="stroke-rice-paper-300 dark:stroke-tea-slate-100"
              />
              <circle
                cx={RING_SIZE / 2}
                cy={RING_SIZE / 2}
                r={RING_RADIUS}
                fill="none"
                strokeWidth={RING_STROKE}
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={strokeDashoffset}
                className="stroke-matcha-500 dark:stroke-matcha-400 transition-[stroke-dashoffset] duration-500 ease-zen motion-reduce:transition-none"
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
              <span className="font-serif text-3xl font-medium tabular-nums text-ink-700 dark:text-sage-100 leading-none">
                {clampedAccuracy}%
              </span>
              <span className="text-[0.68rem] uppercase tracking-[0.16em] text-ink-400 dark:text-sage-500 mt-1.5">
                Accuracy
              </span>
            </div>
          </div>
          {skippedCount > 0 && (
            <p className="text-[0.72rem] text-ink-400 dark:text-sage-500 m-0">
              Based on {answeredCount} answered{' '}
              {answeredCount === 1 ? 'question' : 'questions'} ({skippedCount} skipped)
            </p>
          )}
        </div>

        {/* ── Summary Metrics (Correct, Incorrect, Skipped & Bookmarked filter the review below) ── */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-center">
          <div className="rounded-zen py-3.5 px-3 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 border border-rice-paper-400/55 dark:border-tea-slate-50/40">
            <div className="font-serif text-xl font-medium tabular-nums text-ink-700 dark:text-sage-100">
              {answeredCount}
              <span className="text-xs font-mono text-ink-400 dark:text-sage-500 font-normal">
                /{totalQuestions}
              </span>
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Answered</div>
          </div>

          <button
            type="button"
            disabled={disabled}
            aria-pressed={activeFilter === 'correct'}
            onClick={() => handleMetricFilterClick('correct')}
            className={[
              'rounded-zen py-3.5 px-3 bg-matcha-50/85 dark:bg-matcha-900/30 border transition-colors duration-150 motion-reduce:transition-none cursor-pointer disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60',
              activeFilter === 'correct'
                ? 'border-matcha-500 dark:border-matcha-400 ring-1 ring-matcha-500/25'
                : 'border-matcha-200/75 dark:border-matcha-700/50 hover:border-matcha-400',
            ].join(' ')}
          >
            <div className="font-serif text-xl font-medium tabular-nums text-matcha-700 dark:text-matcha-300">
              {correctCount}
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Correct</div>
          </button>

          <button
            type="button"
            disabled={disabled}
            aria-pressed={activeFilter === 'incorrect'}
            onClick={() => handleMetricFilterClick('incorrect')}
            className={[
              'rounded-zen py-3.5 px-3 bg-earth-rust/[0.07] dark:bg-earth-rust/[0.16] border transition-colors duration-150 motion-reduce:transition-none cursor-pointer disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60',
              activeFilter === 'incorrect'
                ? 'border-earth-rust/80 dark:border-earth-rust ring-1 ring-earth-rust/25'
                : 'border-earth-rust/30 dark:border-earth-rust/45 hover:border-earth-rust/60',
            ].join(' ')}
          >
            <div className="font-serif text-xl font-medium tabular-nums text-[#7A4932] dark:text-[#E2BBA2]">
              {incorrectCount}
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Incorrect</div>
          </button>

          <button
            type="button"
            disabled={disabled}
            aria-pressed={activeFilter === 'skipped'}
            onClick={() => handleMetricFilterClick('skipped')}
            className={[
              'rounded-zen py-3.5 px-3 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 border transition-colors duration-150 motion-reduce:transition-none cursor-pointer disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60',
              activeFilter === 'skipped'
                ? 'border-matcha-500 dark:border-matcha-400 ring-1 ring-matcha-500/20'
                : 'border-rice-paper-400/55 dark:border-tea-slate-50/40 hover:border-matcha-400/70',
            ].join(' ')}
          >
            <div className="font-serif text-xl font-medium tabular-nums text-ink-600 dark:text-sage-300">
              {skippedCount}
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Skipped</div>
          </button>

          <button
            type="button"
            disabled={disabled}
            aria-pressed={activeFilter === 'bookmarked'}
            onClick={() => handleMetricFilterClick('bookmarked')}
            className={[
              'col-span-2 sm:col-span-1 rounded-zen py-3.5 px-3 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 border transition-colors duration-150 motion-reduce:transition-none cursor-pointer disabled:opacity-60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60',
              activeFilter === 'bookmarked'
                ? 'border-matcha-500 dark:border-matcha-400 ring-1 ring-matcha-500/20'
                : 'border-rice-paper-400/55 dark:border-tea-slate-50/40 hover:border-matcha-400/70',
            ].join(' ')}
          >
            <div className="font-serif text-xl font-medium tabular-nums text-ink-700 dark:text-sage-100">
              {bookmarkedCount}
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Bookmarked</div>
          </button>
        </div>

        {/* ── Actions ── */}
        <div className="pt-2 border-t border-rice-paper-400/60 dark:border-tea-slate-50/40 flex flex-wrap items-center justify-center gap-3">
          <button
            type="button"
            disabled={disabled}
            onClick={onRestart}
            className="px-4 py-2 rounded-zen text-[0.82rem] font-medium bg-matcha-500 hover:bg-matcha-600 dark:bg-matcha-600 dark:hover:bg-matcha-500 text-white shadow-zen-sm transition-colors duration-150 motion-reduce:transition-none disabled:opacity-40"
          >
            Retake Practice
          </button>

          <StudyLink
            href={activeRecallHref}
            className="px-4 py-2 rounded-zen text-[0.82rem] font-medium text-matcha-700 dark:text-matcha-300 bg-matcha-50/90 dark:bg-matcha-900/35 border border-matcha-400/60 dark:border-matcha-600/50 hover:bg-matcha-100/80 dark:hover:bg-matcha-900/55 no-underline transition-colors duration-150 motion-reduce:transition-none"
          >
            {bookmarkedCount > 0
              ? `Open Active Recall (${bookmarkedCount}) →`
              : 'Open Active Recall →'}
          </StudyLink>

          <StudyLink
            href="/study"
            className="px-4 py-2 rounded-zen text-[0.82rem] font-medium text-ink-500 dark:text-sage-400 hover:text-matcha-600 dark:hover:text-matcha-300 no-underline transition-colors duration-150 motion-reduce:transition-none"
          >
            Return to Dashboard
          </StudyLink>
        </div>
      </section>

      {/* ── Focused One-Question-At-A-Time Review & Bookmarks (shared Practice controller) ── */}
      <ResultReviewSection
        examId={examId}
        items={reviewItems}
        activeFilter={activeFilter}
        reviewIndex={reviewIndex}
        bookmarkSync={bookmarkSync}
        disabled={disabled}
        sectionRef={reviewSectionRef}
        onSelectFilter={handleSelectFilter}
        onChangeIndex={setReviewIndex}
        onToggleBookmark={onToggleBookmark}
        onBookmarkAllIncorrect={onBookmarkAllIncorrect}
        onRetryBookmarkSync={onRetryBookmarkSync}
      />
    </div>
  )
}
