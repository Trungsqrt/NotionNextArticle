import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type {
  ExamCollection,
  FsrsCardState,
  ReviewEvent,
  StudyBookmarkRecord,
  StudyQuestion,
  StudyQuestionPrompt,
  StudyUser,
} from '../../lib/study/types'
import type { StudyRepositories } from '../../lib/study/repositories'
import { buildBookmarkKey, buildCardStateKey } from '../../lib/study/schemas'
import { startExamSession, submitExamSession } from '../../lib/study/services/exam-service'
import { syncUserBookmarks } from '../../lib/study/services/bookmark-service'
import { getRecallQueue, submitRecallReview } from '../../lib/study/services/recall-service'
import {
  createBookmarkSyncController,
  type BookmarkSyncSnapshot,
} from '../../lib/study/bookmark-sync'
import {
  bookmarkAllIncorrectAnswers,
  buildActiveRecallExamHref,
  buildMockExamReviewItems,
  buildPracticeReviewItems,
  computeReviewFilterCounts,
  filterReviewItems,
  getDefaultReviewFilter,
  getUnbookmarkedIncorrectQuestionIds,
  reconcileReviewIndex,
} from '../../lib/study/result-review'
import {
  readMockExamSummary,
  readPendingBookmarkOps,
  saveMockExamResult,
  type StorageLike,
} from '../../lib/study/local-progress'
import {
  formatOptionDisplayLabels,
  getOptionDisplayLabel,
} from '../../lib/study/exam-shuffle'
import { computePracticeCompletionSummary } from '../../lib/study/practice-completion'
import { shouldIgnoreStudyShortcut } from '../../lib/study/keyboard'
import {
  SYNTHETIC_EXAM,
  SYNTHETIC_MULTI_SELECT_QUESTION,
  SYNTHETIC_SINGLE_CHOICE_QUESTION,
  SYNTHETIC_USER,
} from './fixtures/synthetic-study-data'

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>()
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v)
    },
    removeItem: (k) => {
      map.delete(k)
    },
  }
}

function makeSeededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

function createReviewTestRepos(): {
  repos: StudyRepositories
  questions: StudyQuestion[]
  bookmarks: Map<string, StudyBookmarkRecord>
  cardStates: Map<string, FsrsCardState>
  reviewEvents: Map<string, ReviewEvent>
} {
  const exam: ExamCollection = {
    ...SYNTHETIC_EXAM,
    examId: 'exam-review-1',
    title: 'CSA Practice Exam 1',
    questionCount: 4,
    status: 'published',
  }

  const questions: StudyQuestion[] = [
    {
      ...SYNTHETIC_SINGLE_CHOICE_QUESTION,
      questionId: 'q-rev-1',
      examId: exam.examId,
      topic: 'Platform Overview',
      questionText: 'Question 1 prompt',
      options: [
        { id: 'A', text: 'First option', feedback: 'Feedback A' },
        { id: 'B', text: 'Second option', feedback: 'Feedback B' },
        { id: 'C', text: 'Third option', feedback: 'Feedback C' },
        { id: 'D', text: 'Fourth option', feedback: 'Feedback D' },
      ],
      correctOptionIds: ['B'],
      explanation: 'Explanation for q-rev-1',
      imageRefs: [{ id: 'img-q1', alt: 'Diagram 1', placement: 'question' }],
    },
    {
      ...SYNTHETIC_MULTI_SELECT_QUESTION,
      questionId: 'q-rev-2',
      examId: exam.examId,
      topic: 'Database Administration',
      questionText: 'Question 2 prompt',
      options: [
        { id: 'A', text: 'Choice A', feedback: 'Multi feedback A' },
        { id: 'B', text: 'Choice B' },
        { id: 'C', text: 'Choice C', feedback: 'Multi feedback C' },
        { id: 'D', text: 'Choice D' },
      ],
      correctOptionIds: ['A', 'C'],
      explanation: 'Explanation for q-rev-2',
    },
    {
      ...SYNTHETIC_SINGLE_CHOICE_QUESTION,
      questionId: 'q-rev-3',
      examId: exam.examId,
      topic: 'User Interface',
      questionText: 'Question 3 prompt',
      options: [
        { id: 'A', text: 'UI A' },
        { id: 'B', text: 'UI B' },
        { id: 'C', text: 'UI C' },
      ],
      correctOptionIds: ['C'],
      explanation: 'Explanation for q-rev-3',
    },
    {
      ...SYNTHETIC_SINGLE_CHOICE_QUESTION,
      questionId: 'q-rev-4',
      examId: exam.examId,
      topic: 'Scripting',
      questionText: 'Question 4 prompt',
      options: [
        { id: 'A', text: 'Script A' },
        { id: 'B', text: 'Script B' },
        { id: 'C', text: 'Script C' },
      ],
      correctOptionIds: ['A'],
      explanation: 'Explanation for q-rev-4',
    },
  ]

  const users = new Map<string, StudyUser>([[SYNTHETIC_USER.userId, SYNTHETIC_USER]])
  const bookmarks = new Map<string, StudyBookmarkRecord>()
  const cardStates = new Map<string, FsrsCardState>()
  const reviewEvents = new Map<string, ReviewEvent>()

  const repos: StudyRepositories = {
    users: {
      async findByUsername(username) {
        for (const u of users.values()) {
          if (u.username === username.trim().toLowerCase()) return u
        }
        return null
      },
      async findByUserId(userId) {
        return users.get(userId) || null
      },
      async upsert(u) {
        users.set(u.userId, u)
        return u
      },
    },
    exams: {
      async findByExamId(examId) {
        return examId === exam.examId ? exam : null
      },
      async list(opts) {
        if (opts?.status && exam.status !== opts.status) return []
        return [exam]
      },
      async upsert(e) {
        return e
      },
    },
    questions: {
      async findByQuestionId(questionId) {
        return questions.find((q) => q.questionId === questionId) || null
      },
      async listByExamId(examId, opts) {
        if (examId !== exam.examId) return []
        return opts?.status ? questions.filter((q) => q.status === opts.status) : [...questions]
      },
      async listByQuestionIds(ids) {
        const set = new Set(ids)
        return questions.filter((q) => set.has(q.questionId))
      },
      async upsert(q) {
        return q
      },
    },
    cardStates: {
      async findByUserAndQuestion(userId, questionId) {
        return cardStates.get(buildCardStateKey(userId, questionId)) || null
      },
      async listByUser(userId) {
        return [...cardStates.values()].filter((s) => s.userId === userId)
      },
      async listDueByUser(userId, asOfIso) {
        const asOfMs = Date.parse(asOfIso)
        return [...cardStates.values()].filter(
          (s) => s.userId === userId && Date.parse(s.due) <= asOfMs
        )
      },
      async save(state) {
        cardStates.set(state.stateKey, state)
        return state
      },
    },
    reviewEvents: {
      async findByEventId(eventId) {
        return reviewEvents.get(eventId) || null
      },
      async findLatestByUserAndQuestion(userId, questionId) {
        const matching = [...reviewEvents.values()]
          .filter((e) => e.userId === userId && e.questionId === questionId)
          .sort((a, b) => Date.parse(b.reviewedAt) - Date.parse(a.reviewedAt))
        return matching[0] || null
      },
      async listByUser(userId) {
        return [...reviewEvents.values()].filter((e) => e.userId === userId)
      },
      async appendIfNotExists(event) {
        const existing = reviewEvents.get(event.eventId)
        if (existing) return { event: existing, created: false }
        reviewEvents.set(event.eventId, event)
        return { event, created: true }
      },
    },
    bookmarks: {
      async findByUserAndExam(userId, examId) {
        return bookmarks.get(buildBookmarkKey(userId, examId)) || null
      },
      async listByUser(userId) {
        return [...bookmarks.values()].filter((r) => r.userId === userId)
      },
      async save(record) {
        bookmarks.set(record.bookmarkKey, { ...record, questionIds: [...record.questionIds] })
        return bookmarks.get(record.bookmarkKey)!
      },
    },
  }

  return { repos, questions, bookmarks, cardStates, reviewEvents }
}

describe('Post-Exam & Practice Result Review UX', () => {
  it('filters Mock Exam results by Incorrect/Correct/Skipped/All/Bookmarked, preserves original numbering and randomized option order, and keeps score unchanged', async () => {
    const { repos } = createReviewTestRepos()
    const storage = createMemoryStorage()
    const secret = 'test-result-review-secret-0123456789'

    const started = await startExamSession(
      {
        userId: SYNTHETIC_USER.userId,
        examId: 'exam-review-1',
        sessionSecret: secret,
        nowSec: 1_750_000_000,
        random: makeSeededRandom(42),
      },
      repos
    )
    assert.ok(started)

    // Answer q-rev-1 correctly (B), q-rev-2 incorrectly (A only), q-rev-3 incorrectly (A), skip q-rev-4
    const graded = await submitExamSession(
      {
        userId: SYNTHETIC_USER.userId,
        examToken: started.examToken,
        answers: {
          'q-rev-1': ['B'],
          'q-rev-2': ['A'],
          'q-rev-3': ['A'],
        },
        sessionSecret: secret,
        nowSec: 1_750_000_600,
      },
      repos
    )

    // Record completed summary once; reviewing/filtering/bookmarking must never mutate it
    saveMockExamResult(SYNTHETIC_USER.userId, graded.examId, graded, storage, graded.submittedAt)
    const savedBefore = readMockExamSummary(SYNTHETIC_USER.userId, graded.examId, storage)
    assert.ok(savedBefore)
    assert.equal(savedBefore.attemptsCount, 1)
    assert.equal(savedBefore.latestScorePercent, 25)

    const items = buildMockExamReviewItems(graded)
    assert.equal(items.length, 4)

    // Verify exact randomized question order & randomized option order match the exam session
    assert.deepEqual(
      items.map((item) => item.questionId),
      started.questions.map((q) => q.questionId)
    )
    for (let i = 0; i < items.length; i++) {
      assert.equal(items[i].originalNumber, i + 1)
      assert.deepEqual(
        items[i].prompt.options.map((o) => o.id),
        started.questions[i].options.map((o) => o.id)
      )
      assert.equal(items[i].usePositionalOptionLabels, true)
    }

    // Verify positional display labels match randomized option positions
    const q1Item = items.find((i) => i.questionId === 'q-rev-1')!
    const expectedPosIdx = q1Item.prompt.options.findIndex((o) => o.id === 'B')
    assert.deepEqual(
      formatOptionDisplayLabels(q1Item.prompt.options, q1Item.correctOptionIds),
      [getOptionDisplayLabel(expectedPosIdx)]
    )
    assert.equal(q1Item.explanation, 'Explanation for q-rev-1')
    assert.equal(q1Item.prompt.imageRefs.length, 1)

    // Default filter priority: Incorrect -> Skipped -> All
    assert.equal(getDefaultReviewFilter({ incorrect: 2, skipped: 1 }), 'incorrect')
    assert.equal(getDefaultReviewFilter({ incorrect: 0, skipped: 1 }), 'skipped')
    assert.equal(getDefaultReviewFilter({ incorrect: 0, skipped: 0 }), 'all')

    const bookmarks: Record<string, boolean> = { 'q-rev-1': true }
    const counts = computeReviewFilterCounts(items, bookmarks)
    assert.deepEqual(counts, {
      all: 4,
      incorrect: 2,
      correct: 1,
      skipped: 1,
      bookmarked: 1,
    })

    // Filter correctness + original question numbers preserved
    const incorrectOnly = filterReviewItems(items, 'incorrect', bookmarks)
    assert.equal(incorrectOnly.length, 2)
    assert.deepEqual(
      incorrectOnly.map((i) => i.questionId).sort(),
      ['q-rev-2', 'q-rev-3']
    )
    for (const item of incorrectOnly) {
      const idxInAll = items.findIndex((x) => x.questionId === item.questionId)
      assert.equal(item.originalNumber, idxInAll + 1)
    }

    const correctOnly = filterReviewItems(items, 'correct', bookmarks)
    assert.deepEqual(
      correctOnly.map((i) => i.questionId),
      ['q-rev-1']
    )

    const skippedOnly = filterReviewItems(items, 'skipped', bookmarks)
    assert.deepEqual(
      skippedOnly.map((i) => i.questionId),
      ['q-rev-4']
    )

    const bookmarkedOnly = filterReviewItems(items, 'bookmarked', bookmarks)
    assert.deepEqual(
      bookmarkedOnly.map((i) => i.questionId),
      ['q-rev-1']
    )

    // Empty filter & position reconciliation
    const emptyBookmarked = filterReviewItems(items, 'bookmarked', {})
    assert.equal(emptyBookmarked.length, 0)
    assert.equal(reconcileReviewIndex(3, emptyBookmarked.length), 0)
    assert.equal(reconcileReviewIndex(2, 2), 1)
    assert.equal(reconcileReviewIndex(-1, 2), 0)

    // Keyboard guard allows ArrowLeft/ArrowRight on body but yields on editable & interactive arrow controls
    assert.equal(shouldIgnoreStudyShortcut({ key: 'ArrowRight' }), false)
    assert.equal(
      shouldIgnoreStudyShortcut({ key: 'ArrowLeft', target: { tagName: 'INPUT' } }),
      true
    )

    // Completed summary & score remain completely unchanged
    const savedAfter = readMockExamSummary(SYNTHETIC_USER.userId, graded.examId, storage)
    assert.deepEqual(savedAfter, savedBefore)
    assert.equal(graded.scorePercent, 25)
  })

  it('normalizes Practice Completion review items cleanly and preserves accuracy & summary counts', () => {
    const { questions } = createReviewTestRepos()
    const prompts: StudyQuestionPrompt[] = questions.map((q) => ({
      questionId: q.questionId,
      examId: q.examId,
      questionText: q.questionText,
      questionType: q.questionType,
      options: q.options.map((o) => ({ id: o.id, text: o.text })),
      imageRefs: q.imageRefs,
      topic: q.topic,
      contentVersion: q.contentVersion,
    }))

    const results = {
      'q-rev-1': {
        questionId: 'q-rev-1',
        questionType: 'single_choice' as const,
        isCorrect: true,
        isSkipped: false,
        selectedOptionIds: ['B'],
        correctOptionIds: ['B'],
        explanation: 'Explanation 1',
        optionFeedback: [{ optionId: 'B', feedback: 'Feedback B' }],
      },
      'q-rev-2': {
        questionId: 'q-rev-2',
        questionType: 'multi_select' as const,
        isCorrect: false,
        isSkipped: false,
        selectedOptionIds: ['A'],
        correctOptionIds: ['A', 'C'],
        explanation: 'Explanation 2',
        optionFeedback: [],
      },
      'q-rev-3': {
        questionId: 'q-rev-3',
        questionType: 'single_choice' as const,
        isCorrect: false,
        isSkipped: true,
        selectedOptionIds: [],
        correctOptionIds: ['C'],
        explanation: 'Explanation 3',
        optionFeedback: [],
      },
      'q-rev-4': {
        questionId: 'q-rev-4',
        questionType: 'single_choice' as const,
        isCorrect: false,
        isSkipped: false,
        selectedOptionIds: ['B'],
        correctOptionIds: ['A'],
        explanation: 'Explanation 4',
        optionFeedback: [],
      },
    }

    const items = buildPracticeReviewItems(prompts, results)
    assert.equal(items.length, 4)
    assert.deepEqual(
      items.map((i) => i.originalNumber),
      [1, 2, 3, 4]
    )
    assert.equal(items[0].usePositionalOptionLabels, false)

    const bookmarks = { 'q-rev-1': true, 'q-rev-4': true }
    const counts = computeReviewFilterCounts(items, bookmarks)
    assert.deepEqual(counts, {
      all: 4,
      incorrect: 2,
      correct: 1,
      skipped: 1,
      bookmarked: 2,
    })

    // Practice summary accuracy remains unchanged by review filters or bookmarking
    const summaryBefore = computePracticeCompletionSummary(prompts, results, {})
    const summaryAfter = computePracticeCompletionSummary(prompts, results, bookmarks)
    assert.equal(summaryBefore.accuracyPercent, 33)
    assert.equal(summaryAfter.accuracyPercent, 33)
    assert.equal(summaryAfter.bookmarkedCount, 2)
  })

  it('loads existing bookmarks, toggles individually, bulk-bookmarks ONLY unbookmarked incorrect questions in 1 coalesced request without removing existing bookmarks, and preserves pending ops across retry/navigation/account mismatch', async () => {
    const { repos, questions } = createReviewTestRepos()
    const storage = createMemoryStorage()
    const examId = 'exam-review-1'

    // Seed an existing bookmark on a CORRECT question (`q-rev-1`) and an INCORRECT question (`q-rev-2`)
    await syncUserBookmarks(
      {
        userId: SYNTHETIC_USER.userId,
        examId,
        add: ['q-rev-1', 'q-rev-2'],
        remove: [],
      },
      repos
    )

    const postRequests: Array<{
      action: string
      add: string[]
      remove: string[]
      expectedUserId?: string
    }> = []
    let failNextPostWith: number | null = null
    let failNextPostCode: string | null = null

    const mockFetch: typeof fetch = async (_input, init) => {
      const method = (init?.method || 'GET').toUpperCase()
      if (method === 'GET') {
        const record = await repos.bookmarks!.findByUserAndExam(SYNTHETIC_USER.userId, examId)
        return new Response(
          JSON.stringify({
            examId,
            userId: SYNTHETIC_USER.userId,
            questionIds: record ? [...record.questionIds] : [],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }

      const body = JSON.parse(String(init?.body || '{}')) as {
        action: string
        add: string[]
        remove: string[]
        expectedUserId?: string
      }
      postRequests.push({
        action: body.action,
        add: [...body.add],
        remove: [...body.remove],
        expectedUserId: body.expectedUserId,
      })

      if (failNextPostWith !== null) {
        const status = failNextPostWith
        const code = failNextPostCode
        failNextPostWith = null
        failNextPostCode = null
        return new Response(
          JSON.stringify({ error: 'Sync failed', ...(code ? { code } : {}) }),
          { status, headers: { 'Content-Type': 'application/json' } }
        )
      }

      const synced = await syncUserBookmarks(
        {
          userId: SYNTHETIC_USER.userId,
          examId,
          add: body.add,
          remove: body.remove,
        },
        repos
      )
      return new Response(
        JSON.stringify({
          examId,
          userId: SYNTHETIC_USER.userId,
          questionIds: synced.questionIds,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    }

    const snapshots: BookmarkSyncSnapshot[] = []
    const validIds = new Set(questions.map((q) => q.questionId))

    const ctrl = createBookmarkSyncController({
      userId: SYNTHETIC_USER.userId,
      examId,
      validQuestionIds: validIds,
      onStateChange: (s) => snapshots.push(s),
      fetchImpl: mockFetch,
      storage,
      debounceMs: 20,
      maxRetries: 0,
    })

    // 1. Loads existing server bookmarks accurately
    await ctrl.loadFromServer()
    assert.deepEqual(ctrl.getSnapshot().bookmarks, { 'q-rev-1': true, 'q-rev-2': true })

    // Build review items: q-rev-1 (correct, bookmarked), q-rev-2 (incorrect, bookmarked),
    // q-rev-3 (incorrect, NOT bookmarked), q-rev-4 (skipped, NOT bookmarked)
    const prompts: StudyQuestionPrompt[] = questions.map((q) => ({
      questionId: q.questionId,
      examId: q.examId,
      questionText: q.questionText,
      questionType: q.questionType,
      options: q.options.map((o) => ({ id: o.id, text: o.text })),
      imageRefs: q.imageRefs,
      topic: q.topic,
      contentVersion: q.contentVersion,
    }))
    const reviewItems = buildPracticeReviewItems(prompts, {
      'q-rev-1': {
        questionId: 'q-rev-1',
        questionType: 'single_choice',
        isCorrect: true,
        isSkipped: false,
        selectedOptionIds: ['B'],
        correctOptionIds: ['B'],
        explanation: '',
        optionFeedback: [],
      },
      'q-rev-2': {
        questionId: 'q-rev-2',
        questionType: 'multi_select',
        isCorrect: false,
        isSkipped: false,
        selectedOptionIds: ['A'],
        correctOptionIds: ['A', 'C'],
        explanation: '',
        optionFeedback: [],
      },
      'q-rev-3': {
        questionId: 'q-rev-3',
        questionType: 'single_choice',
        isCorrect: false,
        isSkipped: false,
        selectedOptionIds: ['A'],
        correctOptionIds: ['C'],
        explanation: '',
        optionFeedback: [],
      },
      'q-rev-4': {
        questionId: 'q-rev-4',
        questionType: 'single_choice',
        isCorrect: false,
        isSkipped: true,
        selectedOptionIds: [],
        correctOptionIds: ['A'],
        explanation: '',
        optionFeedback: [],
      },
    })

    // 2. Bulk bookmark all incorrect answers adds ONLY q-rev-3 (excludes q-rev-1 correct,
    // q-rev-2 already bookmarked, q-rev-4 skipped), never removes existing bookmarks, sends 1 POST
    assert.deepEqual(
      getUnbookmarkedIncorrectQuestionIds(reviewItems, ctrl.getSnapshot().bookmarks),
      ['q-rev-3']
    )

    // Also verify multi-question bulk add coalesces into strictly 1 HTTP request
    ctrl.toggle('q-rev-2') // remove q-rev-2 first so 2 incorrect questions are unbookmarked
    await new Promise((r) => setTimeout(r, 45))
    assert.deepEqual(ctrl.getSnapshot().bookmarks, { 'q-rev-1': true })
    postRequests.length = 0

    const addedIds = bookmarkAllIncorrectAnswers(ctrl, reviewItems, ctrl.getSnapshot().bookmarks)
    assert.deepEqual(addedIds, ['q-rev-2', 'q-rev-3'])
    assert.equal(ctrl.getSnapshot().status, 'saving')
    await new Promise((r) => setTimeout(r, 50))

    assert.equal(postRequests.length, 1, 'Bulk bookmarking must send 1 coalesced POST, not 1 per question')
    assert.equal(postRequests[0].action, 'sync')
    assert.deepEqual(postRequests[0].add.sort(), ['q-rev-2', 'q-rev-3'])
    assert.deepEqual(postRequests[0].remove, [])
    assert.equal(postRequests[0].expectedUserId, SYNTHETIC_USER.userId)
    assert.equal(ctrl.getSnapshot().status, 'saved')
    // Existing bookmark on correct q-rev-1 is preserved; skipped q-rev-4 was NOT added
    assert.deepEqual(ctrl.getSnapshot().bookmarks, {
      'q-rev-1': true,
      'q-rev-2': true,
      'q-rev-3': true,
    })

    // Calling bulk bookmark again when all incorrect are already bookmarked sends 0 requests
    postRequests.length = 0
    const noopIds = bookmarkAllIncorrectAnswers(ctrl, reviewItems, ctrl.getSnapshot().bookmarks)
    assert.deepEqual(noopIds, [])
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(postRequests.length, 0)

    // 3. Failure preserves pending ops in LocalStorage, surfaces not_synced, and manual retry recovers
    failNextPostWith = 503
    ctrl.toggle('q-rev-4') // bookmark skipped question individually
    await new Promise((r) => setTimeout(r, 45))
    assert.equal(ctrl.getSnapshot().status, 'not_synced')
    assert.equal(ctrl.getSnapshot().bookmarks['q-rev-4'], true)
    assert.equal(readPendingBookmarkOps(SYNTHETIC_USER.userId, examId, storage)['q-rev-4']?.action, 'add')

    // 4. Account mismatch (403 ACCOUNT_MISMATCH) rejects without clearing user's pending ops
    failNextPostWith = 403
    failNextPostCode = 'ACCOUNT_MISMATCH'
    await ctrl.retry()
    assert.equal(ctrl.getSnapshot().status, 'not_synced')
    assert.ok(ctrl.getSnapshot().errorMessage?.includes('account'))
    assert.equal(readPendingBookmarkOps(SYNTHETIC_USER.userId, examId, storage)['q-rev-4']?.action, 'add')

    // 5. Navigating away (destroy) preserves pending ops; returning & retrying succeeds
    ctrl.destroy()
    assert.equal(readPendingBookmarkOps(SYNTHETIC_USER.userId, examId, storage)['q-rev-4']?.action, 'add')

    const ctrl2 = createBookmarkSyncController({
      userId: SYNTHETIC_USER.userId,
      examId,
      validQuestionIds: validIds,
      onStateChange: () => {},
      fetchImpl: mockFetch,
      storage,
      debounceMs: 20,
      maxRetries: 0,
    })
    assert.equal(ctrl2.getSnapshot().bookmarks['q-rev-4'], true)
    await ctrl2.retry()
    assert.equal(ctrl2.getSnapshot().status, 'saved')
    assert.deepEqual(readPendingBookmarkOps(SYNTHETIC_USER.userId, examId, storage), {})
    assert.deepEqual(ctrl2.getSnapshot().bookmarks, {
      'q-rev-1': true,
      'q-rev-2': true,
      'q-rev-3': true,
      'q-rev-4': true,
    })
    ctrl2.destroy()
  })

  it('integrates result-screen bookmarks with Active Recall while preserving FSRS history and due dates', async () => {
    const { repos, cardStates, reviewEvents } = createReviewTestRepos()
    const examId = 'exam-review-1'
    const t0 = '2026-04-10T10:00:00.000Z'

    assert.equal(
      buildActiveRecallExamHref(examId),
      '/study/flashcards?examId=exam-review-1'
    )

    // Pre-existing FSRS review history for q-rev-2 (bookmarked earlier, rated Easy -> due days later, then unbookmarked)
    await syncUserBookmarks(
      {
        userId: SYNTHETIC_USER.userId,
        examId,
        add: ['q-rev-2'],
        remove: [],
        nowIso: t0,
      },
      repos
    )
    const review = await submitRecallReview(
      {
        userId: SYNTHETIC_USER.userId,
        questionId: 'q-rev-2',
        rating: 'easy',
        eventId: 'evt-existing-fsrs-1',
        expectedRevision: 0,
        nowIso: t0,
      },
      repos
    )
    await syncUserBookmarks(
      {
        userId: SYNTHETIC_USER.userId,
        examId,
        add: [],
        remove: ['q-rev-2'],
        nowIso: '2026-04-10T10:02:00.000Z',
      },
      repos
    )
    assert.equal(reviewEvents.size, 1)
    const originalDue = review.cardState.due
    const originalRevision = review.cardState.revision

    // Bookmark both q-rev-2 (existing FSRS history) and q-rev-3 (brand-new) from result review
    await syncUserBookmarks(
      {
        userId: SYNTHETIC_USER.userId,
        examId,
        add: ['q-rev-2', 'q-rev-3'],
        remove: [],
        nowIso: '2026-04-10T10:05:00.000Z',
      },
      repos
    )

    // Bookmarking must NOT create any ReviewEvent or force q-rev-2 into due queue early
    assert.equal(reviewEvents.size, 1)
    const savedCard = cardStates.get(buildCardStateKey(SYNTHETIC_USER.userId, 'q-rev-2'))
    assert.equal(savedCard?.due, originalDue)
    assert.equal(savedCard?.revision, originalRevision)

    // Active Recall filtered by examId includes q-rev-3 as 'new' and excludes not-yet-due q-rev-2
    const recallNow = await getRecallQueue(SYNTHETIC_USER.userId, repos, {
      examId,
      nowIso: '2026-04-10T10:05:00.000Z',
    })
    assert.equal(recallNow.bookmarkedCount, 2)
    assert.equal(recallNow.dueCount, 0)
    assert.equal(recallNow.newCount, 1)
    assert.deepEqual(
      recallNow.items.map((i) => ({ id: i.prompt.questionId, bucket: i.bucket })),
      [{ id: 'q-rev-3', bucket: 'new' }]
    )

    // Once q-rev-2 reaches its scheduled due date, it becomes due with its preserved FSRS state
    const recallAtDue = await getRecallQueue(SYNTHETIC_USER.userId, repos, {
      examId,
      nowIso: originalDue,
    })
    assert.equal(recallAtDue.dueCount, 1)
    assert.equal(recallAtDue.items[0].prompt.questionId, 'q-rev-2')
    assert.equal(recallAtDue.items[0].bucket, 'due')
    assert.equal(recallAtDue.items[0].revision, originalRevision)

    // Unbookmarking q-rev-2 does NOT delete FSRS CardState or ReviewEvent history
    await syncUserBookmarks(
      {
        userId: SYNTHETIC_USER.userId,
        examId,
        add: [],
        remove: ['q-rev-2'],
      },
      repos
    )
    assert.equal(cardStates.has(buildCardStateKey(SYNTHETIC_USER.userId, 'q-rev-2')), true)
    assert.equal(reviewEvents.size, 1)
  })
})
