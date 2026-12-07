/**
 * lib/study/result-review.ts - Shared pure helpers for post-exam & practice review
 * ─────────────────────────────────────────────────────────────────────────────────
 * Provides deterministic review filtering, default filter selection, accurate
 * counts, review position reconciliation, bulk incorrect bookmark selection, and
 * normalized review items for both Mock Exam Results and Practice Completion.
 */

import type { StudyQuestionPrompt } from './types'
import type { GradedExamResult } from './services/exam-service'
import type { GradedQuestionResult, OptionFeedbackItem } from './services/grading'
import type { BookmarkSyncController } from './bookmark-sync'
import { shouldIgnoreStudyShortcut, type KeyboardEventLike } from './keyboard'

export type ResultReviewFilter = 'all' | 'incorrect' | 'correct' | 'skipped' | 'bookmarked'

export interface ResultReviewItem {
  /** Stable logical question ID (never randomized index or displayed option label) */
  questionId: string
  /** 1-based original question number from the completed attempt */
  originalNumber: number
  prompt: StudyQuestionPrompt
  selectedOptionIds: string[]
  correctOptionIds: string[]
  isCorrect: boolean
  isSkipped: boolean
  explanation: string
  optionFeedback: OptionFeedbackItem[]
  /**
   * True for Mock Exam review (display positional A, B, C... labels matching the
   * randomized option order); false for Practice Mode (display stable option IDs).
   */
  usePositionalOptionLabels: boolean
}

export interface ReviewFilterCounts {
  all: number
  incorrect: number
  correct: number
  skipped: number
  bookmarked: number
}

export const RESULT_REVIEW_FILTERS: ReadonlyArray<{
  key: ResultReviewFilter
  label: string
}> = [
    { key: 'all', label: 'All' },
    { key: 'incorrect', label: 'Incorrect' },
    { key: 'correct', label: 'Correct' },
    { key: 'skipped', label: 'Skipped' },
    { key: 'bookmarked', label: 'Bookmarked' },
  ]

/**
 * Normalizes Mock Exam graded results into focused review items while preserving
 * exact randomized question order, original 1-based numbering, and randomized option order.
 */
export function buildMockExamReviewItems(result: GradedExamResult): ResultReviewItem[] {
  return result.reviewItems.map((item, index) => ({
    questionId: item.questionId,
    originalNumber: index + 1,
    prompt: item.prompt,
    selectedOptionIds: item.selectedOptionIds,
    correctOptionIds: item.correctOptionIds,
    isCorrect: item.isCorrect,
    isSkipped: item.isSkipped,
    explanation: item.explanation,
    optionFeedback: item.optionFeedback,
    usePositionalOptionLabels: true,
  }))
}

/**
 * Normalizes completed Practice Mode questions & server-graded results into
 * focused review items while preserving original 1-based attempt numbering.
 */
export function buildPracticeReviewItems(
  questions: readonly StudyQuestionPrompt[],
  results: Readonly<Record<string, GradedQuestionResult | undefined>>
): ResultReviewItem[] {
  const items: ResultReviewItem[] = []
  for (let i = 0; i < questions.length; i++) {
    const question = questions[i]
    const graded = results[question.questionId]
    if (!graded) continue
    items.push({
      questionId: question.questionId,
      originalNumber: i + 1,
      prompt: question,
      selectedOptionIds: graded.selectedOptionIds,
      correctOptionIds: graded.correctOptionIds,
      isCorrect: graded.isCorrect,
      isSkipped: graded.isSkipped,
      explanation: graded.explanation,
      optionFeedback: graded.optionFeedback,
      usePositionalOptionLabels: false,
    })
  }
  return items
}

/**
 * Default filter priority:
 * 1. `incorrect` when incorrect answers exist
 * 2. `skipped` when skipped questions exist
 * 3. `all` when every question was answered correctly
 */
export function getDefaultReviewFilter(counts: {
  incorrect: number
  skipped: number
}): ResultReviewFilter {
  if (counts.incorrect > 0) return 'incorrect'
  if (counts.skipped > 0) return 'skipped'
  return 'all'
}

export function computeReviewFilterCounts(
  items: readonly ResultReviewItem[],
  bookmarks: Readonly<Record<string, boolean>>
): ReviewFilterCounts {
  let incorrect = 0
  let correct = 0
  let skipped = 0
  let bookmarked = 0

  for (const item of items) {
    if (item.isSkipped) {
      skipped += 1
    } else if (item.isCorrect) {
      correct += 1
    } else {
      incorrect += 1
    }
    if (bookmarks[item.questionId]) {
      bookmarked += 1
    }
  }

  return {
    all: items.length,
    incorrect,
    correct,
    skipped,
    bookmarked,
  }
}

export function filterReviewItems(
  items: readonly ResultReviewItem[],
  filter: ResultReviewFilter,
  bookmarks: Readonly<Record<string, boolean>>
): ResultReviewItem[] {
  if (filter === 'all') return [...items]
  return items.filter((item) => {
    if (filter === 'incorrect') return !item.isSkipped && !item.isCorrect
    if (filter === 'correct') return !item.isSkipped && item.isCorrect
    if (filter === 'skipped') return item.isSkipped
    if (filter === 'bookmarked') return Boolean(bookmarks[item.questionId])
    return true
  })
}

/**
 * Safely clamps the current review position whenever the filtered list shrinks
 * (for example, after unbookmarking while viewing the `Bookmarked` filter).
 */
export function reconcileReviewIndex(currentIndex: number, filteredLength: number): number {
  if (filteredLength <= 0) return 0
  if (currentIndex < 0) return 0
  return Math.min(currentIndex, filteredLength - 1)
}

/**
 * Returns stable question IDs of incorrect answers that are not already bookmarked.
 * Strictly excludes skipped questions, correct questions, and existing bookmarks.
 */
export function getUnbookmarkedIncorrectQuestionIds(
  items: readonly ResultReviewItem[],
  bookmarks: Readonly<Record<string, boolean>>
): string[] {
  const ids: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    if (item.isSkipped || item.isCorrect) continue
    if (bookmarks[item.questionId]) continue
    if (!seen.has(item.questionId)) {
      seen.add(item.questionId)
      ids.push(item.questionId)
    }
  }
  return ids
}

/**
 * Explicitly enqueues all unbookmarked incorrect questions as `'add'` operations
 * through the existing `BookmarkSyncController` - never calling `toggle()` and
 * never removing existing bookmarks.
 */
export function bookmarkAllIncorrectAnswers(
  controller: Pick<BookmarkSyncController, 'enqueueMany'>,
  items: readonly ResultReviewItem[],
  bookmarks: Readonly<Record<string, boolean>>
): string[] {
  const targetIds = getUnbookmarkedIncorrectQuestionIds(items, bookmarks)
  if (targetIds.length === 0) return []
  controller.enqueueMany(targetIds, 'add')
  return targetIds
}

/**
 * Builds the Active Recall route filtered to the relevant exam collection.
 */
export function buildActiveRecallExamHref(examId: string): string {
  const cleanId = examId.trim()
  if (!cleanId) return '/study/flashcards'
  return `/study/flashcards?examId=${encodeURIComponent(cleanId)}`
}

export interface ResultReviewKeyEvent extends KeyboardEventLike {
  preventDefault: () => void
}

/**
 * Pure keydown dispatcher for focused post-attempt Result Review:
 * - ArrowLeft: Previous reviewed question in active filter
 * - ArrowRight / Enter: Next reviewed question in active filter
 * Respects `shouldIgnoreStudyShortcut` so bookmark controls, filter buttons,
 * links, inputs, and dialogs retain native keyboard activation.
 */
export function handleResultReviewKeyDown(
  event: ResultReviewKeyEvent,
  params: {
    safeIndex: number
    filteredLength: number
    onChangeIndex: (nextIndex: number) => void
  }
): void {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Enter') {
    return
  }
  if (shouldIgnoreStudyShortcut(event)) return

  if (event.key === 'ArrowLeft' && params.safeIndex > 0) {
    event.preventDefault()
    params.onChangeIndex(params.safeIndex - 1)
  } else if (
    (event.key === 'ArrowRight' || event.key === 'Enter') &&
    params.safeIndex < params.filteredLength - 1
  ) {
    event.preventDefault()
    params.onChangeIndex(params.safeIndex + 1)
  }
}
