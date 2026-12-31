import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  checkPracticeAnswer,
  getBookmarkedPracticePayload,
} from '../../lib/study/services/practice-service'
import {
  computePracticeCompletionSummary,
  removeQuestionFromBookmarksList,
} from '../../lib/study/practice-completion'
import { STUDY_NAV_TABS, isStudyTabActive } from '../../lib/study/navigation'
import type { StudyRepositories } from '../../lib/study/repositories'
import type {
  ExamCollection,
  StudyBookmarkRecord,
  StudyQuestion,
} from '../../lib/study/types'
import { SYNTHETIC_EXAM, SYNTHETIC_USER } from './fixtures/synthetic-study-data'

function makeQuestion(
  questionId: string,
  options?: {
    examId?: string
    status?: 'published' | 'draft'
    correctOptionIds?: string[]
    explanation?: string
  }
): StudyQuestion {
  return {
    questionId,
    examId: options?.examId ?? 'exam-bm-1',
    questionType: 'single_choice',
    topic: 'Platform Basics',
    status: options?.status ?? 'published',
    questionText: `Question prompt for ${questionId}`,
    options: [
      { id: 'A', text: 'Option A', feedback: 'Feedback A' },
      { id: 'B', text: 'Option B', feedback: 'Feedback B' },
    ],
    correctOptionIds: options?.correctOptionIds ?? ['B'],
    explanation: options?.explanation ?? `Explanation for ${questionId}`,
    contentVersion: 1,
    imageRefs: [],
  }
}

function createReposWithWriteSpy(seed: {
  exams: ExamCollection[]
  questions: StudyQuestion[]
  bookmarks: StudyBookmarkRecord[]
}) {
  let reviewEventWrites = 0
  let cardStateWrites = 0
  let attemptWrites = 0

  const repos: StudyRepositories = {
    users: {
      findByUsername: async () => null,
      findByUserId: async () => SYNTHETIC_USER,
      upsert: async (user) => user,
    },
    exams: {
      list: async (filter) =>
        seed.exams.filter((e) => !filter?.status || e.status === filter.status),
      findByExamId: async (examId) => seed.exams.find((e) => e.examId === examId) ?? null,
      upsert: async (exam) => exam,
    },
    questions: {
      listByExamId: async (examId, filter) =>
        seed.questions.filter(
          (q) => q.examId === examId && (!filter?.status || q.status === filter.status)
        ),
      findByQuestionId: async (questionId) =>
        seed.questions.find((q) => q.questionId === questionId) ?? null,
      listByQuestionIds: async (questionIds) =>
        seed.questions.filter((q) => questionIds.includes(q.questionId)),
      upsert: async (q) => q,
    },
    cardStates: {
      listByUser: async () => [],
      listDueByUser: async () => [],
      findByUserAndQuestion: async () => null,
      save: async (state) => {
        cardStateWrites += 1
        return state
      },
    },
    reviewEvents: {
      findByEventId: async () => null,
      findLatestByUserAndQuestion: async () => null,
      listByUser: async () => [],
      appendIfNotExists: async (event) => {
        reviewEventWrites += 1
        return { event, created: true }
      },
    },
    bookmarks: {
      listByUser: async (userId) => seed.bookmarks.filter((b) => b.userId === userId),
      findByUserAndExam: async (userId, examId) =>
        seed.bookmarks.find((b) => b.userId === userId && b.examId === examId) ?? null,
      save: async (record) => record,
    },
    attempts: {
      findByAttemptId: async () => null,
      listByUser: async () => [],
      createIfNotExists: async (record) => {
        attemptWrites += 1
        return { attempt: record, created: true }
      },
    },
  }

  return {
    repos,
    getWriteCounts: () => ({ reviewEventWrites, cardStateWrites, attemptWrites }),
  }
}

describe('Practice Bookmarks — Question Source, Answer Check & Zero Persistence', () => {
  const exam1: ExamCollection = { ...SYNTHETIC_EXAM, examId: 'exam-bm-1', status: 'published' }
  const exam2: ExamCollection = { ...SYNTHETIC_EXAM, examId: 'exam-bm-2', status: 'published' }
  const draftExam: ExamCollection = { ...SYNTHETIC_EXAM, examId: 'exam-draft', status: 'draft' }

  it('1–4. loads ONLY authenticated user bookmarked published questions, deduplicates references, preserves order, and safely ignores invalid/unpublished refs', async () => {
    const { repos, getWriteCounts } = createReposWithWriteSpy({
      exams: [exam1, exam2, draftExam],
      questions: [
        makeQuestion('q-1', { examId: 'exam-bm-1' }),
        makeQuestion('q-2', { examId: 'exam-bm-1' }),
        makeQuestion('q-not-bookmarked', { examId: 'exam-bm-1' }),
        makeQuestion('q-draft', { examId: 'exam-bm-1', status: 'draft' }),
        makeQuestion('q-other-user', { examId: 'exam-bm-1' }),
        makeQuestion('q-3', { examId: 'exam-bm-2' }),
        makeQuestion('q-draft-exam', { examId: 'exam-draft', status: 'published' }),
      ],
      bookmarks: [
        {
          bookmarkKey: 'usr-alice::exam-bm-1',
          userId: 'usr-alice',
          examId: 'exam-bm-1',
          // Contains duplicate 'q-2', deleted 'q-missing', draft 'q-draft', and stable order [q-2, q-1]
          questionIds: ['q-2', 'q-missing', 'q-draft', 'q-1', 'q-2'],
          updatedAt: '2026-06-10T12:00:00.000Z',
        },
        {
          bookmarkKey: 'usr-alice::exam-bm-2',
          userId: 'usr-alice',
          examId: 'exam-bm-2',
          questionIds: ['q-3'],
          updatedAt: '2026-06-10T12:00:00.000Z',
        },
        {
          bookmarkKey: 'usr-alice::exam-draft',
          userId: 'usr-alice',
          examId: 'exam-draft',
          questionIds: ['q-draft-exam'],
          updatedAt: '2026-06-10T12:00:00.000Z',
        },
        {
          bookmarkKey: 'usr-bob::exam-bm-1',
          userId: 'usr-bob',
          examId: 'exam-bm-1',
          questionIds: ['q-other-user'],
          updatedAt: '2026-06-10T12:00:00.000Z',
        },
      ],
    })

    const payload = await getBookmarkedPracticePayload('usr-alice', repos)
    assert.deepEqual(
      payload.questions.map((q) => q.questionId),
      ['q-2', 'q-1', 'q-3']
    )

    // Verify answer secrecy: sanitized StudyQuestionPrompt must not include correctOptionIds or explanation
    for (const q of payload.questions) {
      assert.equal('correctOptionIds' in q, false)
      assert.equal('explanation' in q, false)
    }

    // Empty bookmarks for a user with none
    const emptyPayload = await getBookmarkedPracticePayload('usr-charlie', repos)
    assert.deepEqual(emptyPayload.questions, [])

    assert.deepEqual(getWriteCounts(), {
      reviewEventWrites: 0,
      cardStateWrites: 0,
      attemptWrites: 0,
    })
  })

  it('6, 7, 13. checking an answer returns correctness & explanation without creating ReviewEvents, CardState updates, or StudyAttempts', async () => {
    const { repos, getWriteCounts } = createReposWithWriteSpy({
      exams: [exam1],
      questions: [
        makeQuestion('q-check-1', {
          examId: 'exam-bm-1',
          correctOptionIds: ['B'],
          explanation: 'Option B is correct because of platform rules.',
        }),
      ],
      bookmarks: [
        {
          bookmarkKey: 'usr-alice::exam-bm-1',
          userId: 'usr-alice',
          examId: 'exam-bm-1',
          questionIds: ['q-check-1'],
          updatedAt: '2026-06-10T12:00:00.000Z',
        },
      ],
    })

    const correctRes = await checkPracticeAnswer('q-check-1', ['B'], repos)
    assert.ok(correctRes)
    assert.equal(correctRes.isCorrect, true)
    assert.deepEqual(correctRes.correctOptionIds, ['B'])
    assert.equal(correctRes.explanation, 'Option B is correct because of platform rules.')

    const wrongRes = await checkPracticeAnswer('q-check-1', ['A'], repos)
    assert.ok(wrongRes)
    assert.equal(wrongRes.isCorrect, false)
    assert.deepEqual(wrongRes.correctOptionIds, ['B'])

    // Zero DB mutations
    assert.deepEqual(getWriteCounts(), {
      reviewEventWrites: 0,
      cardStateWrites: 0,
      attemptWrites: 0,
    })
  })

  it('8–12. unbookmarking updates question list, progress, and index safely across first, middle, last, and empty states', () => {
    const list = [{ questionId: 'q-1' }, { questionId: 'q-2' }, { questionId: 'q-3' }]

    // Unbookmark middle question (index 1) -> moves cleanly to q-3 at index 1
    const mid = removeQuestionFromBookmarksList(list, 1, 'q-2')
    assert.equal(mid.removed, true)
    assert.deepEqual(
      mid.questions.map((q) => q.questionId),
      ['q-1', 'q-3']
    )
    assert.equal(mid.nextIdx, 1)

    // Unbookmark last question (index 1 of 2) -> clamps cleanly to q-1 at index 0
    const last = removeQuestionFromBookmarksList(mid.questions, mid.nextIdx, 'q-3')
    assert.equal(last.removed, true)
    assert.deepEqual(
      last.questions.map((q) => q.questionId),
      ['q-1']
    )
    assert.equal(last.nextIdx, 0)

    // Unbookmark final remaining question -> empty state at index 0
    const empty = removeQuestionFromBookmarksList(last.questions, last.nextIdx, 'q-1')
    assert.equal(empty.removed, true)
    assert.deepEqual(empty.questions, [])
    assert.equal(empty.nextIdx, 0)

    // Temporary session summary updates accurately as user answers and moves between questions
    const summary = computePracticeCompletionSummary(
      list,
      {
        'q-1': {
          questionId: 'q-1',
          questionType: 'single_choice',
          isCorrect: true,
          isSkipped: false,
          selectedOptionIds: ['B'],
          correctOptionIds: ['B'],
          explanation: 'Exp 1',
          optionFeedback: [],
        },
        'q-2': {
          questionId: 'q-2',
          questionType: 'single_choice',
          isCorrect: false,
          isSkipped: false,
          selectedOptionIds: ['A'],
          correctOptionIds: ['B'],
          explanation: 'Exp 2',
          optionFeedback: [],
        },
      },
      { 'q-1': true, 'q-2': true, 'q-3': true },
      { 'q-1': ['B'], 'q-2': ['A'] }
    )
    assert.equal(summary.correctCount, 1)
    assert.equal(summary.incorrectCount, 1)
    assert.equal(summary.totalQuestions, 3)
  })

  it('5, 9, 10, 12, 14, 15. verifies Practice Bookmarks reuses PracticeQuestionCard, awaits confirmed unbookmark, adds nav entry, and leaves Active Recall unmodified', () => {
    // Navigation includes Practice Bookmarks tab
    const navTab = STUDY_NAV_TABS.find((t) => t.href === '/study/bookmarks')
    assert.ok(navTab, 'Expected Practice Bookmarks tab in STUDY_NAV_TABS')
    assert.equal(navTab.label, 'Practice Bookmarks')
    assert.equal(isStudyTabActive('/study/bookmarks', '/study/bookmarks'), true)

    const clientSrc = readFileSync(
      resolve(process.cwd(), 'components/study/PracticeBookmarksClient.tsx'),
      'utf8'
    )
    // Reuses PracticeQuestionCard & keyboard shortcuts
    assert.ok(clientSrc.includes("import PracticeQuestionCard from './practice/PracticeQuestionCard'"))
    assert.ok(clientSrc.includes('bookmarkMode="unbookmark_only"'))
    assert.ok(clientSrc.includes('/api/study/practice/bookmarks'))
    assert.ok(clientSrc.includes('/api/study/practice/check'))
    assert.ok(clientSrc.includes('/api/study/bookmarks'))
    // Never calls FSRS, practice finish, or attempt persistence endpoints
    assert.equal(clientSrc.includes('/api/study/recall/'), false)
    assert.equal(clientSrc.includes('/api/study/practice/finish'), false)
    assert.equal(clientSrc.includes('/api/study/attempts/'), false)

    // Confirmed server-side unbookmarking happens BEFORE removeQuestionFromBookmarksList
    const fetchIdx = clientSrc.indexOf("fetch('/api/study/bookmarks'")
    const removeIdx = clientSrc.indexOf('removeQuestionFromBookmarksList(')
    assert.ok(fetchIdx > 0 && removeIdx > fetchIdx)

    // Empty & completed states present
    assert.ok(clientSrc.includes('No Bookmarked Questions'))
    assert.ok(clientSrc.includes('Practice Bookmarks Complete'))
  })
})
