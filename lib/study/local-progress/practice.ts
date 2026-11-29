/**
 * lib/study/local-progress/practice.ts — Practice attempt & completion summary storage
 * ────────────────────────────────────────────────────────────────────────────────────
 * Persists ongoing Practice Mode progress (checked correctness booleans, selected
 * option IDs, question contentVersions, position, filter) and latest completed
 * Practice summaries. Never persists answer keys or explanations in browser storage.
 *
 * Legacy Compatibility & Content Versioning:
 * - Stored attempts retain `version: 1` and add an optional `questionVersions` map
 *   (`questionId -> contentVersion`).
 * - Legacy v1 attempts created before `questionVersions` existed are restored safely
 *   without wiping valid progress: each question is still verified for existence and
 *   valid selected option IDs, and `questionVersions` is populated on the next save.
 * - Manually editing question content in Notion requires incrementing `Content Version`
 *   so stale selections and grading results for only the edited question(s) are
 *   invalidated upon loading that Practice exam.
 */

import type { StudyQuestionPrompt } from '../types'
import {
  MAX_ATTEMPT_QUESTIONS,
  MAX_OPTIONS_PER_QUESTION,
  STUDY_STORAGE_VERSION,
  clampInt,
  getDefaultStorage,
  getPracticeAttemptStorageKey,
  getPracticeSummaryStorageKey,
  isValidIso,
  normalizeId,
  safeReadJson,
  safeRemove,
  safeWriteJson,
  type StorageLike,
} from './storage'

export type StoredPracticeFilter = 'all' | 'incorrect' | 'bookmarked'

export interface StoredPracticeAttemptV1 {
  version: 1
  examId: string
  currentIndex: number
  filter: StoredPracticeFilter
  /** Map of questionId -> isCorrect (never stores answer keys or explanations) */
  checkedResults: Record<string, boolean>
  /** Map of questionId -> selected option IDs */
  selections: Record<string, string[]>
  /**
   * Optional map of questionId -> question contentVersion when progress was saved.
   * Omitted on legacy v1 records written before contentVersion tracking.
   */
  questionVersions?: Record<string, number>
  completed: boolean
  updatedAt: string
}

export interface StoredPracticeSummaryV1 {
  version: 1
  examId: string
  totalQuestions: number
  completedCount: number
  correctCount: number
  incorrectCount: number
  accuracyPercent: number
  completedAt: string
}

export interface ReconciledPracticeAttempt {
  selections: Record<string, string[]>
  checkedResults: Record<string, boolean>
  questionVersions: Record<string, number>
  filter: StoredPracticeFilter
  currentIndex: number
  completed: boolean
  invalidatedQuestionIds: string[]
  removedQuestionIds: string[]
  hadInvalidations: boolean
  hasRemainingProgress: boolean
}

function sanitizeCheckedResults(raw: unknown): Record<string, boolean> {
  const checkedResults: Record<string, boolean> = {}
  if (!raw || typeof raw !== 'object') return checkedResults
  let count = 0
  for (const [rawId, val] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_ATTEMPT_QUESTIONS) break
    const qId = normalizeId(rawId)
    if (qId && typeof val === 'boolean') {
      checkedResults[qId] = val
      count += 1
    }
  }
  return checkedResults
}

function sanitizeSelections(raw: unknown): Record<string, string[]> {
  const selections: Record<string, string[]> = {}
  if (!raw || typeof raw !== 'object') return selections
  let count = 0
  for (const [rawId, opts] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_ATTEMPT_QUESTIONS) break
    const qId = normalizeId(rawId)
    if (!qId || !Array.isArray(opts)) continue
    const cleanOpts: string[] = []
    const seen = new Set<string>()
    for (const opt of opts) {
      if (cleanOpts.length >= MAX_OPTIONS_PER_QUESTION) break
      const cleanOpt = normalizeId(opt)
      if (cleanOpt && !seen.has(cleanOpt)) {
        seen.add(cleanOpt)
        cleanOpts.push(cleanOpt)
      }
    }
    if (cleanOpts.length > 0) {
      selections[qId] = cleanOpts
      count += 1
    }
  }
  return selections
}

function sanitizeQuestionVersions(raw: unknown): Record<string, number> {
  const versions: Record<string, number> = {}
  if (!raw || typeof raw !== 'object') return versions
  let count = 0
  for (const [rawId, val] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_ATTEMPT_QUESTIONS) break
    const qId = normalizeId(rawId)
    if (qId && typeof val === 'number' && Number.isInteger(val) && val >= 1) {
      versions[qId] = val
      count += 1
    }
  }
  return versions
}

function sanitizeFilter(raw: unknown): StoredPracticeFilter {
  return raw === 'incorrect' || raw === 'bookmarked' ? raw : 'all'
}

/**
 * Reconciles a persisted Practice attempt against the currently loaded question
 * prompts for that exam:
 * - Removes references to deleted questions.
 * - Selectively invalidates selections and checked results for questions whose
 *   `contentVersion` changed since saving.
 * - Selectively invalidates questions whose restored selected option IDs no
 *   longer match the current option set (or violate single_choice cardinality).
 * - Preserves all unchanged questions and handles legacy v1 records without
 *   `questionVersions` safely.
 * - Recalculates completion state so a changed exam is never falsely completed.
 */
export function reconcilePracticeAttemptWithQuestions(params: {
  savedAttempt: StoredPracticeAttemptV1 | null
  questions: readonly Pick<
    StudyQuestionPrompt,
    'questionId' | 'questionType' | 'options' | 'contentVersion'
  >[]
  bookmarks: Readonly<Record<string, boolean>>
}): ReconciledPracticeAttempt {
  const { savedAttempt, questions, bookmarks } = params
  const questionById = new Map(questions.map((q) => [q.questionId, q]))

  const selections: Record<string, string[]> = {}
  const checkedResults: Record<string, boolean> = {}
  const questionVersions: Record<string, number> = {}
  const invalidatedSet = new Set<string>()
  const removedSet = new Set<string>()

  if (savedAttempt) {
    const savedIds = new Set<string>([
      ...Object.keys(savedAttempt.selections),
      ...Object.keys(savedAttempt.checkedResults),
      ...Object.keys(savedAttempt.questionVersions ?? {}),
    ])

    for (const qId of savedIds) {
      const q = questionById.get(qId)
      if (!q) {
        removedSet.add(qId)
        continue
      }

      const savedVersion = savedAttempt.questionVersions?.[qId]
      if (savedVersion !== undefined && savedVersion !== q.contentVersion) {
        invalidatedSet.add(qId)
        continue
      }

      const savedOpts = savedAttempt.selections[qId]
      const validOptionIds = new Set(q.options.map((o) => o.id))
      if (savedOpts && savedOpts.length > 0) {
        const allOptionsValid = savedOpts.every((optId) => validOptionIds.has(optId))
        const cardinalityValid = q.questionType !== 'single_choice' || savedOpts.length === 1
        if (!allOptionsValid || !cardinalityValid) {
          invalidatedSet.add(qId)
          continue
        }
        selections[qId] = [...savedOpts]
      }

      if (qId in savedAttempt.checkedResults) {
        checkedResults[qId] = savedAttempt.checkedResults[qId]
      }

      if (selections[qId] || qId in checkedResults) {
        questionVersions[qId] = q.contentVersion
      }
    }
  }

  const filter: StoredPracticeFilter = savedAttempt?.filter || 'all'
  const filteredLen = questions.filter((q) => {
    if (filter === 'incorrect') return checkedResults[q.questionId] === false
    if (filter === 'bookmarked') return Boolean(bookmarks[q.questionId])
    return true
  }).length
  const currentIndex = savedAttempt
    ? Math.min(savedAttempt.currentIndex, Math.max(0, filteredLen - 1))
    : 0

  const allGraded =
    questions.length > 0 && questions.every((q) => q.questionId in checkedResults)
  const completed = Boolean(savedAttempt?.completed && allGraded)

  const invalidatedQuestionIds = [...invalidatedSet]
  const removedQuestionIds = [...removedSet]
  const hadInvalidations =
    invalidatedQuestionIds.length > 0 ||
    removedQuestionIds.length > 0 ||
    Boolean(savedAttempt?.completed && !completed)

  const hasRemainingProgress =
    Object.keys(checkedResults).length > 0 ||
    Object.keys(selections).length > 0 ||
    currentIndex > 0 ||
    filter !== 'all' ||
    completed

  return {
    selections,
    checkedResults,
    questionVersions,
    filter,
    currentIndex,
    completed,
    invalidatedQuestionIds,
    removedQuestionIds,
    hadInvalidations,
    hasRemainingProgress,
  }
}

// ── Practice Attempt (Ongoing) ───────────────────────────────────────────────

export function readPracticeAttempt(
  userId: string,
  examId: string,
  storage: StorageLike | null = getDefaultStorage()
): StoredPracticeAttemptV1 | null {
  const cleanUser = normalizeId(userId)
  const cleanExam = normalizeId(examId)
  if (!cleanUser || !cleanExam) return null

  const parsed = safeReadJson(getPracticeAttemptStorageKey(cleanUser, cleanExam), storage)
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as Partial<StoredPracticeAttemptV1>
  if (record.version !== STUDY_STORAGE_VERSION || record.examId !== cleanExam) {
    return null
  }

  const hasVersionsField =
    record.questionVersions !== undefined &&
    record.questionVersions !== null &&
    typeof record.questionVersions === 'object'

  return {
    version: STUDY_STORAGE_VERSION,
    examId: cleanExam,
    currentIndex: clampInt(record.currentIndex, 0, MAX_ATTEMPT_QUESTIONS, 0),
    filter: sanitizeFilter(record.filter),
    checkedResults: sanitizeCheckedResults(record.checkedResults),
    selections: sanitizeSelections(record.selections),
    ...(hasVersionsField
      ? { questionVersions: sanitizeQuestionVersions(record.questionVersions) }
      : {}),
    completed: Boolean(record.completed),
    updatedAt: isValidIso(record.updatedAt) ? record.updatedAt : new Date(0).toISOString(),
  }
}

export function writePracticeAttempt(
  userId: string,
  examId: string,
  attempt: Omit<StoredPracticeAttemptV1, 'version' | 'examId' | 'updatedAt'>,
  storage: StorageLike | null = getDefaultStorage(),
  nowIso: string = new Date().toISOString()
): boolean {
  const cleanUser = normalizeId(userId)
  const cleanExam = normalizeId(examId)
  if (!cleanUser || !cleanExam) return false

  const sanitizedChecked = sanitizeCheckedResults(attempt.checkedResults)
  const sanitizedSelections = sanitizeSelections(attempt.selections)
  const sanitizedVersions =
    attempt.questionVersions !== undefined
      ? sanitizeQuestionVersions(attempt.questionVersions)
      : undefined

  // Only keep version metadata for questions that still have selections or checked results
  let scopedVersions: Record<string, number> | undefined
  if (sanitizedVersions) {
    scopedVersions = {}
    for (const [qId, ver] of Object.entries(sanitizedVersions)) {
      if (qId in sanitizedChecked || qId in sanitizedSelections) {
        scopedVersions[qId] = ver
      }
    }
  }

  const payload: StoredPracticeAttemptV1 = {
    version: STUDY_STORAGE_VERSION,
    examId: cleanExam,
    currentIndex: clampInt(attempt.currentIndex, 0, MAX_ATTEMPT_QUESTIONS, 0),
    filter: sanitizeFilter(attempt.filter),
    checkedResults: sanitizedChecked,
    selections: sanitizedSelections,
    ...(scopedVersions !== undefined ? { questionVersions: scopedVersions } : {}),
    completed: Boolean(attempt.completed),
    updatedAt: nowIso,
  }

  return safeWriteJson(getPracticeAttemptStorageKey(cleanUser, cleanExam), payload, storage)
}

export function clearPracticeAttempt(
  userId: string,
  examId: string,
  storage: StorageLike | null = getDefaultStorage()
): void {
  const cleanUser = normalizeId(userId)
  const cleanExam = normalizeId(examId)
  if (!cleanUser || !cleanExam) return
  safeRemove(getPracticeAttemptStorageKey(cleanUser, cleanExam), storage)
}

// ── Latest Completed Practice Summary ────────────────────────────────────────

export function readPracticeSummary(
  userId: string,
  examId: string,
  storage: StorageLike | null = getDefaultStorage()
): StoredPracticeSummaryV1 | null {
  const cleanUser = normalizeId(userId)
  const cleanExam = normalizeId(examId)
  if (!cleanUser || !cleanExam) return null

  const parsed = safeReadJson(getPracticeSummaryStorageKey(cleanUser, cleanExam), storage)
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as Partial<StoredPracticeSummaryV1>
  if (record.version !== STUDY_STORAGE_VERSION || record.examId !== cleanExam) {
    return null
  }
  if (!isValidIso(record.completedAt)) return null

  const totalQuestions = clampInt(record.totalQuestions, 0, MAX_ATTEMPT_QUESTIONS, 0)
  const completedCount = clampInt(
    record.completedCount,
    0,
    Math.max(totalQuestions, MAX_ATTEMPT_QUESTIONS),
    0
  )
  const correctCount = clampInt(record.correctCount, 0, completedCount, 0)
  const incorrectCount = clampInt(record.incorrectCount, 0, completedCount, 0)
  const accuracyPercent = clampInt(record.accuracyPercent, 0, 100, 0)

  return {
    version: STUDY_STORAGE_VERSION,
    examId: cleanExam,
    totalQuestions,
    completedCount,
    correctCount,
    incorrectCount,
    accuracyPercent,
    completedAt: record.completedAt,
  }
}

export function writePracticeSummary(
  userId: string,
  examId: string,
  summary: Omit<StoredPracticeSummaryV1, 'version' | 'examId' | 'completedAt'>,
  storage: StorageLike | null = getDefaultStorage(),
  completedAt: string = new Date().toISOString()
): boolean {
  const cleanUser = normalizeId(userId)
  const cleanExam = normalizeId(examId)
  if (!cleanUser || !cleanExam) return false

  const payload: StoredPracticeSummaryV1 = {
    version: STUDY_STORAGE_VERSION,
    examId: cleanExam,
    totalQuestions: clampInt(summary.totalQuestions, 0, MAX_ATTEMPT_QUESTIONS, 0),
    completedCount: clampInt(summary.completedCount, 0, MAX_ATTEMPT_QUESTIONS, 0),
    correctCount: clampInt(summary.correctCount, 0, MAX_ATTEMPT_QUESTIONS, 0),
    incorrectCount: clampInt(summary.incorrectCount, 0, MAX_ATTEMPT_QUESTIONS, 0),
    accuracyPercent: clampInt(summary.accuracyPercent, 0, 100, 0),
    completedAt,
  }

  return safeWriteJson(getPracticeSummaryStorageKey(cleanUser, cleanExam), payload, storage)
}

export function clearPracticeSummary(
  userId: string,
  examId: string,
  storage: StorageLike | null = getDefaultStorage()
): void {
  const cleanUser = normalizeId(userId)
  const cleanExam = normalizeId(examId)
  if (!cleanUser || !cleanExam) return
  safeRemove(getPracticeSummaryStorageKey(cleanUser, cleanExam), storage)
}
