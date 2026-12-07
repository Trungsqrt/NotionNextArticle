'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { GradedExamResult } from '../../../lib/study/services/exam-service'
import { LOCAL_STORAGE_WARNING_MESSAGE } from '../../../lib/study/local-progress'
import {
  createBookmarkSyncController,
  type BookmarkSyncController,
  type BookmarkSyncSnapshot,
} from '../../../lib/study/bookmark-sync'
import {
  buildMockExamReviewItems,
  computeReviewFilterCounts,
  getDefaultReviewFilter,
  type ResultReviewFilter,
} from '../../../lib/study/result-review'
import { INITIAL_BOOKMARK_SYNC_SNAPSHOT } from '../practice/usePracticeBookmarks'
import { StudyLink } from '../StudyNavigationContext'
import ResultReviewSection from '../ResultReviewSection'

export interface ExamResultsReviewProps {
  result: GradedExamResult
  userId: string
  storageWarning?: boolean
  onRetrySaveResult?: () => void
  onRetake: () => void
}

function scrollToSection(el: HTMLElement | null): void {
  if (!el || typeof window === 'undefined') return
  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches
  el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' })
}

/**
 * Renders server-graded Mock Exam results: overall score summary, clickable
 * summary metrics, topic accuracy breakdown, and focused one-question-at-a-time
 * review with synchronized bookmarking and Active Recall integration.
 */
export function ExamResultsReview({
  result,
  userId,
  storageWarning = false,
  onRetrySaveResult,
  onRetake,
}: ExamResultsReviewProps) {
  const reviewItems = useMemo(() => buildMockExamReviewItems(result), [result])
  const validQuestionIds = useMemo(
    () => new Set(reviewItems.map((item) => item.questionId)),
    [reviewItems]
  )

  const defaultFilter = getDefaultReviewFilter({
    incorrect: result.incorrectCount,
    skipped: result.skippedCount,
  })

  const [activeFilter, setActiveFilter] = useState<ResultReviewFilter>(defaultFilter)
  const [reviewIndex, setReviewIndex] = useState(0)
  const [bookmarkSync, setBookmarkSync] = useState<BookmarkSyncSnapshot>(
    INITIAL_BOOKMARK_SYNC_SNAPSHOT
  )

  const bookmarkControllerRef = useRef<BookmarkSyncController | null>(null)
  const reviewSectionRef = useRef<HTMLElement>(null)

  // Reset default filter & index if a new exam result is displayed (e.g., after retake)
  useEffect(() => {
    setActiveFilter(
      getDefaultReviewFilter({
        incorrect: result.incorrectCount,
        skipped: result.skippedCount,
      })
    )
    setReviewIndex(0)
  }, [result.examId, result.submittedAt, result.incorrectCount, result.skippedCount])

  // Reuse the existing createBookmarkSyncController for the authenticated user & exam
  useEffect(() => {
    const controller = createBookmarkSyncController({
      userId,
      examId: result.examId,
      validQuestionIds,
      onStateChange: (snapshot) => {
        setBookmarkSync(snapshot)
      },
    })
    bookmarkControllerRef.current = controller
    setBookmarkSync(controller.getSnapshot())
    void controller.loadFromServer()

    function handleOnline() {
      const snap = controller.getSnapshot()
      if (snap.status === 'not_synced' || snap.pendingCount > 0 || snap.loadFailed) {
        void controller.retry()
      }
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', handleOnline)
    }

    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', handleOnline)
      }
      controller.destroy()
      if (bookmarkControllerRef.current === controller) {
        bookmarkControllerRef.current = null
      }
    }
  }, [userId, result.examId, validQuestionIds])

  const counts = useMemo(
    () => computeReviewFilterCounts(reviewItems, bookmarkSync.bookmarks),
    [reviewItems, bookmarkSync.bookmarks]
  )

  const handleSelectFilter = useCallback((nextFilter: ResultReviewFilter) => {
    setActiveFilter(nextFilter)
    setReviewIndex(0)
  }, [])

  const handleMetricFilterClick = useCallback((nextFilter: ResultReviewFilter) => {
    setActiveFilter(nextFilter)
    setReviewIndex(0)
    scrollToSection(reviewSectionRef.current)
  }, [])

  const handleToggleBookmark = useCallback((questionId: string) => {
    bookmarkControllerRef.current?.toggle(questionId)
  }, [])

  const handleBookmarkAllIncorrect = useCallback((questionIds: readonly string[]) => {
    bookmarkControllerRef.current?.enqueueMany(questionIds, 'add')
  }, [])

  const handleRetryBookmarkSync = useCallback(() => {
    void bookmarkControllerRef.current?.retry()
  }, [])

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 sm:py-10 space-y-8 animate-study-feedback">
      {storageWarning && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-zen px-4 py-3 bg-rice-paper-50/90 dark:bg-tea-slate-200/70 border border-earth-rust/35 dark:border-rose-400/35 text-xs text-[#7A4932] dark:text-[#E2BBA2] flex flex-wrap items-center justify-between gap-3"
        >
          <span className="inline-flex items-center gap-2 min-w-0">
            <span
              className="inline-block w-1.5 h-1.5 rounded-full bg-earth-rust shrink-0"
              aria-hidden="true"
            />
            <span>{LOCAL_STORAGE_WARNING_MESSAGE}</span>
          </span>
          {onRetrySaveResult && (
            <button
              type="button"
              onClick={onRetrySaveResult}
              className="px-2.5 py-1 rounded-zen font-medium bg-rice-paper-50 dark:bg-tea-slate-300/70 text-ink-700 dark:text-sage-100 border border-earth-rust/40 hover:border-matcha-500 transition-colors duration-150 motion-reduce:transition-none shrink-0"
            >
              Retry Save
            </button>
          )}
        </div>
      )}

      {/* ── Overall Score Summary & Clickable Filter Metrics ── */}
      <section className="rounded-card p-6 sm:p-8 bg-rice-paper-50/95 dark:bg-tea-slate-200/70 border border-rice-paper-400/75 dark:border-tea-slate-50/50 shadow-zen-sm">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <span className="text-[0.72rem] uppercase tracking-[0.2em] font-medium text-matcha-600 dark:text-matcha-400">
              Exam Results
            </span>
            <h1 className="font-serif text-3xl font-medium text-ink-700 dark:text-sage-100 mt-1 mb-1">
              {result.scorePercent}% - {result.passed ? 'Passed' : 'Not Yet Passed'}
            </h1>
            <p className="text-xs text-ink-400 dark:text-sage-500 m-0">
              Pass threshold: {result.passThresholdPercent}% · {result.totalQuestions} questions
            </p>
          </div>
          <div className="flex flex-wrap gap-2.5">
            <button
              type="button"
              onClick={onRetake}
              className="px-4 py-2 rounded-zen text-xs font-medium bg-matcha-500 hover:bg-matcha-600 text-white transition-colors duration-150 motion-reduce:transition-none"
            >
              Retake Exam
            </button>
            <StudyLink
              href="/study/exams"
              className="px-4 py-2 rounded-zen text-xs font-medium border border-rice-paper-400 dark:border-tea-slate-50/60 text-ink-600 dark:text-sage-300 no-underline"
            >
              All Exams
            </StudyLink>
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-6 text-center">
          <button
            type="button"
            aria-pressed={activeFilter === 'correct'}
            onClick={() => handleMetricFilterClick('correct')}
            className={[
              'rounded-zen py-3 px-2 bg-matcha-50/80 dark:bg-matcha-900/30 border transition-colors duration-150 motion-reduce:transition-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60',
              activeFilter === 'correct'
                ? 'border-matcha-500 dark:border-matcha-400 ring-1 ring-matcha-500/25'
                : 'border-matcha-200/70 dark:border-matcha-700/50 hover:border-matcha-400',
            ].join(' ')}
          >
            <div className="font-serif text-xl font-medium tabular-nums text-matcha-700 dark:text-matcha-300">
              {result.correctCount}
            </div>
            <div className="text-xs text-ink-500 dark:text-sage-400">Correct</div>
          </button>

          <button
            type="button"
            aria-pressed={activeFilter === 'incorrect'}
            onClick={() => handleMetricFilterClick('incorrect')}
            className={[
              'rounded-zen py-3 px-2 bg-earth-rust/[0.07] dark:bg-earth-rust/[0.16] border transition-colors duration-150 motion-reduce:transition-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60',
              activeFilter === 'incorrect'
                ? 'border-earth-rust/80 dark:border-earth-rust ring-1 ring-earth-rust/25'
                : 'border-earth-rust/30 dark:border-earth-rust/45 hover:border-earth-rust/60',
            ].join(' ')}
          >
            <div className="font-serif text-xl font-medium tabular-nums text-[#7A4932] dark:text-[#E2BBA2]">
              {result.incorrectCount}
            </div>
            <div className="text-xs text-ink-500 dark:text-sage-400">Incorrect</div>
          </button>

          <button
            type="button"
            aria-pressed={activeFilter === 'skipped'}
            onClick={() => handleMetricFilterClick('skipped')}
            className={[
              'rounded-zen py-3 px-2 bg-rice-paper-200/70 dark:bg-tea-slate-300/60 border transition-colors duration-150 motion-reduce:transition-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60',
              activeFilter === 'skipped'
                ? 'border-matcha-500 dark:border-matcha-400 ring-1 ring-matcha-500/20'
                : 'border-rice-paper-400/60 dark:border-tea-slate-50/40 hover:border-matcha-400/70',
            ].join(' ')}
          >
            <div className="font-serif text-xl font-medium tabular-nums text-ink-600 dark:text-sage-300">
              {result.skippedCount}
            </div>
            <div className="text-xs text-ink-500 dark:text-sage-400">Skipped</div>
          </button>

          <button
            type="button"
            aria-pressed={activeFilter === 'bookmarked'}
            onClick={() => handleMetricFilterClick('bookmarked')}
            className={[
              'rounded-zen py-3 px-2 bg-rice-paper-200/70 dark:bg-tea-slate-300/60 border transition-colors duration-150 motion-reduce:transition-none cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-matcha-500/60',
              activeFilter === 'bookmarked'
                ? 'border-matcha-500 dark:border-matcha-400 ring-1 ring-matcha-500/20'
                : 'border-rice-paper-400/60 dark:border-tea-slate-50/40 hover:border-matcha-400/70',
            ].join(' ')}
          >
            <div className="font-serif text-xl font-medium tabular-nums text-ink-700 dark:text-sage-100">
              {counts.bookmarked}
            </div>
            <div className="text-xs text-ink-500 dark:text-sage-400">Bookmarked</div>
          </button>
        </div>
      </section>

      {/* ── Topic Breakdown ── */}
      {result.topicBreakdown.length > 0 && (
        <section className="rounded-card p-6 bg-rice-paper-50/90 dark:bg-tea-slate-200/60 border border-rice-paper-400/70 dark:border-tea-slate-50/50 space-y-3">
          <h2 className="font-serif text-lg font-medium text-ink-700 dark:text-sage-100 mt-0 mb-2">
            Topic Breakdown
          </h2>
          {result.topicBreakdown.map((t) => (
            <div key={t.topic} className="flex items-center justify-between text-sm">
              <span className="text-ink-700 dark:text-sage-200">{t.topic}</span>
              <span className="font-mono text-xs text-ink-500 dark:text-sage-400">
                {t.correct}/{t.total} ({t.accuracyPercent}%)
              </span>
            </div>
          ))}
        </section>
      )}

      {/* ── Focused One-Question-At-A-Time Review & Bookmarks ── */}
      <ResultReviewSection
        examId={result.examId}
        items={reviewItems}
        activeFilter={activeFilter}
        reviewIndex={reviewIndex}
        bookmarkSync={bookmarkSync}
        sectionRef={reviewSectionRef}
        onSelectFilter={handleSelectFilter}
        onChangeIndex={setReviewIndex}
        onToggleBookmark={handleToggleBookmark}
        onBookmarkAllIncorrect={handleBookmarkAllIncorrect}
        onRetryBookmarkSync={handleRetryBookmarkSync}
      />
    </div>
  )
}
