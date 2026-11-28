import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import type {
  ExamCollection,
  FsrsCardState,
  ReviewEvent,
  StudyBookmarkRecord,
  StudyQuestion,
  StudyUser,
} from '../../lib/study/types'
import { ConcurrencyConflictError, type StudyRepositories } from '../../lib/study/repositories'
import { buildBookmarkKey, buildCardStateKey } from '../../lib/study/schemas'
import { signSessionToken } from '../../lib/study/auth/crypto'
import {
  clearStudyUserStatusCache,
  getStudySessionCookieName,
} from '../../lib/study/auth/session'
import { clearAllStudyRateLimits } from '../../lib/study/auth/security'
import {
  DistributedLockLostError,
  DistributedLockUnavailableError,
} from '../../lib/study/concurrency/distributed-lock'
import {
  RecallServiceError,
  getRecallQueue,
  reconcileCardStateForQuestion,
  revealRecallAnswer,
  submitRecallReview,
  verifyExpectedRecallUser,
} from '../../lib/study/services/recall-service'
import { mutateUserBookmark } from '../../lib/study/services/bookmark-service'
import { POST as reviewRoutePost } from '../../app/api/study/recall/review/route'
import { POST as revealRoutePost } from '../../app/api/study/recall/reveal/route'
import { GET as queueRouteGet, POST as queueRoutePost } from '../../app/api/study/recall/queue/route'
import {
  SYNTHETIC_EXAM,
  SYNTHETIC_SINGLE_CHOICE_QUESTION,
  SYNTHETIC_USER,
} from './fixtures/synthetic-study-data'

function makeQuestion(
  questionId: string,
  examId: string,
  status: StudyQuestion['status'] = 'published'
): StudyQuestion {
  return {
    ...SYNTHETIC_SINGLE_CHOICE_QUESTION,
    questionId,
    examId,
    status,
    questionText: `Question ${questionId}`,
  }
}

interface RepoOperationCounters {
  questionReads: number
  examReads: number
  cardStateReads: number
  cardStateWrites: number
  reviewEventByIdReads: number
  reviewEventLatestReads: number
  reviewEventListReads: number
  reviewEventWrites: number
  bookmarkReads: number
  bookmarkWrites: number
}

function createReliabilityTestHarness(options?: {
  includeBookmarksRepo?: boolean
  initialBookmarkedIds?: readonly string[]
}) {
  const userA: StudyUser = { ...SYNTHETIC_USER, userId: 'usr-alice-001', username: 'alice' }
  const userB: StudyUser = { ...SYNTHETIC_USER, userId: 'usr-bob-002', username: 'bob' }

  const publishedExam: ExamCollection = {
    ...SYNTHETIC_EXAM,
    examId: 'exam-pub',
    title: 'Published CSA Exam',
    status: 'published',
  }
  const draftExam: ExamCollection = {
    ...SYNTHETIC_EXAM,
    examId: 'exam-draft',
    title: 'Draft CSA Exam',
    status: 'draft',
  }

  const users = new Map<string, StudyUser>([
    [userA.userId, userA],
    [userB.userId, userB],
  ])
  const exams = new Map<string, ExamCollection>([
    [publishedExam.examId, publishedExam],
    [draftExam.examId, draftExam],
  ])
  const questions = new Map<string, StudyQuestion>([
    ['q-pub-1', makeQuestion('q-pub-1', publishedExam.examId, 'published')],
    ['q-pub-2', makeQuestion('q-pub-2', publishedExam.examId, 'published')],
    ['q-draft', makeQuestion('q-draft', publishedExam.examId, 'draft')],
    ['q-retired', makeQuestion('q-retired', publishedExam.examId, 'retired')],
    ['q-in-draft-exam', makeQuestion('q-in-draft-exam', draftExam.examId, 'published')],
    ['q-in-missing-exam', makeQuestion('q-in-missing-exam', 'exam-missing', 'published')],
  ])
  const cardStates = new Map<string, FsrsCardState>()
  const reviewEvents = new Map<string, ReviewEvent>()
  const bookmarks = new Map<string, StudyBookmarkRecord>()

  const seededIds = options?.initialBookmarkedIds ?? ['q-pub-1', 'q-pub-2']
  if (seededIds.length > 0) {
    const key = buildBookmarkKey(userA.userId, publishedExam.examId)
    bookmarks.set(key, {
      bookmarkKey: key,
      userId: userA.userId,
      examId: publishedExam.examId,
      questionIds: [...seededIds],
      updatedAt: '2026-05-01T00:00:00.000Z',
    })
  }

  const counters: RepoOperationCounters = {
    questionReads: 0,
    examReads: 0,
    cardStateReads: 0,
    cardStateWrites: 0,
    reviewEventByIdReads: 0,
    reviewEventLatestReads: 0,
    reviewEventListReads: 0,
    reviewEventWrites: 0,
    bookmarkReads: 0,
    bookmarkWrites: 0,
  }

  function resetCounters() {
    for (const k of Object.keys(counters) as Array<keyof RepoOperationCounters>) {
      counters[k] = 0
    }
  }

  let beforeAppendHook: (() => Promise<void> | void) | null = null
  let beforeSaveCardStateHook: ((state: FsrsCardState) => Promise<void> | void) | null = null
  let failBookmarkRead = false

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
      async upsert(u) {
        users.set(u.userId, { ...u })
        return { ...u }
      },
    },
    exams: {
      async findByExamId(examId) {
        counters.examReads += 1
        const v = exams.get(examId)
        return v ? { ...v } : null
      },
      async list(opts) {
        counters.examReads += 1
        return [...exams.values()].filter((e) => !opts?.status || e.status === opts.status)
      },
      async upsert(exam) {
        exams.set(exam.examId, { ...exam })
        return { ...exam }
      },
    },
    questions: {
      async findByQuestionId(qId) {
        counters.questionReads += 1
        const v = questions.get(qId)
        return v ? { ...v } : null
      },
      async listByExamId(examId, opts) {
        counters.questionReads += 1
        return [...questions.values()].filter(
          (q) => q.examId === examId && (!opts?.status || q.status === opts.status)
        )
      },
      async listByQuestionIds(ids) {
        counters.questionReads += 1
        return ids.map((id) => questions.get(id)).filter((q): q is StudyQuestion => Boolean(q))
      },
      async upsert(q) {
        questions.set(q.questionId, { ...q })
        return { ...q }
      },
    },
    cardStates: {
      async findByUserAndQuestion(userId, questionId) {
        counters.cardStateReads += 1
        const v = cardStates.get(buildCardStateKey(userId, questionId))
        return v ? { ...v, card: { ...v.card } } : null
      },
      async listByUser(userId) {
        counters.cardStateReads += 1
        return [...cardStates.values()].filter((s) => s.userId === userId)
      },
      async listDueByUser(userId, asOfIso) {
        counters.cardStateReads += 1
        const asOf = Date.parse(asOfIso)
        return [...cardStates.values()].filter(
          (s) => s.userId === userId && Date.parse(s.due) <= asOf
        )
      },
      async save(state, opts = {}) {
        if (beforeSaveCardStateHook) {
          await beforeSaveCardStateHook(state)
        }
        counters.cardStateReads += 1 // Mirrors Notion findPageByStateKey check
        const existing = cardStates.get(state.stateKey)
        if (existing) {
          if (
            typeof opts.expectedRevision === 'number' &&
            existing.revision !== opts.expectedRevision
          ) {
            throw new ConcurrencyConflictError(
              state.stateKey,
              opts.expectedRevision,
              existing.revision
            )
          }
          if (state.revision <= existing.revision) {
            throw new ConcurrencyConflictError(
              state.stateKey,
              existing.revision,
              state.revision
            )
          }
          if (Date.parse(state.updatedAt) < Date.parse(existing.updatedAt)) {
            throw new ConcurrencyConflictError(
              state.stateKey,
              existing.revision,
              state.revision
            )
          }
        } else if (typeof opts.expectedRevision === 'number' && opts.expectedRevision > 0) {
          throw new ConcurrencyConflictError(state.stateKey, opts.expectedRevision, 0)
        }
        counters.cardStateWrites += 1
        const stored: FsrsCardState = { ...state, card: { ...state.card } }
        cardStates.set(state.stateKey, stored)
        return { ...stored, card: { ...stored.card } }
      },
    },
    reviewEvents: {
      async findByEventId(eventId) {
        counters.reviewEventByIdReads += 1
        const v = reviewEvents.get(eventId)
        return v ? { ...v } : null
      },
      async findLatestByUserAndQuestion(userId, questionId) {
        counters.reviewEventLatestReads += 1
        const list = [...reviewEvents.values()]
          .filter((e) => e.userId === userId && e.questionId === questionId)
          .sort((a, b) => Date.parse(b.reviewedAt) - Date.parse(a.reviewedAt))
        return list[0] ? { ...list[0] } : null
      },
      async listByUser(userId, opts) {
        counters.reviewEventListReads += 1
        const list = [...reviewEvents.values()]
          .filter((e) => e.userId === userId)
          .sort((a, b) => Date.parse(b.reviewedAt) - Date.parse(a.reviewedAt))
        return opts?.limit ? list.slice(0, opts.limit) : list
      },
      async appendIfNotExists(event, opts) {
        if (beforeAppendHook) {
          await beforeAppendHook()
        }
        if (!opts?.skipExistenceCheck) {
          counters.reviewEventByIdReads += 1
        }
        const existing = reviewEvents.get(event.eventId)
        if (existing) return { event: { ...existing }, created: false }
        counters.reviewEventWrites += 1
        reviewEvents.set(event.eventId, { ...event })
        return { event: { ...event }, created: true }
      },
    },
    ...(options?.includeBookmarksRepo !== false
      ? {
          bookmarks: {
            async findByUserAndExam(userId, examId) {
              counters.bookmarkReads += 1
              if (failBookmarkRead) {
                throw new Error('Simulated Notion 503 reading Study Bookmarks')
              }
              const v = bookmarks.get(buildBookmarkKey(userId, examId))
              return v ? { ...v, questionIds: [...v.questionIds] } : null
            },
            async listByUser(userId) {
              counters.bookmarkReads += 1
              if (failBookmarkRead) {
                throw new Error('Simulated Notion 503 listing Study Bookmarks')
              }
              return [...bookmarks.values()]
                .filter((b) => b.userId === userId)
                .map((b) => ({ ...b, questionIds: [...b.questionIds] }))
            },
            async save(record) {
              counters.bookmarkWrites += 1
              bookmarks.set(record.bookmarkKey, {
                ...record,
                questionIds: [...record.questionIds],
              })
              return { ...record, questionIds: [...record.questionIds] }
            },
          },
        }
      : {}),
  }

  return {
    repos,
    userA,
    userB,
    publishedExam,
    draftExam,
    questions,
    cardStates,
    reviewEvents,
    bookmarks,
    counters,
    resetCounters,
    setBeforeAppendHook: (fn: typeof beforeAppendHook) => {
      beforeAppendHook = fn
    },
    setBeforeSaveCardStateHook: (fn: typeof beforeSaveCardStateHook) => {
      beforeSaveCardStateHook = fn
    },
    setFailBookmarkRead: (v: boolean) => {
      failBookmarkRead = v
    },
  }
}

/**
 * In-memory Upstash Redis pipeline emulator supporting `SET key token NX PX ttl`,
 * owner-checked Lua `PEXPIRE` renewal, and owner-checked Lua `DEL` release.
 */
function createMockRedisServer() {
  const entries = new Map<string, { token: string; expiresAt: number }>()
  const log: Array<{ op: 'SET' | 'RENEW' | 'RELEASE'; key: string; ok: boolean }> = []
  let unavailable = false
  let forceStealOnNextRenew = false

  const fetchImpl: typeof fetch = async (_input, init) => {
    if (unavailable) {
      return new Response('Service Unavailable', { status: 503 })
    }
    const now = Date.now()
    const commands = JSON.parse(String(init?.body || '[]')) as string[][]
    const cmd = commands[0] || []

    if (cmd[0] === 'SET') {
      const [, key, token, , , pxStr] = cmd
      const existing = entries.get(key)
      if (existing && existing.expiresAt > now) {
        log.push({ op: 'SET', key, ok: false })
        return new Response(JSON.stringify([{ result: null }]), { status: 200 })
      }
      entries.set(key, { token, expiresAt: now + Number(pxStr) })
      log.push({ op: 'SET', key, ok: true })
      return new Response(JSON.stringify([{ result: 'OK' }]), { status: 200 })
    }

    if (cmd[0] === 'EVAL') {
      const script = cmd[1] || ''
      const key = cmd[3] || ''
      const token = cmd[4] || ''

      if (script.includes('pexpire')) {
        if (forceStealOnNextRenew) {
          entries.set(key, { token: 'stolen-by-other-worker', expiresAt: now + 60_000 })
          forceStealOnNextRenew = false
        }
        const existing = entries.get(key)
        if (existing && existing.token === token && existing.expiresAt > now) {
          existing.expiresAt = now + Number(cmd[5] || 30_000)
          log.push({ op: 'RENEW', key, ok: true })
          return new Response(JSON.stringify([{ result: 1 }]), { status: 200 })
        }
        log.push({ op: 'RENEW', key, ok: false })
        return new Response(JSON.stringify([{ result: 0 }]), { status: 200 })
      }

      if (script.includes('del')) {
        const existing = entries.get(key)
        if (existing && existing.token === token) {
          entries.delete(key)
          log.push({ op: 'RELEASE', key, ok: true })
          return new Response(JSON.stringify([{ result: 1 }]), { status: 200 })
        }
        log.push({ op: 'RELEASE', key, ok: false })
        return new Response(JSON.stringify([{ result: 0 }]), { status: 200 })
      }
    }

    return new Response(JSON.stringify([{ result: null }]), { status: 200 })
  }

  return {
    entries,
    log,
    fetchImpl,
    setUnavailable: (v: boolean) => {
      unavailable = v
    },
    stealOnNextRenew: () => {
      forceStealOnNextRenew = true
    },
  }
}

describe('Task A1 — FSRS Distributed Lock (withDistributedLock)', () => {
  const savedEnv = {
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
    STUDY_DISTRIBUTED_LOCK_FAIL_CLOSED: process.env.STUDY_DISTRIBUTED_LOCK_FAIL_CLOSED,
    NODE_ENV: process.env.NODE_ENV,
  }

  beforeEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.study-test.local'
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-upstash-token'
    delete process.env.STUDY_DISTRIBUTED_LOCK_FAIL_CLOSED
  })

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete (process.env as Record<string, string | undefined>)[k]
      else (process.env as Record<string, string | undefined>)[k] = v
    }
  })

  it('renews lease via heartbeat across slow Notion writes exceeding initial TTL and preserves lock key format', async () => {
    const h = createReliabilityTestHarness()
    const redis = createMockRedisServer()

    // Delay before CardState write exceeds 2x the 200ms lease TTL -> requires >=2 heartbeat renewals
    h.setBeforeSaveCardStateHook(async () => {
      await new Promise((r) => setTimeout(r, 460))
    })

    const res = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-slow-heartbeat-1',
        expectedRevision: 0,
        nowIso: '2026-05-01T10:00:00.000Z',
        lockOptions: {
          ttlMs: 200,
          renewIntervalMs: 65,
          fetchImpl: redis.fetchImpl,
        },
      },
      h.repos
    )

    assert.equal(res.cardState.revision, 1)
    const expectedLockKey = `study:lock:card:${buildCardStateKey(h.userA.userId, 'q-pub-1')}`
    assert.equal(redis.log[0]?.op, 'SET')
    assert.equal(redis.log[0]?.key, expectedLockKey)
    assert.ok(redis.log.filter((e) => e.op === 'RENEW' && e.ok).length >= 2)
    assert.equal(redis.log[redis.log.length - 1]?.op, 'RELEASE')
    assert.equal(redis.entries.size, 0)
  })

  it('fails closed when Redis is unavailable or STUDY_DISTRIBUTED_LOCK_FAIL_CLOSED=true, and works locally without Redis', async () => {
    const h = createReliabilityTestHarness()
    const redis = createMockRedisServer()
    redis.setUnavailable(true)

    // 1. Configured Redis unreachable -> fails closed with 503 LOCK_UNAVAILABLE and zero Notion writes
    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userA.userId,
            questionId: 'q-pub-1',
            rating: 'good',
            eventId: 'evt-redis-down',
            expectedRevision: 0,
            nowIso: '2026-05-01T10:00:00.000Z',
            lockOptions: { fetchImpl: redis.fetchImpl },
          },
          h.repos
        ),
      DistributedLockUnavailableError
    )
    assert.equal(h.reviewEvents.size, 0)
    assert.equal(h.cardStates.size, 0)

    // 2. Unconfigured Redis + STUDY_DISTRIBUTED_LOCK_FAIL_CLOSED=true in production -> fails closed
    delete process.env.UPSTASH_REDIS_REST_URL
    delete process.env.UPSTASH_REDIS_REST_TOKEN
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'production'
    process.env.STUDY_DISTRIBUTED_LOCK_FAIL_CLOSED = 'true'

    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userA.userId,
            questionId: 'q-pub-1',
            rating: 'good',
            eventId: 'evt-prod-fail-closed',
            expectedRevision: 0,
            nowIso: '2026-05-01T10:00:00.000Z',
          },
          h.repos
        ),
      DistributedLockUnavailableError
    )

    // 3. Local development without Redis -> succeeds safely using in-process per-card mutex
    ;(process.env as Record<string, string | undefined>).NODE_ENV = 'development'
    delete process.env.STUDY_DISTRIBUTED_LOCK_FAIL_CLOSED

    const localRes = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-local-dev-ok',
        expectedRevision: 0,
        nowIso: '2026-05-01T10:00:00.000Z',
      },
      h.repos
    )
    assert.equal(localRes.cardState.revision, 1)
  })

  it('aborts with DistributedLockLostError when lease is lost before ReviewEvent write or before CardState write, and releases cleanly on failure', async () => {
    const h = createReliabilityTestHarness()
    const redis = createMockRedisServer()

    // Case A: Lease lost BEFORE ReviewEvent persistence -> zero ReviewEvents & zero CardStates written
    const origQuestionRead = h.repos.questions.findByQuestionId.bind(h.repos.questions)
    let delayQuestionOnce = true
    h.repos.questions.findByQuestionId = async (qId) => {
      if (delayQuestionOnce) {
        delayQuestionOnce = false
        redis.stealOnNextRenew()
        await new Promise((r) => setTimeout(r, 140))
      }
      return origQuestionRead(qId)
    }

    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userA.userId,
            questionId: 'q-pub-1',
            rating: 'good',
            eventId: 'evt-lost-before-event',
            expectedRevision: 0,
            nowIso: '2026-05-01T10:00:00.000Z',
            lockOptions: { ttlMs: 200, renewIntervalMs: 60, fetchImpl: redis.fetchImpl },
          },
          h.repos
        ),
      DistributedLockLostError
    )
    assert.equal(h.reviewEvents.size, 0)
    assert.equal(h.cardStates.size, 0)
    // Stolen lock belonging to another worker was NOT deleted by our RELEASE Lua script
    assert.equal(
      redis.entries.get(`study:lock:card:${buildCardStateKey(h.userA.userId, 'q-pub-1')}`)?.token,
      'stolen-by-other-worker'
    )
    redis.entries.clear()

    // Case B: Lease lost AFTER ReviewEvent write but BEFORE CardState persistence -> CardState write aborted
    let stealBeforeCardSaveOnce = true
    h.setBeforeAppendHook(async () => {
      if (stealBeforeCardSaveOnce) {
        redis.stealOnNextRenew()
      }
    })
    const origAppend = h.repos.reviewEvents.appendIfNotExists.bind(h.repos.reviewEvents)
    h.repos.reviewEvents.appendIfNotExists = async (evt, opts) => {
      const res = await origAppend(evt, opts)
      if (stealBeforeCardSaveOnce) {
        stealBeforeCardSaveOnce = false
        await new Promise((r) => setTimeout(r, 140))
      }
      return res
    }

    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userA.userId,
            questionId: 'q-pub-2',
            rating: 'easy',
            eventId: 'evt-lost-before-cardstate',
            expectedRevision: 0,
            nowIso: '2026-05-01T10:05:00.000Z',
            lockOptions: { ttlMs: 200, renewIntervalMs: 60, fetchImpl: redis.fetchImpl },
          },
          h.repos
        ),
      DistributedLockLostError
    )
    assert.equal(h.reviewEvents.has('evt-lost-before-cardstate'), true)
    assert.equal(h.cardStates.size, 0)
  })

  it('serializes concurrent submissions across simulated server instances and releases lock on failure', async () => {
    const h = createReliabilityTestHarness()
    const redis = createMockRedisServer()

    // Simulate two separate server instances (bypassing same-process key sharing by holding Redis lock directly)
    const lockKey = `study:lock:card:${buildCardStateKey(h.userA.userId, 'q-pub-1')}`
    redis.entries.set(lockKey, { token: 'instance-b-token', expiresAt: Date.now() + 60_000 })

    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userA.userId,
            questionId: 'q-pub-1',
            rating: 'good',
            eventId: 'evt-instance-a-blocked',
            expectedRevision: 0,
            nowIso: '2026-05-01T10:10:00.000Z',
            lockOptions: {
              maxAcquireAttempts: 2,
              acquireBaseDelayMs: 10,
              fetchImpl: redis.fetchImpl,
            },
          },
          h.repos
        ),
      ConcurrencyConflictError
    )

    // Release remote lock, then verify throwing inside CardState save still releases our own Redis lock
    redis.entries.delete(lockKey)
    h.setBeforeSaveCardStateHook(() => {
      throw new Error('Simulated Notion write error')
    })
    await assert.rejects(() =>
      submitRecallReview(
        {
          userId: h.userA.userId,
          questionId: 'q-pub-1',
          rating: 'good',
          eventId: 'evt-release-on-err',
          expectedRevision: 0,
          nowIso: '2026-05-01T10:11:00.000Z',
          lockOptions: { fetchImpl: redis.fetchImpl },
        },
        h.repos
      )
    )
    assert.equal(redis.entries.has(lockKey), false)
  })
})

describe('Task A2 — FSRS Partial Failure & Stale CardState Recovery', () => {
  it('reconciles stale CardState (revision N >= 1) before a new eventId submission, returns 409 on revision shift, and never calculates from outdated state', async () => {
    const h = createReliabilityTestHarness()

    // 1. Complete Review #1 -> CardState exists at revision 1 (reps = 1)
    const r1 = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'again',
        eventId: 'evt-r1',
        expectedRevision: 0,
        nowIso: '2026-05-01T10:00:00.000Z',
      },
      h.repos
    )
    assert.equal(r1.cardState.revision, 1)
    assert.equal(r1.cardState.card.reps, 1)

    // 2. Submit Review #2 (evt-r2) at due time: ReviewEvent succeeds, CardState update FAILS!
    const t2 = r1.cardState.due
    let failSaveOnce = true
    h.setBeforeSaveCardStateHook(() => {
      if (failSaveOnce) {
        failSaveOnce = false
        throw new Error('Notion 503 while updating CardState to revision 2')
      }
    })

    await assert.rejects(() =>
      submitRecallReview(
        {
          userId: h.userA.userId,
          questionId: 'q-pub-1',
          rating: 'good',
          eventId: 'evt-r2',
          expectedRevision: 1,
          nowIso: t2,
        },
        h.repos
      )
    )

    // Confirm partial failure state: evt-r2 is saved (reps=2), but CardState is still stuck at revision 1 (reps=1)
    const savedEvt2 = await h.repos.reviewEvents.findByEventId('evt-r2')
    assert.ok(savedEvt2)
    assert.equal(savedEvt2.resultingState.reps, 2)
    const staleState = await h.repos.cardStates.findByUserAndQuestion(h.userA.userId, 'q-pub-1')
    assert.ok(staleState)
    assert.equal(staleState.revision, 1)
    assert.equal(staleState.card.reps, 1)

    // 3. User reloads Active Recall -> queue still sees revision=1, submits NEW eventId (evt-r3) with expectedRevision=1
    //    Reconciliation heals CardState to revision 2 FIRST, then rejects evt-r3 with 409 Conflict!
    const t3 = new Date(Date.parse(savedEvt2.resultingState.due) + 60_000).toISOString()
    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userA.userId,
            questionId: 'q-pub-1',
            rating: 'easy',
            eventId: 'evt-r3',
            expectedRevision: 1,
            nowIso: t3,
          },
          h.repos
        ),
      (err: unknown) => {
        assert.ok(err instanceof ConcurrencyConflictError)
        assert.equal(err.expectedRevision, 1)
        assert.equal(err.actualRevision, 2)
        return true
      }
    )

    // Verify evt-r3 was NOT written and CardState is now healed to revision 2 (reps=2)
    assert.equal(await h.repos.reviewEvents.findByEventId('evt-r3'), null)
    const healedState = await h.repos.cardStates.findByUserAndQuestion(h.userA.userId, 'q-pub-1')
    assert.ok(healedState)
    assert.equal(healedState.revision, 2)
    assert.equal(healedState.card.reps, 2)
    assert.equal(healedState.due, savedEvt2.resultingState.due)

    // 4. Client refreshes queue (now seeing revision=2) and submits Review #3 -> schedules from reps=2 -> reps=3!
    const r3 = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'easy',
        eventId: 'evt-r3-refreshed',
        expectedRevision: 2,
        nowIso: t3,
      },
      h.repos
    )
    assert.equal(r3.cardState.revision, 3)
    assert.equal(r3.cardState.card.reps, 3)
  })

  it('recovers stale revision N>=1 on same-eventId retry, recovers lost client responses without double-applying FSRS, and blocks older events', async () => {
    const h = createReliabilityTestHarness()

    const r1 = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-same-retry-1',
        expectedRevision: 0,
        nowIso: '2026-05-01T10:00:00.000Z',
      },
      h.repos
    )

    // Review #2 fails on CardState write
    let failOnce = true
    h.setBeforeSaveCardStateHook(() => {
      if (failOnce) {
        failOnce = false
        throw new Error('Transient timeout')
      }
    })
    const t2 = r1.cardState.due
    await assert.rejects(() =>
      submitRecallReview(
        {
          userId: h.userA.userId,
          questionId: 'q-pub-1',
          rating: 'good',
          eventId: 'evt-same-retry-2',
          expectedRevision: 1,
          nowIso: t2,
        },
        h.repos
      )
    )

    // Retrying with the SAME eventId reconciles revision 1 -> 2 cleanly without applying FSRS twice
    const recovered = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-same-retry-2',
        expectedRevision: 1,
        nowIso: t2,
      },
      h.repos
    )
    assert.equal(recovered.reconciled, true)
    assert.equal(recovered.duplicate, false)
    assert.equal(recovered.cardState.revision, 2)
    assert.equal(recovered.cardState.card.reps, 2)

    // Lost client response recovery: server already committed both ReviewEvent & CardState, client retries same eventId
    const lostResponseRetry = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-same-retry-2',
        expectedRevision: 1,
        nowIso: t2,
      },
      h.repos
    )
    assert.equal(lostResponseRetry.duplicate, true)
    assert.equal(lostResponseRetry.reconciled, false)
    assert.equal(lostResponseRetry.cardState.revision, 2)
    assert.equal(lostResponseRetry.cardState.card.reps, 2)

    // Reconcile helper never overwrites newer state with an older event
    const recNoop = await reconcileCardStateForQuestion(h.userA.userId, 'q-pub-1', h.repos)
    assert.equal(recNoop.reconciled, false)
    assert.equal(recNoop.state?.revision, 2)
  })
})

describe('Task A3 — Server-Authoritative Bookmark & Publication Eligibility', () => {
  it('accepts bookmarked published questions (including early reviews before due time) and rejects unbookmarked, draft, retired, unpublished-exam, or unavailable-bookmark requests', async () => {
    const h = createReliabilityTestHarness({
      initialBookmarkedIds: ['q-pub-1', 'q-draft', 'q-retired', 'q-in-draft-exam'],
    })
    const draftExamBookmarkKey = buildBookmarkKey(h.userA.userId, h.draftExam.examId)
    h.bookmarks.set(draftExamBookmarkKey, {
      bookmarkKey: draftExamBookmarkKey,
      userId: h.userA.userId,
      examId: h.draftExam.examId,
      questionIds: ['q-in-draft-exam'],
      updatedAt: '2026-05-01T00:00:00.000Z',
    })

    // 1. Bookmarked published question in published exam is accepted; reviewing again before due time is allowed
    const first = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'easy',
        eventId: 'evt-elig-ok-1',
        expectedRevision: 0,
        nowIso: '2026-05-01T10:00:00.000Z',
      },
      h.repos
    )
    assert.equal(first.cardState.revision, 1)

    const earlyReview = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-elig-early-2',
        expectedRevision: 1,
        nowIso: '2026-05-01T10:05:00.000Z', // Well before multi-day Easy due timestamp
      },
      h.repos
    )
    assert.equal(earlyReview.cardState.revision, 2)

    // 2. Unbookmarked published question (q-pub-2) is rejected with 409 QUESTION_NOT_BOOKMARKED
    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userA.userId,
            questionId: 'q-pub-2',
            rating: 'good',
            eventId: 'evt-unbookmarked',
            expectedRevision: 0,
            nowIso: '2026-05-01T10:06:00.000Z',
          },
          h.repos
        ),
      (err: unknown) =>
        err instanceof RecallServiceError &&
        err.status === 409 &&
        err.code === 'QUESTION_NOT_BOOKMARKED'
    )

    // 3. Draft and retired (archived) questions are rejected in both review and reveal
    for (const badQ of ['q-draft', 'q-retired']) {
      assert.equal(await revealRecallAnswer(badQ, h.repos), null)
      await assert.rejects(
        () =>
          submitRecallReview(
            {
              userId: h.userA.userId,
              questionId: badQ,
              rating: 'good',
              eventId: `evt-${badQ}`,
              expectedRevision: 0,
              nowIso: '2026-05-01T10:07:00.000Z',
            },
            h.repos
          ),
        (err: unknown) =>
          err instanceof RecallServiceError &&
          err.status === 404 &&
          err.code === 'QUESTION_NOT_AVAILABLE'
      )
    }

    // 4. Published question belonging to Draft or Missing exam is rejected in BOTH reveal and review
    for (const badExamQ of ['q-in-draft-exam', 'q-in-missing-exam']) {
      assert.equal(await revealRecallAnswer(badExamQ, h.repos), null)
      await assert.rejects(
        () =>
          submitRecallReview(
            {
              userId: h.userA.userId,
              questionId: badExamQ,
              rating: 'good',
              eventId: `evt-${badExamQ}`,
              expectedRevision: 0,
              nowIso: '2026-05-01T10:08:00.000Z',
            },
            h.repos
          ),
        (err: unknown) =>
          err instanceof RecallServiceError &&
          err.status === 404 &&
          err.code === 'EXAM_NOT_AVAILABLE'
      )
    }

    // 5. Unavailable or unconfigured bookmark storage fails closed with 503
    h.setFailBookmarkRead(true)
    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userA.userId,
            questionId: 'q-pub-1',
            rating: 'good',
            eventId: 'evt-bm-down',
            expectedRevision: 2,
            nowIso: '2026-05-01T10:09:00.000Z',
          },
          h.repos
        ),
      (err: unknown) =>
        err instanceof RecallServiceError &&
        err.status === 503 &&
        err.code === 'BOOKMARK_STORAGE_UNAVAILABLE'
    )

    const noBmHarness = createReliabilityTestHarness({ includeBookmarksRepo: false })
    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: noBmHarness.userA.userId,
            questionId: 'q-pub-1',
            rating: 'good',
            eventId: 'evt-no-bm-repo',
            expectedRevision: 0,
            nowIso: '2026-05-01T10:10:00.000Z',
          },
          noBmHarness.repos
        ),
      (err: unknown) =>
        err instanceof RecallServiceError &&
        err.status === 503 &&
        err.code === 'BOOKMARKS_NOT_CONFIGURED'
    )
  })

  it('rejects new review after cross-device unbookmark while preserving FSRS history and allowing idempotent recovery of previously accepted events', async () => {
    const h = createReliabilityTestHarness()

    // 1. Accept evt-accepted-before-unbookmark, but fail its CardState write to test partial recovery after unbookmarking
    let failCardSaveOnce = true
    h.setBeforeSaveCardStateHook(() => {
      if (failCardSaveOnce) {
        failCardSaveOnce = false
        throw new Error('Simulated timeout before unbookmark')
      }
    })
    await assert.rejects(() =>
      submitRecallReview(
        {
          userId: h.userA.userId,
          questionId: 'q-pub-1',
          rating: 'good',
          eventId: 'evt-accepted-before-unbookmark',
          expectedRevision: 0,
          nowIso: '2026-05-01T10:00:00.000Z',
        },
        h.repos
      )
    )

    // 2. Another device unbookmarks q-pub-1
    await mutateUserBookmark(
      {
        userId: h.userA.userId,
        examId: h.publishedExam.examId,
        questionId: 'q-pub-1',
        action: 'remove',
        nowIso: '2026-05-01T10:01:00.000Z',
      },
      h.repos
    )

    // 3. Previously accepted eventId STILL recovers & reconciles CardState even after unbookmarking!
    const recovered = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-accepted-before-unbookmark',
        expectedRevision: 0,
        nowIso: '2026-05-01T10:00:00.000Z',
      },
      h.repos
    )
    assert.equal(recovered.reconciled, true)
    assert.equal(recovered.cardState.revision, 1)

    // Subsequent duplicate retry of that accepted event also succeeds while unbookmarked
    const dup = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-accepted-before-unbookmark',
        expectedRevision: 0,
        nowIso: '2026-05-01T10:00:00.000Z',
      },
      h.repos
    )
    assert.equal(dup.duplicate, true)

    // 4. Submitting a NEW review from a stale tab after unbookmarking is REJECTED
    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userA.userId,
            questionId: 'q-pub-1',
            rating: 'easy',
            eventId: 'evt-stale-tab-new-review',
            expectedRevision: 1,
            nowIso: '2026-05-01T10:02:00.000Z',
          },
          h.repos
        ),
      (err: unknown) =>
        err instanceof RecallServiceError && err.code === 'QUESTION_NOT_BOOKMARKED'
    )

    // 5. Re-bookmarking q-pub-1 preserves FSRS state (revision=1, reps=1) and allows subsequent reviews
    await mutateUserBookmark(
      {
        userId: h.userA.userId,
        examId: h.publishedExam.examId,
        questionId: 'q-pub-1',
        action: 'add',
        nowIso: '2026-05-01T10:03:00.000Z',
      },
      h.repos
    )
    const afterRebookmark = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-after-rebookmark',
        expectedRevision: 1,
        nowIso: '2026-05-01T10:04:00.000Z',
      },
      h.repos
    )
    assert.equal(afterRebookmark.cardState.revision, 2)
    assert.equal(afterRebookmark.cardState.card.reps, 2)
  })
})

describe('Task A4 — Cross-Account Review & Queue Isolation (expectedUserId)', () => {
  const TEST_SECRET = 'task-a4-session-secret-at-least-32-characters-long-0123456789'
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

  afterEach(() => {
    clearStudyUserStatusCache()
    clearAllStudyRateLimits()
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete (process.env as Record<string, string | undefined>)[k]
      else (process.env as Record<string, string | undefined>)[k] = v
    }
  })

  it('enforces matching, mismatched, and missing expectedUserId semantics and prevents cross-account FSRS mutation', async () => {
    const h = createReliabilityTestHarness()
    // Also bookmark q-pub-1 for User B so any accidental execution under User B would otherwise succeed!
    const bobKey = buildBookmarkKey(h.userB.userId, h.publishedExam.examId)
    h.bookmarks.set(bobKey, {
      bookmarkKey: bobKey,
      userId: h.userB.userId,
      examId: h.publishedExam.examId,
      questionIds: ['q-pub-1'],
      updatedAt: '2026-05-01T00:00:00.000Z',
    })

    // 1. Direct unit check of verifyExpectedRecallUser: matching & undefined accepted, mismatch rejected
    verifyExpectedRecallUser(h.userB.userId, h.userB.userId)
    verifyExpectedRecallUser(h.userB.userId, undefined)
    assert.throws(
      () => verifyExpectedRecallUser(h.userB.userId, h.userA.userId),
      (err: unknown) =>
        err instanceof RecallServiceError &&
        err.status === 403 &&
        err.code === 'ACCOUNT_MISMATCH'
    )

    // 2. Stale Alice tab submitting while Bob is authenticated MUST be rejected before touching ANY repository!
    h.resetCounters()
    await assert.rejects(
      () =>
        submitRecallReview(
          {
            userId: h.userB.userId, // Authoritative server session user (Bob)
            expectedUserId: h.userA.userId, // Stale browser tab user (Alice)
            questionId: 'q-pub-1',
            rating: 'good',
            eventId: 'evt-cross-account-blocked',
            expectedRevision: 0,
            nowIso: '2026-05-01T11:00:00.000Z',
          },
          h.repos
        ),
      (err: unknown) =>
        err instanceof RecallServiceError &&
        err.status === 403 &&
        err.code === 'ACCOUNT_MISMATCH'
    )
    assert.equal(h.reviewEvents.size, 0)
    assert.equal(h.cardStates.size, 0)
    assert.equal(h.counters.cardStateReads, 0)
    assert.equal(h.counters.reviewEventWrites, 0)

    // Same protection on getRecallQueue and revealRecallAnswer
    await assert.rejects(
      () => getRecallQueue(h.userB.userId, h.repos, { expectedUserId: h.userA.userId }),
      (err: unknown) => err instanceof RecallServiceError && err.code === 'ACCOUNT_MISMATCH'
    )
    await assert.rejects(
      () =>
        revealRecallAnswer('q-pub-1', h.repos, {
          authenticatedUserId: h.userB.userId,
          expectedUserId: h.userA.userId,
        }),
      (err: unknown) => err instanceof RecallServiceError && err.code === 'ACCOUNT_MISMATCH'
    )

    // 3. Matching expectedUserId AND omitted expectedUserId both succeed strictly under authenticated userId
    const okMatch = await submitRecallReview(
      {
        userId: h.userB.userId,
        expectedUserId: h.userB.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-bob-match',
        expectedRevision: 0,
        nowIso: '2026-05-01T11:01:00.000Z',
      },
      h.repos
    )
    assert.equal(okMatch.cardState.userId, h.userB.userId)
    assert.equal(
      await h.repos.cardStates.findByUserAndQuestion(h.userA.userId, 'q-pub-1'),
      null
    )

    const okMissing = await submitRecallReview(
      {
        userId: h.userA.userId,
        // expectedUserId intentionally omitted (undefined)
        questionId: 'q-pub-1',
        rating: 'easy',
        eventId: 'evt-alice-missing-expected',
        expectedRevision: 0,
        nowIso: '2026-05-01T11:02:00.000Z',
      },
      h.repos
    )
    assert.equal(okMissing.cardState.userId, h.userA.userId)
  })

  it('rejects mismatched expectedUserId with 403 ACCOUNT_MISMATCH across /api/study/recall/{queue,reveal,review} route handlers before Notion calls', async () => {
    process.env.STUDY_SESSION_SECRET = TEST_SECRET
    process.env.STUDY_NOTION_TOKEN = 'secret_test_only'
    process.env.STUDY_NOTION_USERS_DB_ID = '10000000-0000-4000-8000-000000000001'
    process.env.STUDY_NOTION_EXAMS_DB_ID = '10000000-0000-4000-8000-000000000002'
    process.env.STUDY_NOTION_QUESTIONS_DB_ID = '10000000-0000-4000-8000-000000000003'
    process.env.STUDY_NOTION_CARD_STATES_DB_ID = '10000000-0000-4000-8000-000000000004'
    process.env.STUDY_NOTION_REVIEW_EVENTS_DB_ID = '10000000-0000-4000-8000-000000000005'
    process.env.STUDY_NOTION_BOOKMARKS_DB_ID = '10000000-0000-4000-8000-000000000006'

    const nowSec = Math.floor(Date.now() / 1000)
    const bobSessionToken = signSessionToken(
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

    // Mock global fetch for the single user-session status lookup inside requireStudyApiSession;
    // any Notion query beyond users DB would throw to prove zero study-data Notion queries happen on ACCOUNT_MISMATCH!
    const origFetch = globalThis.fetch
    let dataNotionQueries = 0
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input)
      if (url.includes('10000000-0000-4000-8000-000000000001') || url.includes('10000000000040008000000000000001')) {
        if (url.includes('/databases/')) {
          return new Response(
            JSON.stringify({
              id: '10000000-0000-4000-8000-000000000001',
              data_sources: [{ id: '10000000-0000-4000-8000-000000000099' }],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
      }
      if (url.includes('10000000-0000-4000-8000-000000000099') || url.includes('10000000000040008000000000000099')) {
        if (!url.includes('/query')) {
          return new Response(
            JSON.stringify({
              id: '10000000-0000-4000-8000-000000000099',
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
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
        }
        return new Response(
          JSON.stringify({
            results: [
              {
                id: 'page-user-bob',
                properties: {
                  'User ID': { type: 'title', title: [{ plain_text: 'usr-bob-002' }] },
                  Username: { type: 'rich_text', rich_text: [{ plain_text: 'bob' }] },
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
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      }
      dataNotionQueries += 1
      throw new Error(`Unexpected Notion data call on ACCOUNT_MISMATCH: ${url}`)
    }) as typeof fetch

    try {
      const cookieName = getStudySessionCookieName()
      const commonHeaders = {
        Origin: 'http://localhost:3000',
        Host: 'localhost:3000',
        Cookie: `${cookieName}=${bobSessionToken}`,
        'Content-Type': 'application/json',
      }

      const revRes = await reviewRoutePost(
        new Request('http://localhost:3000/api/study/recall/review', {
          method: 'POST',
          headers: commonHeaders,
          body: JSON.stringify({
            questionId: 'q-pub-1',
            rating: 'good',
            eventId: 'evt-route-mismatch',
            expectedRevision: 0,
            expectedUserId: 'usr-alice-001',
          }),
        })
      )
      assert.equal(revRes.status, 403)
      assert.equal(((await revRes.json()) as { code?: string }).code, 'ACCOUNT_MISMATCH')

      const revealRes = await revealRoutePost(
        new Request('http://localhost:3000/api/study/recall/reveal', {
          method: 'POST',
          headers: commonHeaders,
          body: JSON.stringify({
            questionId: 'q-pub-1',
            expectedUserId: 'usr-alice-001',
          }),
        })
      )
      assert.equal(revealRes.status, 403)
      assert.equal(((await revealRes.json()) as { code?: string }).code, 'ACCOUNT_MISMATCH')

      const queueGetRes = await queueRouteGet(
        new Request(
          'http://localhost:3000/api/study/recall/queue?limit=25&expectedUserId=usr-alice-001',
          { method: 'GET', headers: commonHeaders }
        )
      )
      assert.equal(queueGetRes.status, 403)
      assert.equal(((await queueGetRes.json()) as { code?: string }).code, 'ACCOUNT_MISMATCH')

      const queuePostRes = await queueRoutePost(
        new Request('http://localhost:3000/api/study/recall/queue', {
          method: 'POST',
          headers: commonHeaders,
          body: JSON.stringify({ limit: 25, expectedUserId: 'usr-alice-001' }),
        })
      )
      assert.equal(queuePostRes.status, 403)
      assert.equal(((await queuePostRes.json()) as { code?: string }).code, 'ACCOUNT_MISMATCH')

      // Empty query param ?expectedUserId= is rejected as 400 Invalid expectedUserId
      const invalidGetRes = await queueRouteGet(
        new Request('http://localhost:3000/api/study/recall/queue?limit=25&expectedUserId=', {
          method: 'GET',
          headers: commonHeaders,
        })
      )
      assert.equal(invalidGetRes.status, 400)

      assert.equal(dataNotionQueries, 0)
    } finally {
      globalThis.fetch = origFetch
    }
  })
})

describe('Task A — Measured Operation Counts (Notion & Redis)', () => {
  const savedEnv = {
    UPSTASH_REDIS_REST_URL: process.env.UPSTASH_REDIS_REST_URL,
    UPSTASH_REDIS_REST_TOKEN: process.env.UPSTASH_REDIS_REST_TOKEN,
  }

  beforeEach(() => {
    process.env.UPSTASH_REDIS_REST_URL = 'https://redis.study-test.local'
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-upstash-token'
  })

  afterEach(() => {
    if (savedEnv.UPSTASH_REDIS_REST_URL === undefined) delete process.env.UPSTASH_REDIS_REST_URL
    else process.env.UPSTASH_REDIS_REST_URL = savedEnv.UPSTASH_REDIS_REST_URL
    if (savedEnv.UPSTASH_REDIS_REST_TOKEN === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN
    else process.env.UPSTASH_REDIS_REST_TOKEN = savedEnv.UPSTASH_REDIS_REST_TOKEN
  })

  it('verifies exact repository and Redis operation counts for normal review, duplicate retry, and recovery paths without scanning history', async () => {
    const h = createReliabilityTestHarness()
    const redis = createMockRedisServer()

    // 1. Typical successful review (Note: questionReads=1 & examReads=1 hit warm 5m memory cache in production -> 0 Notion HTTP calls)
    h.resetCounters()
    redis.log.length = 0
    await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-count-1',
        expectedRevision: 0,
        nowIso: '2026-05-01T12:00:00.000Z',
        lockOptions: { fetchImpl: redis.fetchImpl },
      },
      h.repos
    )
    assert.equal(h.counters.reviewEventListReads, 0) // Never scans full history
    assert.equal(h.counters.reviewEventByIdReads, 1)
    assert.equal(h.counters.reviewEventLatestReads, 1)
    assert.equal(h.counters.bookmarkReads, 1)
    assert.equal(h.counters.cardStateReads, 2) // 1 initial read + 1 save pre-check
    assert.equal(h.counters.reviewEventWrites, 1)
    assert.equal(h.counters.cardStateWrites, 1)
    assert.equal(redis.log.length, 2) // 1 SET + 1 RELEASE

    // 2. Duplicate retry (CardState already up to date -> 3 Notion reads, 0 bookmark reads, 0 writes, 2 Redis ops)
    h.resetCounters()
    redis.log.length = 0
    const dup = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-count-1',
        expectedRevision: 0,
        nowIso: '2026-05-01T12:00:00.000Z',
        lockOptions: { fetchImpl: redis.fetchImpl },
      },
      h.repos
    )
    assert.equal(dup.duplicate, true)
    assert.equal(h.counters.reviewEventByIdReads, 1)
    assert.equal(h.counters.reviewEventLatestReads, 1)
    assert.equal(h.counters.cardStateReads, 1)
    assert.equal(h.counters.bookmarkReads, 0)
    assert.equal(h.counters.reviewEventWrites, 0)
    assert.equal(h.counters.cardStateWrites, 0)
    assert.equal(redis.log.length, 2)

    // 3. Partial failure recovery (same eventId after failed CardState save -> 4 Notion reads + 1 CardState write, 0 ReviewEvent writes)
    let failOnce = true
    h.setBeforeSaveCardStateHook(() => {
      if (failOnce) {
        failOnce = false
        throw new Error('Simulated CardState failure')
      }
    })
    await assert.rejects(() =>
      submitRecallReview(
        {
          userId: h.userA.userId,
          questionId: 'q-pub-1',
          rating: 'good',
          eventId: 'evt-count-2',
          expectedRevision: 1,
          nowIso: '2026-05-01T12:10:00.000Z',
          lockOptions: { fetchImpl: redis.fetchImpl },
        },
        h.repos
      )
    )

    h.resetCounters()
    redis.log.length = 0
    const recovered = await submitRecallReview(
      {
        userId: h.userA.userId,
        questionId: 'q-pub-1',
        rating: 'good',
        eventId: 'evt-count-2',
        expectedRevision: 1,
        nowIso: '2026-05-01T12:10:00.000Z',
        lockOptions: { fetchImpl: redis.fetchImpl },
      },
      h.repos
    )
    assert.equal(recovered.reconciled, true)
    assert.equal(h.counters.reviewEventByIdReads, 1)
    assert.equal(h.counters.reviewEventLatestReads, 1)
    assert.equal(h.counters.cardStateReads, 2) // 1 initial read + 1 save pre-check
    assert.equal(h.counters.bookmarkReads, 0)
    assert.equal(h.counters.reviewEventWrites, 0)
    assert.equal(h.counters.cardStateWrites, 1)
    assert.equal(redis.log.length, 2)
  })
})
