import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import type {
  ExamCollection,
  StudyAttemptAnswerRecord,
  StudyAttemptRecord,
  StudyQuestion,
} from '../../lib/study/types'
import type { StudyRepositories } from '../../lib/study/repositories'
import type {
  AppendAttemptAnswerResult,
  AppendAttemptResult,
  StudyAttemptAnswerRepository,
  StudyAttemptRepository,
} from '../../lib/study/repositories/interfaces'
import {
  ATTEMPT_ANSWER_PROPS,
  ATTEMPT_PROPS,
  mapNotionPageToStudyAttemptAnswerRecord,
  mapNotionPageToStudyAttemptRecord,
  mapStudyAttemptAnswerRecordToNotionProperties,
  mapStudyAttemptRecordToNotionProperties,
} from '../../lib/study/repositories/mappers'
import {
  AttemptServiceError,
  buildMockExamAttemptAnswerRecords,
  buildMockExamAttemptRecord,
  buildPracticeAttemptAnswerRecords,
  buildPracticeAttemptRecord,
  persistCompletedAttempt,
  retryPersistAttemptFromReceipt,
  signAttemptSaveReceipt,
  tryPersistCompletedAttempt,
  verifyAttemptSaveReceipt,
} from '../../lib/study/services/attempt-service'
import { gradePracticeSubmission } from '../../lib/study/services/practice-service'
import {
  startExamSession,
  submitExamSession,
  type GradedExamResult,
  type StartedExamSession,
} from '../../lib/study/services/exam-service'
import {
  computeDashboardOverviewFromAttempts,
  getStudyDashboardOverview,
} from '../../lib/study/services/dashboard-service'
import {
  ATTEMPT_SAVE_FAILURE_MESSAGE,
  MOCK_EXAM_SAVE_SUCCESS_MESSAGE,
  PRACTICE_SAVE_SUCCESS_MESSAGE,
  consumeStudyDashboardStale,
  createAttemptToastTracker,
} from '../../lib/study/attempt-toast'
import { createMockExamController } from '../../lib/study/exam-session'
import { signSessionToken } from '../../lib/study/auth/crypto'
import {
  clearStudyUserStatusCache,
  getStudySessionCookieName,
} from '../../lib/study/auth/session'
import { clearAllStudyRateLimits } from '../../lib/study/auth/security'
import { clearStudyContentCache } from '../../lib/study/cache/content-cache'
import { POST as saveAttemptPost } from '../../app/api/study/attempts/save/route'
import { SYNTHETIC_EXAM, SYNTHETIC_USER } from './fixtures/synthetic-study-data'

const TEST_SECRET = 'study-attempt-persistence-test-secret-0123456789'

const EXAM_A: ExamCollection = {
  ...SYNTHETIC_EXAM,
  examId: 'exam-persist-01',
  title: 'CSA Practice Exam 1',
  questionCount: 4,
  status: 'published',
}

const EXAM_B: ExamCollection = {
  ...SYNTHETIC_EXAM,
  examId: 'exam-persist-02',
  title: 'CSA Practice Exam 2',
  questionCount: 2,
  status: 'published',
}

function buildQuestions(examId: string, count: number): StudyQuestion[] {
  return Array.from({ length: count }, (_, idx) => ({
    questionId: `${examId}-q-${String(idx + 1).padStart(3, '0')}`,
    examId,
    questionText: `Question ${idx + 1} for ${examId}`,
    questionType: 'single_choice' as const,
    options: [
      { id: 'A', text: 'Option A' },
      { id: 'B', text: 'Option B' },
      { id: 'C', text: 'Option C' },
    ],
    correctOptionIds: ['A'],
    explanation: `Explanation ${idx + 1}`,
    imageRefs: [],
    topic: 'Platform',
    status: 'published' as const,
    contentVersion: 1,
    questionOrder: idx + 1,
  }))
}

interface MemoryAttemptStore {
  attempts: Map<string, StudyAttemptRecord>
  answers: Map<string, StudyAttemptAnswerRecord>
  attemptCreateCalls: number
  answerCreateCalls: number
  failNextAttemptWrite: boolean
  failAfterAnswerWrites: number | null
  attemptWriteDelayMs: number
  attemptRepo: StudyAttemptRepository
  answerRepo: StudyAttemptAnswerRepository
}

function createMemoryAttemptStore(): MemoryAttemptStore {
  const store: MemoryAttemptStore = {
    attempts: new Map(),
    answers: new Map(),
    attemptCreateCalls: 0,
    answerCreateCalls: 0,
    failNextAttemptWrite: false,
    failAfterAnswerWrites: null,
    attemptWriteDelayMs: 0,
    attemptRepo: null as unknown as StudyAttemptRepository,
    answerRepo: null as unknown as StudyAttemptAnswerRepository,
  }

  let writtenAnswersInCurrentRun = 0

  store.attemptRepo = {
    async findByAttemptId(attemptId) {
      const rec = store.attempts.get(attemptId)
      return rec ? { ...rec } : null
    },
    async listByUser(userId) {
      return [...store.attempts.values()]
        .filter((a) => a.userId === userId)
        .sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt))
        .map((a) => ({ ...a }))
    },
    async createIfNotExists(attempt): Promise<AppendAttemptResult> {
      if (store.attemptWriteDelayMs > 0) {
        await new Promise((r) => setTimeout(r, store.attemptWriteDelayMs))
      }
      const existing = store.attempts.get(attempt.attemptId)
      if (existing) {
        return { attempt: { ...existing }, created: false }
      }
      if (store.failNextAttemptWrite) {
        store.failNextAttemptWrite = false
        throw new Error('Simulated Notion 503 during Study Attempts write')
      }
      store.attemptCreateCalls += 1
      store.attempts.set(attempt.attemptId, { ...attempt })
      return { attempt: { ...attempt }, created: true }
    },
  }

  store.answerRepo = {
    async listByAttemptId(attemptId) {
      return [...store.answers.values()]
        .filter((a) => a.attemptId === attemptId)
        .sort((a, b) => a.questionOrder - b.questionOrder)
        .map((a) => ({ ...a }))
    },
    async createIfNotExists(answer): Promise<AppendAttemptAnswerResult> {
      const existing = store.answers.get(answer.answerRecordId)
      if (existing) {
        return { answer: { ...existing }, created: false }
      }
      if (
        store.failAfterAnswerWrites !== null &&
        writtenAnswersInCurrentRun >= store.failAfterAnswerWrites
      ) {
        store.failAfterAnswerWrites = null
        writtenAnswersInCurrentRun = 0
        throw new Error('Simulated Notion 503 midway through Study Attempt Answers')
      }
      store.answerCreateCalls += 1
      writtenAnswersInCurrentRun += 1
      store.answers.set(answer.answerRecordId, { ...answer })
      return { answer: { ...answer }, created: true }
    },
  }

  return store
}

function createFakeRepos(
  exams: ExamCollection[],
  questionsByExam: Record<string, StudyQuestion[]>,
  store?: MemoryAttemptStore
): StudyRepositories & { reviewEventAppendCalls: number } {
  let reviewEventAppendCalls = 0
  return {
    get reviewEventAppendCalls() {
      return reviewEventAppendCalls
    },
    users: {
      findByUsername: async () => null,
      findByUserId: async () => null,
      upsert: async (u) => u,
    },
    exams: {
      list: async (opts) =>
        opts?.status ? exams.filter((e) => e.status === opts.status) : [...exams],
      findByExamId: async (id) => exams.find((e) => e.examId === id) ?? null,
      upsert: async (e) => e,
    },
    questions: {
      listByExamId: async (examId) => questionsByExam[examId] ?? [],
      listByQuestionIds: async (ids) => {
        const set = new Set(ids)
        return Object.values(questionsByExam)
          .flat()
          .filter((q) => set.has(q.questionId))
      },
      findByQuestionId: async (id) =>
        Object.values(questionsByExam)
          .flat()
          .find((q) => q.questionId === id) ?? null,
      upsert: async (q) => q,
    },
    cardStates: {
      findByUserAndQuestion: async () => null,
      listByUser: async () => [],
      listDueByUser: async () => [],
      save: async (s) => s,
    },
    reviewEvents: {
      findByEventId: async () => null,
      findLatestByUserAndQuestion: async () => null,
      listByUser: async () => [],
      appendIfNotExists: async (ev) => {
        reviewEventAppendCalls += 1
        return { event: ev, created: true }
      },
    },
    bookmarks: undefined,
    attempts: store?.attemptRepo,
    attemptAnswers: store?.answerRepo,
  }
}

describe('Study Attempts - Database Persistence, Idempotency & Partial-Write Recovery', () => {
  it('round-trips StudyAttemptRecord and StudyAttemptAnswerRecord through Notion mappers', () => {
    const attempt: StudyAttemptRecord = {
      attemptId: 'att-mapper-001',
      userId: 'usr-alice',
      examId: 'exam-persist-01',
      mode: 'mock_exam',
      startedAt: '2026-06-01T10:00:00.000Z',
      completedAt: '2026-06-01T10:12:30.000Z',
      durationSec: 750,
      totalQuestions: 60,
      answeredQuestions: 58,
      correctAnswers: 48,
      incorrectAnswers: 10,
      skippedQuestions: 2,
      scorePercent: 80,
    }

    const notionAttemptProps = mapStudyAttemptRecordToNotionProperties(attempt)
    assert.ok(ATTEMPT_PROPS.attemptId in notionAttemptProps)
    assert.ok(ATTEMPT_PROPS.scorePercent in notionAttemptProps)
    const parsedAttempt = mapNotionPageToStudyAttemptRecord({
      id: 'notion-page-attempt-1',
      properties: notionAttemptProps,
    })
    assert.deepEqual(parsedAttempt, attempt)

    const answer: StudyAttemptAnswerRecord = {
      answerRecordId: 'att-mapper-001::1',
      attemptId: 'att-mapper-001',
      userId: 'usr-alice',
      questionId: 'exam-persist-01-q-001',
      questionOrder: 1,
      selectedOptionIds: ['A'],
      correctOptionIds: ['A'],
      result: 'correct',
      contentVersion: 2,
    }
    const notionAnswerProps = mapStudyAttemptAnswerRecordToNotionProperties(answer)
    assert.ok(ATTEMPT_ANSWER_PROPS.answerRecordId in notionAnswerProps)
    const parsedAnswer = mapNotionPageToStudyAttemptAnswerRecord({
      id: 'notion-page-answer-1',
      properties: notionAnswerProps,
    })
    assert.deepEqual(parsedAnswer, answer)
  })

  it('persists newly completed Practice and Mock Exam attempts with zero FSRS ReviewEvent writes', async () => {
    const store = createMemoryAttemptStore()
    const questions = buildQuestions(EXAM_A.examId, 4)
    const repos = createFakeRepos([EXAM_A], { [EXAM_A.examId]: questions }, store)

    // 1. Practice completion
    const practiceGraded = await gradePracticeSubmission(
      {
        userId: 'usr-alice',
        examId: EXAM_A.examId,
        answers: {
          [questions[0].questionId]: ['A'],
          [questions[1].questionId]: ['B'],
          [questions[2].questionId]: ['A'],
        },
        alreadyChecked: {},
      },
      repos
    )
    const practiceAttempt = buildPracticeAttemptRecord({
      attemptId: 'att-practice-001',
      userId: 'usr-alice',
      startedAt: '2026-06-01T08:00:00.000Z',
      completedAt: '2026-06-01T08:05:00.000Z',
      submission: practiceGraded,
    })
    const practiceAnswers = buildPracticeAttemptAnswerRecords({
      attemptId: 'att-practice-001',
      userId: 'usr-alice',
      questions,
      submission: practiceGraded,
    })

    const savedPractice = await persistCompletedAttempt(
      { attempt: practiceAttempt, answers: practiceAnswers },
      repos
    )
    assert.equal(savedPractice.status, 'saved')
    assert.equal(savedPractice.duplicate, false)
    assert.equal(savedPractice.answersSavedCount, 4)
    assert.equal(store.attempts.get('att-practice-001')?.userId, 'usr-alice')
    assert.equal(store.attempts.get('att-practice-001')?.correctAnswers, 2)
    assert.equal(store.attempts.get('att-practice-001')?.incorrectAnswers, 1)
    assert.equal(store.attempts.get('att-practice-001')?.skippedQuestions, 1)

    // 2. Mock Exam completion
    const started = await startExamSession(
      { examId: EXAM_A.examId, userId: 'usr-alice', sessionSecret: TEST_SECRET },
      repos
    )
    assert.ok(started)
    const examGraded = await submitExamSession(
      {
        examToken: started.examToken,
        userId: 'usr-alice',
        answers: {
          [questions[0].questionId]: ['A'],
          [questions[1].questionId]: ['A'],
          [questions[2].questionId]: ['A'],
          [questions[3].questionId]: ['B'],
        },
        sessionSecret: TEST_SECRET,
      },
      repos
    )
    const examAttempt = buildMockExamAttemptRecord({
      attemptId: 'att-exam-001',
      userId: 'usr-alice',
      graded: examGraded,
    })
    const examAnswers = buildMockExamAttemptAnswerRecords({
      attemptId: 'att-exam-001',
      userId: 'usr-alice',
      graded: examGraded,
    })

    const savedExam = await persistCompletedAttempt(
      { attempt: examAttempt, answers: examAnswers },
      repos
    )
    assert.equal(savedExam.status, 'saved')
    assert.equal(savedExam.duplicate, false)
    assert.equal(savedExam.answersSavedCount, 4)
    assert.equal(store.attempts.get('att-exam-001')?.mode, 'mock_exam')
    assert.equal(store.attempts.get('att-exam-001')?.scorePercent, 75)

    // Completing Practice or Mock Exam MUST NOT create FSRS ReviewEvents
    assert.equal(repos.reviewEventAppendCalls, 0)
  })

  it('enforces User ID ownership, prevents overwrites on attemptId conflict, and handles idempotent/concurrent retries without duplicates', async () => {
    const store = createMemoryAttemptStore()
    store.attemptWriteDelayMs = 20
    const repos = createFakeRepos([EXAM_A], { [EXAM_A.examId]: buildQuestions(EXAM_A.examId, 4) }, store)

    const baseAttempt: StudyAttemptRecord = {
      attemptId: 'att-idempotent-001',
      userId: 'usr-alice',
      examId: EXAM_A.examId,
      mode: 'practice',
      startedAt: '2026-06-01T09:00:00.000Z',
      completedAt: '2026-06-01T09:04:00.000Z',
      durationSec: 240,
      totalQuestions: 4,
      answeredQuestions: 4,
      correctAnswers: 3,
      incorrectAnswers: 1,
      skippedQuestions: 0,
      scorePercent: 75,
    }

    // Two concurrent identical saves serialize under lock and create exactly 1 record
    const [r1, r2] = await Promise.all([
      persistCompletedAttempt({ attempt: baseAttempt }, repos),
      persistCompletedAttempt({ attempt: baseAttempt }, repos),
    ])
    assert.equal(store.attemptCreateCalls, 1)
    assert.equal(store.attempts.size, 1)
    assert.ok(r1.duplicate !== r2.duplicate, 'one creates, the second deduplicates')

    // Reusing the exact same attemptId for a different user -> 403 ATTEMPT_USER_MISMATCH
    await assert.rejects(
      () =>
        persistCompletedAttempt(
          { attempt: { ...baseAttempt, userId: 'usr-bob' } },
          repos
        ),
      (err: unknown) =>
        err instanceof AttemptServiceError &&
        err.code === 'ATTEMPT_USER_MISMATCH' &&
        err.status === 403
    )

    // Reusing the exact same attemptId with a different score -> 409 ATTEMPT_ID_CONFLICT
    await assert.rejects(
      () =>
        persistCompletedAttempt(
          { attempt: { ...baseAttempt, correctAnswers: 4, incorrectAnswers: 0, scorePercent: 100 } },
          repos
        ),
      (err: unknown) =>
        err instanceof AttemptServiceError &&
        err.code === 'ATTEMPT_ID_CONFLICT' &&
        err.status === 409
    )

    // Existing attempt remained untouched
    assert.equal(store.attempts.get('att-idempotent-001')?.scorePercent, 75)
  })

  it('recovers safely from partial database writes by creating ONLY missing answer rows on retry', async () => {
    const store = createMemoryAttemptStore()
    const questions = buildQuestions(EXAM_A.examId, 4)
    const repos = createFakeRepos([EXAM_A], { [EXAM_A.examId]: questions }, store)

    const graded = await gradePracticeSubmission(
      {
        userId: 'usr-alice',
        examId: EXAM_A.examId,
        answers: {
          [questions[0].questionId]: ['A'],
          [questions[1].questionId]: ['A'],
          [questions[2].questionId]: ['B'],
          [questions[3].questionId]: ['A'],
        },
        alreadyChecked: {},
      },
      repos
    )
    const attempt = buildPracticeAttemptRecord({
      attemptId: 'att-partial-001',
      userId: 'usr-alice',
      startedAt: '2026-06-01T10:00:00.000Z',
      completedAt: '2026-06-01T10:03:00.000Z',
      submission: graded,
    })
    const answers = buildPracticeAttemptAnswerRecords({
      attemptId: 'att-partial-001',
      userId: 'usr-alice',
      questions,
      submission: graded,
    })

    // Simulate Notion failing after writing the summary row + 2 of 4 answer rows
    store.failAfterAnswerWrites = 2
    const first = await tryPersistCompletedAttempt(
      { attempt, answers, sessionSecret: TEST_SECRET },
      repos
    )

    assert.equal(first.status, 'failed')
    assert.equal(first.retryable, true)
    assert.ok(first.saveReceiptToken, 'failed save must return a signed retry receipt')
    assert.equal(store.attemptCreateCalls, 1)
    assert.equal(store.answers.size, 2)

    // Cross-user retry using Alice's receipt must fail with 403
    await assert.rejects(
      () =>
        retryPersistAttemptFromReceipt(
          {
            userId: 'usr-bob',
            saveReceiptToken: first.saveReceiptToken!,
            sessionSecret: TEST_SECRET,
          },
          repos
        ),
      (err: unknown) =>
        err instanceof AttemptServiceError &&
        err.code === 'ATTEMPT_USER_MISMATCH' &&
        err.status === 403
    )

    // Alice retries with the same receipt -> writes ONLY the 2 missing answer rows (0 duplicates)
    const retried = await retryPersistAttemptFromReceipt(
      {
        userId: 'usr-alice',
        saveReceiptToken: first.saveReceiptToken!,
        sessionSecret: TEST_SECRET,
      },
      repos
    )

    assert.equal(retried.status, 'saved')
    assert.equal(retried.duplicate, true)
    assert.equal(retried.answersSavedCount, 4)
    assert.equal(store.attemptCreateCalls, 1, 'attempt summary must not be duplicated')
    assert.equal(store.answerCreateCalls, 4, 'only 2 remaining answers should have been created')
    assert.equal(store.answers.size, 4)

    // Third idempotent retry creates 0 additional records
    const retriedAgain = await retryPersistAttemptFromReceipt(
      {
        userId: 'usr-alice',
        saveReceiptToken: first.saveReceiptToken!,
        sessionSecret: TEST_SECRET,
      },
      repos
    )
    assert.equal(retriedAgain.status, 'saved')
    assert.equal(store.attemptCreateCalls, 1)
    assert.equal(store.answerCreateCalls, 4)
  })

  it('rejects tampered or expired save receipts', () => {
    const attempt: StudyAttemptRecord = {
      attemptId: 'att-receipt-001',
      userId: 'usr-alice',
      examId: EXAM_A.examId,
      mode: 'practice',
      startedAt: '2026-06-01T10:00:00.000Z',
      completedAt: '2026-06-01T10:01:00.000Z',
      durationSec: 60,
      totalQuestions: 4,
      answeredQuestions: 4,
      correctAnswers: 4,
      incorrectAnswers: 0,
      skippedQuestions: 0,
      scorePercent: 100,
    }

    const token = signAttemptSaveReceipt(
      { sub: 'usr-alice', attempt },
      TEST_SECRET,
      1_700_000_000
    )

    // Valid within TTL
    const valid = verifyAttemptSaveReceipt(token, TEST_SECRET, 1_700_000_100)
    assert.equal(valid.attempt.attemptId, 'att-receipt-001')

    // Tampered signature
    assert.throws(
      () => verifyAttemptSaveReceipt(`${token}x`, TEST_SECRET, 1_700_000_100),
      (err: unknown) => err instanceof AttemptServiceError && err.code === 'RECEIPT_INVALID'
    )

    // Expired (> 30 min)
    assert.throws(
      () => verifyAttemptSaveReceipt(token, TEST_SECRET, 1_700_003_600),
      (err: unknown) => err instanceof AttemptServiceError && err.code === 'RECEIPT_EXPIRED'
    )
  })
})

describe('Attempt Persistence Toast Notifications & Mock Exam Auto-Submit / Retry Flow', () => {
  it('enforces exact Practice & Mock Exam toast messages, no premature success, error-to-success retry replacement, and strict deduplication', () => {
    const tracker = createAttemptToastTracker()

    // No toast when persistence is missing/pending
    assert.equal(tracker.reportPersistence('practice', null), null)
    assert.equal(tracker.getToast(), null)

    // Failed Practice save shows error toast, NEVER a success toast
    const failToast = tracker.reportPersistence('practice', {
      status: 'failed',
      attemptId: 'att-toast-1',
      completedAt: '2026-06-01T10:00:00.000Z',
      retryable: true,
      errorCode: 'PERSISTENCE_FAILED',
      saveReceiptToken: 'att1.fake.sig',
    })
    assert.equal(failToast?.variant, 'error')
    assert.equal(failToast?.message, ATTEMPT_SAVE_FAILURE_MESSAGE)
    assert.equal(failToast?.canRetry, true)
    assert.equal(tracker.hasNotifiedSaved('att-toast-1'), false)

    // Retrying flag updates in place
    const retryingToast = tracker.setRetrying('att-toast-1', true)
    assert.equal(retryingToast?.retrying, true)

    // Confirmed save replaces error toast with single Practice success toast and marks dashboard stale
    consumeStudyDashboardStale() // clear prior state
    const okToast = tracker.reportPersistence('practice', {
      status: 'saved',
      attemptId: 'att-toast-1',
      completedAt: '2026-06-01T10:00:00.000Z',
      duplicate: false,
      answersSavedCount: 0,
    })
    assert.equal(okToast?.variant, 'success')
    assert.equal(okToast?.message, PRACTICE_SAVE_SUCCESS_MESSAGE)
    assert.equal(tracker.hasNotifiedSaved('att-toast-1'), true)
    assert.equal(consumeStudyDashboardStale(), true)

    // Dismissing then re-reporting duplicate response MUST NOT produce a duplicate toast
    tracker.dismiss()
    assert.equal(tracker.getToast(), null)
    const duplicateResp = tracker.reportPersistence('practice', {
      status: 'saved',
      attemptId: 'att-toast-1',
      completedAt: '2026-06-01T10:00:00.000Z',
      duplicate: true,
      answersSavedCount: 0,
    })
    assert.equal(duplicateResp, null)

    // New Mock Exam attempt shows Mock Exam success message
    const examToast = tracker.reportPersistence('mock_exam', {
      status: 'saved',
      attemptId: 'att-toast-2',
      completedAt: '2026-06-01T10:30:00.000Z',
      duplicate: false,
      answersSavedCount: 0,
    })
    assert.equal(examToast?.variant, 'success')
    assert.equal(examToast?.message, MOCK_EXAM_SAVE_SUCCESS_MESSAGE)
  })

  it('auto-submits Mock Exam on deadline with stable attemptId, preserves result on DB failure, and shows Mock Exam success toast after retry succeeds', async () => {
    let nowMs = Date.parse('2026-06-01T10:00:00.000Z')
    const submittedAttemptIds: string[] = []
    let retrySaveCalls = 0

    const startedSession: StartedExamSession = {
      exam: EXAM_A,
      examToken: 'signed-exam-token',
      startedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 60_000).toISOString(),
      durationMinutes: 1,
      questions: [
        {
          questionId: 'q-1',
          examId: EXAM_A.examId,
          questionText: 'Q1',
          questionType: 'single_choice',
          options: [
            { id: 'A', text: 'Opt A' },
            { id: 'B', text: 'Opt B' },
          ],
          imageRefs: [],
          topic: 'Platform',
          contentVersion: 1,
        },
      ],
    }

    const gradedResult: GradedExamResult = {
      examId: EXAM_A.examId,
      totalQuestions: 1,
      skippedCount: 0,
      correctCount: 1,
      incorrectCount: 0,
      scorePercent: 100,
      passed: true,
      passThresholdPercent: 70,
      startedAt: startedSession.startedAt,
      submittedAt: new Date(nowMs + 60_000).toISOString(),
      topicBreakdown: [],
      reviewItems: [],
    }

    const tracker = createAttemptToastTracker()
    const toastHistory: Array<{ variant: string; message: string }> = []
    let lastPersistence: unknown = null

    const controller = createMockExamController({
      examId: EXAM_A.examId,
      expectedUserId: 'usr-alice',
      now: () => nowMs,
      fetchImpl: (async (input: unknown, init?: RequestInit) => {
        const url = String(input)
        const body = init?.body ? JSON.parse(String(init.body)) : {}

        if (url === '/api/study/exams/start') {
          return new Response(JSON.stringify(startedSession), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        if (url === '/api/study/exams/submit') {
          submittedAttemptIds.push(body.attemptId)
          // Grading succeeds, but Notion persistence initially fails with signed receipt
          return new Response(
            JSON.stringify({
              ...gradedResult,
              userId: 'usr-alice',
              attemptId: body.attemptId,
              persistence: {
                status: 'failed',
                attemptId: body.attemptId,
                completedAt: gradedResult.submittedAt,
                retryable: true,
                errorCode: 'PERSISTENCE_FAILED',
                saveReceiptToken: 'att1.retry-token.sig',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        if (url === '/api/study/attempts/save') {
          retrySaveCalls += 1
          assert.equal(body.saveReceiptToken, 'att1.retry-token.sig')
          return new Response(
            JSON.stringify({
              userId: 'usr-alice',
              persistence: {
                status: 'saved',
                attemptId: submittedAttemptIds[0],
                completedAt: gradedResult.submittedAt,
                duplicate: false,
                answersSavedCount: 0,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        throw new Error(`Unexpected fetch URL: ${url}`)
      }) as typeof fetch,
      onStateChange: (st) => {
        if (st.result && st.attemptPersistence !== lastPersistence) {
          lastPersistence = st.attemptPersistence
          const next = tracker.reportPersistence('mock_exam', st.attemptPersistence)
          if (next) {
            toastHistory.push({ variant: next.variant, message: next.message })
          }
        }
      },
    })

    await controller.startExam()
    controller.toggleOption('q-1', 'A', false)

    // Advance past deadline -> triggers auto-submit
    nowMs += 61_000
    const clock = controller.syncClock()
    assert.equal(clock.triggeredAutoSubmit, true)

    // Wait for async auto-submit fetch to resolve
    await new Promise((r) => setTimeout(r, 20))

    assert.equal(submittedAttemptIds.length, 1)
    assert.ok(submittedAttemptIds[0].length > 5)
    assert.equal(controller.getState().result?.scorePercent, 100, 'result screen remains usable')
    assert.equal(controller.getState().attemptPersistence?.status, 'failed')
    assert.equal(toastHistory.length, 1)
    assert.deepEqual(toastHistory[0], {
      variant: 'error',
      message: ATTEMPT_SAVE_FAILURE_MESSAGE,
    })

    // User clicks Retry on error toast
    const ok = await controller.retryAttemptSave()
    assert.equal(ok, true)
    assert.equal(retrySaveCalls, 1)
    assert.equal(controller.getState().attemptPersistence?.status, 'saved')
    assert.equal(toastHistory.length, 2)
    assert.deepEqual(toastHistory[1], {
      variant: 'success',
      message: MOCK_EXAM_SAVE_SUCCESS_MESSAGE,
    })

    controller.dispose()
  })
})

describe('Database-Backed Dashboard Data Source & Multi-Device / Multi-User Isolation', () => {
  it('computes identical Dashboard metrics from persisted Study Attempts across devices and isolates different users', async () => {
    const store = createMemoryAttemptStore()
    const repos = createFakeRepos(
      [EXAM_A, EXAM_B],
      {
        [EXAM_A.examId]: buildQuestions(EXAM_A.examId, 4),
        [EXAM_B.examId]: buildQuestions(EXAM_B.examId, 2),
      },
      store
    )

    // Alice completes Practice on Exam A (two attempts, latest should win for accuracy)
    await persistCompletedAttempt(
      {
        attempt: {
          attemptId: 'att-alice-p1',
          userId: 'usr-alice',
          examId: EXAM_A.examId,
          mode: 'practice',
          startedAt: '2026-06-01T08:00:00.000Z',
          completedAt: '2026-06-01T08:05:00.000Z',
          durationSec: 300,
          totalQuestions: 4,
          answeredQuestions: 4,
          correctAnswers: 2,
          incorrectAnswers: 2,
          skippedQuestions: 0,
          scorePercent: 50,
        },
      },
      repos
    )
    await persistCompletedAttempt(
      {
        attempt: {
          attemptId: 'att-alice-p2',
          userId: 'usr-alice',
          examId: EXAM_A.examId,
          mode: 'practice',
          startedAt: '2026-06-01T09:00:00.000Z',
          completedAt: '2026-06-01T09:05:00.000Z',
          durationSec: 300,
          totalQuestions: 4,
          answeredQuestions: 4,
          correctAnswers: 3,
          incorrectAnswers: 1,
          skippedQuestions: 0,
          scorePercent: 75,
        },
      },
      repos
    )

    // Alice completes two Mock Exams on Exam B: first 90% (best), second 60% (latest, not passed)
    await persistCompletedAttempt(
      {
        attempt: {
          attemptId: 'att-alice-e1',
          userId: 'usr-alice',
          examId: EXAM_B.examId,
          mode: 'mock_exam',
          startedAt: '2026-06-01T10:00:00.000Z',
          completedAt: '2026-06-01T10:15:00.000Z',
          durationSec: 900,
          totalQuestions: 2,
          answeredQuestions: 2,
          correctAnswers: 2,
          incorrectAnswers: 0,
          skippedQuestions: 0,
          scorePercent: 90,
        },
      },
      repos
    )
    await persistCompletedAttempt(
      {
        attempt: {
          attemptId: 'att-alice-e2',
          userId: 'usr-alice',
          examId: EXAM_B.examId,
          mode: 'mock_exam',
          startedAt: '2026-06-01T11:00:00.000Z',
          completedAt: '2026-06-01T11:10:00.000Z',
          durationSec: 600,
          totalQuestions: 2,
          answeredQuestions: 2,
          correctAnswers: 1,
          incorrectAnswers: 1,
          skippedQuestions: 0,
          scorePercent: 60,
        },
      },
      repos
    )

    // Bob completes Exam B with 100% — must never appear in Alice's Dashboard
    await persistCompletedAttempt(
      {
        attempt: {
          attemptId: 'att-bob-p1',
          userId: 'usr-bob',
          examId: EXAM_B.examId,
          mode: 'practice',
          startedAt: '2026-06-01T12:00:00.000Z',
          completedAt: '2026-06-01T12:05:00.000Z',
          durationSec: 300,
          totalQuestions: 2,
          answeredQuestions: 2,
          correctAnswers: 2,
          incorrectAnswers: 0,
          skippedQuestions: 0,
          scorePercent: 100,
        },
      },
      repos
    )

    // Device 1 & Device 2 fetch Alice's overview from DB
    const aliceDevice1 = await getStudyDashboardOverview('usr-alice', repos)
    const aliceDevice2 = await getStudyDashboardOverview('usr-alice', repos)
    assert.deepEqual(
      { ...aliceDevice1, generatedAt: 'normalized' },
      { ...aliceDevice2, generatedAt: 'normalized' }
    )

    assert.equal(aliceDevice1.totalCollections, 2)
    assert.equal(aliceDevice1.completedPracticeCount, 1)
    assert.equal(aliceDevice1.completedMockExamCount, 1)
    assert.equal(aliceDevice1.latestPracticeAccuracy, 75)
    assert.equal(aliceDevice1.bestExamScore, 90)

    const examAItem = aliceDevice1.exams.find((e) => e.exam.examId === EXAM_A.examId)!
    assert.equal(examAItem.practice.status, 'completed')
    assert.equal(examAItem.practice.accuracyPercent, 75)
    assert.equal(examAItem.practice.progressPercent, 100)
    assert.equal(examAItem.practice.actionLabel, 'Practice Again')
    assert.equal(examAItem.mockExam.status, 'not_attempted')

    const examBItem = aliceDevice1.exams.find((e) => e.exam.examId === EXAM_B.examId)!
    assert.equal(examBItem.practice.status, 'not_started')
    assert.equal(examBItem.mockExam.status, 'not_passed')
    assert.equal(examBItem.mockExam.latestScorePercent, 60)
    assert.equal(examBItem.mockExam.bestScorePercent, 90)
    assert.equal(examBItem.mockExam.attemptsCount, 2)

    // Bob's overview sees ONLY Bob's attempts
    const bobOverview = await getStudyDashboardOverview('usr-bob', repos)
    assert.equal(bobOverview.completedPracticeCount, 1)
    assert.equal(bobOverview.completedMockExamCount, 0)
    assert.equal(bobOverview.latestPracticeAccuracy, 100)
    assert.equal(bobOverview.bestExamScore, null)
  })

  it('degrades gracefully when Study Attempts DB is unconfigured', () => {
    const empty = computeDashboardOverviewFromAttempts([EXAM_A, EXAM_B], [])
    assert.equal(empty.totalCollections, 2)
    assert.equal(empty.completedPracticeCount, 0)
    assert.equal(empty.completedMockExamCount, 0)
    assert.equal(empty.latestPracticeAccuracy, null)
    assert.equal(empty.bestExamScore, null)
  })
})

describe('Route Handler - POST /api/study/attempts/save Contract', () => {
  const envBackup: Record<string, string | undefined> = {}
  const origFetch = globalThis.fetch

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
      'STUDY_NOTION_ATTEMPTS_DB_ID',
      'STUDY_NOTION_ATTEMPT_ANSWERS_DB_ID',
    ]) {
      envBackup[key] = process.env[key]
    }

    process.env.STUDY_SESSION_SECRET = TEST_SECRET
    process.env.STUDY_NOTION_TOKEN = 'secret_test_token'
    process.env.STUDY_NOTION_USERS_DB_ID = '50000000-0000-4000-8000-000000000001'
    process.env.STUDY_NOTION_EXAMS_DB_ID = '50000000-0000-4000-8000-000000000002'
    process.env.STUDY_NOTION_QUESTIONS_DB_ID = '50000000-0000-4000-8000-000000000003'
    process.env.STUDY_NOTION_CARD_STATES_DB_ID = '50000000-0000-4000-8000-000000000004'
    process.env.STUDY_NOTION_REVIEW_EVENTS_DB_ID = '50000000-0000-4000-8000-000000000005'
    process.env.STUDY_NOTION_ATTEMPTS_DB_ID = '50000000-0000-4000-8000-000000000006'
    delete process.env.STUDY_NOTION_ATTEMPT_ANSWERS_DB_ID
  })

  afterEach(() => {
    globalThis.fetch = origFetch
    for (const [k, v] of Object.entries(envBackup)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    clearAllStudyRateLimits()
    clearStudyUserStatusCache()
  })

  it('enforces 401 unauthenticated, 403 cross-account, 400 tampered receipt, and 200 idempotent retry', async () => {
    const nowSec = Math.floor(Date.now() / 1000)
    const cookieName = getStudySessionCookieName()
    const aliceToken = signSessionToken(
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
    const bobToken = signSessionToken(
      {
        sub: 'usr-bob-route',
        usr: 'bob',
        role: 'student',
        cv: 1,
        iat: nowSec,
        exp: nowSec + 3600,
      },
      TEST_SECRET
    )

    const savedAttemptPages = new Map<string, Record<string, unknown>>()
    let createCalls = 0

    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      const json = (obj: unknown) =>
        new Response(JSON.stringify(obj), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })

      if (url.includes('/databases/50000000-0000-4000-8000-000000000001') || url.includes('/databases/50000000000040008000000000000001')) {
        return json({ id: '50000000-0000-4000-8000-000000000001', data_sources: [{ id: '50000000-0000-4000-8000-000000000091' }] })
      }
      if (url.includes('/databases/50000000-0000-4000-8000-000000000006') || url.includes('/databases/50000000000040008000000000000006')) {
        return json({ id: '50000000-0000-4000-8000-000000000006', data_sources: [{ id: '50000000-0000-4000-8000-000000000096' }] })
      }

      if (url.includes('50000000-0000-4000-8000-000000000091') || url.includes('50000000000040008000000000000091')) {
        if (!url.includes('/query')) {
          return json({
            id: '50000000-0000-4000-8000-000000000091',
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
        const isBob = bodyStr.includes('usr-bob-route')
        return json({
          results: [
            {
              id: isBob ? 'pg-bob' : 'pg-alice',
              properties: {
                'User ID': {
                  type: 'title',
                  title: [{ plain_text: isBob ? 'usr-bob-route' : SYNTHETIC_USER.userId }],
                },
                Username: {
                  type: 'rich_text',
                  rich_text: [{ plain_text: isBob ? 'bob' : SYNTHETIC_USER.username }],
                },
                'Access Key Hash': {
                  type: 'rich_text',
                  rich_text: [{ plain_text: `scrypt$${'a'.repeat(32)}$${'b'.repeat(64)}` }],
                },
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

      if (url.includes('50000000-0000-4000-8000-000000000096') || url.includes('50000000000040008000000000000096')) {
        if (!url.includes('/query')) {
          return json({
            id: '50000000-0000-4000-8000-000000000096',
            object: 'data_source',
            properties: {
              [ATTEMPT_PROPS.attemptId]: { type: 'title' },
              [ATTEMPT_PROPS.userId]: { type: 'rich_text' },
              [ATTEMPT_PROPS.examId]: { type: 'rich_text' },
              [ATTEMPT_PROPS.mode]: { type: 'select' },
              [ATTEMPT_PROPS.startedAt]: { type: 'date' },
              [ATTEMPT_PROPS.completedAt]: { type: 'date' },
              [ATTEMPT_PROPS.durationSec]: { type: 'number' },
              [ATTEMPT_PROPS.totalQuestions]: { type: 'number' },
              [ATTEMPT_PROPS.answeredQuestions]: { type: 'number' },
              [ATTEMPT_PROPS.correctAnswers]: { type: 'number' },
              [ATTEMPT_PROPS.incorrectAnswers]: { type: 'number' },
              [ATTEMPT_PROPS.skippedQuestions]: { type: 'number' },
              [ATTEMPT_PROPS.scorePercent]: { type: 'number' },
            },
          })
        }
        const parsedQuery = bodyStr ? JSON.parse(bodyStr) : {}
        const attemptIdFilter = parsedQuery?.filter?.title?.equals
        const existing = attemptIdFilter ? savedAttemptPages.get(attemptIdFilter) : undefined
        return json({
          results: existing ? [existing] : [],
          has_more: false,
          next_cursor: null,
        })
      }

      if (url.includes('/v1/pages') && init?.method === 'POST') {
        const parsedCreate = JSON.parse(bodyStr)
        const idText =
          parsedCreate.properties?.[ATTEMPT_PROPS.attemptId]?.title?.[0]?.text?.content || 'unknown'
        createCalls += 1
        const pageObj = {
          id: `notion-att-${createCalls}`,
          properties: {
            ...parsedCreate.properties,
            [ATTEMPT_PROPS.attemptId]: {
              type: 'title',
              title: [{ plain_text: idText }],
            },
          },
        }
        // Normalize text.content -> plain_text for rich_text fields
        for (const propKey of [ATTEMPT_PROPS.userId, ATTEMPT_PROPS.examId]) {
          const val = parsedCreate.properties?.[propKey]?.rich_text?.[0]?.text?.content || ''
          pageObj.properties[propKey] = {
            type: 'rich_text',
            rich_text: [{ plain_text: val }],
          }
        }
        savedAttemptPages.set(idText, pageObj)
        return json(pageObj)
      }

      throw new Error(`Unexpected Notion request: ${init?.method || 'GET'} ${url}`)
    }) as typeof fetch

    const aliceAttempt: StudyAttemptRecord = {
      attemptId: 'att-route-001',
      userId: SYNTHETIC_USER.userId,
      examId: EXAM_A.examId,
      mode: 'practice',
      startedAt: '2026-06-01T10:00:00.000Z',
      completedAt: '2026-06-01T10:05:00.000Z',
      durationSec: 300,
      totalQuestions: 4,
      answeredQuestions: 4,
      correctAnswers: 4,
      incorrectAnswers: 0,
      skippedQuestions: 0,
      scorePercent: 100,
    }
    const aliceReceipt = signAttemptSaveReceipt(
      { sub: SYNTHETIC_USER.userId, attempt: aliceAttempt },
      TEST_SECRET
    )

    // 1. Unauthenticated -> 401
    const unauthRes = await saveAttemptPost(
      new Request('http://localhost:3000/api/study/attempts/save', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify({ saveReceiptToken: aliceReceipt }),
      })
    )
    assert.equal(unauthRes.status, 401)

    // 2. Bob tries to submit Alice's receipt -> 403 ATTEMPT_USER_MISMATCH
    const bobRes = await saveAttemptPost(
      new Request('http://localhost:3000/api/study/attempts/save', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${cookieName}=${bobToken}`,
        },
        body: JSON.stringify({ saveReceiptToken: aliceReceipt }),
      })
    )
    assert.equal(bobRes.status, 403)
    assert.equal(createCalls, 0)

    // 3. Alice submits tampered receipt -> 400 RECEIPT_INVALID
    const badReceiptRes = await saveAttemptPost(
      new Request('http://localhost:3000/api/study/attempts/save', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${cookieName}=${aliceToken}`,
        },
        body: JSON.stringify({ saveReceiptToken: `${aliceReceipt}tampered` }),
      })
    )
    assert.equal(badReceiptRes.status, 400)
    assert.equal(createCalls, 0)

    // 4. Alice submits valid receipt -> 200 saved (creates 1 Notion page)
    const okRes1 = await saveAttemptPost(
      new Request('http://localhost:3000/api/study/attempts/save', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${cookieName}=${aliceToken}`,
        },
        body: JSON.stringify({
          saveReceiptToken: aliceReceipt,
          expectedUserId: SYNTHETIC_USER.userId,
        }),
      })
    )
    assert.equal(okRes1.status, 200)
    const okBody1 = (await okRes1.json()) as {
      persistence: { status: string; duplicate: boolean }
    }
    assert.equal(okBody1.persistence.status, 'saved')
    assert.equal(okBody1.persistence.duplicate, false)
    assert.equal(createCalls, 1)

    // 5. Alice retries same receipt -> 200 idempotent (still 1 Notion page!)
    const okRes2 = await saveAttemptPost(
      new Request('http://localhost:3000/api/study/attempts/save', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          origin: 'http://localhost:3000',
          cookie: `${cookieName}=${aliceToken}`,
        },
        body: JSON.stringify({
          saveReceiptToken: aliceReceipt,
          expectedUserId: SYNTHETIC_USER.userId,
        }),
      })
    )
    assert.equal(okRes2.status, 200)
    const okBody2 = (await okRes2.json()) as {
      persistence: { status: string; duplicate: boolean }
    }
    assert.equal(okBody2.persistence.status, 'saved')
    assert.equal(okBody2.persistence.duplicate, true)
    assert.equal(createCalls, 1)
  })
})
