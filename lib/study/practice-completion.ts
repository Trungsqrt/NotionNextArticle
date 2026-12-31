/**
 * lib/study/practice-completion.ts - Pure Practice Mode progress & completion calculations
 * ────────────────────────────────────────────────────────────────────────────────────────
 * Derives answered progress, checked/correct/incorrect/skipped counts, accuracy,
 * first-unanswered navigation index, and completion eligibility strictly from
 * Practice Mode client state.
 *
 * Accuracy Convention:
 * - `accuracyPercent` is computed over confirmed graded non-skipped answers
 *   (`checkedCount > 0 ? Math.round((correctCount / checkedCount) * 100) : 0`).
 * - Unchecked answers count toward `answeredCount` but NEVER toward `correctCount`
 *   or `incorrectCount` before server grading.
 * - Skipped (unanswered) questions are reported in `skippedCount` and excluded
 *   from the accuracy denominator (0% when no questions were answered).
 */

import type { GradedQuestionResult } from './services/grading'

export interface PracticeQuestionRef {
  questionId: string
}

export interface PracticeCompletionSummary {
  totalQuestions: number
  /** Confirmed graded non-skipped count (backward-compatible alias for `checkedCount`) */
  completedCount: number
  /** Questions with a confirmed non-skipped grading result */
  checkedCount: number
  /** Questions with a selection (either checked or answered-but-unchecked) */
  answeredCount: number
  /** Questions with a valid selection that have not been graded yet */
  uncheckedAnsweredCount: number
  /** Questions without any answer selection */
  skippedCount: number
  /** Questions remaining without an answer (or ungraded when `selections` is omitted) */
  remainingUnansweredCount: number
  firstUnansweredIndex: number
  correctCount: number
  incorrectCount: number
  bookmarkedCount: number
  accuracyPercent: number
  allGraded: boolean
}

export function computePracticeCompletionSummary(
  allQuestions: readonly PracticeQuestionRef[],
  results: Readonly<Record<string, GradedQuestionResult>>,
  bookmarks: Readonly<Record<string, boolean>>,
  selections?: Readonly<Record<string, readonly string[]>>
): PracticeCompletionSummary {
  const totalQuestions = allQuestions.length
  let checkedCount = 0
  let answeredCount = 0
  let uncheckedAnsweredCount = 0
  let skippedCount = 0
  let correctCount = 0
  let incorrectCount = 0
  let bookmarkedCount = 0
  let firstUnansweredIndex = -1

  for (let i = 0; i < totalQuestions; i++) {
    const qId = allQuestions[i].questionId
    const graded = results[qId]
    const isCheckedAnswer = Boolean(graded && !graded.isSkipped)
    const hasSelection = Boolean(selections && (selections[qId]?.length ?? 0) > 0)

    if (isCheckedAnswer) {
      checkedCount += 1
      answeredCount += 1
      if (graded.isCorrect) {
        correctCount += 1
      } else {
        incorrectCount += 1
      }
    } else if (hasSelection) {
      answeredCount += 1
      uncheckedAnsweredCount += 1
    } else {
      skippedCount += 1
      if (firstUnansweredIndex === -1) {
        firstUnansweredIndex = i
      }
    }

    if (bookmarks[qId]) {
      bookmarkedCount += 1
    }
  }

  const remainingUnansweredCount = totalQuestions - answeredCount
  const accuracyPercent =
    checkedCount > 0 ? Math.round((correctCount / checkedCount) * 100) : 0
  const allGraded = totalQuestions > 0 && checkedCount === totalQuestions

  return {
    totalQuestions,
    completedCount: checkedCount,
    checkedCount,
    answeredCount,
    uncheckedAnsweredCount,
    skippedCount,
    remainingUnansweredCount,
    firstUnansweredIndex,
    correctCount,
    incorrectCount,
    bookmarkedCount,
    accuracyPercent,
    allGraded,
  }
}

export function shouldShowFinishPractice(params: {
  filter: 'all' | 'incorrect' | 'bookmarked'
  safeIndex: number
  filteredLength: number
  allGraded: boolean
}): boolean {
  const { filter, safeIndex, filteredLength, allGraded } = params
  return (
    filter === 'all' &&
    filteredLength > 0 &&
    safeIndex === filteredLength - 1 &&
    allGraded
  )
}

/**
 * With optional Check Answer, users may finish Practice from the final question
 * of the All view even when some questions are unchecked or skipped.
 */
export function shouldShowFinishPracticeFooter(params: {
  filter: 'all' | 'incorrect' | 'bookmarked'
  safeIndex: number
  filteredLength: number
}): boolean {
  const { filter, safeIndex, filteredLength } = params
  return filter === 'all' && filteredLength > 0 && safeIndex === filteredLength - 1
}

export function shouldShowUnansweredPrompt(params: {
  filter: 'all' | 'incorrect' | 'bookmarked'
  safeIndex: number
  filteredLength: number
  remainingUnansweredCount: number
  firstUnansweredIndex: number
}): boolean {
  const {
    filter,
    safeIndex,
    filteredLength,
    remainingUnansweredCount,
    firstUnansweredIndex,
  } = params
  return (
    filter === 'all' &&
    filteredLength > 0 &&
    safeIndex === filteredLength - 1 &&
    remainingUnansweredCount > 0 &&
    firstUnansweredIndex !== -1 &&
    firstUnansweredIndex !== safeIndex
  )
}

/**
 * Pure state transition for removing a confirmed-unbookmarked question from
 * a Practice Bookmarks session without breaking navigation or progress.
 */
export function removeQuestionFromBookmarksList<T extends PracticeQuestionRef>(
  questions: readonly T[],
  currentIdx: number,
  removedQuestionId: string
): { questions: T[]; nextIdx: number; removed: boolean } {
  const removedIndex = questions.findIndex((q) => q.questionId === removedQuestionId)
  if (removedIndex === -1) {
    return {
      questions: [...questions],
      nextIdx: questions.length > 0 ? Math.min(Math.max(0, currentIdx), questions.length - 1) : 0,
      removed: false,
    }
  }

  const nextQuestions = [
    ...questions.slice(0, removedIndex),
    ...questions.slice(removedIndex + 1),
  ]

  if (nextQuestions.length === 0) {
    return { questions: [], nextIdx: 0, removed: true }
  }

  let nextIdx = currentIdx
  if (removedIndex < currentIdx) {
    nextIdx = currentIdx - 1
  }
  nextIdx = Math.min(Math.max(0, nextIdx), nextQuestions.length - 1)

  return { questions: nextQuestions, nextIdx, removed: true }
}
