'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import {
  formatOptionDisplayLabels,
  getOptionDisplayLabel,
} from '../../lib/study/exam-shuffle'
import type { BookmarkSyncSnapshot } from '../../lib/study/bookmark-sync'
import {
  buildActiveRecallExamHref,
  computeReviewFilterCounts,
  filterReviewItems,
  getUnbookmarkedIncorrectQuestionIds,
  handleResultReviewKeyDown,
  reconcileReviewIndex,
  RESULT_REVIEW_FILTERS,
  type ResultReviewFilter,
  type ResultReviewItem,
} from '../../lib/study/result-review'
import StudyRichText from './StudyRichText'
import { StudyLink } from './StudyNavigationContext'
import { ZenPendingDot } from './StudySkeletons'
import { useQuestionScrollReset } from './useQuestionScrollReset'
import {
  MOBILE_NAV_BTN_SECONDARY,
  NavNextIcon,
  NavPrevIcon,
  StudyMobileNavBar,
} from './StudyMobileNavBar'

function CheckIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M3.5 8.5L6.5 11.5L12.5 4.5" />
    </svg>
  )
}

function CrossIcon({ className = 'w-3.5 h-3.5' }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path d="M4.5 4.5L11.5 11.5M11.5 4.5L4.5 11.5" />
    </svg>
  )
}

interface ReviewOptionPresentation {
  cardTone: string
  badgeTone: string
  statusLabel: string | null
  isWrongSelection: boolean
}

function getReviewOptionPresentation(params: {
  isSelected: boolean
  isCorrectOpt: boolean
  isMulti: boolean
}): ReviewOptionPresentation {
  const { isSelected, isCorrectOpt, isMulti } = params

  if (isSelected && isCorrectOpt) {
    return {
      cardTone:
        'bg-matcha-100/80 dark:bg-matcha-900/50 border-matcha-500 dark:border-matcha-400/85 ring-1 ring-matcha-500/20 dark:ring-matcha-400/20 text-ink-700 dark:text-sage-100',
      badgeTone: 'bg-matcha-600 dark:bg-matcha-500 text-white',
      statusLabel: 'Your answer · Correct',
      isWrongSelection: false,
    }
  }

  if (!isSelected && isCorrectOpt) {
    return {
      cardTone: [
        'bg-matcha-50/90 dark:bg-matcha-900/35 border-matcha-500/80 dark:border-matcha-400/70 text-ink-700 dark:text-sage-100',
        isMulti ? 'border-dashed' : '',
      ].join(' '),
      badgeTone: 'bg-matcha-200/90 dark:bg-matcha-800 text-matcha-800 dark:text-matcha-200',
      statusLabel: isMulti ? 'Missed · Correct answer' : 'Correct answer',
      isWrongSelection: false,
    }
  }

  if (isSelected && !isCorrectOpt) {
    return {
      cardTone:
        'bg-earth-rust/[0.10] dark:bg-earth-rust/[0.20] border-earth-rust/80 dark:border-earth-rust/85 ring-1 ring-earth-rust/20 text-ink-700 dark:text-sage-100',
      badgeTone: 'bg-earth-rust text-white',
      statusLabel: 'Your answer · Incorrect',
      isWrongSelection: true,
    }
  }

  return {
    cardTone:
      'bg-rice-paper-100/55 dark:bg-tea-slate-300/40 border-rice-paper-400/50 dark:border-tea-slate-50/30 text-ink-500/85 dark:text-sage-400/85',
    badgeTone: 'bg-rice-paper-200 dark:bg-tea-slate-100 text-ink-600 dark:text-sage-300',
    statusLabel: null,
    isWrongSelection: false,
  }
}

function getEmptyFilterMessage(filter: ResultReviewFilter): string {
  switch (filter) {
    case 'incorrect':
      return 'No incorrect answers in this attempt.'
    case 'correct':
      return 'No correct answers recorded in this attempt.'
    case 'skipped':
      return 'No skipped questions in this attempt.'
    case 'bookmarked':
      return 'No bookmarked questions in this exam yet. Bookmark any question to study it in Active Recall.'
    default:
      return 'No questions are available to review.'
  }
}

export interface ResultReviewSectionProps {
  examId: string
  items: readonly ResultReviewItem[]
  activeFilter: ResultReviewFilter
  reviewIndex: number
  bookmarkSync: BookmarkSyncSnapshot
  disabled?: boolean
  sectionRef?: React.RefObject<HTMLElement>
  onSelectFilter: (filter: ResultReviewFilter) => void
  onChangeIndex: (index: number) => void
  onToggleBookmark: (questionId: string) => void
  onBookmarkAllIncorrect: (questionIds: readonly string[]) => void
  onRetryBookmarkSync: () => void
}

/**
 * Shared, focused one-question-at-a-time post-attempt review interface for both
 * Mock Exam Results and Practice Completion.
 */
export default function ResultReviewSection({
  examId,
  items,
  activeFilter,
  reviewIndex,
  bookmarkSync,
  disabled = false,
  sectionRef,
  onSelectFilter,
  onChangeIndex,
  onToggleBookmark,
  onBookmarkAllIncorrect,
  onRetryBookmarkSync,
}: ResultReviewSectionProps) {
  const bookmarks = bookmarkSync.bookmarks
  const counts = useMemo(
    () => computeReviewFilterCounts(items, bookmarks),
    [items, bookmarks]
  )
  const filteredItems = useMemo(
    () => filterReviewItems(items, activeFilter, bookmarks),
    [items, activeFilter, bookmarks]
  )
  const unbookmarkedIncorrectIds = useMemo(
    () => getUnbookmarkedIncorrectQuestionIds(items, bookmarks),
    [items, bookmarks]
  )

  const safeIndex = reconcileReviewIndex(reviewIndex, filteredItems.length)
  const currentItem = filteredItems[safeIndex] ?? null
  const canGoPrevious = safeIndex > 0 && !disabled
  const canGoNext = safeIndex < filteredItems.length - 1 && !disabled
  const reviewCardRef = useRef<HTMLElement>(null)

  useQuestionScrollReset(reviewCardRef, currentItem?.questionId ?? null)

  // Track brief "Saved" confirmation only after a real persistence event in this view
  const [showSavedLabel, setShowSavedLabel] = useState(false)
  const lastSeenConfirmIdRef = useRef<number>(bookmarkSync.lastConfirmedEvent?.id ?? 0)

  useEffect(() => {
    const confirmedId = bookmarkSync.lastConfirmedEvent?.id ?? 0
    if (
      confirmedId > lastSeenConfirmIdRef.current &&
      bookmarkSync.status === 'saved' &&
      bookmarkSync.pendingCount === 0
    ) {
      lastSeenConfirmIdRef.current = confirmedId
      setShowSavedLabel(true)
      const timer = setTimeout(() => setShowSavedLabel(false), 2400)
      return () => clearTimeout(timer)
    }
    if (bookmarkSync.status === 'saving' || bookmarkSync.status === 'not_synced') {
      setShowSavedLabel(false)
    }
  }, [bookmarkSync.lastConfirmedEvent?.id, bookmarkSync.status, bookmarkSync.pendingCount])

  // Keep parent reviewIndex reconciled when filteredItems shrinks (e.g. unbookmarking in Bookmarked filter)
  useEffect(() => {
    if (safeIndex !== reviewIndex) {
      onChangeIndex(safeIndex)
    }
  }, [safeIndex, reviewIndex, onChangeIndex])

  // ArrowLeft / ArrowRight / Enter keyboard navigation guarded against interactive & editable controls
  useEffect(() => {
    if (disabled || filteredItems.length <= 1) return

    function handleKeyDown(event: KeyboardEvent) {
      handleResultReviewKeyDown(event, {
        safeIndex,
        filteredLength: filteredItems.length,
        onChangeIndex,
      })
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [disabled, filteredItems.length, safeIndex, onChangeIndex])

  if (items.length === 0) return null

  const activeRecallHref = buildActiveRecallExamHref(examId)
  const isSavingBookmarks = bookmarkSync.status === 'saving'
  const isSyncError = bookmarkSync.status === 'not_synced'
  const allIncorrectBookmarked = counts.incorrect > 0 && unbookmarkedIncorrectIds.length === 0

  const selectedSet = currentItem ? new Set(currentItem.selectedOptionIds) : null
  const correctSet = currentItem ? new Set(currentItem.correctOptionIds) : null
  const feedbackByOptionId = currentItem
    ? new Map<string, string>(currentItem.optionFeedback.map((fb) => [fb.optionId, fb.feedback]))
    : null

  const selectedDisplayLabels = currentItem
    ? currentItem.usePositionalOptionLabels
      ? formatOptionDisplayLabels(currentItem.prompt.options, currentItem.selectedOptionIds)
      : currentItem.selectedOptionIds
    : []
  const correctDisplayLabels = currentItem
    ? currentItem.usePositionalOptionLabels
      ? formatOptionDisplayLabels(currentItem.prompt.options, currentItem.correctOptionIds)
      : currentItem.correctOptionIds
    : []

  return (
    <section
      ref={sectionRef}
      aria-label="Focused question review"
      className="space-y-4 scroll-mt-6"
    >
      {/* ── Review Header, Sync Status & Bulk / Active Recall Actions ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="font-serif text-lg font-medium text-ink-700 dark:text-sage-100 m-0">
            Review Questions
          </h2>

          {/* Accurate, non-blocking Bookmark Sync Status */}
          <div role="status" aria-live="polite" className="inline-flex items-center min-h-[1.25rem]">
            {isSavingBookmarks && (
              <span className="inline-flex items-center gap-1.5 text-xs text-ink-500 dark:text-sage-400 animate-study-feedback">
                <ZenPendingDot />
                <span>Saving…</span>
              </span>
            )}
            {!isSavingBookmarks && !isSyncError && showSavedLabel && (
              <span className="inline-flex items-center gap-1 text-xs text-matcha-600 dark:text-matcha-400 animate-study-feedback">
                <CheckIcon className="w-3.5 h-3.5" />
                <span>Saved</span>
              </span>
            )}
            {isSyncError && (
              <span
                title={bookmarkSync.errorMessage || 'Unable to sync bookmarks'}
                className="inline-flex items-center gap-1.5 text-xs text-[#7A4932] dark:text-[#E2BBA2] animate-study-feedback"
              >
                <span
                  className="inline-block w-1.5 h-1.5 rounded-full bg-earth-rust shrink-0"
                  aria-hidden="true"
                />
                <span>Unable to Sync</span>
                <button
                  type="button"
                  onClick={onRetryBookmarkSync}
                  className="px-2 py-0.5 rounded-[4px] font-medium bg-rice-paper-50 dark:bg-tea-slate-300/70 text-ink-700 dark:text-sage-100 border border-earth-rust/40 hover:border-matcha-500 transition-colors duration-150 motion-reduce:transition-none"
                >
                  Retry
                </button>
              </span>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {counts.incorrect > 0 && (
            <button
              type="button"
              disabled={disabled || allIncorrectBookmarked}
              onClick={() => onBookmarkAllIncorrect(unbookmarkedIncorrectIds)}
              className={[
                'px-3 py-1.5 rounded-zen text-xs font-medium border transition-colors duration-150 motion-reduce:transition-none',
                allIncorrectBookmarked
                  ? 'bg-matcha-50/70 dark:bg-matcha-900/25 border-matcha-300/60 dark:border-matcha-700/50 text-matcha-700 dark:text-matcha-300 opacity-80 cursor-default'
                  : 'bg-rice-paper-50 dark:bg-tea-slate-200/80 border-rice-paper-400/80 dark:border-tea-slate-50/60 text-ink-700 dark:text-sage-200 hover:border-matcha-500 hover:text-matcha-700 dark:hover:text-matcha-300 disabled:opacity-50',
              ].join(' ')}
            >
              {allIncorrectBookmarked
                ? 'All incorrect answers bookmarked'
                : `Bookmark all incorrect answers (${unbookmarkedIncorrectIds.length})`}
            </button>
          )}

          <StudyLink
            href={activeRecallHref}
            className="px-3 py-1.5 rounded-zen text-xs font-medium bg-matcha-50/90 dark:bg-matcha-900/35 text-matcha-700 dark:text-matcha-300 border border-matcha-400/60 dark:border-matcha-600/50 hover:bg-matcha-100/80 dark:hover:bg-matcha-900/55 no-underline transition-colors duration-150 motion-reduce:transition-none"
          >
            {counts.bookmarked > 0
              ? `Active Recall (${counts.bookmarked}) →`
              : 'Active Recall →'}
          </StudyLink>
        </div>
      </div>

      {/* ── Filter Tabs with Accurate Counts ── */}
      <div
        role="group"
        aria-label="Filter reviewed questions"
        className="flex flex-wrap items-center gap-1 p-1 rounded-zen bg-rice-paper-200/70 dark:bg-tea-slate-200/70 border border-rice-paper-400/60 dark:border-tea-slate-50/40 text-xs w-fit max-w-full"
      >
        {RESULT_REVIEW_FILTERS.map((tab) => {
          const count = counts[tab.key]
          const isActive = activeFilter === tab.key
          return (
            <button
              key={tab.key}
              type="button"
              {...({ autoComplete: 'off' } as Record<string, string>)}
              disabled={disabled}
              aria-pressed={isActive}
              onClick={() => onSelectFilter(tab.key)}
              className={[
                'px-3 py-1 rounded-[4px] font-medium transition-colors duration-150 motion-reduce:transition-none disabled:opacity-60',
                isActive
                  ? 'bg-rice-paper-50 dark:bg-tea-slate-50 text-matcha-700 dark:text-matcha-300 shadow-zen-sm'
                  : 'text-ink-500 dark:text-sage-400 hover:text-ink-700 dark:hover:text-sage-200',
              ].join(' ')}
            >
              {tab.label} ({count})
            </button>
          )
        })}
      </div>

      {/* ── Focused Single-Question Card or Empty Filter State ── */}
      {!currentItem ? (
        <div className="rounded-card p-8 text-center bg-rice-paper-50/85 dark:bg-tea-slate-200/55 border border-rice-paper-400/65 dark:border-tea-slate-50/40 space-y-3 animate-study-feedback">
          <p className="text-sm text-ink-500 dark:text-sage-400 m-0">
            {getEmptyFilterMessage(activeFilter)}
          </p>
          {activeFilter !== 'all' && counts.all > 0 && (
            <button
              type="button"
              onClick={() => onSelectFilter('all')}
              className="px-3.5 py-1.5 rounded-zen text-xs font-medium text-ink-700 dark:text-sage-200 bg-rice-paper-100 dark:bg-tea-slate-300/70 border border-rice-paper-400/80 dark:border-tea-slate-50/60 hover:border-matcha-500 transition-colors duration-150 motion-reduce:transition-none"
            >
              Show All Questions ({counts.all})
            </button>
          )}
        </div>
      ) : (
        <article
          ref={reviewCardRef}
          key={currentItem.questionId}
          className="rounded-card p-5 sm:p-7 mb-20 sm:mb-0 bg-rice-paper-50/95 dark:bg-tea-slate-200/70 border border-rice-paper-400/75 dark:border-tea-slate-50/50 shadow-zen-sm space-y-5 animate-study-feedback"
        >
          {/* Card Header: Position, Original Q#, Topic, Verdict, Bookmark Toggle */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 text-xs">
            <div className="flex flex-wrap items-center gap-2 text-ink-400 dark:text-sage-500">
              <span className="font-mono text-ink-600 dark:text-sage-300 font-medium tabular-nums">
                {safeIndex + 1} / {filteredItems.length}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                Original Q{currentItem.originalNumber}
              </span>
              <span aria-hidden="true">·</span>
              <span>{currentItem.prompt.topic}</span>
              <span aria-hidden="true">·</span>
              <span>
                {currentItem.prompt.questionType === 'multi_select'
                  ? 'Multi-select'
                  : 'Single-choice'}
              </span>
            </div>

            <div className="flex items-center gap-2.5">
              <span
                className={[
                  'px-2 py-0.5 rounded-pill text-[0.7rem] font-medium border',
                  currentItem.isSkipped
                    ? 'bg-rice-paper-200/70 dark:bg-tea-slate-300/60 text-ink-500 dark:text-sage-400 border-rice-paper-400/60 dark:border-tea-slate-50/40'
                    : currentItem.isCorrect
                      ? 'bg-matcha-100/80 dark:bg-matcha-900/40 text-matcha-700 dark:text-matcha-300 border-matcha-300/70 dark:border-matcha-700/60'
                      : 'bg-earth-rust/[0.10] dark:bg-earth-rust/[0.20] text-[#7A4932] dark:text-[#E2BBA2] border-earth-rust/40 dark:border-earth-rust/55',
                ].join(' ')}
              >
                {currentItem.isSkipped
                  ? 'Skipped'
                  : currentItem.isCorrect
                    ? 'Correct'
                    : 'Incorrect'}
              </span>

              <button
                type="button"
                disabled={disabled}
                onClick={() => onToggleBookmark(currentItem.questionId)}
                aria-pressed={Boolean(bookmarks[currentItem.questionId])}
                className={[
                  'px-2.5 py-1 rounded-zen border text-xs font-medium transition-colors duration-150 motion-reduce:transition-none disabled:opacity-50',
                  bookmarks[currentItem.questionId]
                    ? 'bg-matcha-100/80 dark:bg-matcha-900/40 border-matcha-400/70 text-matcha-700 dark:text-matcha-300'
                    : 'border-rice-paper-400/70 dark:border-tea-slate-50/60 text-ink-500 dark:text-sage-400 hover:border-matcha-400/70 hover:text-ink-700 dark:hover:text-sage-200',
                ].join(' ')}
              >
                {bookmarks[currentItem.questionId] ? '★ Bookmarked' : '☆ Bookmark'}
              </button>
            </div>
          </div>

          {/* ── Top Sticky Review Navigation (desktop; mobile uses fixed centered bottom bar) ── */}
          <div
            role="group"
            aria-label="Review question navigation"
            className="hidden sm:flex sticky top-14 z-20 -mx-5 sm:-mx-7 px-5 sm:px-7 py-2.5 bg-rice-paper-50/95 dark:bg-tea-slate-200/95 backdrop-blur-sm border-y border-rice-paper-400/60 dark:border-tea-slate-50/40 items-center justify-between gap-2.5"
          >
            <button
              type="button"
              disabled={!canGoPrevious}
              aria-keyshortcuts="ArrowLeft"
              onClick={() => onChangeIndex(safeIndex - 1)}
              className="px-3.5 py-1.5 rounded-zen text-xs font-medium text-ink-600 dark:text-sage-300 bg-rice-paper-100/80 dark:bg-tea-slate-300/60 border border-rice-paper-400/75 dark:border-tea-slate-50/55 hover:border-matcha-500 hover:text-ink-700 dark:hover:text-sage-100 transition-colors duration-150 motion-reduce:transition-none disabled:opacity-40 disabled:cursor-not-allowed"
            >
              ← Previous
            </button>

            <span className="text-xs font-mono text-ink-500 dark:text-sage-400 tabular-nums">
              {safeIndex + 1} / {filteredItems.length}
              {filteredItems.length > 1 && (
                <span className="hidden sm:inline ml-2 opacity-70">· ← / → / Enter</span>
              )}
            </span>

            <button
              type="button"
              disabled={!canGoNext}
              aria-keyshortcuts="ArrowRight Enter"
              onClick={() => onChangeIndex(safeIndex + 1)}
              className="px-3.5 py-1.5 rounded-zen text-xs font-medium text-ink-600 dark:text-sage-300 bg-rice-paper-100/80 dark:bg-tea-slate-300/60 border border-rice-paper-400/75 dark:border-tea-slate-50/55 hover:border-matcha-500 hover:text-ink-700 dark:hover:text-sage-100 transition-colors duration-150 motion-reduce:transition-none disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Next →
              {canGoNext && (
                <span className="hidden sm:inline font-mono text-[0.68rem] opacity-65 ml-1.5">
                  (Enter)
                </span>
              )}
            </button>
          </div>

          {/* Question Prompt & Images */}
          <StudyRichText
            text={currentItem.prompt.questionText}
            imageRefs={currentItem.prompt.imageRefs}
            placement="question"
            className="font-serif text-[1.06rem] sm:text-lg leading-relaxed text-ink-700 dark:text-sage-100"
          />

          {/* Options in Exact Attempt Order */}
          <ul className="space-y-2.5 list-none p-0 m-0">
            {currentItem.prompt.options.map((opt, optIdx) => {
              const displayLabel = currentItem.usePositionalOptionLabels
                ? getOptionDisplayLabel(optIdx)
                : opt.id
              const isSelected = Boolean(selectedSet?.has(opt.id))
              const isCorrectOpt = Boolean(correctSet?.has(opt.id))
              const fbText = feedbackByOptionId?.get(opt.id)
              const { cardTone, badgeTone, statusLabel, isWrongSelection } =
                getReviewOptionPresentation({
                  isSelected,
                  isCorrectOpt,
                  isMulti: currentItem.prompt.questionType === 'multi_select',
                })

              return (
                <li
                  key={opt.id}
                  className={`rounded-zen px-3.5 py-2.5 border text-[0.88rem] ${cardTone}`}
                >
                  <div className="flex items-start gap-2.5">
                    <span
                      className={`font-mono text-xs font-semibold px-1.5 py-0.5 rounded shrink-0 mt-0.5 ${badgeTone}`}
                    >
                      {displayLabel}
                    </span>
                    <div className="flex-1 min-w-0">
                      <StudyRichText
                        text={opt.text}
                        imageRefs={currentItem.prompt.imageRefs}
                        placement="option"
                        optionId={opt.id}
                      />
                      {statusLabel && (
                        <div
                          className={[
                            'mt-1.5 inline-flex items-center gap-1 text-[0.72rem] font-medium',
                            isWrongSelection
                              ? 'text-[#7A4932] dark:text-[#E2BBA2]'
                              : 'text-matcha-700 dark:text-matcha-300',
                          ].join(' ')}
                        >
                          {isWrongSelection ? (
                            <CrossIcon className="w-3.5 h-3.5" />
                          ) : (
                            <CheckIcon className="w-3.5 h-3.5" />
                          )}
                          <span>{statusLabel}</span>
                        </div>
                      )}
                      {fbText && (
                        <div className="mt-2 pt-2 border-t border-rice-paper-400/50 dark:border-tea-slate-50/30 text-xs text-ink-500 dark:text-sage-400">
                          <StudyRichText
                            text={fbText}
                            imageRefs={currentItem.prompt.imageRefs}
                            placement="feedback"
                            optionId={opt.id}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                </li>
              )
            })}
          </ul>

          {/* Selected vs Correct Answer Summary */}
          <div className="text-xs font-mono text-ink-500 dark:text-sage-400">
            Your answer: {selectedDisplayLabels.join(', ') || 'None'} · Correct:{' '}
            <strong className="text-matcha-700 dark:text-matcha-300">
              {correctDisplayLabels.join(', ')}
            </strong>
          </div>

          {/* Explanation & Explanation Images */}
          {currentItem.explanation && (
            <div className="rounded-zen p-4 bg-rice-paper-200/65 dark:bg-tea-slate-300/60 border border-rice-paper-400/50 dark:border-tea-slate-50/35 text-[0.87rem] leading-relaxed text-ink-600 dark:text-sage-300 space-y-1.5">
              <div className="text-[0.68rem] uppercase tracking-[0.16em] font-medium text-ink-400 dark:text-sage-500">
                Explanation
              </div>
              <StudyRichText
                text={currentItem.explanation}
                imageRefs={currentItem.prompt.imageRefs}
                placement="explanation"
              />
            </div>
          )}
        </article>
      )}

      {/* ── Mobile Fixed Centered Icon Navigation ── */}
      {currentItem && (
        <StudyMobileNavBar ariaLabel="Mobile review question navigation">
          <button
            type="button"
            disabled={!canGoPrevious}
            aria-label="Previous reviewed question"
            title="Previous"
            onClick={() => onChangeIndex(safeIndex - 1)}
            className={MOBILE_NAV_BTN_SECONDARY}
          >
            <NavPrevIcon />
          </button>

          <span className="min-w-[3rem] text-center font-mono text-xs tabular-nums text-ink-500 dark:text-sage-400">
            {safeIndex + 1}/{filteredItems.length}
          </span>

          <button
            type="button"
            disabled={!canGoNext}
            aria-label="Next reviewed question"
            title="Next"
            onClick={() => onChangeIndex(safeIndex + 1)}
            className={MOBILE_NAV_BTN_SECONDARY}
          >
            <NavNextIcon />
          </button>
        </StudyMobileNavBar>
      )}
    </section>
  )
}
