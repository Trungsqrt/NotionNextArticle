/**
 * lib/study/services/practice-service.ts - Practice Mode (isolated from FSRS)
 * ────────────────────────────────────────────────────────────────────────────
 * Serves sanitized question prompts, performs optional immediate server-side
 * answer checking, and grades remaining unchecked answers in one batch request
 * upon finishing Practice. Practice checks and finishes intentionally NEVER
 * mutate FSRS card state or ReviewEvents.
 */

import type { StudyRepositories } from '../repositories'
import type { ExamCollection, StudyQuestion, StudyQuestionPrompt } from '../types'
import { toQuestionPrompt } from '../schemas'
import { listAllUserBookmarks } from './bookmark-service'
import { gradeQuestionAnswer, type GradedQuestionResult } from './grading'

export type PracticeServiceErrorCode =
  | 'ACCOUNT_MISMATCH'
  | 'EXAM_NOT_AVAILABLE'
  | 'QUESTION_NOT_AVAILABLE'

export class PracticeServiceError extends Error {
  readonly status: number
  readonly code: PracticeServiceErrorCode

  constructor(message: string, status: number, code: PracticeServiceErrorCode) {
    super(message)
    this.name = 'PracticeServiceError'
    this.status = status
    this.code = code
  }
}

export function verifyExpectedPracticeUser(
  authenticatedUserId: string,
  expectedUserId?: string
): void {
  if (expectedUserId === undefined) return
  if (typeof expectedUserId !== 'string' || expectedUserId.trim() !== authenticatedUserId) {
    throw new PracticeServiceError(
      'Your signed-in account changed. Sign in with your original account in a new tab and retry, or reload the page to start a new attempt.',
      403,
      'ACCOUNT_MISMATCH'
    )
  }
}

export interface PracticeExamPayload {
  exam: ExamCollection
  questions: StudyQuestionPrompt[]
}

export interface BookmarkedPracticePayload {
  questions: StudyQuestionPrompt[]
}

export interface PracticeCheckedAnswerResult extends GradedQuestionResult {
  contentVersion: number
}

export interface VerifiedCheckedQuestionRef {
  selectedOptionIds: string[]
  contentVersion: number
}

export interface GradedPracticeSubmission {
  examId: string
  /** Newly graded (or re-graded) results keyed by questionId, including skipped question explanations */
  results: Record<string, PracticeCheckedAnswerResult>
  /** Question IDs whose client-held checked result matched current contentVersion and options */
  reusedCheckedQuestionIds: string[]
  totalQuestions: number
  answeredCount: number
  correctCount: number
  incorrectCount: number
  skippedCount: number
  /** Accuracy percentage over answered questions (`skippedCount` excluded from denominator; 0 when none answered) */
  accuracyPercent: number
}

export async function getPracticeExamPayload(
  examId: string,
  repos: StudyRepositories
): Promise<PracticeExamPayload | null> {
  const [exam, questions] = await Promise.all([
    repos.exams.findByExamId(examId),
    repos.questions.listByExamId(examId, { status: 'published' }),
  ])
  if (!exam || exam.status !== 'published') return null

  return {
    exam,
    questions: questions.map(toQuestionPrompt),
  }
}

/**
 * Loads ONLY published questions currently bookmarked by `userId` for Practice
 * Bookmarks mode. Preserves stable bookmark ordering across published exams,
 * deduplicates repeated references, and safely ignores deleted or unpublished
 * questions/exams. Never mutates FSRS or attempt persistence state.
 */
export async function getBookmarkedPracticePayload(
  userId: string,
  repos: StudyRepositories
): Promise<BookmarkedPracticePayload> {
  const { questionIds, bookmarksByExam } = await listAllUserBookmarks(userId, repos)
  if (questionIds.length === 0) {
    return { questions: [] }
  }

  const bookmarkedExamIds = Object.keys(bookmarksByExam).filter(
    (examId) => (bookmarksByExam[examId]?.length ?? 0) > 0
  )
  if (bookmarkedExamIds.length === 0) {
    return { questions: [] }
  }

  const publishedExams = await repos.exams.list({ status: 'published' })
  const bookmarkedExamSet = new Set(bookmarkedExamIds)
  const relevantExams = publishedExams.filter((exam) => bookmarkedExamSet.has(exam.examId))

  if (relevantExams.length === 0) {
    return { questions: [] }
  }

  const questionLists = await Promise.all(
    relevantExams.map((exam) =>
      repos.questions.listByExamId(exam.examId, { status: 'published' })
    )
  )

  const seenQuestionIds = new Set<string>()
  const prompts: StudyQuestionPrompt[] = []

  for (let i = 0; i < relevantExams.length; i += 1) {
    const exam = relevantExams[i]
    const examQuestions = questionLists[i] || []
    const byId = new Map<string, StudyQuestion>()
    for (const q of examQuestions) {
      if (q.status === 'published' && q.examId === exam.examId) {
        byId.set(q.questionId, q)
      }
    }

    const orderedIds = bookmarksByExam[exam.examId] || []
    for (const rawId of orderedIds) {
      const qId = typeof rawId === 'string' ? rawId.trim() : ''
      if (!qId || seenQuestionIds.has(qId)) continue
      const question = byId.get(qId)
      if (!question) continue
      seenQuestionIds.add(qId)
      prompts.push(toQuestionPrompt(question))
    }
  }

  return { questions: prompts }
}

export async function checkPracticeAnswer(
  questionId: string,
  selectedOptionIds: string[],
  repos: StudyRepositories
): Promise<PracticeCheckedAnswerResult | null> {
  const question = await repos.questions.findByQuestionId(questionId)
  if (!question || question.status !== 'published') return null
  const graded = gradeQuestionAnswer(question, selectedOptionIds)
  return {
    ...graded,
    contentVersion: question.contentVersion,
  }
}

function areSelectionsValidForQuestion(
  selectedOptionIds: readonly string[],
  validOptionIds: ReadonlySet<string>,
  questionType: 'single_choice' | 'multi_select'
): boolean {
  if (selectedOptionIds.length === 0) return false
  if (questionType === 'single_choice' && selectedOptionIds.length !== 1) return false
  return selectedOptionIds.every((id) => validOptionIds.has(id))
}

/**
 * Grades an entire Practice attempt in a single server call:
 * - Reuses already-checked client results only when `contentVersion` and selected
 *   option IDs remain valid against the current published question.
 * - Grades all remaining answered-but-unchecked questions using `gradeQuestionAnswer`.
 * - Keeps skipped (unanswered) questions out of `answeredCount`, `correctCount`,
 *   and `incorrectCount`, while returning their review explanations (`isSkipped: true`).
 * - Never writes FSRS CardState or ReviewEvent records.
 */
export async function gradePracticeSubmission(
  input: {
    userId: string
    examId: string
    expectedUserId?: string
    answers: Record<string, string[]>
    alreadyChecked?: Record<string, VerifiedCheckedQuestionRef>
  },
  repos: StudyRepositories
): Promise<GradedPracticeSubmission> {
  verifyExpectedPracticeUser(input.userId, input.expectedUserId)

  const [exam, questions] = await Promise.all([
    repos.exams.findByExamId(input.examId),
    repos.questions.listByExamId(input.examId, { status: 'published' }),
  ])

  if (!exam || exam.status !== 'published') {
    throw new PracticeServiceError(
      'This practice exam collection is no longer available.',
      404,
      'EXAM_NOT_AVAILABLE'
    )
  }

  const results: Record<string, PracticeCheckedAnswerResult> = {}
  const reusedCheckedQuestionIds: string[] = []

  let answeredCount = 0
  let correctCount = 0
  let incorrectCount = 0
  let skippedCount = 0

  for (const question of questions) {
    const qId = question.questionId
    const validOptionIds = new Set(question.options.map((opt) => opt.id))
    const rawSelection = Array.isArray(input.answers?.[qId]) ? input.answers[qId] : []
    const normalizedSelection = [
      ...new Set(
        rawSelection
          .map((id) => String(id || '').trim())
          .filter((id) => validOptionIds.has(id))
      ),
    ]

    const checkedRef = input.alreadyChecked?.[qId]
    const canReuseChecked =
      Boolean(checkedRef) &&
      checkedRef!.contentVersion === question.contentVersion &&
      areSelectionsValidForQuestion(
        checkedRef!.selectedOptionIds,
        validOptionIds,
        question.questionType
      ) &&
      (normalizedSelection.length === 0 ||
        (normalizedSelection.length === checkedRef!.selectedOptionIds.length &&
          normalizedSelection.every((id) => checkedRef!.selectedOptionIds.includes(id))))

    const effectiveSelection = canReuseChecked
      ? checkedRef!.selectedOptionIds
      : normalizedSelection

    const graded = gradeQuestionAnswer(question, effectiveSelection)

    if (graded.isSkipped) {
      skippedCount += 1
      results[qId] = {
        ...graded,
        contentVersion: question.contentVersion,
      }
      continue
    }

    answeredCount += 1
    if (graded.isCorrect) {
      correctCount += 1
    } else {
      incorrectCount += 1
    }

    if (canReuseChecked) {
      reusedCheckedQuestionIds.push(qId)
    } else {
      results[qId] = {
        ...graded,
        contentVersion: question.contentVersion,
      }
    }
  }

  const totalQuestions = questions.length
  const accuracyPercent =
    answeredCount > 0 ? Math.round((correctCount / answeredCount) * 100) : 0

  return {
    examId: exam.examId,
    results,
    reusedCheckedQuestionIds,
    totalQuestions,
    answeredCount,
    correctCount,
    incorrectCount,
    skippedCount,
    accuracyPercent,
  }
}
