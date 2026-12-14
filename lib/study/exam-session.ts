/**
 * lib/study/exam-session.ts - Pure Mock Exam countdown & session lifecycle controller
 * ────────────────────────────────────────────────────────────────────────────────────
 * Provides:
 * - Drift-free countdown calculation derived solely from the session's absolute
 *   `expiresAt` timestamp (resilient to throttled timers, background tabs, and sleep).
 * - Structured submission error classification distinguishing retryable network/5xx
 *   failures from terminal session expiry or question-bank integrity conflicts.
 * - Framework-free Mock Exam lifecycle controller guaranteeing:
 *   - At most one automatic deadline submission per session (no retry loops).
 *   - Mutual exclusion between simultaneous manual and automatic submissions.
 *   - Locked answer editing once the exam deadline is reached.
 *   - Immediate stale-session teardown and sequence fencing on Retake.
 */

import type { GradedExamResult, StartedExamSession } from './services/exam-service'
import type { AttemptPersistenceResult } from './services/attempt-service'

function generateMockExamAttemptId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `exam-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export const MOCK_EXAM_AUTH_RECOVERY_MESSAGE =
  'Your login session is no longer valid. Please sign in again in a new tab, then return here and retry. Do not refresh this page or your current attempt will be lost.'

export type ExamSubmitErrorCode =
  | 'AUTH_REQUIRED'
  | 'EXAM_TOKEN_INVALID'
  | 'EXAM_USER_MISMATCH'
  | 'EXAM_EXPIRED'
  | 'EXAM_UNAVAILABLE'
  | 'EXAM_QUESTIONS_MISSING'
  | 'EXAM_QUESTIONS_UNPUBLISHED'
  | 'EXAM_QUESTIONS_MISMATCH'
  | 'EXAM_QUESTIONS_CHANGED'
  | 'EXAM_QUESTIONS_INVALID'
  | 'TRANSIENT'

const TERMINAL_SUBMIT_ERROR_CODES = new Set<ExamSubmitErrorCode>([
  'EXAM_TOKEN_INVALID',
  'EXAM_USER_MISMATCH',
  'EXAM_EXPIRED',
  'EXAM_UNAVAILABLE',
  'EXAM_QUESTIONS_MISSING',
  'EXAM_QUESTIONS_UNPUBLISHED',
  'EXAM_QUESTIONS_MISMATCH',
  'EXAM_QUESTIONS_CHANGED',
  'EXAM_QUESTIONS_INVALID',
])

export interface ParsedExamSubmitError {
  message: string
  code: ExamSubmitErrorCode
  retryable: boolean
}

export function parseExamDeadlineMs(expiresAt: string | null | undefined): number | null {
  if (!expiresAt || typeof expiresAt !== 'string') return null
  const ms = Date.parse(expiresAt)
  return Number.isFinite(ms) ? ms : null
}

/**
 * Calculates remaining whole seconds from the absolute `expiresAt` timestamp.
 * Uses `Math.ceil` so remaining time never reaches 0 before `expiresAt`, and
 * clamps cleanly to 0 at or after the deadline.
 */
export function computeRemainingSeconds(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now()
): number {
  const deadlineMs = parseExamDeadlineMs(expiresAt)
  if (deadlineMs === null) return 0
  const remainingMs = deadlineMs - nowMs
  if (remainingMs <= 0) return 0
  return Math.ceil(remainingMs / 1000)
}

export function isExamDeadlineReached(
  expiresAt: string | null | undefined,
  nowMs: number = Date.now()
): boolean {
  const deadlineMs = parseExamDeadlineMs(expiresAt)
  if (deadlineMs === null) return false
  return nowMs >= deadlineMs
}

export function isTerminalExamSubmitCode(code: string | undefined): code is ExamSubmitErrorCode {
  return Boolean(code && TERMINAL_SUBMIT_ERROR_CODES.has(code as ExamSubmitErrorCode))
}

export function parseExamSubmitError(status: number, body: unknown): ParsedExamSubmitError {
  const payload =
    body && typeof body === 'object'
      ? (body as { error?: unknown; code?: unknown })
      : null
  const serverMessage =
    typeof payload?.error === 'string' && payload.error.trim().length > 0
      ? payload.error.trim()
      : null
  const rawCode =
    typeof payload?.code === 'string' && payload.code.trim().length > 0
      ? payload.code.trim()
      : undefined

  if (status === 401) {
    return {
      code: 'AUTH_REQUIRED',
      retryable: true,
      message: MOCK_EXAM_AUTH_RECOVERY_MESSAGE,
    }
  }

  if (isTerminalExamSubmitCode(rawCode)) {
    return {
      code: rawCode,
      retryable: false,
      message: serverMessage || getDefaultMessageForErrorCode(rawCode),
    }
  }

  if (status === 403) {
    return {
      code: 'EXAM_USER_MISMATCH',
      retryable: false,
      message:
        serverMessage ||
        'This exam belongs to a different account. Sign in with the original account in a new tab, or start a new exam.',
    }
  }

  if (status === 409) {
    return {
      code: 'EXAM_QUESTIONS_CHANGED',
      retryable: false,
      message:
        serverMessage ||
        'This exam changed while your attempt was in progress and cannot be graded reliably. Please start a new attempt.',
    }
  }

  if (status === 400 || status === 410) {
    const lower = (serverMessage || '').toLowerCase()
    const code: ExamSubmitErrorCode = lower.includes('expired')
      ? 'EXAM_EXPIRED'
      : 'EXAM_TOKEN_INVALID'
    return {
      code,
      retryable: false,
      message: serverMessage || getDefaultMessageForErrorCode(code),
    }
  }

  return {
    code: 'TRANSIENT',
    retryable: true,
    message: serverMessage || 'Unable to grade exam right now. Your answers are preserved - please retry.',
  }
}

function getDefaultMessageForErrorCode(code: ExamSubmitErrorCode): string {
  switch (code) {
    case 'EXAM_EXPIRED':
      return 'This exam session has expired past the submission grace period. Start a new attempt to be graded.'
    case 'EXAM_TOKEN_INVALID':
      return 'This exam session is no longer valid. Please start a new attempt.'
    case 'EXAM_USER_MISMATCH':
      return 'Your signed-in account changed during this exam. Please start a new attempt.'
    case 'EXAM_UNAVAILABLE':
      return 'This exam collection is no longer published and cannot be graded.'
    case 'EXAM_QUESTIONS_MISSING':
    case 'EXAM_QUESTIONS_UNPUBLISHED':
    case 'EXAM_QUESTIONS_MISMATCH':
    case 'EXAM_QUESTIONS_CHANGED':
    case 'EXAM_QUESTIONS_INVALID':
      return 'One or more questions in this exam changed or became unavailable while your attempt was in progress, so it cannot be graded reliably. Please start a new attempt.'
    default:
      return 'Unable to grade exam right now. Your answers are preserved - please retry.'
  }
}

export interface MockExamControllerState {
  session: StartedExamSession | null
  result: GradedExamResult | null
  loading: boolean
  submitting: boolean
  error: string
  submitErrorCode: ExamSubmitErrorCode | null
  canRetrySubmit: boolean
  deadlineReached: boolean
  storageWarning: boolean
  attemptPersistence: AttemptPersistenceResult | null
  retryingAttemptSave: boolean
  currentIdx: number
  answers: Record<string, string[]>
  flagged: Record<string, boolean>
  remainingSeconds: number
}

export interface MockExamClockSyncResult {
  remainingSeconds: number
  deadlineReached: boolean
  shouldStopTimer: boolean
  triggeredAutoSubmit: boolean
}

export interface MockExamControllerOptions {
  examId: string
  /** Original authenticated userId that owns this active attempt (prevents cross-account submission/persistence) */
  expectedUserId?: string
  fetchImpl?: typeof fetch
  now?: () => number
  /**
   * Persists the server-graded result locally. Returning `false` (or throwing)
   * surfaces a non-blocking storage warning without discarding `result`.
   */
  onRecordResult?: (graded: GradedExamResult) => unknown
  onStateChange?: (state: MockExamControllerState) => void
}

export interface MockExamController {
  getState: () => MockExamControllerState
  startExam: () => Promise<void>
  submitExam: () => Promise<void>
  retrySaveResult: () => boolean
  retryAttemptSave: () => Promise<boolean>
  syncClock: () => MockExamClockSyncResult
  toggleOption: (questionId: string, optionId: string, isMulti: boolean) => void
  toggleFlag: (questionId: string) => void
  selectQuestion: (index: number) => void
  goPrevious: () => void
  goNext: () => void
  dispose: () => void
}

function createInitialState(): MockExamControllerState {
  return {
    session: null,
    result: null,
    loading: true,
    submitting: false,
    error: '',
    submitErrorCode: null,
    canRetrySubmit: false,
    deadlineReached: false,
    storageWarning: false,
    attemptPersistence: null,
    retryingAttemptSave: false,
    currentIdx: 0,
    answers: {},
    flagged: {},
    remainingSeconds: 0,
  }
}

function cloneAnswers(answers: Record<string, string[]>): Record<string, string[]> {
  const copy: Record<string, string[]> = {}
  for (const [k, v] of Object.entries(answers)) {
    copy[k] = [...v]
  }
  return copy
}

export function createMockExamController(
  options: MockExamControllerOptions
): MockExamController {
  const {
    examId,
    expectedUserId,
    fetchImpl = (...args) => fetch(...args),
    now = () => Date.now(),
    onRecordResult,
    onStateChange,
  } = options

  let state: MockExamControllerState = createInitialState()
  let sessionSeq = 0
  let activeAttemptId = generateMockExamAttemptId()
  let startAbort: AbortController | null = null
  let submitAbort: AbortController | null = null
  let submitInFlight = false
  let retryAttemptInFlight = false
  let autoSubmittedSeq: number | null = null
  let disposed = false

  function updateState(patch: Partial<MockExamControllerState>): void {
    state = { ...state, ...patch }
    if (!disposed) {
      onStateChange?.(state)
    }
  }

  async function submitExamInternal(): Promise<void> {
    if (disposed || !state.session || state.result || submitInFlight) return

    submitInFlight = true
    submitAbort?.abort()
    const controller = new AbortController()
    submitAbort = controller

    const seqAtSubmit = sessionSeq
    const activeSession = state.session
    const answersSnapshot = cloneAnswers(state.answers)

    updateState({
      submitting: true,
      error: '',
      submitErrorCode: null,
      canRetrySubmit: false,
    })

    try {
      const res = await fetchImpl('/api/study/exams/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          examToken: activeSession.examToken,
          answers: answersSnapshot,
          attemptId: activeAttemptId,
          ...(expectedUserId ? { expectedUserId } : {}),
        }),
        signal: controller.signal,
      })

      if (!res.ok) {
        let body: unknown = null
        try {
          body = await res.json()
        } catch {
          body = null
        }
        if (disposed || controller.signal.aborted || seqAtSubmit !== sessionSeq) return
        const parsed = parseExamSubmitError(res.status, body)
        updateState({
          error: parsed.message,
          submitErrorCode: parsed.code,
          canRetrySubmit: parsed.retryable,
        })
        return
      }

      const graded = (await res.json()) as GradedExamResult & {
        userId?: string
        attemptId?: string
        persistence?: AttemptPersistenceResult
      }
      if (disposed || controller.signal.aborted || seqAtSubmit !== sessionSeq) return

      // Defensive cross-account guard: never accept or persist another account's result
      if (expectedUserId && graded.userId !== undefined && graded.userId !== expectedUserId) {
        updateState({
          error:
            'This exam belongs to a different account. Sign in with the original account in a new tab, or start a new exam.',
          submitErrorCode: 'EXAM_USER_MISMATCH',
          canRetrySubmit: false,
        })
        return
      }

      let persisted = true
      if (onRecordResult) {
        try {
          persisted = onRecordResult(graded) !== false
        } catch {
          persisted = false
        }
      }

      // Never discard a server-graded result when persistence fails
      updateState({
        result: graded,
        storageWarning: !persisted,
        attemptPersistence: graded.persistence ?? null,
        retryingAttemptSave: false,
        error: '',
        submitErrorCode: null,
        canRetrySubmit: false,
      })
    } catch (err) {
      if (disposed || controller.signal.aborted || seqAtSubmit !== sessionSeq) return
      const fallbackMessage =
        err instanceof Error && err.message.trim().length > 0 && err.name !== 'AbortError'
          ? 'Unable to reach the server to grade your exam. Your answers are preserved - please retry.'
          : 'Unable to grade exam right now. Your answers are preserved - please retry.'
      updateState({
        error: fallbackMessage,
        submitErrorCode: 'TRANSIENT',
        canRetrySubmit: true,
      })
    } finally {
      if (seqAtSubmit === sessionSeq) {
        submitInFlight = false
        updateState({ submitting: false })
      }
    }
  }

  function triggerAutoSubmitOnce(): boolean {
    if (disposed || !state.session || state.result || !state.deadlineReached) {
      return false
    }
    if (autoSubmittedSeq === sessionSeq) {
      return false
    }
    // Mark auto-submit consumed for this session even if a manual submission is
    // already in flight at the deadline so a subsequent failure never loops.
    autoSubmittedSeq = sessionSeq
    if (submitInFlight || state.submitting) {
      return false
    }
    void submitExamInternal()
    return true
  }

  function syncClock(): MockExamClockSyncResult {
    if (disposed || !state.session || state.result) {
      return {
        remainingSeconds: 0,
        deadlineReached: false,
        shouldStopTimer: true,
        triggeredAutoSubmit: false,
      }
    }

    const nextRemaining = computeRemainingSeconds(state.session.expiresAt, now())
    const reached = nextRemaining === 0

    if (nextRemaining !== state.remainingSeconds || reached !== state.deadlineReached) {
      updateState({
        remainingSeconds: nextRemaining,
        deadlineReached: reached,
      })
    }

    const triggeredAutoSubmit = reached ? triggerAutoSubmitOnce() : false

    return {
      remainingSeconds: nextRemaining,
      deadlineReached: reached,
      shouldStopTimer: reached,
      triggeredAutoSubmit,
    }
  }

  async function startExam(): Promise<void> {
    if (disposed) return

    startAbort?.abort()
    submitAbort?.abort()
    submitInFlight = false
    retryAttemptInFlight = false
    autoSubmittedSeq = null
    activeAttemptId = generateMockExamAttemptId()

    const controller = new AbortController()
    startAbort = controller
    const seq = ++sessionSeq

    // Immediately clear any prior session and attempt state so a failed Retake
    // can never reactivate or auto-submit an obsolete exam session.
    updateState({
      session: null,
      result: null,
      loading: true,
      submitting: false,
      error: '',
      submitErrorCode: null,
      canRetrySubmit: false,
      deadlineReached: false,
      storageWarning: false,
      attemptPersistence: null,
      retryingAttemptSave: false,
      currentIdx: 0,
      answers: {},
      flagged: {},
      remainingSeconds: 0,
    })

    try {
      const res = await fetchImpl('/api/study/exams/start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ examId }),
        signal: controller.signal,
      })

      if (!res.ok) {
        if (res.status === 401) {
          updateState({
            session: null,
            error: MOCK_EXAM_AUTH_RECOVERY_MESSAGE,
            submitErrorCode: 'AUTH_REQUIRED',
            canRetrySubmit: false,
            loading: false,
          })
          return
        }
        let message = 'Unable to start this exam collection.'
        try {
          const body = (await res.json()) as { error?: unknown }
          if (typeof body?.error === 'string' && body.error.trim().length > 0) {
            message = body.error.trim()
          }
        } catch {
          // keep default message
        }
        throw new Error(message)
      }

      const started = (await res.json()) as StartedExamSession
      if (disposed || controller.signal.aborted || seq !== sessionSeq) return

      const remaining = computeRemainingSeconds(started.expiresAt, now())
      const reached = remaining === 0

      updateState({
        session: started,
        remainingSeconds: remaining,
        deadlineReached: reached,
        loading: false,
      })

      if (reached) {
        triggerAutoSubmitOnce()
      }
    } catch (err) {
      if (disposed || controller.signal.aborted || seq !== sessionSeq) return
      updateState({
        session: null,
        error: err instanceof Error ? err.message : 'Failed to start exam.',
        loading: false,
      })
    }
  }

  async function submitExam(): Promise<void> {
    if (disposed || !state.session || state.result || submitInFlight || state.submitting) {
      return
    }
    if (state.submitErrorCode !== null && !state.canRetrySubmit) {
      return
    }

    const reached = isExamDeadlineReached(state.session.expiresAt, now())
    if (reached) {
      // Prevent simultaneous or trailing auto-submit for this session.
      autoSubmittedSeq = sessionSeq
      if (!state.deadlineReached || state.remainingSeconds !== 0) {
        updateState({
          remainingSeconds: 0,
          deadlineReached: true,
        })
      }
    }

    await submitExamInternal()
  }

  function toggleOption(questionId: string, optionId: string, isMulti: boolean): void {
    if (disposed || !state.session || state.result || state.submitting || submitInFlight) {
      return
    }
    if (state.deadlineReached || isExamDeadlineReached(state.session.expiresAt, now())) {
      syncClock()
      return
    }

    const curr = state.answers[questionId] || []
    const nextForQuestion = !isMulti
      ? [optionId]
      : curr.includes(optionId)
        ? curr.filter((id) => id !== optionId)
        : [...curr, optionId]

    updateState({
      answers: {
        ...state.answers,
        [questionId]: nextForQuestion,
      },
    })
  }

  function toggleFlag(questionId: string): void {
    if (disposed || !state.session || state.result || state.submitting || submitInFlight) {
      return
    }
    if (state.deadlineReached || isExamDeadlineReached(state.session.expiresAt, now())) {
      syncClock()
      return
    }

    updateState({
      flagged: {
        ...state.flagged,
        [questionId]: !state.flagged[questionId],
      },
    })
  }

  function selectQuestion(index: number): void {
    if (disposed || !state.session || state.submitting) return
    const maxIdx = Math.max(0, state.session.questions.length - 1)
    const bounded = Math.min(Math.max(0, index), maxIdx)
    if (bounded !== state.currentIdx) {
      updateState({ currentIdx: bounded })
    }
  }

  function goPrevious(): void {
    if (disposed || !state.session || state.submitting || state.currentIdx <= 0) return
    updateState({ currentIdx: Math.max(0, state.currentIdx - 1) })
  }

  function goNext(): void {
    if (disposed || !state.session || state.submitting) return
    const total = state.session.questions.length
    if (state.currentIdx >= total - 1) return
    updateState({ currentIdx: Math.min(total - 1, state.currentIdx + 1) })
  }

  function retrySaveResult(): boolean {
    if (disposed || !state.result) return false
    let persisted = true
    if (onRecordResult) {
      try {
        persisted = onRecordResult(state.result) !== false
      } catch {
        persisted = false
      }
    }
    if (state.storageWarning !== !persisted) {
      updateState({ storageWarning: !persisted })
    }
    return persisted
  }

  async function retryAttemptSave(): Promise<boolean> {
    if (disposed || !state.result || retryAttemptInFlight) return false
    const current = state.attemptPersistence
    if (!current) return false
    if (current.status === 'saved') return true
    const token = current.saveReceiptToken
    if (!token) return false

    const seqAtRetry = sessionSeq
    const attemptId = current.attemptId || activeAttemptId
    retryAttemptInFlight = true
    updateState({ retryingAttemptSave: true })

    try {
      const res = await fetchImpl('/api/study/attempts/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          saveReceiptToken: token,
          ...(expectedUserId ? { expectedUserId } : {}),
        }),
      })

      if (disposed || seqAtRetry !== sessionSeq) return false

      let body: {
        persistence?: AttemptPersistenceResult
        code?: string
        error?: string
      } | null = null
      try {
        body = (await res.json()) as {
          persistence?: AttemptPersistenceResult
          code?: string
          error?: string
        }
      } catch {
        body = null
      }

      if (res.ok && body?.persistence?.status === 'saved') {
        updateState({
          attemptPersistence: body.persistence,
          retryingAttemptSave: false,
        })
        return true
      }

      const failedPersistence =
        body?.persistence?.status === 'failed' ? body.persistence : null
      const retryable =
        failedPersistence?.retryable ??
        (res.status !== 400 && res.status !== 403 && res.status !== 409)
      updateState({
        attemptPersistence: {
          status: 'failed',
          attemptId,
          completedAt: failedPersistence?.completedAt || current.completedAt,
          errorCode: failedPersistence?.errorCode || body?.code || 'PERSISTENCE_FAILED',
          retryable,
          saveReceiptToken: retryable ? token : undefined,
        },
        retryingAttemptSave: false,
      })
      return false
    } catch {
      if (disposed || seqAtRetry !== sessionSeq) return false
      updateState({
        attemptPersistence: {
          status: 'failed',
          attemptId,
          completedAt: current.completedAt,
          errorCode: 'NETWORK_ERROR',
          retryable: true,
          saveReceiptToken: token,
        },
        retryingAttemptSave: false,
      })
      return false
    } finally {
      if (seqAtRetry === sessionSeq) {
        retryAttemptInFlight = false
        if (state.retryingAttemptSave) {
          updateState({ retryingAttemptSave: false })
        }
      }
    }
  }

  function dispose(): void {
    disposed = true
    startAbort?.abort()
    submitAbort?.abort()
    sessionSeq += 1
    submitInFlight = false
    retryAttemptInFlight = false
  }

  return {
    getState: () => state,
    startExam,
    submitExam,
    retrySaveResult,
    retryAttemptSave,
    syncClock,
    toggleOption,
    toggleFlag,
    selectQuestion,
    goPrevious,
    goNext,
    dispose,
  }
}
