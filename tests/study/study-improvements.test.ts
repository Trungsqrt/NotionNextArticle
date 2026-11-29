import { describe, it, beforeEach, afterEach } from 'node:test'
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
import { ConcurrencyConflictError, type StudyRepositories } from '../../lib/study/repositories'
import { buildBookmarkKey, buildCardStateKey } from '../../lib/study/schemas'
import {
  classifyUpcomingReviewBucket,
  createUpcomingReviewBucketClassifier,
  normalizeIanaTimeZone,
} from '../../lib/study/timezone'
import { getRecallQueue } from '../../lib/study/services/recall-service'
import {
  clearPracticeAttempt,
  clearPracticeSummary,
  computeDashboardOverview,
  readMockExamSummary,
  readPendingBookmarkOps,
  readPracticeAttempt,
  readPracticeSummary,
  readUserBookmarks,
  reconcilePracticeAttemptWithQuestions,
  recordMockExamResult,
  saveMockExamResult,
  writePendingBookmarkOps,
  writePracticeAttempt,
  writePracticeSummary,
  writeUserBookmarks,
  type StorageLike,
} from '../../lib/study/local-progress'
import { createMockExamController } from '../../lib/study/exam-session'
import type { GradedExamResult, StartedExamSession } from '../../lib/study/services/exam-service'
import { signSessionToken } from '../../lib/study/auth/crypto'
import {
  clearStudyUserStatusCache,
  getStudySessionCookieName,
} from '../../lib/study/auth/session'
import { clearAllStudyRateLimits } from '../../lib/study/auth/security'
import { clearStudyContentCache } from '../../lib/study/cache/content-cache'
import { GET as queueRouteGet, POST as queueRoutePost } from '../../app/api/study/recall/queue/route'
import { mapStudyQuestionToNotionProperties } from '../../lib/study/repositories/mappers'
import { SYNTHETIC_EXAM, SYNTHETIC_USER } from './fixtures/synthetic-study-data'

const TEST_SECRET = 'task-c-study-improvements-test-secret-0123456789'

function createMemoryStorage(initial?: Record<string, string>): StorageLike & {
  dump: () => Record<string, string>
  setWriteFailure: (err: Error | null) => void
} {
  const map = new Map<string, string>(Object.entries(initial || {}))
  let writeFailure: Error | null = null
  return {
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key: string, value: string) {
      if (writeFailure) throw writeFailure
      map.set(key, String(value))
    },
    removeItem(key: string) {
      map.delete(key)
    },
    get length() {
      return map.size
    },
    key(index: number) {
      return [...map.keys()][index] ?? null
    },
    dump() {
      return Object.fromEntries(map.entries())
    },
    setWriteFailure(err: Error | null) {
      writeFailure = err
    },
  }
}

function makeCardState(questionId: string, dueIso: string): FsrsCardState {
  return {
    stateKey: buildCardStateKey(SYNTHETIC_USER.userId, questionId),
    userId: SYNTHETIC_USER.userId,
    questionId,
    card: {
      due: dueIso,
      stability: 3.5,
      difficulty: 5.0,
      elapsedDays: 1,
      scheduledDays: 2,
      learningSteps: 0,
      reps: 2,
      lapses: 0,
      state: 'Review',
      lastReview: '2026-06-01T00:00:00.000Z',
    },
    due: dueIso,
    lastReview: '2026-06-01T00:00:00.000Z',
    revision: 2,
    schedulerVersion: 'ts-fsrs-6.0.0',
    parametersVersion: 'fsrs6-default-r0.9',
    updatedAt: '2026-06-01T00:00:00.000Z',
  }
}

function createTimezoneRecallRepos(dueByQuestionId: Record<string, string>): {
  repos: StudyRepositories
  questions: StudyQuestion[]
  cardStates: Map<string, FsrsCardState>
} {
  const exam: ExamCollection = {
    ...SYNTHETIC_EXAM,
    examId: 'exam-tz-1',
    title: 'Timezone Recall Exam',
    questionCount: Object.keys(dueByQuestionId).length,
    status: 'published',
  }
  const questions: StudyQuestion[] = Object.keys(dueByQuestionId).map((qId) => ({
    questionId: qId,
    examId: exam.examId,
    questionText: `Question ${qId}`,
    questionType: 'single_choice',
    options: [
      { id: 'A', text: 'Alpha' },
      { id: 'B', text: 'Beta' },
    ],
    correctOptionIds: ['A'],
    explanation: 'Alpha is correct.',
    imageRefs: [],
    topic: 'Timezone',
    status: 'published',
    contentVersion: 1,
  }))
  const cardStates = new Map<string, FsrsCardState>()
  for (const [qId, dueIso] of Object.entries(dueByQuestionId)) {
    const st = makeCardState(qId, dueIso)
    cardStates.set(st.stateKey, st)
  }
  const bookmark: StudyBookmarkRecord = {
    bookmarkKey: buildBookmarkKey(SYNTHETIC_USER.userId, exam.examId),
    userId: SYNTHETIC_USER.userId,
    examId: exam.examId,
    questionIds: Object.keys(dueByQuestionId),
    updatedAt: '2026-06-01T00:00:00.000Z',
  }
  const users = new Map<string, StudyUser>([[SYNTHETIC_USER.userId, { ...SYNTHETIC_USER }]])
  const reviewEvents = new Map<string, ReviewEvent>()

  const repos: StudyRepositories = {
    users: {
      async findByUsername(username) {
        for (const u of users.values()) if (u.username === username.trim().toLowerCase()) return { ...u }
        return null
      },
      async findByUserId(userId) {
        const u = users.get(userId)
        return u ? { ...u } : null
      },
      async upsert(u) {
        users.set(u.userId, { ...u })
        return { ...u }
      },
    },
    exams: {
      async findByExamId(examId) {
        return examId === exam.examId ? { ...exam } : null
      },
      async list(opts) {
        return !opts?.status || exam.status === opts.status ? [{ ...exam }] : []
      },
      async upsert(e) {
        return e
      },
    },
    questions: {
      async findByQuestionId(qId) {
        return questions.find((q) => q.questionId === qId) ?? null
      },
      async listByExamId(examId, opts) {
        if (examId !== exam.examId) return []
        return questions.filter((q) => !opts?.status || q.status === opts.status)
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
      async findByUserAndQuestion(userId, qId) {
        const st = cardStates.get(buildCardStateKey(userId, qId))
        return st ? { ...st, card: { ...st.card } } : null
      },
      async listByUser(userId) {
        return [...cardStates.values()]
          .filter((s) => s.userId === userId)
          .map((s) => ({ ...s, card: { ...s.card } }))
      },
      async listDueByUser(userId, asOfIso) {
        const asOf = Date.parse(asOfIso)
        return [...cardStates.values()].filter(
          (s) => s.userId === userId && Date.parse(s.due) <= asOf
        )
      },
      async save(state, options = {}) {
        const existing = cardStates.get(state.stateKey)
        if (
          existing &&
          typeof options.expectedRevision === 'number' &&
          existing.revision !== options.expectedRevision
        ) {
          throw new ConcurrencyConflictError(
            state.stateKey,
            options.expectedRevision,
            existing.revision
          )
        }
        cardStates.set(state.stateKey, { ...state, card: { ...state.card } })
        return { ...state }
      },
    },
    reviewEvents: {
      async findByEventId(eventId) {
        return reviewEvents.get(eventId) ?? null
      },
      async findLatestByUserAndQuestion() {
        return null
      },
      async listByUser() {
        return []
      },
      async appendIfNotExists(e) {
        reviewEvents.set(e.eventId, e)
        return { event: e, created: true }
      },
    },
    bookmarks: {
      async findByUserAndExam(userId, examId) {
        if (userId === bookmark.userId && examId === bookmark.examId) {
          return { ...bookmark, questionIds: [...bookmark.questionIds] }
        }
        return null
      },
      async listByUser(userId) {
        return userId === bookmark.userId
          ? [{ ...bookmark, questionIds: [...bookmark.questionIds] }]
          : []
      },
      async save(rec) {
        return rec
      },
    },
  }

  return { repos, questions, cardStates }
}

function buildPracticePrompts(overrides?: Partial<StudyQuestionPrompt>[]): StudyQuestionPrompt[] {
  const base: StudyQuestionPrompt[] = [
    {
      questionId: 'q-p-1',
      examId: 'exam-p-1',
      questionText: 'Question 1',
      questionType: 'single_choice',
      options: [
        { id: 'A', text: 'Opt A' },
        { id: 'B', text: 'Opt B' },
        { id: 'C', text: 'Opt C' },
      ],
      imageRefs: [],
      topic: 'Topic 1',
      contentVersion: 1,
    },
    {
      questionId: 'q-p-2',
      examId: 'exam-p-1',
      questionText: 'Question 2',
      questionType: 'multi_select',
      options: [
        { id: 'A', text: 'Opt A' },
        { id: 'B', text: 'Opt B' },
        { id: 'C', text: 'Opt C' },
      ],
      imageRefs: [],
      topic: 'Topic 2',
      contentVersion: 1,
    },
    {
      questionId: 'q-p-3',
      examId: 'exam-p-1',
      questionText: 'Question 3',
      questionType: 'single_choice',
      options: [
        { id: 'A', text: 'Opt A' },
        { id: 'B', text: 'Opt B' },
      ],
      imageRefs: [],
      topic: 'Topic 3',
      contentVersion: 2,
    },
  ]
  if (!overrides) return base
  return base.map((q, idx) => ({ ...q, ...(overrides[idx] || {}) }))
}

describe('Task C1 — Upcoming Reviews Timezone & DST Bucketing', () => {
  it('validates IANA timezones and falls back safely to UTC when missing or invalid', () => {
    assert.equal(normalizeIanaTimeZone('UTC'), 'UTC')
    assert.equal(normalizeIanaTimeZone('Asia/Ho_Chi_Minh'), 'Asia/Ho_Chi_Minh')
    assert.equal(normalizeIanaTimeZone('America/Los_Angeles'), 'America/Los_Angeles')
    assert.equal(normalizeIanaTimeZone('  Europe/London  '), 'Europe/London')

    assert.equal(normalizeIanaTimeZone(undefined), 'UTC')
    assert.equal(normalizeIanaTimeZone(null), 'UTC')
    assert.equal(normalizeIanaTimeZone(''), 'UTC')
    assert.equal(normalizeIanaTimeZone('Invalid/Timezone'), 'UTC')
    assert.equal(normalizeIanaTimeZone('Mars/Olympus_Mons'), 'UTC')
    assert.equal(normalizeIanaTimeZone('UTC+99'), 'UTC')
    assert.equal(normalizeIanaTimeZone('America/New_York; rm -rf /'), 'UTC')
    assert.equal(normalizeIanaTimeZone('A'.repeat(120)), 'UTC')
  })

  it('buckets UTC, Asia/Ho_Chi_Minh, and America/Los_Angeles accurately across midnight boundaries without overlap', () => {
    // 2026-06-01T16:30:00.000Z:
    // - UTC:               2026-06-01 16:30
    // - Asia/Ho_Chi_Minh:  2026-06-01 23:30 (+07:00) -> only 30m left today!
    // - America/Los_Angeles: 2026-06-01 09:30 (-07:00) -> 14.5h left today!
    const nowMs = Date.parse('2026-06-01T16:30:00.000Z')

    // 2026-06-01T16:59:59.999Z = 23:59:59.999 +07:00 (still today in HCM)
    assert.equal(
      classifyUpcomingReviewBucket(nowMs, Date.parse('2026-06-01T16:59:59.999Z'), 'Asia/Ho_Chi_Minh'),
      'laterToday'
    )
    // 2026-06-01T17:00:00.000Z = 00:00:00.000 June 2 in HCM (TOMORROW in HCM, but LATER TODAY in UTC and LA!)
    const hcmMidnight = Date.parse('2026-06-01T17:00:00.000Z')
    assert.equal(classifyUpcomingReviewBucket(nowMs, hcmMidnight, 'Asia/Ho_Chi_Minh'), 'tomorrow')
    assert.equal(classifyUpcomingReviewBucket(nowMs, hcmMidnight, 'UTC'), 'laterToday')
    assert.equal(classifyUpcomingReviewBucket(nowMs, hcmMidnight, 'America/Los_Angeles'), 'laterToday')

    // 2026-06-02T06:59:59.999Z = 2026-06-01 23:59:59.999 PDT (still LATER TODAY in LA, TOMORROW in UTC & HCM)
    const laBeforeMidnight = Date.parse('2026-06-02T06:59:59.999Z')
    assert.equal(
      classifyUpcomingReviewBucket(nowMs, laBeforeMidnight, 'America/Los_Angeles'),
      'laterToday'
    )
    assert.equal(classifyUpcomingReviewBucket(nowMs, laBeforeMidnight, 'UTC'), 'tomorrow')
    assert.equal(classifyUpcomingReviewBucket(nowMs, laBeforeMidnight, 'Asia/Ho_Chi_Minh'), 'tomorrow')

    // 2026-06-02T07:00:00.000Z = 2026-06-02 00:00:00.000 PDT (TOMORROW in LA)
    assert.equal(
      classifyUpcomingReviewBucket(nowMs, Date.parse('2026-06-02T07:00:00.000Z'), 'America/Los_Angeles'),
      'tomorrow'
    )

    // Year rollover boundary in Asia/Ho_Chi_Minh: Dec 31 23:30 +07:00 -> Jan 1 00:00 +07:00 is tomorrow
    const nyeNow = Date.parse('2026-12-31T16:30:00.000Z')
    assert.equal(
      classifyUpcomingReviewBucket(nyeNow, Date.parse('2026-12-31T17:00:00.000Z'), 'Asia/Ho_Chi_Minh'),
      'tomorrow'
    )
    assert.equal(
      classifyUpcomingReviewBucket(nyeNow, Date.parse('2026-12-31T17:00:00.000Z'), 'UTC'),
      'laterToday'
    )
  })

  it('handles America/Los_Angeles DST spring-forward (23h day) and fall-back (25h day) accurately', () => {
    // 1. DST Spring Forward: 2026-03-08 in America/Los_Angeles is 23 hours long
    // 2026-03-08T08:30:00Z = 2026-03-08 00:30 PST
    const springNow = Date.parse('2026-03-08T08:30:00.000Z')
    const springClassifier = createUpcomingReviewBucketClassifier(springNow, 'America/Los_Angeles')

    // 2026-03-09T06:59:59.999Z = 2026-03-08 23:59:59.999 PDT -> still laterToday
    assert.equal(springClassifier.classify(Date.parse('2026-03-09T06:59:59.999Z')), 'laterToday')
    // 2026-03-09T07:00:00.000Z = 2026-03-09 00:00:00.000 PDT (only 22.5h later!) -> tomorrow
    assert.equal(springClassifier.classify(Date.parse('2026-03-09T07:00:00.000Z')), 'tomorrow')
    // 2026-03-10T06:59:59.999Z = 2026-03-09 23:59:59.999 PDT -> still tomorrow (NOT spilled into next3Days)
    assert.equal(springClassifier.classify(Date.parse('2026-03-10T06:59:59.999Z')), 'tomorrow')
    // 2026-03-10T07:00:00.000Z = 2026-03-10 00:00:00.000 PDT -> next3Days (dayDiff = 2)
    assert.equal(springClassifier.classify(Date.parse('2026-03-10T07:00:00.000Z')), 'next3Days')

    // 2. DST Fall Back: 2026-11-01 in America/Los_Angeles is 25 hours long
    // 2026-11-01T07:30:00Z = 2026-11-01 00:30 PDT
    const fallNow = Date.parse('2026-11-01T07:30:00.000Z')
    const fallClassifier = createUpcomingReviewBucketClassifier(fallNow, 'America/Los_Angeles')

    // 2026-11-02T07:30:00.000Z = 2026-11-01 23:30:00 PST (24h after fallNow, STILL Nov 1!) -> laterToday
    assert.equal(fallClassifier.classify(Date.parse('2026-11-02T07:30:00.000Z')), 'laterToday')
    // 2026-11-02T07:59:59.999Z = 2026-11-01 23:59:59.999 PST -> laterToday
    assert.equal(fallClassifier.classify(Date.parse('2026-11-02T07:59:59.999Z')), 'laterToday')
    // 2026-11-02T08:00:00.000Z = 2026-11-02 00:00:00.000 PST -> tomorrow
    assert.equal(fallClassifier.classify(Date.parse('2026-11-02T08:00:00.000Z')), 'tomorrow')
  })

  it('buckets all 5 mutually exclusive categories in getRecallQueue while keeping persisted FSRS UTC timestamps untouched', async () => {
    // 2026-06-01T16:30:00.000Z = 2026-06-01 23:30 +07:00 in Asia/Ho_Chi_Minh
    const nowIso = '2026-06-01T16:30:00.000Z'
    const dueMap = {
      'q-due': '2026-06-01T16:00:00.000Z', // due now
      'q-later-today': '2026-06-01T16:45:00.000Z', // 23:45 June 1 +07 (dayDiff 0)
      'q-tomorrow': '2026-06-01T17:15:00.000Z', // 00:15 June 2 +07 (dayDiff 1; would be laterToday in UTC!)
      'q-day2': '2026-06-02T17:00:00.000Z', // 00:00 June 3 +07 (dayDiff 2 -> next3Days)
      'q-day3': '2026-06-04T16:59:59.000Z', // 23:59 June 4 +07 (dayDiff 3 -> next3Days)
      'q-day4': '2026-06-04T17:00:00.000Z', // 00:00 June 5 +07 (dayDiff 4 -> next7Days)
      'q-day7': '2026-06-08T16:59:59.000Z', // 23:59 June 8 +07 (dayDiff 7 -> next7Days)
      'q-later': '2026-06-08T17:00:00.000Z', // 00:00 June 9 +07 (dayDiff 8 -> later)
    }

    const { repos, cardStates } = createTimezoneRecallRepos(dueMap)
    const beforeSnapshot = JSON.stringify([...cardStates.values()])

    const hcmQueue = await getRecallQueue(SYNTHETIC_USER.userId, repos, {
      nowIso,
      timeZone: 'Asia/Ho_Chi_Minh',
    })
    assert.equal(hcmQueue.dueCount, 1)
    assert.deepEqual(hcmQueue.upcomingReviews, {
      laterToday: 1,
      tomorrow: 1,
      next3Days: 2,
      next7Days: 2,
      later: 1,
    })
    // Sum of due + all upcoming buckets equals exact total bookmarked reviewed cards (no overlap/drop)
    const hcmSum =
      hcmQueue.dueCount +
      hcmQueue.upcomingReviews.laterToday +
      hcmQueue.upcomingReviews.tomorrow +
      hcmQueue.upcomingReviews.next3Days +
      hcmQueue.upcomingReviews.next7Days +
      hcmQueue.upcomingReviews.later
    assert.equal(hcmSum, Object.keys(dueMap).length)

    // Invalid timezone falls back safely to UTC (q-tomorrow 17:15Z is still June 1 UTC -> laterToday)
    const invalidTzQueue = await getRecallQueue(SYNTHETIC_USER.userId, repos, {
      nowIso,
      timeZone: 'Not/A_Real_Zone',
    })
    const utcQueue = await getRecallQueue(SYNTHETIC_USER.userId, repos, {
      nowIso,
      timeZone: 'UTC',
    })
    assert.deepEqual(invalidTzQueue.upcomingReviews, utcQueue.upcomingReviews)
    assert.equal(utcQueue.upcomingReviews.laterToday, 2) // 16:45Z and 17:15Z are both June 1 UTC

    // Persisted FSRS UTC timestamps & card states remain 100% unchanged
    assert.equal(JSON.stringify([...cardStates.values()]), beforeSnapshot)
    assert.equal(hcmQueue.items[0].due, '2026-06-01T16:00:00.000Z')
  })
})

describe('Task C1 — /api/study/recall/queue Route Timezone Handling', () => {
  const savedEnv = {
    STUDY_SESSION_SECRET: process.env.STUDY_SESSION_SECRET,
    STUDY_NOTION_TOKEN: process.env.STUDY_NOTION_TOKEN,
    STUDY_NOTION_USERS_DB_ID: process.env.STUDY_NOTION_USERS_DB_ID,
    STUDY_NOTION_EXAMS_DB_ID: process.env.STUDY_NOTION_EXAMS_DB_ID,
    STUDY_NOTION_QUESTIONS_DB_ID: process.env.STUDY_NOTION_QUESTIONS_DB_ID,
    STUDY_NOTION_CARD_STATES_DB_ID: process.env.STUDY_NOTION_CARD_STATES_DB_ID,
    STUDY_NOTION_REVIEW_EVENTS_DB_ID: process.env.STUDY_NOTION_REVIEW_EVENTS_DB_ID,
    STUDY_NOTION_BOOKMARKS_DB_ID: process.env.STUDY_NOTION_BOOKMARKS_DB_ID,
  }

  beforeEach(() => {
    clearStudyContentCache()
    clearStudyUserStatusCache()
    clearAllStudyRateLimits()
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    clearStudyContentCache()
    clearStudyUserStatusCache()
    clearAllStudyRateLimits()
  })

  it('accepts valid and invalid timeZone parameters safely on GET and POST /api/study/recall/queue', async () => {
    process.env.STUDY_SESSION_SECRET = TEST_SECRET
    process.env.STUDY_NOTION_TOKEN = 'secret_test_only'
    process.env.STUDY_NOTION_USERS_DB_ID = '30000000-0000-4000-8000-000000000001'
    process.env.STUDY_NOTION_EXAMS_DB_ID = '30000000-0000-4000-8000-000000000002'
    process.env.STUDY_NOTION_QUESTIONS_DB_ID = '30000000-0000-4000-8000-000000000003'
    process.env.STUDY_NOTION_CARD_STATES_DB_ID = '30000000-0000-4000-8000-000000000004'
    process.env.STUDY_NOTION_REVIEW_EVENTS_DB_ID = '30000000-0000-4000-8000-000000000005'
    process.env.STUDY_NOTION_BOOKMARKS_DB_ID = '30000000-0000-4000-8000-000000000006'

    const nowSec = Math.floor(Date.now() / 1000)
    const token = signSessionToken(
      {
        sub: SYNTHETIC_USER.userId,
        usr: SYNTHETIC_USER.username,
        role: 'student',
        cv: 1,
        iat: nowSec,
        exp: nowSec + 3600,
      },
      TEST_SECRET
    )

    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      const json = (obj: unknown) =>
        new Response(JSON.stringify(obj), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })

      if (url.includes('/databases/30000000-0000-4000-8000-000000000001') || url.includes('/databases/30000000000040008000000000000001')) {
        return json({ id: '30000000-0000-4000-8000-000000000001', data_sources: [{ id: '30000000-0000-4000-8000-000000000091' }] })
      }
      if (url.includes('/databases/30000000-0000-4000-8000-000000000006') || url.includes('/databases/30000000000040008000000000000006')) {
        return json({ id: '30000000-0000-4000-8000-000000000006', data_sources: [{ id: '30000000-0000-4000-8000-000000000096' }] })
      }
      if (url.includes('30000000-0000-4000-8000-000000000091') || url.includes('30000000000040008000000000000091')) {
        if (!url.includes('/query')) {
          return json({
            id: '30000000-0000-4000-8000-000000000091',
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
              id: 'page-u1',
              properties: {
                'User ID': { type: 'title', title: [{ plain_text: SYNTHETIC_USER.userId }] },
                Username: { type: 'rich_text', rich_text: [{ plain_text: SYNTHETIC_USER.username }] },
                'Access Key Hash': { type: 'rich_text', rich_text: [{ plain_text: `scrypt$${'a'.repeat(32)}$${'b'.repeat(64)}` }] },
                'Hash Version': { type: 'select', select: { name: 'scrypt-v1' } },
                Role: { type: 'select', select: { name: 'student' } },
                Status: { type: 'select', select: { name: 'active' } },
                'Credential Version': { type: 'number', number: 1 },
                'Created At': { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
                'Updated At': { type: 'date', date: { start: '2026-05-01T00:00:00.000Z' } },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }
      if (url.includes('30000000-0000-4000-8000-000000000096') || url.includes('30000000000040008000000000000096')) {
        if (!url.includes('/query')) {
          return json({
            id: '30000000-0000-4000-8000-000000000096',
            object: 'data_source',
            properties: {
              'Bookmark Key': { type: 'title' },
              'User ID': { type: 'rich_text' },
              'Exam ID': { type: 'rich_text' },
              'Bookmarked Questions JSON': { type: 'rich_text' },
              'Updated At': { type: 'date' },
            },
          })
        }
        return json({ results: [], has_more: false, next_cursor: null })
      }
      throw new Error(`Unexpected fetch URL: ${url}`)
    }) as typeof fetch

    try {
      const cookieName = getStudySessionCookieName()
      const headers = {
        Origin: 'http://localhost:3000',
        Host: 'localhost:3000',
        Cookie: `${cookieName}=${token}`,
        'Content-Type': 'application/json',
      }

      const getValid = await queueRouteGet(
        new Request(
          `http://localhost:3000/api/study/recall/queue?limit=20&expectedUserId=${SYNTHETIC_USER.userId}&timeZone=Asia/Ho_Chi_Minh`,
          { method: 'GET', headers }
        )
      )
      assert.equal(getValid.status, 200)

      // Invalid timezone falls back gracefully to UTC instead of failing with 400/500
      const getInvalidTz = await queueRouteGet(
        new Request(
          `http://localhost:3000/api/study/recall/queue?limit=20&expectedUserId=${SYNTHETIC_USER.userId}&timeZone=Invalid/Zone`,
          { method: 'GET', headers }
        )
      )
      assert.equal(getInvalidTz.status, 200)

      const postValid = await queueRoutePost(
        new Request('http://localhost:3000/api/study/recall/queue', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            limit: 20,
            expectedUserId: SYNTHETIC_USER.userId,
            timeZone: 'America/Los_Angeles',
          }),
        })
      )
      assert.equal(postValid.status, 200)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe('Task C2 — Practice Question Content Version Validation & Restoration', () => {
  it('persists questionVersions and restores unchanged questions cleanly', () => {
    const storage = createMemoryStorage()
    const prompts = buildPracticePrompts()

    const saved = writePracticeAttempt(
      'user-a',
      'exam-p-1',
      {
        currentIndex: 1,
        filter: 'all',
        checkedResults: { 'q-p-1': true, 'q-p-2': false },
        selections: { 'q-p-1': ['B'], 'q-p-2': ['A', 'C'] },
        questionVersions: { 'q-p-1': 1, 'q-p-2': 1, 'q-p-unused': 5 },
        completed: false,
      },
      storage,
      '2026-06-01T10:00:00.000Z'
    )
    assert.equal(saved, true)

    const raw = readPracticeAttempt('user-a', 'exam-p-1', storage)
    assert.ok(raw)
    // Only questions with saved selections/results have version metadata persisted
    assert.deepEqual(raw.questionVersions, { 'q-p-1': 1, 'q-p-2': 1 })

    const reconciled = reconcilePracticeAttemptWithQuestions({
      savedAttempt: raw,
      questions: prompts,
      bookmarks: {},
    })
    assert.equal(reconciled.hadInvalidations, false)
    assert.deepEqual(reconciled.selections, { 'q-p-1': ['B'], 'q-p-2': ['A', 'C'] })
    assert.deepEqual(reconciled.checkedResults, { 'q-p-1': true, 'q-p-2': false })
    assert.deepEqual(reconciled.questionVersions, { 'q-p-1': 1, 'q-p-2': 1 })
    assert.equal(reconciled.currentIndex, 1)
    assert.equal(reconciled.completed, false)
  })

  it('invalidates ONLY questions with changed contentVersion, removes deleted questions, and validates option IDs', () => {
    const storage = createMemoryStorage()
    writePracticeAttempt(
      'user-a',
      'exam-p-1',
      {
        currentIndex: 2,
        filter: 'all',
        checkedResults: {
          'q-p-1': true,
          'q-p-2': true,
          'q-p-3': false,
          'q-deleted': true,
        },
        selections: {
          'q-p-1': ['B'],
          'q-p-2': ['A', 'C'],
          'q-p-3': ['B'],
          'q-deleted': ['A'],
        },
        questionVersions: {
          'q-p-1': 1,
          'q-p-2': 1,
          'q-p-3': 2,
          'q-deleted': 1,
        },
        completed: false,
      },
      storage,
      '2026-06-01T10:00:00.000Z'
    )

    // Now q-p-2 bumps contentVersion 1 -> 2, q-p-3 removes option 'B', and q-deleted is removed.
    // q-p-1 is completely unchanged and MUST be preserved!
    const updatedPrompts = buildPracticePrompts([
      {}, // q-p-1 unchanged
      { contentVersion: 2 }, // q-p-2 changed version
      {
        options: [
          { id: 'A', text: 'Opt A' },
          { id: 'D', text: 'New Opt D' },
        ],
      }, // q-p-3 option 'B' removed even without version bump
    ])

    const reconciled = reconcilePracticeAttemptWithQuestions({
      savedAttempt: readPracticeAttempt('user-a', 'exam-p-1', storage),
      questions: updatedPrompts,
      bookmarks: {},
    })

    assert.equal(reconciled.hadInvalidations, true)
    assert.deepEqual(reconciled.removedQuestionIds, ['q-deleted'])
    assert.deepEqual(reconciled.invalidatedQuestionIds.sort(), ['q-p-2', 'q-p-3'])

    // Unchanged q-p-1 preserved intact
    assert.deepEqual(reconciled.selections, { 'q-p-1': ['B'] })
    assert.deepEqual(reconciled.checkedResults, { 'q-p-1': true })
    assert.deepEqual(reconciled.questionVersions, { 'q-p-1': 1 })
    assert.equal(reconciled.completed, false)
  })

  it('prevents a previously completed attempt with changed questions from staying marked completed', () => {
    const storage = createMemoryStorage()
    writePracticeAttempt(
      'user-a',
      'exam-p-1',
      {
        currentIndex: 2,
        filter: 'all',
        checkedResults: { 'q-p-1': true, 'q-p-2': true, 'q-p-3': true },
        selections: { 'q-p-1': ['B'], 'q-p-2': ['A', 'C'], 'q-p-3': ['A'] },
        questionVersions: { 'q-p-1': 1, 'q-p-2': 1, 'q-p-3': 2 },
        completed: true,
      },
      storage,
      '2026-06-01T10:00:00.000Z'
    )
    writePracticeSummary(
      'user-a',
      'exam-p-1',
      {
        totalQuestions: 3,
        completedCount: 3,
        correctCount: 3,
        incorrectCount: 0,
        accuracyPercent: 100,
      },
      storage,
      '2026-06-01T10:00:00.000Z'
    )

    // Question 3 contentVersion bumps 2 -> 3
    const updatedPrompts = buildPracticePrompts([{}, {}, { contentVersion: 3 }])
    const savedAttempt = readPracticeAttempt('user-a', 'exam-p-1', storage)
    const reconciled = reconcilePracticeAttemptWithQuestions({
      savedAttempt,
      questions: updatedPrompts,
      bookmarks: {},
    })

    assert.equal(reconciled.completed, false)
    assert.equal(reconciled.hadInvalidations, true)
    assert.deepEqual(reconciled.checkedResults, { 'q-p-1': true, 'q-p-2': true })
    assert.deepEqual(reconciled.invalidatedQuestionIds, ['q-p-3'])

    // Mirroring usePracticeSession restoration cleanup when completed attempt is invalidated
    if (savedAttempt?.completed && !reconciled.completed && reconciled.hadInvalidations) {
      clearPracticeSummary('user-a', 'exam-p-1', storage)
    }
    writePracticeAttempt(
      'user-a',
      'exam-p-1',
      {
        currentIndex: reconciled.currentIndex,
        filter: reconciled.filter,
        checkedResults: reconciled.checkedResults,
        selections: reconciled.selections,
        questionVersions: reconciled.questionVersions,
        completed: reconciled.completed,
      },
      storage,
      '2026-06-01T10:05:00.000Z'
    )

    const overview = computeDashboardOverview(
      'user-a',
      [{ examId: 'exam-p-1', title: 'Exam 1', certificationCategory: 'CSA', questionCount: 3 }],
      storage
    )
    assert.equal(overview.completedPracticeCount, 0)
    assert.equal(overview.exams[0].practice.status, 'in_progress')
    assert.equal(overview.exams[0].practice.checkedCount, 2)
  })

  it('handles legacy v1 LocalStorage records without questionVersions safely and preserves bookmarks & other exams on Restart/Switch', () => {
    const storage = createMemoryStorage()

    // Seed a legacy v1 record (no questionVersions field) directly in storage
    storage.setItem(
      'study-v1:u:user-a:practice-attempt:exam-p-1',
      JSON.stringify({
        version: 1,
        examId: 'exam-p-1',
        currentIndex: 1,
        filter: 'all',
        checkedResults: { 'q-p-1': true, 'q-p-3': true, 'q-legacy-removed': false },
        selections: { 'q-p-1': ['B'], 'q-p-3': ['A'], 'q-legacy-removed': ['A'] },
        completed: false,
        updatedAt: '2026-05-01T10:00:00.000Z',
      })
    )
    // Seed unrelated exam-p-2 progress, bookmarks, pending bookmark ops, and Mock Exam summary
    writePracticeAttempt(
      'user-a',
      'exam-p-2',
      {
        currentIndex: 0,
        filter: 'all',
        checkedResults: { 'q-other-1': true },
        selections: { 'q-other-1': ['A'] },
        questionVersions: { 'q-other-1': 1 },
        completed: false,
      },
      storage
    )
    writeUserBookmarks('user-a', 'exam-p-1', { 'q-p-1': true }, storage)
    writePendingBookmarkOps(
      'user-a',
      'exam-p-1',
      { 'q-p-2': { action: 'add', updatedAt: '2026-06-01T09:00:00.000Z' } },
      storage
    )
    recordMockExamResult(
      'user-a',
      'exam-p-1',
      {
        scorePercent: 90,
        passed: true,
        correctCount: 9,
        incorrectCount: 1,
        skippedCount: 0,
        totalQuestions: 10,
        passThresholdPercent: 70,
      },
      storage,
      '2026-06-01T09:00:00.000Z'
    )

    const legacy = readPracticeAttempt('user-a', 'exam-p-1', storage)
    assert.ok(legacy)
    assert.equal(legacy.questionVersions, undefined)

    // Legacy valid questions (including q-p-3 with contentVersion: 2) are preserved without wiping the attempt
    const reconciled = reconcilePracticeAttemptWithQuestions({
      savedAttempt: legacy,
      questions: buildPracticePrompts(),
      bookmarks: { 'q-p-1': true },
    })
    assert.deepEqual(reconciled.selections, { 'q-p-1': ['B'], 'q-p-3': ['A'] })
    assert.deepEqual(reconciled.checkedResults, { 'q-p-1': true, 'q-p-3': true })
    assert.deepEqual(reconciled.questionVersions, { 'q-p-1': 1, 'q-p-3': 2 })
    assert.deepEqual(reconciled.removedQuestionIds, ['q-legacy-removed'])

    // Restart Practice on exam-p-1 preserves bookmarks, pending bookmark ops, Mock Exam summary, and exam-p-2 progress
    clearPracticeAttempt('user-a', 'exam-p-1', storage)
    assert.equal(readPracticeAttempt('user-a', 'exam-p-1', storage), null)
    assert.deepEqual(readUserBookmarks('user-a', 'exam-p-1', storage), { 'q-p-1': true })
    assert.equal(Object.keys(readPendingBookmarkOps('user-a', 'exam-p-1', storage)).length, 1)
    assert.equal(readMockExamSummary('user-a', 'exam-p-1', storage)?.bestScorePercent, 90)
    assert.deepEqual(readPracticeAttempt('user-a', 'exam-p-2', storage)?.checkedResults, {
      'q-other-1': true,
    })
  })
})

describe('Task C3 — LocalStorage Persistence Failures & Idempotent Recovery', () => {
  it('detects unavailable storage and QuotaExceededError on Practice attempt & summary writes, and recovers cleanly', () => {
    // 1. Unavailable storage (null)
    assert.equal(
      writePracticeAttempt(
        'user-a',
        'exam-p-1',
        {
          currentIndex: 0,
          filter: 'all',
          checkedResults: { 'q-p-1': true },
          selections: { 'q-p-1': ['B'] },
          questionVersions: { 'q-p-1': 1 },
          completed: false,
        },
        null
      ),
      false
    )
    assert.equal(
      writePracticeSummary(
        'user-a',
        'exam-p-1',
        {
          totalQuestions: 3,
          completedCount: 3,
          correctCount: 3,
          incorrectCount: 0,
          accuracyPercent: 100,
        },
        null
      ),
      false
    )

    // 2. Existing pending bookmark ops + progress remain intact when QuotaExceededError happens
    const storage = createMemoryStorage()
    writePendingBookmarkOps(
      'user-a',
      'exam-p-1',
      { 'q-p-1': { action: 'add', updatedAt: '2026-06-01T10:00:00.000Z' } },
      storage
    )

    storage.setWriteFailure(Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' }))
    assert.equal(
      writePracticeAttempt(
        'user-a',
        'exam-p-1',
        {
          currentIndex: 1,
          filter: 'all',
          checkedResults: { 'q-p-1': true },
          selections: { 'q-p-1': ['B'] },
          questionVersions: { 'q-p-1': 1 },
          completed: false,
        },
        storage
      ),
      false
    )
    assert.equal(
      writePracticeSummary(
        'user-a',
        'exam-p-1',
        {
          totalQuestions: 3,
          completedCount: 3,
          correctCount: 2,
          incorrectCount: 1,
          accuracyPercent: 67,
        },
        storage
      ),
      false
    )
    assert.equal(Object.keys(readPendingBookmarkOps('user-a', 'exam-p-1', storage)).length, 1)

    // 3. Recovery once storage becomes writable again
    storage.setWriteFailure(null)
    assert.equal(
      writePracticeAttempt(
        'user-a',
        'exam-p-1',
        {
          currentIndex: 1,
          filter: 'all',
          checkedResults: { 'q-p-1': true },
          selections: { 'q-p-1': ['B'] },
          questionVersions: { 'q-p-1': 1 },
          completed: false,
        },
        storage
      ),
      true
    )
    assert.equal(
      writePracticeSummary(
        'user-a',
        'exam-p-1',
        {
          totalQuestions: 3,
          completedCount: 3,
          correctCount: 2,
          incorrectCount: 1,
          accuracyPercent: 67,
        },
        storage
      ),
      true
    )
    assert.equal(readPracticeAttempt('user-a', 'exam-p-1', storage)?.checkedResults['q-p-1'], true)
    assert.equal(readPracticeSummary('user-a', 'exam-p-1', storage)?.accuracyPercent, 67)
    assert.equal(Object.keys(readPendingBookmarkOps('user-a', 'exam-p-1', storage)).length, 1)
  })

  it('surfaces Mock Exam storage warning without discarding graded results and never duplicates attemptsCount on recovery', async () => {
    const storage = createMemoryStorage()
    const startedAtMs = Date.parse('2026-06-01T10:00:00.000Z')
    const session: StartedExamSession = {
      exam: {
        ...SYNTHETIC_EXAM,
        examId: 'exam-c3-1',
        title: 'CSA Mock Exam',
        questionCount: 2,
        status: 'published',
      },
      examToken: 'exam1.c3token.sig01234567890123456789',
      startedAt: new Date(startedAtMs).toISOString(),
      expiresAt: new Date(startedAtMs + 600_000).toISOString(),
      durationMinutes: 10,
      questions: buildPracticePrompts().slice(0, 2),
    }
    const graded: GradedExamResult = {
      examId: 'exam-c3-1',
      submittedAt: '2026-06-01T10:05:00.000Z',
      totalQuestions: 2,
      correctCount: 2,
      incorrectCount: 0,
      skippedCount: 0,
      scorePercent: 100,
      passed: true,
      passThresholdPercent: 70,
      topicBreakdown: [],
      reviewItems: [],
    }

    // Fail localStorage write during Mock Exam grading
    storage.setWriteFailure(new Error('QuotaExceededError'))

    const controller = createMockExamController({
      examId: 'exam-c3-1',
      now: () => startedAtMs + 60_000,
      onRecordResult: (res) =>
        saveMockExamResult('user-a', 'exam-c3-1', res, storage, res.submittedAt).persisted,
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('/start')) {
          return new Response(JSON.stringify(session), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify(graded), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as typeof fetch,
    })

    await controller.startExam()
    await controller.submitExam()

    // Server-graded result MUST be preserved and displayed even though localStorage write failed
    assert.equal(controller.getState().result?.scorePercent, 100)
    assert.equal(controller.getState().storageWarning, true)
    assert.equal(readMockExamSummary('user-a', 'exam-c3-1', storage), null)

    // Retrying while storage is still full keeps warning without discarding result
    assert.equal(controller.retrySaveResult(), false)
    assert.equal(controller.getState().result?.scorePercent, 100)
    assert.equal(controller.getState().storageWarning, true)

    // Storage becomes writable -> retry succeeds, clears warning, attemptsCount === 1
    storage.setWriteFailure(null)
    assert.equal(controller.retrySaveResult(), true)
    assert.equal(controller.getState().storageWarning, false)
    assert.equal(readMockExamSummary('user-a', 'exam-c3-1', storage)?.attemptsCount, 1)

    // Calling retrySaveResult or saveMockExamResult again for the SAME submittedAt NEVER duplicates attemptsCount
    assert.equal(controller.retrySaveResult(), true)
    const idempotent = saveMockExamResult('user-a', 'exam-c3-1', graded, storage, graded.submittedAt)
    assert.equal(idempotent.persisted, true)
    assert.equal(idempotent.summary?.attemptsCount, 1)
    assert.equal(readMockExamSummary('user-a', 'exam-c3-1', storage)?.attemptsCount, 1)

    // A genuinely new attempt (new submittedAt) increments attemptsCount to 2
    const secondAttempt = saveMockExamResult(
      'user-a',
      'exam-c3-1',
      { ...graded, scorePercent: 80 },
      storage,
      '2026-06-01T11:00:00.000Z'
    )
    assert.equal(secondAttempt.persisted, true)
    assert.equal(secondAttempt.summary?.attemptsCount, 2)
    assert.equal(secondAttempt.summary?.bestScorePercent, 100)
    assert.equal(secondAttempt.summary?.latestScorePercent, 80)

    controller.dispose()
  })
})
