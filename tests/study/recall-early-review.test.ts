import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  EventIdConflictError,
  getRecallQueue,
  submitRecallReview,
} from '../../lib/study/services/recall-service'
import {
  applyOptimisticRecallRemoval,
  computeRecallQueueFetchLimit,
  filterPendingRemovedRecallQueue,
} from '../../lib/study/recall-removal'
import { filterPendingReviewedRecallQueue } from '../../lib/study/recall-review-sync'
import { scheduleCardReview } from '../../lib/study/fsrs/scheduler'
import { ConcurrencyConflictError, type StudyRepositories } from '../../lib/study/repositories'
import type {
  ExamCollection,
  FsrsCardState,
  ReviewEvent,
  StudyBookmarkRecord,
  StudyQuestion,
} from '../../lib/study/types'
import { GET as recallQueueGet, POST as recallQueuePost } from '../../app/api/study/recall/queue/route'
import { signSessionToken } from '../../lib/study/auth/crypto'
import { clearStudyUserStatusCache, getStudySessionCookieName } from '../../lib/study/auth/session'
import { clearAllStudyRateLimits } from '../../lib/study/auth/security'
import { clearStudyContentCache } from '../../lib/study/cache/content-cache'
import { SYNTHETIC_EXAM, SYNTHETIC_USER } from './fixtures/synthetic-study-data'

const FIXED_NOW = '2026-06-10T12:00:00.000Z'

function makeQuestion(
  questionId: string,
  options?: { examId?: string; status?: 'published' | 'draft' }
): StudyQuestion {
  return {
    questionId,
    examId: options?.examId ?? 'exam-early-01',
    questionType: 'single_choice',
    topic: 'Core Platform',
    status: options?.status ?? 'published',
    questionText: `Question text for ${questionId}`,
    options: [
      { id: 'A', text: 'Option A', feedback: '' },
      { id: 'B', text: 'Option B', feedback: '' },
    ],
    correctOptionIds: ['A'],
    explanation: 'Explanation text.',
    contentVersion: 1,
    imageRefs: [],
  }
}

function makeCardState(params: {
  userId: string
  questionId: string
  due: string
  lastReview?: string
  reps?: number
  state?: 'New' | 'Learning' | 'Review' | 'Relearning'
  revision?: number
  stability?: number
  difficulty?: number
}): FsrsCardState {
  const lastReview = params.lastReview ?? '2026-06-05T12:00:00.000Z'
  return {
    stateKey: `${params.userId}::${params.questionId}`,
    userId: params.userId,
    questionId: params.questionId,
    card: {
      state: params.state ?? 'Review',
      due: params.due,
      stability: params.stability ?? 5,
      difficulty: params.difficulty ?? 5,
      elapsedDays: 5,
      scheduledDays: 7,
      reps: params.reps ?? 2,
      lapses: 0,
      lastReview,
      learningSteps: 0,
    },
    due: params.due,
    lastReview,
    revision: params.revision ?? 2,
    schedulerVersion: 'ts-fsrs-6.0.0/FSRS-6',
    parametersVersion: 'fsrs-6-default-r90',
    updatedAt: lastReview,
  }
}

function createInMemoryRepos(seed: {
  exams: ExamCollection[]
  questions: StudyQuestion[]
  cardStates?: FsrsCardState[]
  bookmarks?: StudyBookmarkRecord[]
  reviewEvents?: ReviewEvent[]
  failNextCardStateSave?: boolean
}) {
  const statesByKey = new Map<string, FsrsCardState>()
  for (const st of seed.cardStates ?? []) {
    statesByKey.set(st.stateKey, st)
  }
  const eventsById = new Map<string, ReviewEvent>()
  for (const ev of seed.reviewEvents ?? []) {
    eventsById.set(ev.eventId, ev)
  }
  const bookmarks = [...(seed.bookmarks ?? [])]
  let failSaveOnce = Boolean(seed.failNextCardStateSave)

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
      upsert: async (question) => question,
    },
    cardStates: {
      listByUser: async (userId) =>
        Array.from(statesByKey.values()).filter((s) => s.userId === userId),
      listDueByUser: async (userId, asOfIso) =>
        Array.from(statesByKey.values()).filter(
          (s) => s.userId === userId && Date.parse(s.due) <= Date.parse(asOfIso)
        ),
      findByUserAndQuestion: async (userId, questionId) =>
        statesByKey.get(`${userId}::${questionId}`) ?? null,
      save: async (state, options) => {
        if (failSaveOnce) {
          failSaveOnce = false
          throw new Error('Simulated CardState persistence failure')
        }
        const existing = statesByKey.get(state.stateKey)
        const currentRev = existing?.revision ?? 0
        if (
          options?.expectedRevision !== undefined &&
          options.expectedRevision !== currentRev
        ) {
          throw new ConcurrencyConflictError(
            state.stateKey,
            options.expectedRevision,
            currentRev
          )
        }
        statesByKey.set(state.stateKey, state)
        return state
      },
    },
    reviewEvents: {
      findByEventId: async (eventId) => eventsById.get(eventId) ?? null,
      findLatestByUserAndQuestion: async (userId, questionId) => {
        const matching = Array.from(eventsById.values())
          .filter((e) => e.userId === userId && e.questionId === questionId)
          .sort((a, b) => Date.parse(b.reviewedAt) - Date.parse(a.reviewedAt))
        return matching[0] ?? null
      },
      appendIfNotExists: async (event) => {
        const existing = eventsById.get(event.eventId)
        if (existing) return { event: existing, created: false }
        eventsById.set(event.eventId, event)
        return { event, created: true }
      },
      listByUser: async (userId, options) =>
        Array.from(eventsById.values())
          .filter((e) => e.userId === userId)
          .slice(0, options?.limit ?? 100),
    },
    bookmarks: {
      listByUser: async (userId) => bookmarks.filter((b) => b.userId === userId),
      findByUserAndExam: async (userId, examId) =>
        bookmarks.find((b) => b.userId === userId && b.examId === examId) ?? null,
      save: async (record) => record,
    },
  }

  return { repos, statesByKey, eventsById }
}

describe('Active Recall Early Review — Service & Queue Mode', () => {
  const publishedExam: ExamCollection = {
    ...SYNTHETIC_EXAM,
    examId: 'exam-early-01',
    status: 'published',
  }
  const draftExam: ExamCollection = {
    ...SYNTHETIC_EXAM,
    examId: 'exam-draft-02',
    status: 'draft',
  }

  it('1–10. separates normal vs early-review queues, respects eligibility, boundary due===now, earliest-due ordering, limits, and count semantics', async () => {
    const userId = 'usr-early-1'
    const questions: StudyQuestion[] = [
      makeQuestion('q-new'),
      makeQuestion('q-new-zero-reps'),
      makeQuestion('q-due-past'),
      makeQuestion('q-due-exact-now'), // boundary: due === now -> Due, NOT Upcoming
      makeQuestion('q-up-3d'),
      makeQuestion('q-up-later-today'),
      makeQuestion('q-up-tomorrow'),
      makeQuestion('q-up-unbookmarked'),
      makeQuestion('q-up-draft-q', { status: 'draft' }),
      makeQuestion('q-up-draft-exam', { examId: 'exam-draft-02', status: 'published' }),
    ]

    const cardStates: FsrsCardState[] = [
      makeCardState({ userId, questionId: 'q-new-zero-reps', due: '2026-06-15T12:00:00.000Z', reps: 0, state: 'New' }),
      makeCardState({ userId, questionId: 'q-due-past', due: '2026-06-09T12:00:00.000Z' }),
      makeCardState({ userId, questionId: 'q-due-exact-now', due: FIXED_NOW }),
      makeCardState({ userId, questionId: 'q-up-3d', due: '2026-06-13T09:00:00.000Z' }),
      makeCardState({ userId, questionId: 'q-up-later-today', due: '2026-06-10T18:00:00.000Z' }),
      makeCardState({ userId, questionId: 'q-up-tomorrow', due: '2026-06-11T10:00:00.000Z' }),
      makeCardState({ userId, questionId: 'q-up-unbookmarked', due: '2026-06-10T14:00:00.000Z' }),
      makeCardState({ userId, questionId: 'q-up-draft-q', due: '2026-06-10T15:00:00.000Z' }),
      makeCardState({ userId, questionId: 'q-up-draft-exam', due: '2026-06-10T16:00:00.000Z' }),
    ]

    const bookmarks: StudyBookmarkRecord[] = [
      {
        bookmarkKey: `${userId}::exam-early-01`,
        userId,
        examId: 'exam-early-01',
        questionIds: [
          'q-new',
          'q-new-zero-reps',
          'q-due-past',
          'q-due-exact-now',
          'q-up-3d',
          'q-up-later-today',
          'q-up-tomorrow',
          'q-up-draft-q',
        ],
        updatedAt: FIXED_NOW,
      },
      {
        bookmarkKey: `${userId}::exam-draft-02`,
        userId,
        examId: 'exam-draft-02',
        questionIds: ['q-up-draft-exam'],
        updatedAt: FIXED_NOW,
      },
    ]

    const { repos } = createInMemoryRepos({
      exams: [publishedExam, draftExam],
      questions,
      cardStates,
      bookmarks,
    })

    // 1 & 2. Default (omitted mode) returns normal queue and excludes upcoming cards
    const normalDefault = await getRecallQueue(userId, repos, {
      nowIso: FIXED_NOW,
      timeZone: 'UTC',
    })
    assert.equal(normalDefault.mode, 'normal')
    assert.deepEqual(
      normalDefault.items.map((i) => ({ id: i.prompt.questionId, bucket: i.bucket })),
      [
        { id: 'q-due-past', bucket: 'due' },
        { id: 'q-due-exact-now', bucket: 'due' },
        { id: 'q-new', bucket: 'new' },
        { id: 'q-new-zero-reps', bucket: 'new' },
      ]
    )
    assert.equal(normalDefault.dueCount, 2)
    assert.equal(normalDefault.newCount, 2)
    assert.equal(normalDefault.totalAvailable, 4)
    assert.equal(normalDefault.bookmarkedCount, 7)
    assert.deepEqual(normalDefault.upcomingReviews, {
      laterToday: 1,
      tomorrow: 1,
      next3Days: 1,
      next7Days: 0,
      later: 0,
    })

    // 3–8 & 10. Early-review mode returns ONLY eligible upcoming cards ordered earliest-due first,
    // excluding New, Due (including due === now), unbookmarked, draft question, and draft exam
    const earlyFull = await getRecallQueue(userId, repos, {
      mode: 'early',
      nowIso: FIXED_NOW,
      timeZone: 'UTC',
    })
    assert.equal(earlyFull.mode, 'early')
    assert.deepEqual(
      earlyFull.items.map((i) => ({ id: i.prompt.questionId, bucket: i.bucket })),
      [
        { id: 'q-up-later-today', bucket: 'upcoming' },
        { id: 'q-up-tomorrow', bucket: 'upcoming' },
        { id: 'q-up-3d', bucket: 'upcoming' },
      ]
    )
    // Counts retain their exact existing meanings (upcoming cards are NEVER counted as Due)
    assert.equal(earlyFull.dueCount, 2)
    assert.equal(earlyFull.newCount, 2)
    assert.equal(earlyFull.totalAvailable, 3)
    assert.equal(earlyFull.bookmarkedCount, 7)
    assert.deepEqual(earlyFull.upcomingReviews, normalDefault.upcomingReviews)

    // 9. Queue limit respects batch size while reporting totalAvailable
    const earlyLimited = await getRecallQueue(userId, repos, {
      mode: 'early',
      limit: 2,
      nowIso: FIXED_NOW,
      timeZone: 'UTC',
    })
    assert.deepEqual(
      earlyLimited.items.map((i) => i.prompt.questionId),
      ['q-up-later-today', 'q-up-tomorrow']
    )
    assert.equal(earlyLimited.totalAvailable, 3)
  })

  it('21. returns an empty queue cleanly in early-review mode when no upcoming cards exist', async () => {
    const userId = 'usr-early-empty'
    const { repos } = createInMemoryRepos({
      exams: [publishedExam],
      questions: [makeQuestion('q-only-new'), makeQuestion('q-only-due')],
      cardStates: [
        makeCardState({ userId, questionId: 'q-only-due', due: '2026-06-09T12:00:00.000Z' }),
      ],
      bookmarks: [
        {
          bookmarkKey: `${userId}::exam-early-01`,
          userId,
          examId: 'exam-early-01',
          questionIds: ['q-only-new', 'q-only-due'],
          updatedAt: FIXED_NOW,
        },
      ],
    })

    const res = await getRecallQueue(userId, repos, { mode: 'early', nowIso: FIXED_NOW })
    assert.equal(res.mode, 'early')
    assert.deepEqual(res.items, [])
    assert.equal(res.totalAvailable, 0)
    assert.equal(res.dueCount, 1)
    assert.equal(res.newCount, 1)
    assert.equal(res.bookmarkedCount, 2)
  })
})

describe('Active Recall Early Review — FSRS-6 Submission Pipeline & Conflict Handling', () => {
  const publishedExam: ExamCollection = {
    ...SYNTHETIC_EXAM,
    examId: 'exam-early-01',
    status: 'published',
  }

  it('11–16. schedules early review with FSRS-6 from actual nowIso, persists ReviewEvent & CardState, reflects rating, and preserves idempotency/conflict checks', async () => {
    const userId = 'usr-early-fsrs'
    const originalDue = '2026-06-20T12:00:00.000Z' // 10 days in the future from FIXED_NOW
    const initialCardState = makeCardState({
      userId,
      questionId: 'q-early-good',
      due: originalDue,
      lastReview: '2026-06-05T12:00:00.000Z',
      revision: 3,
      stability: 12,
      difficulty: 4.5,
    })
    const initialAgainCard = makeCardState({
      userId,
      questionId: 'q-early-again',
      due: originalDue,
      lastReview: '2026-06-05T12:00:00.000Z',
      revision: 3,
      stability: 12,
      difficulty: 4.5,
    })

    const { repos, statesByKey, eventsById } = createInMemoryRepos({
      exams: [publishedExam],
      questions: [makeQuestion('q-early-good'), makeQuestion('q-early-again')],
      cardStates: [initialCardState, initialAgainCard],
      bookmarks: [
        {
          bookmarkKey: `${userId}::exam-early-01`,
          userId,
          examId: 'exam-early-01',
          questionIds: ['q-early-good', 'q-early-again'],
          updatedAt: FIXED_NOW,
        },
      ],
    })

    // Expected direct FSRS-6 output at actual early-review time FIXED_NOW
    const expectedGood = await scheduleCardReview({
      cardId: 'q-early-good',
      previous: initialCardState.card,
      rating: 'good',
      nowIso: FIXED_NOW,
    })
    const expectedAgain = await scheduleCardReview({
      cardId: 'q-early-again',
      previous: initialAgainCard.card,
      rating: 'again',
      nowIso: FIXED_NOW,
    })

    // Submit early 'good' review through the exact existing pipeline
    const goodRes = await submitRecallReview(
      {
        userId,
        questionId: 'q-early-good',
        rating: 'good',
        eventId: 'rev-early-good-1',
        expectedRevision: 3,
        nowIso: FIXED_NOW,
      },
      repos
    )
    assert.equal(goodRes.duplicate, false)
    assert.equal(goodRes.cardState.due, expectedGood.resulting.due)
    assert.notEqual(goodRes.cardState.due, originalDue, 'must recalculate due date from early review time')
    assert.equal(goodRes.cardState.lastReview, FIXED_NOW)
    assert.equal(goodRes.cardState.revision, 4)
    assert.equal(eventsById.get('rev-early-good-1')?.reviewedAt, FIXED_NOW)
    assert.equal(statesByKey.get(`${userId}::q-early-good`)?.due, expectedGood.resulting.due)

    // Submit early 'again' review — different rating yields a much earlier due date and increments lapses
    const againRes = await submitRecallReview(
      {
        userId,
        questionId: 'q-early-again',
        rating: 'again',
        eventId: 'rev-early-again-1',
        expectedRevision: 3,
        nowIso: FIXED_NOW,
      },
      repos
    )
    assert.equal(againRes.cardState.due, expectedAgain.resulting.due)
    assert.ok(Date.parse(againRes.cardState.due) < Date.parse(goodRes.cardState.due))
    assert.equal(againRes.cardState.card.lapses, initialAgainCard.card.lapses + 1)

    // 16a. Idempotent replay with same eventId returns duplicate without creating a second transition
    const replay = await submitRecallReview(
      {
        userId,
        questionId: 'q-early-good',
        rating: 'good',
        eventId: 'rev-early-good-1',
        expectedRevision: 3,
        nowIso: FIXED_NOW,
      },
      repos
    )
    assert.equal(replay.duplicate, true)
    assert.equal(replay.cardState.revision, 4)

    // 16b. EventId conflict with different rating throws EventIdConflictError
    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId,
            questionId: 'q-early-good',
            rating: 'easy',
            eventId: 'rev-early-good-1',
            expectedRevision: 4,
            nowIso: FIXED_NOW,
          },
          repos
        ),
      EventIdConflictError
    )

    // 16c. Stale expectedRevision throws ConcurrencyConflictError
    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId,
            questionId: 'q-early-good',
            rating: 'good',
            eventId: 'rev-early-stale-2',
            expectedRevision: 2,
            nowIso: FIXED_NOW,
          },
          repos
        ),
      ConcurrencyConflictError
    )
  })

  it('17. failed early-review persistence does not advance CardState', async () => {
    const userId = 'usr-early-fail'
    const originalDue = '2026-06-20T12:00:00.000Z'
    const { repos, statesByKey } = createInMemoryRepos({
      exams: [publishedExam],
      questions: [makeQuestion('q-fail-1')],
      cardStates: [makeCardState({ userId, questionId: 'q-fail-1', due: originalDue, revision: 2 })],
      bookmarks: [
        {
          bookmarkKey: `${userId}::exam-early-01`,
          userId,
          examId: 'exam-early-01',
          questionIds: ['q-fail-1'],
          updatedAt: FIXED_NOW,
        },
      ],
      failNextCardStateSave: true,
    })

    await assert.rejects(() =>
      submitRecallReview(
        {
          userId,
          questionId: 'q-fail-1',
          rating: 'good',
          eventId: 'rev-early-fail-1',
          expectedRevision: 2,
          nowIso: FIXED_NOW,
        },
        repos
      )
    )
    assert.equal(statesByKey.get(`${userId}::q-fail-1`)?.revision, 2)
    assert.equal(statesByKey.get(`${userId}::q-fail-1`)?.due, originalDue)
  })
})

describe('Active Recall Early Review — Session Deduplication, Removal & Route Validation', () => {
  const envBackup: Record<string, string | undefined> = {}
  const TEST_SECRET = 'early-review-route-test-secret-0123456789'

  beforeEach(() => {
    clearAllStudyRateLimits()
    clearStudyUserStatusCache()
    clearStudyContentCache()
    for (const key of [
      'STUDY_SESSION_SECRET',
      'STUDY_NOTION_TOKEN',
      'STUDY_NOTION_USERS_DB_ID',
      'STUDY_NOTION_EXAMS_DB_ID',
      'STUDY_NOTION_QUESTIONS_DB_ID',
      'STUDY_NOTION_CARD_STATES_DB_ID',
      'STUDY_NOTION_REVIEW_EVENTS_DB_ID',
      'STUDY_NOTION_BOOKMARKS_DB_ID',
    ]) {
      envBackup[key] = process.env[key]
    }
    process.env.STUDY_SESSION_SECRET = TEST_SECRET
    process.env.STUDY_NOTION_TOKEN = 'secret_test_token'
    process.env.STUDY_NOTION_USERS_DB_ID = '70000000-0000-4000-8000-000000000001'
    process.env.STUDY_NOTION_EXAMS_DB_ID = '70000000-0000-4000-8000-000000000002'
    process.env.STUDY_NOTION_QUESTIONS_DB_ID = '70000000-0000-4000-8000-000000000003'
    process.env.STUDY_NOTION_CARD_STATES_DB_ID = '70000000-0000-4000-8000-000000000004'
    process.env.STUDY_NOTION_REVIEW_EVENTS_DB_ID = '70000000-0000-4000-8000-000000000005'
    process.env.STUDY_NOTION_BOOKMARKS_DB_ID = '70000000-0000-4000-8000-000000000006'
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    clearAllStudyRateLimits()
    clearStudyUserStatusCache()
    clearStudyContentCache()
  })

  it('18–20. prevents completed early-review cards from reappearing on refresh/next batch and preserves due/new counts on upcoming removal', async () => {
    const userId = 'usr-dedup'
    const publishedExam: ExamCollection = { ...SYNTHETIC_EXAM, examId: 'exam-early-01', status: 'published' }
    const { repos } = createInMemoryRepos({
      exams: [publishedExam],
      questions: [makeQuestion('q-up-1'), makeQuestion('q-up-2'), makeQuestion('q-up-3'), makeQuestion('q-due-1')],
      cardStates: [
        makeCardState({ userId, questionId: 'q-due-1', due: '2026-06-09T12:00:00.000Z' }),
        makeCardState({ userId, questionId: 'q-up-1', due: '2026-06-11T12:00:00.000Z' }),
        makeCardState({ userId, questionId: 'q-up-2', due: '2026-06-12T12:00:00.000Z' }),
        makeCardState({ userId, questionId: 'q-up-3', due: '2026-06-13T12:00:00.000Z' }),
      ],
      bookmarks: [
        {
          bookmarkKey: `${userId}::exam-early-01`,
          userId,
          examId: 'exam-early-01',
          questionIds: ['q-due-1', 'q-up-1', 'q-up-2', 'q-up-3'],
          updatedAt: FIXED_NOW,
        },
      ],
    })

    // Simulate completing q-up-1 in the current early-review session, then refreshing the early queue
    const sessionCompleted = new Set<string>(['q-up-1'])
    const fetchLimit = computeRecallQueueFetchLimit(sessionCompleted.size, 2)
    assert.equal(fetchLimit, 3)

    const refreshed = await getRecallQueue(userId, repos, {
      mode: 'early',
      limit: fetchLimit,
      nowIso: FIXED_NOW,
    })
    const filtered = filterPendingReviewedRecallQueue(refreshed, sessionCompleted)

    // q-up-1 does NOT reappear; q-up-2 and q-up-3 remain; dueCount/newCount/bookmarkedCount stay accurate
    assert.deepEqual(
      filtered.items.map((i) => i.prompt.questionId),
      ['q-up-2', 'q-up-3']
    )
    assert.equal(filtered.dueCount, 1)
    assert.equal(filtered.newCount, 0)
    assert.equal(filtered.totalAvailable, 2)
    assert.equal(filtered.bookmarkedCount, 4)

    // Removing an upcoming card optimistically decrements bookmarked, NOT due or newCards
    const removed = applyOptimisticRecallRemoval({
      queue: filtered.items,
      currentIdx: 0,
      counts: { due: 1, newCards: 0, bookmarked: 4 },
    })
    assert.equal(removed.removedItem?.prompt.questionId, 'q-up-2')
    assert.deepEqual(removed.counts, { due: 1, newCards: 0, bookmarked: 3 })

    // Filtering pending removal of an upcoming card also preserves dueCount & newCount
    const removedFiltered = filterPendingRemovedRecallQueue(refreshed, [
      { examId: 'exam-early-01', questionId: 'q-up-2', bucket: 'upcoming' },
    ])
    assert.equal(removedFiltered.dueCount, 1)
    assert.equal(removedFiltered.newCount, 0)
    assert.equal(removedFiltered.totalAvailable, 2)
    assert.equal(removedFiltered.bookmarkedCount, 3)
  })

  it('rejects invalid mode query/body parameters on GET and POST /api/study/recall/queue with HTTP 400', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const token = signSessionToken(
      {
        sub: SYNTHETIC_USER.userId,
        usr: SYNTHETIC_USER.username,
        role: SYNTHETIC_USER.role,
        cv: SYNTHETIC_USER.credentialVersion,
        iat: nowSec,
        exp: nowSec + 3600,
      },
      TEST_SECRET
    )
    const cookieHeader = `${getStudySessionCookieName()}=${token}`

    // Mock Notion user status check to return active user with valid Study Users data source schema
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      const json = (obj: unknown) =>
        new Response(JSON.stringify(obj), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })

      if (url.includes('/databases/')) {
        return json({
          id: '70000000-0000-4000-8000-000000000001',
          object: 'database',
          data_sources: [{ id: '70000000-0000-4000-8000-000000000091' }],
        })
      }
      if (url.includes('data_sources') && !url.includes('/query')) {
        return json({
          id: '70000000-0000-4000-8000-000000000091',
          object: 'data_source',
          properties: {
            'User ID': { type: 'title' },
            Username: { type: 'rich_text' },
            'Access Key Hash': { type: 'rich_text' },
            'Hash Version': { type: 'select' },
            Role: { type: 'select' },
            Status: { type: 'select' },
            'Credential Version': { type: 'number' },
            'Created At': { type: 'date' },
            'Updated At': { type: 'date' },
          },
        })
      }
      return json({
        results: [
          {
            id: 'page-usr-1',
            properties: {
              'User ID': { type: 'title', title: [{ plain_text: SYNTHETIC_USER.userId }] },
              Username: { type: 'rich_text', rich_text: [{ plain_text: SYNTHETIC_USER.username }] },
              'Access Key Hash': { type: 'rich_text', rich_text: [{ plain_text: SYNTHETIC_USER.accessKeyHash }] },
              'Hash Version': { type: 'select', select: { name: 'scrypt-v1' } },
              Role: { type: 'select', select: { name: SYNTHETIC_USER.role } },
              Status: { type: 'select', select: { name: 'active' } },
              'Credential Version': { type: 'number', number: SYNTHETIC_USER.credentialVersion },
              'Created At': { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
              'Updated At': { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
            },
          },
        ],
        has_more: false,
        next_cursor: null,
      })
    }) as typeof fetch

    try {
      const badGet = await recallQueueGet(
        new Request('http://localhost:3000/api/study/recall/queue?mode=bogus', {
          method: 'GET',
          headers: { cookie: cookieHeader },
        })
      )
      assert.equal(badGet.status, 400)

      const badPost = await recallQueuePost(
        new Request('http://localhost:3000/api/study/recall/queue', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            origin: 'http://localhost:3000',
            cookie: cookieHeader,
          },
          body: JSON.stringify({ mode: 'bogus' }),
        })
      )
      assert.equal(badPost.status, 400)
    } finally {
      globalThis.fetch = origFetch
    }
  })

  it('22–27. verifies UI entry points, caught-up copy, mode badge, and preserved navigation actions', () => {
    const flashcardSrc = readFileSync(
      resolve(process.cwd(), 'components/study/recall/RecallFlashcard.tsx'),
      'utf8'
    )
    const statusSrc = readFileSync(
      resolve(process.cwd(), 'components/study/recall/RecallStatusViews.tsx'),
      'utf8'
    )
    const clientSrc = readFileSync(
      resolve(process.cwd(), 'components/study/RecallSessionClient.tsx'),
      'utf8'
    )

    // 22, 23, 24. Early-review action shown in RecallFlashcard when upcomingTotal > 0 (even with due/new cards)
    assert.ok(flashcardSrc.includes('!isEarlyMode && upcomingTotal > 0 && onStartEarlyReview'))
    assert.ok(flashcardSrc.includes('Review Upcoming Cards ({upcomingTotal})'))
    assert.ok(flashcardSrc.includes('Early Review · ${item.state}'))
    assert.ok(flashcardSrc.includes('Back to Scheduled Queue'))

    // 25, 26. Caught-up screen provides Review Upcoming Cards when totalUpcoming > 0 and preserves existing actions
    assert.ok(statusSrc.includes('!isEarlyMode && totalUpcoming > 0 && onStartEarlyReview'))
    assert.ok(statusSrc.includes('Review Upcoming Cards ({totalUpcoming})'))
    assert.ok(
      statusSrc.includes(
        'You have no new or due cards right now. You can wait for your scheduled reviews or choose to review upcoming cards early.'
      )
    )
    assert.ok(statusSrc.includes('Check for Due Cards'))
    assert.ok(statusSrc.includes('Go to Practice'))
    assert.ok(statusSrc.includes('Return to Dashboard'))
    assert.ok(statusSrc.includes('Early Review Complete'))
    assert.ok(statusSrc.includes('Return to Scheduled Queue'))

    // 27. RecallSessionClient wires queueMode & callbacks to both RecallEmptyCaughtUp and RecallFlashcard
    assert.ok(clientSrc.includes('onStartEarlyReview={session.startEarlyReview}'))
    assert.ok(clientSrc.includes('onReturnToNormalQueue={session.returnToNormalQueue}'))
  })
})
