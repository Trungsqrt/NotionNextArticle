import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import type { ExamCollection, StudyQuestion, StudyUser } from '../../lib/study/types'
import {
  DataIntegrityError,
  type StudyRepositories,
} from '../../lib/study/repositories'
import {
  ExamSubmissionError,
  startExamSession,
  submitExamSession,
  type GradedExamResult,
  type StartedExamSession,
} from '../../lib/study/services/exam-service'
import {
  computeRemainingSeconds,
  createMockExamController,
  isExamDeadlineReached,
  parseExamSubmitError,
} from '../../lib/study/exam-session'
import { clearStudyContentCache } from '../../lib/study/cache/content-cache'
import { createNotionQuestionBankRepository } from '../../lib/study/repositories/question-repo'
import type { StudyNotionClient, NotionPageRecord } from '../../lib/study/notion-client'
import { mapStudyQuestionToNotionProperties } from '../../lib/study/repositories/mappers'
import { signSessionToken } from '../../lib/study/auth/crypto'
import {
  clearStudyUserStatusCache,
  getStudySessionCookieName,
} from '../../lib/study/auth/session'
import { clearAllStudyRateLimits } from '../../lib/study/auth/security'
import { POST as submitRoutePost } from '../../app/api/study/exams/submit/route'
import { SYNTHETIC_EXAM, SYNTHETIC_USER } from './fixtures/synthetic-study-data'

const TEST_SECRET = 'task-b-mock-exam-reliability-secret-0123456789'

function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (1664525 * state + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

function buildQuestions(): StudyQuestion[] {
  return [
    {
      questionId: 'q-rel-1',
      examId: 'exam-rel-01',
      questionText: 'Which table is the base for task records?',
      questionType: 'single_choice',
      options: [
        { id: 'A', text: 'Incident', feedback: 'Extends Task.' },
        { id: 'B', text: 'Task', feedback: 'Base table.' },
        { id: 'C', text: 'Problem', feedback: 'Extends Task.' },
        { id: 'D', text: 'Change', feedback: 'Extends Task.' },
      ],
      correctOptionIds: ['B'],
      explanation: 'Task is the base table.',
      imageRefs: [],
      topic: 'Data Schema',
      status: 'published',
      contentVersion: 1,
    },
    {
      questionId: 'q-rel-2',
      examId: 'exam-rel-01',
      questionText: 'Select two server-side automation tools.',
      questionType: 'multi_select',
      options: [
        { id: 'A', text: 'Business Rule' },
        { id: 'B', text: 'Client Script' },
        { id: 'C', text: 'Flow Designer' },
        { id: 'D', text: 'UI Policy' },
      ],
      correctOptionIds: ['A', 'C'],
      explanation: 'Business Rules and Flow Designer execute server-side.',
      imageRefs: [],
      topic: 'Automation',
      status: 'published',
      contentVersion: 2,
    },
    {
      questionId: 'q-rel-3',
      examId: 'exam-rel-01',
      questionText: 'Which role grants full administrative privileges?',
      questionType: 'single_choice',
      options: [
        { id: 'A', text: 'itil' },
        { id: 'B', text: 'admin' },
        { id: 'C', text: 'catalog_admin' },
        { id: 'D', text: 'knowledge_admin' },
      ],
      correctOptionIds: ['B'],
      explanation: 'admin grants full administrative access.',
      imageRefs: [],
      topic: 'Security',
      status: 'published',
      contentVersion: 1,
    },
  ]
}

function createMutableExamRepos(initialQuestions: StudyQuestion[] = buildQuestions()) {
  let exam: ExamCollection | null = {
    ...SYNTHETIC_EXAM,
    examId: 'exam-rel-01',
    title: 'CSA Mock Exam Reliability Suite',
    questionCount: initialQuestions.length,
    status: 'published',
  }
  let questions: StudyQuestion[] = initialQuestions.map((q) => ({
    ...q,
    options: q.options.map((o) => ({ ...o })),
    correctOptionIds: [...q.correctOptionIds],
  }))
  const users = new Map<string, StudyUser>([[SYNTHETIC_USER.userId, { ...SYNTHETIC_USER }]])
  let bypassCacheSeenOnQuestions = false
  let bypassCacheSeenOnExam = false
  let injectedQuestionError: Error | null = null

  const repos: StudyRepositories = {
    users: {
      async findByUsername(username) {
        const u = username.trim().toLowerCase()
        for (const v of users.values()) if (v.username === u) return { ...v }
        return null
      },
      async findByUserId(userId) {
        const v = users.get(userId)
        return v ? { ...v } : null
      },
      async upsert(user) {
        users.set(user.userId, { ...user })
        return { ...user }
      },
    },
    exams: {
      async findByExamId(examId, opts) {
        if (opts?.bypassCache) bypassCacheSeenOnExam = true
        return exam && exam.examId === examId ? { ...exam } : null
      },
      async list(opts) {
        if (!exam) return []
        return !opts?.status || exam.status === opts.status ? [{ ...exam }] : []
      },
      async upsert(next) {
        exam = { ...next }
        return { ...next }
      },
    },
    questions: {
      async findByQuestionId(questionId) {
        return questions.find((q) => q.questionId === questionId) ?? null
      },
      async listByExamId(examId, opts) {
        return questions.filter(
          (q) => q.examId === examId && (!opts?.status || q.status === opts.status)
        )
      },
      async listByQuestionIds(ids, opts) {
        if (opts?.bypassCache) bypassCacheSeenOnQuestions = true
        if (injectedQuestionError) throw injectedQuestionError
        const idSet = new Set(ids)
        return questions.filter((q) => idSet.has(q.questionId))
      },
      async upsert(q) {
        questions = questions.filter((existing) => existing.questionId !== q.questionId)
        questions.push(q)
        return q
      },
    },
    cardStates: {
      async findByUserAndQuestion() {
        return null
      },
      async listByUser() {
        return []
      },
      async listDueByUser() {
        return []
      },
      async save(s) {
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
        return []
      },
      async appendIfNotExists(e) {
        return { event: e, created: true }
      },
    },
  }

  return {
    repos,
    getExam: () => exam,
    setExam: (next: ExamCollection | null) => {
      exam = next
    },
    getQuestions: () => questions,
    setQuestions: (next: StudyQuestion[]) => {
      questions = next
    },
    setInjectedQuestionError: (err: Error | null) => {
      injectedQuestionError = err
    },
    wasCacheBypassed: () => ({
      exam: bypassCacheSeenOnExam,
      questions: bypassCacheSeenOnQuestions,
    }),
  }
}

function makeFakeStartedSession(overrides?: {
  token?: string
  startedAtMs?: number
  durationMinutes?: number
}): StartedExamSession {
  const startedAtMs = overrides?.startedAtMs ?? Date.parse('2026-06-01T10:00:00.000Z')
  const durationMinutes = overrides?.durationMinutes ?? 10
  const expiresAtMs = startedAtMs + durationMinutes * 60_000
  return {
    exam: {
      ...SYNTHETIC_EXAM,
      examId: 'exam-rel-01',
      title: 'CSA Mock Exam',
      questionCount: 2,
      status: 'published',
    },
    examToken: overrides?.token ?? 'exam1.fakeTokenPayload.fakeSignature0123456789',
    startedAt: new Date(startedAtMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    durationMinutes,
    questions: buildQuestions()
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

function makeFakeGradedResult(examId: string = 'exam-rel-01', scorePercent: number = 100): GradedExamResult {
  return {
    examId,
    submittedAt: '2026-06-01T10:10:00.000Z',
    totalQuestions: 2,
    correctCount: scorePercent === 100 ? 2 : 1,
    incorrectCount: scorePercent === 100 ? 0 : 1,
    skippedCount: 0,
    scorePercent,
    passed: scorePercent >= 70,
    passThresholdPercent: 70,
    topicBreakdown: [],
    reviewItems: [],
  }
}

function signCustomExamToken(payload: Record<string, unknown>, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const input = `exam1.${encoded}`
  const sig = createHmac('sha256', secret).update(input).digest().toString('base64url')
  return `${input}.${sig}`
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Task B1 - Countdown Timer Drift & Deadline Locking', () => {
  it('recalculates remaining time from absolute expiresAt across delayed callbacks, background tabs, and sleep, and clamps at 0', () => {
    const startMs = Date.parse('2026-06-01T10:00:00.000Z')
    const expiresAt = new Date(startMs + 10 * 60_000).toISOString() // 10:10:00.000Z

    // Exact start
    assert.equal(computeRemainingSeconds(expiresAt, startMs), 600)
    assert.equal(isExamDeadlineReached(expiresAt, startMs), false)

    // Delayed timer callback (browser throttled 1s interval to 17.4s)
    assert.equal(computeRemainingSeconds(expiresAt, startMs + 17_400), 583)

    // 500ms before deadline must still show 1s and NOT reach deadline early
    assert.equal(computeRemainingSeconds(expiresAt, startMs + 599_500), 1)
    assert.equal(isExamDeadlineReached(expiresAt, startMs + 599_500), false)

    // Exact deadline
    assert.equal(computeRemainingSeconds(expiresAt, startMs + 600_000), 0)
    assert.equal(isExamDeadlineReached(expiresAt, startMs + 600_000), true)

    // Device sleep for 2 hours past deadline clamps cleanly to 0
    assert.equal(computeRemainingSeconds(expiresAt, startMs + 2 * 3600_000), 0)
    assert.equal(isExamDeadlineReached(expiresAt, startMs + 2 * 3600_000), true)
  })

  it('syncs immediately after simulated background tab / sleep jump, reaches deadline once, and locks answer/flag edits after deadline', async () => {
    const startMs = Date.parse('2026-06-01T10:00:00.000Z')
    let clockMs = startMs
    const session = makeFakeStartedSession({ startedAtMs: startMs, durationMinutes: 10 })
    let submitCalls = 0
    const submitDeferred = createDeferred<Response>()

    const controller = createMockExamController({
      examId: 'exam-rel-01',
      now: () => clockMs,
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('/start')) {
          return new Response(JSON.stringify(session), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        submitCalls += 1
        return submitDeferred.promise
      }) as typeof fetch,
    })

    await controller.startExam()
    assert.equal(controller.getState().remainingSeconds, 600)

    // User answers Q1 and flags Q2 before deadline
    controller.toggleOption('q-rel-1', 'B', false)
    controller.toggleFlag('q-rel-2')
    assert.deepEqual(controller.getState().answers['q-rel-1'], ['B'])
    assert.equal(controller.getState().flagged['q-rel-2'], true)

    // Simulate background tab for 6 minutes (no ticks fired in between)
    clockMs = startMs + 6 * 60_000
    const midSync = controller.syncClock()
    assert.equal(midSync.remainingSeconds, 240)
    assert.equal(midSync.deadlineReached, false)
    assert.equal(midSync.triggeredAutoSubmit, false)
    assert.equal(submitCalls, 0)

    // Simulate device sleep jumping 5 minutes past deadline
    clockMs = startMs + 15 * 60_000
    const wakeSync = controller.syncClock()
    assert.equal(wakeSync.remainingSeconds, 0)
    assert.equal(wakeSync.deadlineReached, true)
    assert.equal(wakeSync.shouldStopTimer, true)
    assert.equal(wakeSync.triggeredAutoSubmit, true)
    assert.equal(submitCalls, 1)

    // Subsequent syncClock calls (e.g., focus + visibilitychange firing back-to-back) never re-trigger
    const secondWake = controller.syncClock()
    assert.equal(secondWake.triggeredAutoSubmit, false)
    assert.equal(submitCalls, 1)

    // Fail the auto-submit so we're in the post-deadline retry state
    submitDeferred.resolve(
      new Response(JSON.stringify({ error: 'Temporary outage' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    await new Promise((r) => setTimeout(r, 0))

    assert.equal(controller.getState().submitting, false)
    assert.equal(controller.getState().deadlineReached, true)
    assert.equal(controller.getState().canRetrySubmit, true)

    // Attempting to modify answers or flags after deadline while awaiting retry is blocked
    controller.toggleOption('q-rel-1', 'A', false)
    controller.toggleOption('q-rel-2', 'A', true)
    controller.toggleFlag('q-rel-2')
    assert.deepEqual(controller.getState().answers['q-rel-1'], ['B'])
    assert.equal(controller.getState().answers['q-rel-2'], undefined)
    assert.equal(controller.getState().flagged['q-rel-2'], true)

    controller.dispose()
  })
})

describe('Task B2 - Auto-Submit Retry Loop Prevention, Concurrency & Expired Handling', () => {
  it('triggers auto-submit at most once on failure, preserves answers & flags, and allows explicit manual retry to succeed', async () => {
    const startMs = Date.parse('2026-06-01T10:00:00.000Z')
    let clockMs = startMs
    const session = makeFakeStartedSession({ startedAtMs: startMs, durationMinutes: 5 })
    const submittedPayloads: Array<{ examToken: string; answers: Record<string, string[]> }> = []
    const recordedResults: GradedExamResult[] = []
    let failFirstSubmit = true

    const controller = createMockExamController({
      examId: 'exam-rel-01',
      now: () => clockMs,
      onRecordResult: (graded) => recordedResults.push(graded),
      fetchImpl: (async (url: unknown, init?: RequestInit) => {
        if (String(url).includes('/start')) {
          return new Response(JSON.stringify(session), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        submittedPayloads.push(JSON.parse(String(init?.body)))
        if (failFirstSubmit) {
          failFirstSubmit = false
          return new Response(JSON.stringify({ error: 'Unable to grade exam right now.' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return new Response(JSON.stringify(makeFakeGradedResult('exam-rel-01', 100)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as typeof fetch,
    })

    await controller.startExam()
    controller.toggleOption('q-rel-1', 'B', false)
    controller.toggleOption('q-rel-2', 'A', true)
    controller.toggleOption('q-rel-2', 'C', true)
    controller.toggleFlag('q-rel-1')

    // Hit deadline -> auto-submit fires once and fails with 503
    clockMs = startMs + 5 * 60_000
    controller.syncClock()
    await new Promise((r) => setTimeout(r, 10))

    assert.equal(submittedPayloads.length, 1)
    assert.equal(controller.getState().submitting, false)
    assert.equal(controller.getState().result, null)
    assert.equal(controller.getState().canRetrySubmit, true)
    assert.equal(controller.getState().submitErrorCode, 'TRANSIENT')

    // Repeated clock ticks after failed auto-submit NEVER cause a retry loop
    for (let i = 0; i < 10; i++) {
      clockMs += 1000
      const res = controller.syncClock()
      assert.equal(res.triggeredAutoSubmit, false)
    }
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(submittedPayloads.length, 1)

    // Answers & flags remain completely intact
    assert.deepEqual(controller.getState().answers, {
      'q-rel-1': ['B'],
      'q-rel-2': ['A', 'C'],
    })
    assert.equal(controller.getState().flagged['q-rel-1'], true)

    // Explicit manual retry submits the exact preserved answers without restarting the exam
    await controller.submitExam()
    assert.equal(submittedPayloads.length, 2)
    assert.deepEqual(submittedPayloads[1].answers, {
      'q-rel-1': ['B'],
      'q-rel-2': ['A', 'C'],
    })
    assert.equal(controller.getState().result?.scorePercent, 100)
    assert.equal(recordedResults.length, 1)

    controller.dispose()
  })

  it('prevents duplicate requests on simultaneous manual and automatic submission at the deadline', async () => {
    const startMs = Date.parse('2026-06-01T10:00:00.000Z')
    let clockMs = startMs
    const session = makeFakeStartedSession({ startedAtMs: startMs, durationMinutes: 5 })
    let submitCount = 0
    const deferred = createDeferred<Response>()

    const controller = createMockExamController({
      examId: 'exam-rel-01',
      now: () => clockMs,
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('/start')) {
          return new Response(JSON.stringify(session), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        submitCount += 1
        return deferred.promise
      }) as typeof fetch,
    })

    await controller.startExam()
    controller.toggleOption('q-rel-1', 'B', false)

    // Move clock to exact deadline and trigger manual submit + timer sync simultaneously
    clockMs = startMs + 5 * 60_000
    const manualPromise = controller.submitExam()
    const syncOutcome = controller.syncClock()
    const secondManualPromise = controller.submitExam()

    assert.equal(syncOutcome.triggeredAutoSubmit, false)
    assert.equal(submitCount, 1)

    deferred.resolve(
      new Response(JSON.stringify(makeFakeGradedResult('exam-rel-01', 50)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    await Promise.all([manualPromise, secondManualPromise])

    assert.equal(submitCount, 1)
    assert.equal(controller.getState().result?.scorePercent, 50)
    controller.dispose()
  })

  it('surfaces expired exam token errors as non-retryable recoverable UI state without looping', async () => {
    const startMs = Date.parse('2026-06-01T10:00:00.000Z')
    let clockMs = startMs
    const session = makeFakeStartedSession({ startedAtMs: startMs, durationMinutes: 5 })
    let submitCount = 0

    const controller = createMockExamController({
      examId: 'exam-rel-01',
      now: () => clockMs,
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('/start')) {
          return new Response(JSON.stringify(session), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        submitCount += 1
        return new Response(
          JSON.stringify({
            error: 'Exam session has expired past the submission grace period. Please start a new attempt.',
            code: 'EXAM_EXPIRED',
          }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        )
      }) as typeof fetch,
    })

    await controller.startExam()
    controller.toggleOption('q-rel-1', 'B', false)

    // Jump 20 minutes past deadline (past 10-minute server grace window)
    clockMs = startMs + 25 * 60_000
    controller.syncClock()
    await new Promise((r) => setTimeout(r, 10))

    const st = controller.getState()
    assert.equal(submitCount, 1)
    assert.equal(st.submitErrorCode, 'EXAM_EXPIRED')
    assert.equal(st.canRetrySubmit, false)
    assert.match(st.error, /expired/i)
    assert.deepEqual(st.answers['q-rel-1'], ['B'])

    // Further submitExam() calls are ignored for terminal EXAM_EXPIRED (user must start new exam)
    await controller.submitExam()
    assert.equal(submitCount, 1)

    // Error parser handles terminal and transient codes cleanly
    assert.equal(parseExamSubmitError(409, { code: 'EXAM_QUESTIONS_CHANGED', error: 'Changed' }).retryable, false)
    assert.equal(parseExamSubmitError(503, { error: 'Service unavailable' }).retryable, true)

    controller.dispose()
  })
})

describe('Task B3 - Retake Session Teardown & Stale Response Protection', () => {
  it('clears the obsolete session immediately on Retake so a failed Retake never reactivates or auto-submits the old session', async () => {
    const startMs = Date.parse('2026-06-01T10:00:00.000Z')
    let clockMs = startMs
    const oldSession = makeFakeStartedSession({
      token: 'exam1.oldSessionToken.sig01234567890123456789',
      startedAtMs: startMs,
      durationMinutes: 5,
    })
    let startCalls = 0
    let submitCalls = 0

    const controller = createMockExamController({
      examId: 'exam-rel-01',
      now: () => clockMs,
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('/start')) {
          startCalls += 1
          if (startCalls === 1) {
            return new Response(JSON.stringify(oldSession), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          return new Response(JSON.stringify({ error: 'Temporary Notion error' }), {
            status: 503,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        submitCalls += 1
        return new Response(JSON.stringify(makeFakeGradedResult('exam-rel-01', 100)), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }) as typeof fetch,
    })

    // Complete attempt 1
    await controller.startExam()
    controller.toggleOption('q-rel-1', 'B', false)
    await controller.submitExam()
    assert.equal(controller.getState().result?.scorePercent, 100)
    assert.equal(submitCalls, 1)

    // Advance clock past attempt 1's expiry, then trigger Retake which fails
    clockMs = startMs + 10 * 60_000
    await controller.startExam()

    const st = controller.getState()
    assert.equal(st.loading, false)
    assert.equal(st.session, null)
    assert.equal(st.result, null)
    assert.deepEqual(st.answers, {})
    assert.deepEqual(st.flagged, {})
    assert.equal(st.remainingSeconds, 0)
    assert.match(st.error, /Temporary Notion error/i)

    // Clock sync after failed retake must NOT reactivate or auto-submit old session
    const syncAfterFail = controller.syncClock()
    assert.equal(syncAfterFail.triggeredAutoSubmit, false)
    assert.equal(submitCalls, 1)

    controller.dispose()
  })

  it('ignores out-of-order stale start and submit responses during rapid Retake actions', async () => {
    const startMs = Date.parse('2026-06-01T10:00:00.000Z')
    const sessionA = makeFakeStartedSession({
      token: 'exam1.sessionA.sig01234567890123456789',
      startedAtMs: startMs,
      durationMinutes: 10,
    })
    const sessionB = makeFakeStartedSession({
      token: 'exam1.sessionB.sig01234567890123456789',
      startedAtMs: startMs + 5000,
      durationMinutes: 10,
    })
    const start1 = createDeferred<Response>()
    const start2 = createDeferred<Response>()
    const staleSubmit = createDeferred<Response>()
    let startCall = 0
    const recordedResults: GradedExamResult[] = []

    // Deliberately ignore AbortSignal in mock fetch to prove sequence fencing alone blocks stale responses
    const controller = createMockExamController({
      examId: 'exam-rel-01',
      now: () => startMs + 5000,
      onRecordResult: (r) => recordedResults.push(r),
      fetchImpl: (async (url: unknown) => {
        if (String(url).includes('/start')) {
          startCall += 1
          if (startCall === 1) return start1.promise
          if (startCall === 2) return start2.promise
          return new Response(JSON.stringify(sessionB), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          })
        }
        return staleSubmit.promise
      }) as typeof fetch,
    })

    // Fire two rapid Retake requests: #2 resolves FIRST, #1 resolves LATE
    const p1 = controller.startExam()
    const p2 = controller.startExam()

    start2.resolve(
      new Response(JSON.stringify(sessionB), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    await p2
    assert.equal(controller.getState().session?.examToken, sessionB.examToken)

    // Stale start #1 resolves late -> MUST NOT overwrite sessionB
    start1.resolve(
      new Response(JSON.stringify(sessionA), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    await p1
    assert.equal(controller.getState().session?.examToken, sessionB.examToken)

    // Start submitting sessionB, then immediately trigger Retake (#3) before submit resolves
    const pendingSubmit = controller.submitExam()
    await controller.startExam()
    assert.equal(controller.getState().result, null)

    // Late submit response from previous session resolves -> MUST NOT set result or record local progress
    staleSubmit.resolve(
      new Response(JSON.stringify(makeFakeGradedResult('exam-rel-01', 100)), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    await pendingSubmit

    assert.equal(controller.getState().result, null)
    assert.equal(recordedResults.length, 0)
    controller.dispose()
  })
})

describe('Task B4 - Server-Side Grading Integrity & Legacy Token Compatibility', () => {
  it('refuses to inflate score when any session question is missing, unpublished, moved, invalid, duplicate, or modified', async () => {
    const nowSec = 1_772_359_200
    const harness = createMutableExamRepos()

    const started = await startExamSession(
      {
        userId: SYNTHETIC_USER.userId,
        examId: 'exam-rel-01',
        durationMinutes: 60,
        sessionSecret: TEST_SECRET,
        nowSec,
        random: createSeededRandom(99),
      },
      harness.repos
    )
    assert.ok(started)
    assert.equal(started.questions.length, 3)

    // 1. Missing question MUST NOT silently drop denominator from 3 -> 2 (which would inflate 2/2 = 100%)
    harness.setQuestions(buildQuestions().filter((q) => q.questionId !== 'q-rel-3'))
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: { 'q-rel-1': ['B'], 'q-rel-2': ['A', 'C'] },
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_QUESTIONS_MISSING' &&
        err.status === 409
    )
    assert.deepEqual(harness.wasCacheBypassed(), { exam: true, questions: true })

    // 2. Unpublished (draft) question rejected
    const withDraft = buildQuestions()
    withDraft[2].status = 'draft'
    harness.setQuestions(withDraft)
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_QUESTIONS_UNPUBLISHED' &&
        err.status === 409
    )

    // 3. Retired question rejected
    const withRetired = buildQuestions()
    withRetired[1].status = 'retired'
    harness.setQuestions(withRetired)
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_QUESTIONS_UNPUBLISHED' &&
        err.status === 409
    )

    // 4. Question moved to another exam (exam membership violation) rejected
    const movedExam = buildQuestions()
    movedExam[0].examId = 'exam-other-99'
    harness.setQuestions(movedExam)
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_QUESTIONS_MISMATCH' &&
        err.status === 409
    )

    // 5. contentVersion bumped between start and submit rejected
    const versionBumped = buildQuestions()
    versionBumped[1].contentVersion = 3 // was 2 at start
    harness.setQuestions(versionBumped)
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_QUESTIONS_CHANGED' &&
        err.status === 409
    )

    // 6. Option IDs modified even without bumping contentVersion rejected
    const optionsChanged = buildQuestions()
    optionsChanged[0].options = optionsChanged[0].options.filter((o) => o.id !== 'D')
    harness.setQuestions(optionsChanged)
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_QUESTIONS_CHANGED' &&
        err.status === 409
    )

    // 7. Invalid/corrupted question record rejected (both schema invalid & DataIntegrityError)
    const invalidQuestion = buildQuestions()
    invalidQuestion[0].correctOptionIds = ['Z'] // not in options
    harness.setQuestions(invalidQuestion)
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_QUESTIONS_INVALID' &&
        err.status === 409
    )

    harness.setQuestions(buildQuestions())
    harness.setInjectedQuestionError(new DataIntegrityError('Corrupted Options JSON'))
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_QUESTIONS_INVALID' &&
        err.status === 409
    )
    harness.setInjectedQuestionError(null)

    // 8. Duplicate question rows returned by repo rejected
    const withDuplicate = [...buildQuestions(), { ...buildQuestions()[0] }]
    harness.setQuestions(withDuplicate)
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_QUESTIONS_INVALID' &&
        err.status === 409
    )

    // 9. Parent exam unpublished during attempt rejected
    harness.setQuestions(buildQuestions())
    harness.setExam({ ...harness.getExam()!, status: 'draft' })
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: started.examToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 120,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_UNAVAILABLE' &&
        err.status === 409
    )
  })

  it('preserves compatibility with legacy signed exam tokens (without contentVersions) and enforces the 10-minute grace period', async () => {
    const nowSec = 1_772_359_200
    const harness = createMutableExamRepos()

    // Legacy token issued prior to Task B: has questionIds & optionOrders, NO contentVersions
    const legacyToken = signCustomExamToken(
      {
        sub: SYNTHETIC_USER.userId,
        examId: 'exam-rel-01',
        questionIds: ['q-rel-2', 'q-rel-1', 'q-rel-3'],
        optionOrders: [
          ['C', 'A', 'D', 'B'],
          ['D', 'B', 'A', 'C'],
          ['B', 'A', 'C', 'D'],
        ],
        iat: nowSec,
        exp: nowSec + 70 * 60, // 60m exam + 10m grace
      },
      TEST_SECRET
    )

    // Valid within grace window (69m after start)
    const graded = await submitExamSession(
      {
        userId: SYNTHETIC_USER.userId,
        examToken: legacyToken,
        answers: {
          'q-rel-1': ['B'],
          'q-rel-2': ['C', 'A'],
          'q-rel-3': ['B'],
        },
        sessionSecret: TEST_SECRET,
        nowSec: nowSec + 69 * 60,
      },
      harness.repos
    )
    assert.equal(graded.totalQuestions, 3)
    assert.equal(graded.correctCount, 3)
    assert.equal(graded.scorePercent, 100)
    assert.deepEqual(
      graded.reviewItems.map((r) => r.questionId),
      ['q-rel-2', 'q-rel-1', 'q-rel-3']
    )
    assert.deepEqual(
      graded.reviewItems[0].prompt.options.map((o) => o.id),
      ['C', 'A', 'D', 'B']
    )

    // Past 10-minute grace window -> EXAM_EXPIRED
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: legacyToken,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 70 * 60 + 1,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_EXPIRED' &&
        err.status === 400
    )

    // Legacy token still rejects tampered contentVersions if injected without valid HMAC
    const started = await startExamSession(
      {
        userId: SYNTHETIC_USER.userId,
        examId: 'exam-rel-01',
        sessionSecret: TEST_SECRET,
        nowSec,
        random: createSeededRandom(5),
      },
      harness.repos
    )
    assert.ok(started)
    const parts = started.examToken.split('.')
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    assert.ok(Array.isArray(payload.contentVersions))
    payload.contentVersions[0] = 999
    const tampered = `${parts[0]}.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.${parts[2]}`
    await assert.rejects(
      () =>
        submitExamSession(
          {
            userId: SYNTHETIC_USER.userId,
            examToken: tampered,
            answers: {},
            sessionSecret: TEST_SECRET,
            nowSec: nowSec + 10,
          },
          harness.repos
        ),
      (err: unknown) =>
        err instanceof ExamSubmissionError &&
        err.code === 'EXAM_TOKEN_INVALID' &&
        /Invalid exam session token/.test(err.message)
    )
  })

  it('bypasses stale 5-minute content cache during grading and evicts deleted/unpublished questions', async () => {
    clearStudyContentCache()
    const liveQuestions = new Map<string, StudyQuestion>(
      buildQuestions().map((q) => [q.questionId, { ...q }])
    )
    let notionQueries = 0

    const fakeClient: StudyNotionClient = {
      async queryDatabaseAll(_dbId, opts) {
        notionQueries += 1
        const filter = opts?.filter as
          | { property?: string; title?: { equals?: string }; or?: Array<{ title?: { equals?: string } }>; and?: unknown[] }
          | undefined
        const requestedIds = new Set<string>()
        if (filter?.title?.equals) requestedIds.add(filter.title.equals)
        if (Array.isArray(filter?.or)) {
          for (const f of filter.or) {
            if (f.title?.equals) requestedIds.add(f.title.equals)
          }
        }
        const matched =
          requestedIds.size > 0
            ? [...liveQuestions.values()].filter((q) => requestedIds.has(q.questionId))
            : [...liveQuestions.values()]
        return matched.map(
          (q): NotionPageRecord => ({
            id: `page-${q.questionId}`,
            properties: mapStudyQuestionToNotionProperties(q),
            last_edited_time: '2026-06-01T10:00:00.000Z',
          })
        )
      },
      async createPage() {
        throw new Error('not used')
      },
      async updatePage() {
        throw new Error('not used')
      },
      async retrievePage() {
        throw new Error('not used')
      },
    }

    const repo = createNotionQuestionBankRepository(fakeClient, 'db-questions', {
      useContentCache: true,
    })

    // Warm cache via listByExamId
    const initial = await repo.listByExamId('exam-rel-01', { status: 'published' })
    assert.equal(initial.length, 3)
    assert.equal(notionQueries, 1)

    // Delete q-rel-3 and bump q-rel-1 contentVersion directly in Notion (without calling repo.upsert)
    liveQuestions.delete('q-rel-3')
    liveQuestions.get('q-rel-1')!.contentVersion = 5

    // Normal cached read still hits memory
    const cachedHit = await repo.listByQuestionIds(['q-rel-1', 'q-rel-3'])
    assert.equal(cachedHit.length, 2)
    assert.equal(notionQueries, 1)

    // Grading read with bypassCache queries Notion live, sees deletion & new contentVersion, and evicts deleted entry
    const fresh = await repo.listByQuestionIds(['q-rel-1', 'q-rel-2', 'q-rel-3'], {
      bypassCache: true,
    })
    assert.equal(notionQueries, 2)
    assert.equal(fresh.length, 2)
    assert.equal(fresh.find((q) => q.questionId === 'q-rel-1')?.contentVersion, 5)
    assert.equal(fresh.find((q) => q.questionId === 'q-rel-3'), undefined)

    // Subsequent lookup for deleted q-rel-3 no longer returns stale cached copy
    const afterEvict = await repo.findByQuestionId('q-rel-3')
    assert.equal(afterEvict, null)
    clearStudyContentCache()
  })
})

describe('Task B4 - /api/study/exams/submit Route Handler Error Contracts', () => {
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
    for (const [key, val] of Object.entries(savedEnv)) {
      if (val === undefined) delete process.env[key]
      else process.env[key] = val
    }
    clearStudyContentCache()
    clearStudyUserStatusCache()
    clearAllStudyRateLimits()
  })

  it('returns structured 400 EXAM_EXPIRED and 409 EXAM_QUESTIONS_MISSING responses from POST /api/study/exams/submit', async () => {
    process.env.STUDY_SESSION_SECRET = TEST_SECRET
    process.env.STUDY_NOTION_TOKEN = 'secret_test_only'
    process.env.STUDY_NOTION_USERS_DB_ID = '20000000-0000-4000-8000-000000000001'
    process.env.STUDY_NOTION_EXAMS_DB_ID = '20000000-0000-4000-8000-000000000002'
    process.env.STUDY_NOTION_QUESTIONS_DB_ID = '20000000-0000-4000-8000-000000000003'
    process.env.STUDY_NOTION_CARD_STATES_DB_ID = '20000000-0000-4000-8000-000000000004'
    process.env.STUDY_NOTION_REVIEW_EVENTS_DB_ID = '20000000-0000-4000-8000-000000000005'
    process.env.STUDY_NOTION_BOOKMARKS_DB_ID = '20000000-0000-4000-8000-000000000006'

    const nowSec = Math.floor(Date.now() / 1000)
    const sessionToken = signSessionToken(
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

      // Database -> data_source mappings
      if (url.includes('/databases/20000000-0000-4000-8000-000000000001') || url.includes('/databases/20000000000040008000000000000001')) {
        return json({ id: '20000000-0000-4000-8000-000000000001', data_sources: [{ id: '20000000-0000-4000-8000-000000000091' }] })
      }
      if (url.includes('/databases/20000000-0000-4000-8000-000000000002') || url.includes('/databases/20000000000040008000000000000002')) {
        return json({ id: '20000000-0000-4000-8000-000000000002', data_sources: [{ id: '20000000-0000-4000-8000-000000000092' }] })
      }
      if (url.includes('/databases/20000000-0000-4000-8000-000000000003') || url.includes('/databases/20000000000040008000000000000003')) {
        return json({ id: '20000000-0000-4000-8000-000000000003', data_sources: [{ id: '20000000-0000-4000-8000-000000000093' }] })
      }

      // Users DS
      if (url.includes('20000000-0000-4000-8000-000000000091') || url.includes('20000000000040008000000000000091')) {
        if (!url.includes('/query')) {
          return json({
            id: '20000000-0000-4000-8000-000000000091',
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
              id: 'page-user-1',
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

      // Exams DS
      if (url.includes('20000000-0000-4000-8000-000000000092') || url.includes('20000000000040008000000000000092')) {
        if (!url.includes('/query')) {
          return json({
            id: '20000000-0000-4000-8000-000000000092',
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
              id: 'page-exam-1',
              properties: {
                'Exam ID': { type: 'title', title: [{ plain_text: 'exam-rel-01' }] },
                Title: { type: 'rich_text', rich_text: [{ plain_text: 'CSA Exam' }] },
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

      // Questions DS (returns only 1 of 2 requested questions -> EXAM_QUESTIONS_MISSING)
      if (url.includes('20000000-0000-4000-8000-000000000093') || url.includes('20000000000040008000000000000093')) {
        if (!url.includes('/query')) {
          return json({
            id: '20000000-0000-4000-8000-000000000093',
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
          results: [
            {
              id: 'page-q-1',
              properties: mapStudyQuestionToNotionProperties(buildQuestions()[0]),
            },
          ],
          has_more: false,
          next_cursor: null,
        })
      }

      throw new Error(`Unexpected fetch URL in route test: ${url}`)
    }) as typeof fetch

    try {
      const cookieName = getStudySessionCookieName()
      const headers = {
        Origin: 'http://localhost:3000',
        Host: 'localhost:3000',
        Cookie: `${cookieName}=${sessionToken}`,
        'Content-Type': 'application/json',
      }

      // 1. Expired token -> 400 EXAM_EXPIRED
      const expiredToken = signCustomExamToken(
        {
          sub: SYNTHETIC_USER.userId,
          examId: 'exam-rel-01',
          questionIds: ['q-rel-1'],
          optionOrders: [['A', 'B', 'C', 'D']],
          contentVersions: [1],
          iat: nowSec - 7200,
          exp: nowSec - 60,
        },
        TEST_SECRET
      )
      const expRes = await submitRoutePost(
        new Request('http://localhost:3000/api/study/exams/submit', {
          method: 'POST',
          headers,
          body: JSON.stringify({ examToken: expiredToken, answers: {} }),
        })
      )
      assert.equal(expRes.status, 400)
      assert.equal(((await expRes.json()) as { code?: string }).code, 'EXAM_EXPIRED')

      // 2. Missing question during grading -> 409 EXAM_QUESTIONS_MISSING
      const activeToken = signCustomExamToken(
        {
          sub: SYNTHETIC_USER.userId,
          examId: 'exam-rel-01',
          questionIds: ['q-rel-1', 'q-rel-2'],
          optionOrders: [
            ['A', 'B', 'C', 'D'],
            ['A', 'B', 'C', 'D'],
          ],
          contentVersions: [1, 2],
          iat: nowSec - 60,
          exp: nowSec + 3600,
        },
        TEST_SECRET
      )
      const missingRes = await submitRoutePost(
        new Request('http://localhost:3000/api/study/exams/submit', {
          method: 'POST',
          headers,
          body: JSON.stringify({ examToken: activeToken, answers: { 'q-rel-1': ['B'] } }),
        })
      )
      assert.equal(missingRes.status, 409)
      assert.equal(((await missingRes.json()) as { code?: string }).code, 'EXAM_QUESTIONS_MISSING')
    } finally {
      globalThis.fetch = origFetch
    }
  })
})
