import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type {
  ExamCollection,
  FsrsCardState,
  ReviewEvent,
  StudyQuestion,
  StudyUser,
} from '../../lib/study/types'
import type { StudyRepositories } from '../../lib/study/repositories'
import {
  computePracticeCompletionSummary,
  shouldShowFinishPracticeFooter,
} from '../../lib/study/practice-completion'
import {
  resolvePracticeRetryAction,
  shouldShowViewSummaryButton,
  type PracticeError,
} from '../../lib/study/practice-state'
import {
  PracticeServiceError,
  checkPracticeAnswer,
  gradePracticeSubmission,
} from '../../lib/study/services/practice-service'
import {
  MOCK_EXAM_AUTH_RECOVERY_MESSAGE,
  createMockExamController,
  parseExamSubmitError,
} from '../../lib/study/exam-session'
import type { GradedExamResult, StartedExamSession } from '../../lib/study/services/exam-service'
import {
  computeDashboardOverview,
  readMockExamSummary,
  readPendingBookmarkOps,
  readPracticeSummary,
  readUserBookmarks,
  saveMockExamResult,
  writePendingBookmarkOps,
  writePracticeAttempt,
  writePracticeSummary,
  writeUserBookmarks,
  type StorageLike,
} from '../../lib/study/local-progress'
import { signSessionToken } from '../../lib/study/auth/crypto'
import {
  clearStudyUserStatusCache,
  getStudySessionCookieName,
} from '../../lib/study/auth/session'
import { clearAllStudyRateLimits } from '../../lib/study/auth/security'
import { clearStudyContentCache } from '../../lib/study/cache/content-cache'
import { mapStudyQuestionToNotionProperties } from '../../lib/study/repositories/mappers'
import { POST as practiceCheckPost } from '../../app/api/study/practice/check/route'
import { POST as practiceFinishPost } from '../../app/api/study/practice/finish/route'
import { POST as examSubmitPost } from '../../app/api/study/exams/submit/route'
import { SYNTHETIC_EXAM, SYNTHETIC_USER } from './fixtures/synthetic-study-data'

const TEST_SECRET = 'feat-study-attempt-improvements-secret-0123456789'

function createMemoryStorage(): StorageLike & {
  dump: () => Record<string, string>
  setWriteFailure: (err: Error | null) => void
} {
  const map = new Map<string, string>()
  let writeFailure: Error | null = null
  return {
    getItem(key) {
      return map.has(key) ? map.get(key)! : null
    },
    setItem(key, value) {
      if (writeFailure) throw writeFailure
      map.set(key, String(value))
    },
    removeItem(key) {
      map.delete(key)
    },
    get length() {
      return map.size
    },
    key(index) {
      return [...map.keys()][index] ?? null
    },
    dump() {
      return Object.fromEntries(map.entries())
    },
    setWriteFailure(err) {
      writeFailure = err
    },
  }
}

function buildPracticeQuestions(): StudyQuestion[] {
  return [
    {
      questionId: 'q-att-1',
      examId: 'exam-att-01',
      questionText: 'Base table for task records?',
      questionType: 'single_choice',
      options: [
        { id: 'A', text: 'Incident', feedback: 'Extends Task.' },
        { id: 'B', text: 'Task', feedback: 'Correct base table.' },
      ],
      correctOptionIds: ['B'],
      explanation: 'Task is the base table.',
      imageRefs: [],
      topic: 'Schema',
      status: 'published',
      contentVersion: 1,
    },
    {
      questionId: 'q-att-2',
      examId: 'exam-att-01',
      questionText: 'Select two server-side tools.',
      questionType: 'multi_select',
      options: [
        { id: 'A', text: 'Business Rule', feedback: 'Server-side.' },
        { id: 'B', text: 'Client Script', feedback: 'Browser-side.' },
        { id: 'C', text: 'Flow Designer', feedback: 'Server-side.' },
      ],
      correctOptionIds: ['A', 'C'],
      explanation: 'Business Rule and Flow Designer run server-side.',
      imageRefs: [],
      topic: 'Automation',
      status: 'published',
      contentVersion: 2,
    },
    {
      questionId: 'q-att-3',
      examId: 'exam-att-01',
      questionText: 'Which role has full access?',
      questionType: 'single_choice',
      options: [
        { id: 'A', text: 'itil' },
        { id: 'B', text: 'admin' },
      ],
      correctOptionIds: ['B'],
      explanation: 'admin has unrestricted access.',
      imageRefs: [],
      topic: 'Security',
      status: 'published',
      contentVersion: 1,
    },
    {
      questionId: 'q-att-4',
      examId: 'exam-att-01',
      questionText: 'Which update set state captures changes?',
      questionType: 'single_choice',
      options: [
        { id: 'A', text: 'Complete' },
        { id: 'B', text: 'In Progress' },
      ],
      correctOptionIds: ['B'],
      explanation: 'Only In Progress captures changes.',
      imageRefs: [],
      topic: 'Migration',
      status: 'published',
      contentVersion: 1,
    },
  ]
}

function createPracticeTestRepos(questions: StudyQuestion[] = buildPracticeQuestions()) {
  const exam: ExamCollection = {
    ...SYNTHETIC_EXAM,
    examId: 'exam-att-01',
    title: 'CSA Attempt Improvements Set',
    questionCount: questions.length,
    status: 'published',
  }
  const cardStates: FsrsCardState[] = []
  const reviewEvents: ReviewEvent[] = []
  let listByExamCalls = 0
  let findByQuestionCalls = 0
  let fsrsWrites = 0

  const repos: StudyRepositories = {
    users: {
      async findByUsername() {
        return { ...SYNTHETIC_USER }
      },
      async findByUserId(id) {
        return id === SYNTHETIC_USER.userId ? { ...SYNTHETIC_USER } : null
      },
      async upsert(u) {
        return u
      },
    },
    exams: {
      async findByExamId(id) {
        return id === exam.examId ? { ...exam } : null
      },
      async list() {
        return [{ ...exam }]
      },
      async upsert(e) {
        return e
      },
    },
    questions: {
      async findByQuestionId(qId) {
        findByQuestionCalls += 1
        return questions.find((q) => q.questionId === qId) ?? null
      },
      async listByExamId(examId, opts) {
        listByExamCalls += 1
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
      async findByUserAndQuestion() {
        return null
      },
      async listByUser() {
        return cardStates
      },
      async listDueByUser() {
        return []
      },
      async save(s) {
        fsrsWrites += 1
        cardStates.push(s)
        return s
      },
    },
    reviewEvents: {
      async findByEventId() {
        return null
      },
      async findLatestByUserAndQuestion() {
        return null
      },
      async listByUser() {
        return reviewEvents
      },
      async appendIfNotExists(e) {
        fsrsWrites += 1
        reviewEvents.push(e)
        return { event: e, created: true }
      },
    },
  }

  return {
    repos,
    getCounts: () => ({ listByExamCalls, findByQuestionCalls, fsrsWrites }),
  }
}

function signCustomExamToken(payload: Record<string, unknown>, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const input = `exam1.${encoded}`
  const sig = createHmac('sha256', secret).update(input).digest().toString('base64url')
  return `${input}.${sig}`
}

function makeFakeSession(overrides?: {
  token?: string
  startedAtMs?: number
  durationMinutes?: number
}): StartedExamSession {
  const startedAtMs = overrides?.startedAtMs ?? Date.parse('2026-07-01T10:00:00.000Z')
  const durationMinutes = overrides?.durationMinutes ?? 10
  return {
    exam: {
      ...SYNTHETIC_EXAM,
      examId: 'exam-att-01',
      title: 'CSA Mock Exam',
      questionCount: 2,
      status: 'published',
    },
    examToken: overrides?.token ?? 'exam1.tokenA.signature01234567890123456789',
    startedAt: new Date(startedAtMs).toISOString(),
    expiresAt: new Date(startedAtMs + durationMinutes * 60_000).toISOString(),
    durationMinutes,
    questions: buildPracticeQuestions()
      .slice(0, 2)
      .map((q) => ({
        questionId: q.questionId,
        examId: q.examId,
        questionText: q.questionText,
        questionType: q.questionType,
        options: q.options.map(({ id, text }) => ({ id, text })),
        imageRefs: [],
        topic: q.topic,
        contentVersion: q.contentVersion,
      })),
  }
}

function makeFakeGradedResult(overrides?: Partial<GradedExamResult>): GradedExamResult {
  return {
    examId: 'exam-att-01',
    submittedAt: '2026-07-01T10:08:00.000Z',
    totalQuestions: 2,
    correctCount: 2,
    incorrectCount: 0,
    skippedCount: 0,
    scorePercent: 100,
    passed: true,
    passThresholdPercent: 70,
    topicBreakdown: [],
    reviewItems: [],
    ...overrides,
  }
}

describe('Practice Mode - Optional Check Answer, Progress States & Batch Finish', () => {
  it('distinguishes unanswered, answered-unchecked, checked-correct, checked-incorrect, and skipped states accurately', async () => {
    const questions = buildPracticeQuestions()
    const { repos, getCounts } = createPracticeTestRepos(questions)

    // User checks Q1 immediately (correct), selects Q2 without checking, skips Q3, selects Q4 without checking
    const q1Checked = await checkPracticeAnswer('q-att-1', ['B'], repos)
    assert.ok(q1Checked)
    assert.equal(q1Checked.isCorrect, true)
    assert.equal(q1Checked.contentVersion, 1)

    const selections: Record<string, string[]> = {
      'q-att-1': ['B'],
      'q-att-2': ['A', 'C'], // answered but unchecked
      'q-att-4': ['A'], // answered but unchecked (will be incorrect on finish)
    }
    const results = {
      'q-att-1': q1Checked,
    }

    const activeSummary = computePracticeCompletionSummary(
      questions,
      results,
      { 'q-att-3': true },
      selections
    )

    // Unchecked selections count toward answeredCount, NEVER toward correct/incorrect before grading!
    assert.equal(activeSummary.totalQuestions, 4)
    assert.equal(activeSummary.answeredCount, 3)
    assert.equal(activeSummary.checkedCount, 1)
    assert.equal(activeSummary.uncheckedAnsweredCount, 2)
    assert.equal(activeSummary.skippedCount, 1)
    assert.equal(activeSummary.remainingUnansweredCount, 1)
    assert.equal(activeSummary.firstUnansweredIndex, 2) // Q3 (index 2)
    assert.equal(activeSummary.correctCount, 1)
    assert.equal(activeSummary.incorrectCount, 0)
    assert.equal(activeSummary.accuracyPercent, 100) // only 1 confirmed checked answer so far
    assert.equal(activeSummary.allGraded, false)

    // Finish footer is available on final question of All even with unchecked & skipped questions
    assert.equal(
      shouldShowFinishPracticeFooter({ filter: 'all', safeIndex: 3, filteredLength: 4 }),
      true
    )
    assert.equal(
      shouldShowFinishPracticeFooter({ filter: 'incorrect', safeIndex: 0, filteredLength: 1 }),
      false
    )

    // Practice check NEVER touches FSRS
    assert.equal(getCounts().fsrsWrites, 0)
  })

  it('grades unchecked answers in one batch call, reuses valid checked results, re-grades version changes, handles skipped questions, and never touches FSRS', async () => {
    const questions = buildPracticeQuestions()
    const { repos, getCounts } = createPracticeTestRepos(questions)

    // Suppose Q1 was checked at contentVersion 1 (still valid -> reused!),
    // Q2 was checked at stale contentVersion 1 (now 2 -> re-graded!),
    // Q3 was skipped, Q4 was answered-unchecked with wrong option ['A'].
    const submission = await gradePracticeSubmission(
      {
        userId: SYNTHETIC_USER.userId,
        expectedUserId: SYNTHETIC_USER.userId,
        examId: 'exam-att-01',
        answers: {
          'q-att-1': ['B'],
          'q-att-2': ['A', 'C'],
          'q-att-4': ['A'],
        },
        alreadyChecked: {
          'q-att-1': { selectedOptionIds: ['B'], contentVersion: 1 },
          'q-att-2': { selectedOptionIds: ['A'], contentVersion: 1 }, // stale version!
        },
      },
      repos
    )

    // One batch exam load (NOT per-question findByQuestionId calls) and ZERO FSRS writes
    assert.equal(getCounts().listByExamCalls, 1)
    assert.equal(getCounts().findByQuestionCalls, 0)
    assert.equal(getCounts().fsrsWrites, 0)

    // Q1 reused; Q2, Q3 (skipped review), Q4 returned in batch results
    assert.deepEqual(submission.reusedCheckedQuestionIds, ['q-att-1'])
    assert.equal(submission.results['q-att-1'], undefined)
    assert.equal(submission.results['q-att-2'].isCorrect, true)
    assert.equal(submission.results['q-att-2'].contentVersion, 2)
    assert.equal(submission.results['q-att-3'].isSkipped, true)
    assert.equal(submission.results['q-att-3'].isCorrect, false)
    assert.ok(submission.results['q-att-3'].explanation.length > 0)
    assert.equal(submission.results['q-att-4'].isCorrect, false)
    assert.equal(submission.results['q-att-4'].isSkipped, false)

    // Accurate summary: 3 answered (2 correct, 1 incorrect), 1 skipped; accuracy = round(2/3 * 100) = 67%
    assert.equal(submission.totalQuestions, 4)
    assert.equal(submission.answeredCount, 3)
    assert.equal(submission.correctCount, 2)
    assert.equal(submission.incorrectCount, 1)
    assert.equal(submission.skippedCount, 1)
    assert.equal(submission.accuracyPercent, 67)

    // Cross-account expectedUserId rejected with 403 ACCOUNT_MISMATCH
    await assert.rejects(
      () =>
        gradePracticeSubmission(
          {
            userId: 'usr-other-002',
            expectedUserId: SYNTHETIC_USER.userId,
            examId: 'exam-att-01',
            answers: { 'q-att-1': ['B'] },
          },
          repos
        ),
      (err: unknown) =>
        err instanceof PracticeServiceError &&
        err.status === 403 &&
        err.code === 'ACCOUNT_MISMATCH'
    )
  })

  it('supports retrying failed finish_practice without losing selections and shows View Summary after finishing with skipped questions', () => {
    const finishError: PracticeError = {
      kind: 'finish_practice',
      examId: 'exam-att-01',
      message: MOCK_EXAM_AUTH_RECOVERY_MESSAGE,
      authRequired: true,
    }
    const action = resolvePracticeRetryAction(finishError, { 'q-att-1': ['B'] })
    assert.deepEqual(action, { type: 'finish_practice', examId: 'exam-att-01' })

    // Even when skipped questions make allGraded=false, View Summary is shown once attempt has been finished
    assert.equal(
      shouldShowViewSummaryButton({
        allGraded: false,
        isCompleted: false,
        isInitialLoading: false,
        hasFinishedSummary: true,
      }),
      true
    )
  })
})

describe('Simplified Attempt Lifecycle - Dashboard, Completed Summaries & Storage Invariants', () => {
  it('excludes unfinished attempts on Dashboard, never offers Resume, preserves completed summaries/bookmarks/pending ops, and never stores exam tokens', () => {
    const storage = createMemoryStorage()

    // Seed an abandoned/unfinished practice attempt from a prior session,
    // plus a genuinely completed Practice summary on exam-1, Mock Exam summary on exam-1,
    // bookmarks, and pending bookmark ops.
    writePracticeAttempt(
      'user-a',
      'exam-2',
      {
        currentIndex: 1,
        filter: 'all',
        checkedResults: { 'q-1': true },
        selections: { 'q-1': ['A'], 'q-2': ['B'] },
        questionVersions: { 'q-1': 1, 'q-2': 1 },
        completed: false,
      },
      storage
    )
    writePracticeSummary(
      'user-a',
      'exam-1',
      {
        totalQuestions: 4,
        completedCount: 3,
        correctCount: 2,
        incorrectCount: 1,
        accuracyPercent: 67,
      },
      storage,
      '2026-07-01T10:00:00.000Z'
    )
    saveMockExamResult(
      'user-a',
      'exam-1',
      makeFakeGradedResult({ examId: 'exam-1', scorePercent: 85, passed: true }),
      storage,
      '2026-07-01T10:10:00.000Z'
    )
    writeUserBookmarks('user-a', 'exam-1', { 'q-1': true }, storage)
    writePendingBookmarkOps(
      'user-a',
      'exam-1',
      { 'q-2': { action: 'add', updatedAt: '2026-07-01T10:05:00.000Z' } },
      storage
    )

    const overview = computeDashboardOverview(
      'user-a',
      [
        { examId: 'exam-1', title: 'Exam 1', certificationCategory: 'CSA', questionCount: 4 },
        { examId: 'exam-2', title: 'Exam 2', certificationCategory: 'CSA', questionCount: 4 },
      ],
      storage,
      { includeUnfinishedAttempts: false }
    )

    // Exam 1 shows completed Practice & Mock Exam summaries without Resume wording
    assert.equal(overview.completedPracticeCount, 1)
    assert.equal(overview.completedMockExamCount, 1)
    assert.equal(overview.exams[0].practice.status, 'completed')
    assert.equal(overview.exams[0].practice.actionLabel, 'Practice Again')
    assert.equal(overview.exams[0].practice.accuracyPercent, 67)
    assert.equal(overview.exams[0].mockExam.bestScorePercent, 85)

    // Exam 2's abandoned attempt does NOT show In Progress, Resume, or Completed
    assert.equal(overview.exams[1].practice.status, 'not_started')
    assert.equal(overview.exams[1].practice.hasOngoingAttempt, false)
    assert.equal(overview.exams[1].practice.actionLabel, 'Start Practice')

    // Bookmarks, pending ops, and completed summaries remain intact, and zero tokens/secrets in localStorage
    assert.deepEqual(readUserBookmarks('user-a', 'exam-1', storage), { 'q-1': true })
    assert.equal(Object.keys(readPendingBookmarkOps('user-a', 'exam-1', storage)).length, 1)
    assert.equal(readPracticeSummary('user-a', 'exam-1', storage)?.accuracyPercent, 67)
    assert.equal(readMockExamSummary('user-a', 'exam-1', storage)?.bestScorePercent, 85)
    const dump = JSON.stringify(storage.dump())
    assert.equal(dump.includes('examToken'), false)
    assert.equal(dump.includes('correctOptionIds'), false)
    assert.equal(dump.includes('explanation'), false)
  })
})

describe('Mock Exam - HTTP 401 Recovery, Cross-Account Protection, Restart & Storage Failure', () => {
  it('preserves active exam session, answers, flags, index, and deadline on HTTP 401 and succeeds on manual retry after same-account reauthentication', async () => {
    const startMs = Date.parse('2026-07-01T10:00:00.000Z')
    let clockMs = startMs
    const storage = createMemoryStorage()
    const session = makeFakeSession({ startedAtMs: startMs, durationMinutes: 10 })
    const graded = makeFakeGradedResult({ submittedAt: '2026-07-01T10:11:00.000Z' })

    let submitAttempt = 0
    const receivedBodies: Array<{ examToken: string; answers: Record<string, string[]>; expectedUserId?: string }> = []

    const controller = createMockExamController({
      examId: 'exam-att-01',
      expectedUserId: SYNTHETIC_USER.userId,
      now: () => clockMs,
      onRecordResult: (res) =>
        saveMockExamResult(SYNTHETIC_USER.userId, 'exam-att-01', res, storage, res.submittedAt)
          .persisted,
      fetchImpl: (async (url: unknown, init?: RequestInit) => {
        if (String(url).includes('/start')) {
          return new Response(JSON.stringify(session), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        submitAttempt += 1
        receivedBodies.push(JSON.parse(String(init?.body)))
        if (submitAttempt === 1) {
          return new Response(JSON.stringify({ error: 'Authentication required' }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(
          JSON.stringify({ ...graded, userId: SYNTHETIC_USER.userId }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    await controller.startExam()
    controller.toggleOption('q-att-1', 'B', false)
    controller.selectQuestion(1)
    controller.toggleOption('q-att-2', 'A', true)
    controller.toggleOption('q-att-2', 'C', true)
    controller.toggleFlag('q-att-2')

    // Timer hits deadline -> auto-submit fires once and receives HTTP 401
    clockMs = startMs + 10 * 60_000
    controller.syncClock()
    await new Promise((r) => setTimeout(r, 10))

    // Verify 401 state: session, answers, flags, index, deadline preserved; no auto-retry loop
    const after401 = controller.getState()
    assert.equal(submitAttempt, 1)
    assert.equal(after401.submitErrorCode, 'AUTH_REQUIRED')
    assert.equal(after401.canRetrySubmit, true)
    assert.equal(after401.error, MOCK_EXAM_AUTH_RECOVERY_MESSAGE)
    assert.equal(after401.session?.examToken, session.examToken)
    assert.equal(after401.currentIdx, 1)
    assert.equal(after401.deadlineReached, true)
    assert.deepEqual(after401.answers, {
      'q-att-1': ['B'],
      'q-att-2': ['A', 'C'],
    })
    assert.equal(after401.flagged['q-att-2'], true)

    // Subsequent timer ticks do NOT loop and answer edits remain locked after deadline
    clockMs += 5000
    assert.equal(controller.syncClock().triggeredAutoSubmit, false)
    controller.toggleOption('q-att-1', 'A', false)
    assert.deepEqual(controller.getState().answers['q-att-1'], ['B'])
    assert.equal(submitAttempt, 1)

    // User signs in again in a new tab (within 10m grace period) and clicks Retry Submit
    clockMs = startMs + 11 * 60_000
    await controller.submitExam()

    assert.equal(submitAttempt, 2)
    assert.equal(receivedBodies[1].examToken, session.examToken)
    assert.equal(receivedBodies[1].expectedUserId, SYNTHETIC_USER.userId)
    assert.deepEqual(receivedBodies[1].answers, {
      'q-att-1': ['B'],
      'q-att-2': ['A', 'C'],
    })
    assert.equal(controller.getState().result?.scorePercent, 100)
    assert.equal(controller.getState().storageWarning, false)
    assert.equal(readMockExamSummary(SYNTHETIC_USER.userId, 'exam-att-01', storage)?.attemptsCount, 1)

    // Verify examToken was never persisted to LocalStorage
    assert.equal(JSON.stringify(storage.dump()).includes(session.examToken), false)
    controller.dispose()
  })

  it('prevents cross-account result persistence when another user signs in during recovery, and supports clean unfinished restart without losing previous completed summaries', async () => {
    const startMs = Date.parse('2026-07-01T10:00:00.000Z')
    const storage = createMemoryStorage()

    // Seed an existing completed Mock Exam summary that MUST survive unfinished restarts
    saveMockExamResult(
      SYNTHETIC_USER.userId,
      'exam-att-01',
      makeFakeGradedResult({ scorePercent: 90, submittedAt: '2026-06-30T10:00:00.000Z' }),
      storage,
      '2026-06-30T10:00:00.000Z'
    )

    const session1 = makeFakeSession({ token: 'exam1.sess1.sig01234567890123456789', startedAtMs: startMs })
    const session2 = makeFakeSession({ token: 'exam1.sess2.sig01234567890123456789', startedAtMs: startMs + 60_000 })
    let startCalls = 0
    let onRecordCalls = 0

    const controller = createMockExamController({
      examId: 'exam-att-01',
      expectedUserId: SYNTHETIC_USER.userId,
      now: () => startMs + 30_000,
      onRecordResult: (res) => {
        onRecordCalls += 1
        return saveMockExamResult(SYNTHETIC_USER.userId, 'exam-att-01', res, storage, res.submittedAt)
          .persisted
      },
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('/start')) {
          startCalls += 1
          return new Response(JSON.stringify(startCalls === 1 ? session1 : session2), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        // Simulate server rejecting mismatched account with 403 EXAM_USER_MISMATCH
        return new Response(
          JSON.stringify({
            error: 'This exam belongs to a different account.',
            code: 'EXAM_USER_MISMATCH',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    await controller.startExam()
    controller.toggleOption('q-att-1', 'B', false)
    await controller.submitExam()

    // Rejected cleanly with zero cross-account persistence
    assert.equal(controller.getState().result, null)
    assert.equal(controller.getState().submitErrorCode, 'EXAM_USER_MISMATCH')
    assert.equal(controller.getState().canRetrySubmit, false)
    assert.equal(onRecordCalls, 0)
    assert.equal(readMockExamSummary(SYNTHETIC_USER.userId, 'exam-att-01', storage)?.attemptsCount, 1)

    // Restarting unfinished attempt creates a fresh randomized session and preserves prior completed summary
    await controller.startExam()
    assert.equal(controller.getState().session?.examToken, session2.examToken)
    assert.deepEqual(controller.getState().answers, {})
    assert.equal(controller.getState().error, '')
    assert.equal(readMockExamSummary(SYNTHETIC_USER.userId, 'exam-att-01', storage)?.bestScorePercent, 90)
    assert.equal(readMockExamSummary(SYNTHETIC_USER.userId, 'exam-att-01', storage)?.attemptsCount, 1)

    // Verify 401 parser contract directly
    const parsed401 = parseExamSubmitError(401, { error: 'Authentication required' })
    assert.equal(parsed401.code, 'AUTH_REQUIRED')
    assert.equal(parsed401.retryable, true)

    controller.dispose()
  })
})

describe('Route Handlers - Practice Batch Finish, Check Answer & Mock Exam Auth Recovery Contracts', () => {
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

  it('enforces 401 unauthenticated, 403 cross-account rejection, and 200 same-account grading across Practice and Mock Exam routes', async () => {
    process.env.STUDY_SESSION_SECRET = TEST_SECRET
    process.env.STUDY_NOTION_TOKEN = 'secret_test_only'
    process.env.STUDY_NOTION_USERS_DB_ID = '40000000-0000-4000-8000-000000000001'
    process.env.STUDY_NOTION_EXAMS_DB_ID = '40000000-0000-4000-8000-000000000002'
    process.env.STUDY_NOTION_QUESTIONS_DB_ID = '40000000-0000-4000-8000-000000000003'
    process.env.STUDY_NOTION_CARD_STATES_DB_ID = '40000000-0000-4000-8000-000000000004'
    process.env.STUDY_NOTION_REVIEW_EVENTS_DB_ID = '40000000-0000-4000-8000-000000000005'
    process.env.STUDY_NOTION_BOOKMARKS_DB_ID = '40000000-0000-4000-8000-000000000006'

    const nowSec = Math.floor(Date.now() / 1000)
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
        sub: 'usr-bob-002',
        usr: 'bob',
        role: 'student',
        cv: 1,
        iat: nowSec,
        exp: nowSec + 3600,
      },
      TEST_SECRET
    )

    const questions = buildPracticeQuestions().slice(0, 2)
    const origFetch = globalThis.fetch
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      const bodyStr = typeof init?.body === 'string' ? init.body : ''
      const json = (obj: unknown) =>
        new Response(JSON.stringify(obj), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })

      if (url.includes('/databases/40000000-0000-4000-8000-000000000001') || url.includes('/databases/40000000000040008000000000000001')) {
        return json({ id: '40000000-0000-4000-8000-000000000001', data_sources: [{ id: '40000000-0000-4000-8000-000000000091' }] })
      }
      if (url.includes('/databases/40000000-0000-4000-8000-000000000002') || url.includes('/databases/40000000000040008000000000000002')) {
        return json({ id: '40000000-0000-4000-8000-000000000002', data_sources: [{ id: '40000000-0000-4000-8000-000000000092' }] })
      }
      if (url.includes('/databases/40000000-0000-4000-8000-000000000003') || url.includes('/databases/40000000000040008000000000000003')) {
        return json({ id: '40000000-0000-4000-8000-000000000003', data_sources: [{ id: '40000000-0000-4000-8000-000000000093' }] })
      }

      if (url.includes('40000000-0000-4000-8000-000000000091') || url.includes('40000000000040008000000000000091')) {
        if (!url.includes('/query')) {
          return json({
            id: '40000000-0000-4000-8000-000000000091',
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
        const isBob = bodyStr.includes('usr-bob-002')
        return json({
          results: [
            {
              id: isBob ? 'page-bob' : 'page-alice',
              properties: {
                'User ID': {
                  type: 'title',
                  title: [{ plain_text: isBob ? 'usr-bob-002' : SYNTHETIC_USER.userId }],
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

      if (url.includes('40000000-0000-4000-8000-000000000092') || url.includes('40000000000040008000000000000092')) {
        if (!url.includes('/query')) {
          return json({
            id: '40000000-0000-4000-8000-000000000092',
            object: 'data_source',
            properties: {
              'Exam ID': { type: 'title' },
              Title: { type: 'rich_text' },
              Description: { type: 'rich_text' },
              'Certification Category': { type: 'select' },
              'Question Count': { type: 'number' },
              Status: { type: 'select' },
            },
          })
        }
        return json({
          results: [
            {
              id: 'page-exam-att',
              properties: {
                'Exam ID': { type: 'title', title: [{ plain_text: 'exam-att-01' }] },
                Title: { type: 'rich_text', rich_text: [{ plain_text: 'CSA Attempt Set' }] },
                Description: { type: 'rich_text', rich_text: [{ plain_text: 'Desc' }] },
                'Certification Category': { type: 'select', select: { name: 'CSA' } },
                'Question Count': { type: 'number', number: 2 },
                Status: { type: 'select', select: { name: 'published' } },
              },
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }

      if (url.includes('40000000-0000-4000-8000-000000000093') || url.includes('40000000000040008000000000000093')) {
        if (!url.includes('/query')) {
          return json({
            id: '40000000-0000-4000-8000-000000000093',
            object: 'data_source',
            properties: {
              'Question ID': { type: 'title' },
              'Exam ID': { type: 'rich_text' },
              'Question Text': { type: 'rich_text' },
              'Question Type': { type: 'select' },
              'Options JSON': { type: 'rich_text' },
              'Correct Option IDs': { type: 'rich_text' },
              Explanation: { type: 'rich_text' },
              'Image Refs JSON': { type: 'rich_text' },
              Topic: { type: 'select' },
              Status: { type: 'select' },
              'Content Version': { type: 'number' },
            },
          })
        }
        return json({
          results: questions.map((q) => ({
            id: `page-${q.questionId}`,
            properties: mapStudyQuestionToNotionProperties(q),
          })),
          has_more: false,
          next_cursor: null,
        })
      }

      throw new Error(`Unexpected fetch URL: ${url}`)
    }) as typeof fetch

    try {
      const cookieName = getStudySessionCookieName()
      const baseHeaders = {
        Origin: 'http://localhost:3000',
        Host: 'localhost:3000',
        'Content-Type': 'application/json',
      }
      const aliceHeaders = { ...baseHeaders, Cookie: `${cookieName}=${aliceToken}` }
      const bobHeaders = { ...baseHeaders, Cookie: `${cookieName}=${bobToken}` }

      const aliceExamToken = signCustomExamToken(
        {
          sub: SYNTHETIC_USER.userId,
          examId: 'exam-att-01',
          questionIds: ['q-att-1', 'q-att-2'],
          optionOrders: [
            ['A', 'B'],
            ['A', 'B', 'C'],
          ],
          contentVersions: [1, 2],
          iat: nowSec - 60,
          exp: nowSec + 3600,
        },
        TEST_SECRET
      )

      // 1. Unauthenticated (no cookie) -> 401 across Practice finish and Mock Exam submit
      const unauthPractice = await practiceFinishPost(
        new Request('http://localhost:3000/api/study/practice/finish', {
          method: 'POST',
          headers: baseHeaders,
          body: JSON.stringify({ examId: 'exam-att-01', answers: { 'q-att-1': ['B'] } }),
        })
      )
      assert.equal(unauthPractice.status, 401)

      const unauthExam = await examSubmitPost(
        new Request('http://localhost:3000/api/study/exams/submit', {
          method: 'POST',
          headers: baseHeaders,
          body: JSON.stringify({ examToken: aliceExamToken, answers: { 'q-att-1': ['B'] } }),
        })
      )
      assert.equal(unauthExam.status, 401)

      // 2. Cross-account (Bob submits Alice's expectedUserId / examToken) -> 403
      const bobPracticeCheck = await practiceCheckPost(
        new Request('http://localhost:3000/api/study/practice/check', {
          method: 'POST',
          headers: bobHeaders,
          body: JSON.stringify({
            questionId: 'q-att-1',
            selectedOptionIds: ['B'],
            expectedUserId: SYNTHETIC_USER.userId,
          }),
        })
      )
      assert.equal(bobPracticeCheck.status, 403)
      assert.equal(((await bobPracticeCheck.json()) as { code?: string }).code, 'ACCOUNT_MISMATCH')

      const bobPracticeFinish = await practiceFinishPost(
        new Request('http://localhost:3000/api/study/practice/finish', {
          method: 'POST',
          headers: bobHeaders,
          body: JSON.stringify({
            examId: 'exam-att-01',
            expectedUserId: SYNTHETIC_USER.userId,
            answers: { 'q-att-1': ['B'] },
          }),
        })
      )
      assert.equal(bobPracticeFinish.status, 403)
      assert.equal(((await bobPracticeFinish.json()) as { code?: string }).code, 'ACCOUNT_MISMATCH')

      const bobExamSubmit = await examSubmitPost(
        new Request('http://localhost:3000/api/study/exams/submit', {
          method: 'POST',
          headers: bobHeaders,
          body: JSON.stringify({
            examToken: aliceExamToken,
            expectedUserId: SYNTHETIC_USER.userId,
            answers: { 'q-att-1': ['B'] },
          }),
        })
      )
      assert.equal(bobExamSubmit.status, 403)
      assert.equal(((await bobExamSubmit.json()) as { code?: string }).code, 'EXAM_USER_MISMATCH')

      // 3. Same-account reauthentication (Alice retries) -> 200 with accurate summary & userId
      const alicePracticeFinish = await practiceFinishPost(
        new Request('http://localhost:3000/api/study/practice/finish', {
          method: 'POST',
          headers: aliceHeaders,
          body: JSON.stringify({
            examId: 'exam-att-01',
            expectedUserId: SYNTHETIC_USER.userId,
            answers: { 'q-att-1': ['B'] }, // Q2 skipped
          }),
        })
      )
      assert.equal(alicePracticeFinish.status, 200)
      const pfJson = (await alicePracticeFinish.json()) as {
        userId: string
        answeredCount: number
        skippedCount: number
        correctCount: number
        accuracyPercent: number
      }
      assert.equal(pfJson.userId, SYNTHETIC_USER.userId)
      assert.equal(pfJson.answeredCount, 1)
      assert.equal(pfJson.skippedCount, 1)
      assert.equal(pfJson.correctCount, 1)
      assert.equal(pfJson.accuracyPercent, 100)

      const aliceExamSubmit = await examSubmitPost(
        new Request('http://localhost:3000/api/study/exams/submit', {
          method: 'POST',
          headers: aliceHeaders,
          body: JSON.stringify({
            examToken: aliceExamToken,
            expectedUserId: SYNTHETIC_USER.userId,
            answers: { 'q-att-1': ['B'], 'q-att-2': ['A', 'C'] },
          }),
        })
      )
      assert.equal(aliceExamSubmit.status, 200)
      const examJson = (await aliceExamSubmit.json()) as {
        userId: string
        scorePercent: number
      }
      assert.equal(examJson.userId, SYNTHETIC_USER.userId)
      assert.equal(examJson.scorePercent, 100)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
