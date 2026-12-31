'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { StudyQuestionPrompt } from '../../lib/study/types'
import {
  computePracticeCompletionSummary,
  removeQuestionFromBookmarksList,
} from '../../lib/study/practice-completion'
import { StudyLink } from './StudyNavigationContext'
import { PracticeQuestionCardSkeleton } from './StudySkeletons'
import PracticeQuestionCard from './practice/PracticeQuestionCard'
import { usePracticeKeyboardShortcuts } from './practice/usePracticeKeyboardShortcuts'
import type { PracticeResultEntry } from './practice/types'

type LoadStatus = 'loading' | 'loaded' | 'error'

/**
 * Practice Bookmarks mode: reuses the existing Practice Mode question card,
 * answer checking (`POST /api/study/practice/check`), and keyboard shortcuts
 * against only the authenticated user's currently bookmarked questions.
 *
 * - All answer selections, checked results, and completion state are temporary
 *   client-side state (no PracticeAttempt, ReviewEvent, or CardState writes).
 * - The ONLY database mutation is explicit unbookmarking via `POST /api/study/bookmarks`
 *   with `action: 'remove'`, removing the question from the session only after confirmation.
 */
export default function PracticeBookmarksClient({ userId }: { userId: string }) {
  const [loadStatus, setLoadStatus] = useState<LoadStatus>('loading')
  const [loadError, setLoadError] = useState('')
  const [actionError, setActionError] = useState('')

  const [questions, setQuestions] = useState<StudyQuestionPrompt[]>([])
  const [currentIdx, setCurrentIdx] = useState(0)
  const [selections, setSelections] = useState<Record<string, string[]>>({})
  const [results, setResults] = useState<Record<string, PracticeResultEntry>>({})
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [unbookmarkingId, setUnbookmarkingId] = useState<string | null>(null)
  const [isCompleted, setIsCompleted] = useState(false)

  const loadAbortRef = useRef<AbortController | null>(null)
  const loadSeqRef = useRef(0)
  const checkInFlightRef = useRef<string | null>(null)
  const unbookmarkInFlightRef = useRef<string | null>(null)

  const loadBookmarkedQuestions = useCallback(async () => {
    loadAbortRef.current?.abort()
    const controller = new AbortController()
    loadAbortRef.current = controller
    const seq = ++loadSeqRef.current

    setLoadStatus('loading')
    setLoadError('')
    setActionError('')

    try {
      const res = await fetch('/api/study/practice/bookmarks', {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
      })

      if (seq !== loadSeqRef.current) return

      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null
        throw new Error(body?.error || 'Unable to load your bookmarked questions.')
      }

      const data = (await res.json()) as {
        questions?: StudyQuestionPrompt[]
        userId?: string
      }

      if (seq !== loadSeqRef.current) return
      if (data.userId && data.userId !== userId) {
        throw new Error('Signed-in account changed. Reload the page to continue.')
      }

      setQuestions(Array.isArray(data.questions) ? data.questions : [])
      setCurrentIdx(0)
      setSelections({})
      setResults({})
      setCheckingId(null)
      setUnbookmarkingId(null)
      checkInFlightRef.current = null
      unbookmarkInFlightRef.current = null
      setIsCompleted(false)
      setLoadStatus('loaded')
    } catch (err) {
      if (controller.signal.aborted || seq !== loadSeqRef.current) return
      setLoadError(
        err instanceof Error ? err.message : 'Unable to load your bookmarked questions.'
      )
      setLoadStatus('error')
    }
  }, [userId])

  useEffect(() => {
    void loadBookmarkedQuestions()
    return () => {
      loadAbortRef.current?.abort()
      loadSeqRef.current += 1
    }
  }, [loadBookmarkedQuestions])

  const safeIndex =
    questions.length > 0 ? Math.min(Math.max(0, currentIdx), questions.length - 1) : 0
  const currentQ = questions[safeIndex] || null

  const bookmarksMap = useMemo(() => {
    const map: Record<string, boolean> = {}
    for (const q of questions) {
      map[q.questionId] = true
    }
    return map
  }, [questions])

  const summary = useMemo(
    () => computePracticeCompletionSummary(questions, results, bookmarksMap, selections),
    [questions, results, bookmarksMap, selections]
  )

  const toggleOption = useCallback(
    (questionId: string, optionId: string, isMulti: boolean) => {
      if (results[questionId] || checkingId !== null || unbookmarkingId !== null) return
      setActionError('')
      setSelections((prev) => {
        const current = prev[questionId] || []
        const next = isMulti
          ? current.includes(optionId)
            ? current.filter((id) => id !== optionId)
            : [...current, optionId]
          : [optionId]
        return { ...prev, [questionId]: next }
      })
    },
    [results, checkingId, unbookmarkingId]
  )

  const checkAnswer = useCallback(
    async (questionId: string, overrideSelected?: string[]) => {
      const selected = overrideSelected ?? selections[questionId] ?? []
      if (
        selected.length === 0 ||
        results[questionId] ||
        checkInFlightRef.current !== null ||
        unbookmarkInFlightRef.current !== null
      ) {
        return
      }

      checkInFlightRef.current = questionId
      setCheckingId(questionId)
      setActionError('')

      try {
        const res = await fetch('/api/study/practice/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            questionId,
            selectedOptionIds: selected,
            expectedUserId: userId,
          }),
        })

        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null
          throw new Error(body?.error || 'Unable to check answer right now.')
        }

        const graded = (await res.json()) as PracticeResultEntry & { userId?: string }
        if (graded.userId && graded.userId !== userId) {
          throw new Error('Signed-in account changed. Reload the page to continue.')
        }

        setResults((prev) => ({ ...prev, [questionId]: graded }))
      } catch (err) {
        setActionError(
          err instanceof Error ? err.message : 'Unable to check answer right now.'
        )
      } finally {
        if (checkInFlightRef.current === questionId) {
          checkInFlightRef.current = null
        }
        setCheckingId(null)
      }
    },
    [selections, results, userId]
  )

  const unbookmarkQuestion = useCallback(
    async (questionId: string) => {
      if (unbookmarkInFlightRef.current !== null || checkInFlightRef.current !== null) {
        return
      }
      const target = questions.find((q) => q.questionId === questionId)
      if (!target) return

      unbookmarkInFlightRef.current = questionId
      setUnbookmarkingId(questionId)
      setActionError('')

      try {
        const res = await fetch('/api/study/bookmarks', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
          body: JSON.stringify({
            action: 'remove',
            examId: target.examId,
            questionId: target.questionId,
            expectedUserId: userId,
          }),
        })

        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null
          throw new Error(body?.error || 'Unable to remove bookmark right now.')
        }

        const payload = (await res.json().catch(() => null)) as { userId?: string } | null
        if (!payload || (payload.userId && payload.userId !== userId)) {
          throw new Error('Could not verify bookmark removal. Please try again.')
        }

        // Remove question ONLY after confirmed server-side persistence
        setQuestions((prev) => {
          const next = removeQuestionFromBookmarksList(prev, safeIndex, questionId)
          setCurrentIdx(next.nextIdx)
          return next.questions
        })
        setSelections((prev) => {
          if (!(questionId in prev)) return prev
          const copy = { ...prev }
          delete copy[questionId]
          return copy
        })
        setResults((prev) => {
          if (!(questionId in prev)) return prev
          const copy = { ...prev }
          delete copy[questionId]
          return copy
        })
      } catch (err) {
        setActionError(
          err instanceof Error
            ? err.message
            : 'Unable to remove bookmark right now. The question was kept in your list.'
        )
      } finally {
        if (unbookmarkInFlightRef.current === questionId) {
          unbookmarkInFlightRef.current = null
        }
        setUnbookmarkingId(null)
      }
    },
    [questions, safeIndex, userId]
  )

  const goPrevious = useCallback(() => {
    setActionError('')
    setCurrentIdx((idx) => Math.max(0, idx - 1))
  }, [])

  const goNext = useCallback(() => {
    setActionError('')
    setCurrentIdx((idx) => Math.min(Math.max(0, questions.length - 1), idx + 1))
  }, [questions.length])

  const finishSession = useCallback(() => {
    setActionError('')
    setIsCompleted(true)
  }, [])

  const restartSession = useCallback(() => {
    void loadBookmarkedQuestions()
  }, [loadBookmarkedQuestions])

  const currentGraded = currentQ ? Boolean(results[currentQ.questionId]) : false
  const hasCurrentSelection = currentQ
    ? (selections[currentQ.questionId]?.length ?? 0) > 0
    : false
  const isAtLastQuestion = questions.length > 0 && safeIndex === questions.length - 1
  const canGoPrevious = safeIndex > 0 && unbookmarkingId === null
  const canGoNext = !isAtLastQuestion && questions.length > 0 && unbookmarkingId === null
  const showFinishPractice = isAtLastQuestion && questions.length > 0
  const canFinishPractice =
    showFinishPractice && checkingId === null && unbookmarkingId === null

  usePracticeKeyboardShortcuts({
    enabled:
      loadStatus === 'loaded' &&
      !isCompleted &&
      currentQ !== null &&
      unbookmarkingId === null,
    currentQuestionId: currentQ?.questionId ?? null,
    currentGraded,
    hasCurrentSelection,
    isChecking: checkingId !== null,
    isFinishing: false,
    canGoPrevious,
    canGoNext,
    showFinishPractice,
    canFinishPractice,
    onPrevious: goPrevious,
    onNext: goNext,
    onCheckAnswer: (qId) => {
      void checkAnswer(qId)
    },
    onFinishPractice: finishSession,
  })

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-8 sm:py-10 space-y-6">
      {/* ── Header ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="min-w-0">
          <h1 className="font-serif text-2xl font-medium text-ink-700 dark:text-sage-100 m-0">
            Practice Bookmarks
          </h1>
          <p className="text-[0.82rem] text-ink-400 dark:text-sage-500 mt-1 mb-0">
            Practice your bookmarked questions at your own pace without affecting Active Recall scheduling.
          </p>
        </div>

        {loadStatus === 'loaded' && questions.length > 0 && !isCompleted && (
          <div className="font-mono text-xs tabular-nums text-ink-500 dark:text-sage-400 shrink-0">
            Question {safeIndex + 1} of {questions.length}
          </div>
        )}
      </div>

      {/* ── Inline Action Error Banner (Check Answer / Unbookmark failure) ── */}
      {actionError && (
        <div
          role="alert"
          className="rounded-zen px-4 py-3 bg-rose-50/80 dark:bg-rose-950/30 border border-earth-rust/40 dark:border-rose-400/40 text-sm text-earth-rust dark:text-rose-200 flex items-center justify-between gap-3 animate-study-feedback"
        >
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError('')}
            className="text-xs font-medium underline shrink-0"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* ── Main Content ── */}
      {loadStatus === 'loading' ? (
        <PracticeQuestionCardSkeleton />
      ) : loadStatus === 'error' ? (
        <div className="rounded-card p-8 text-center bg-rice-paper-50/80 dark:bg-tea-slate-200/50 border border-rice-paper-400/60 dark:border-tea-slate-50/40 space-y-4 animate-study-feedback">
          <p className="text-sm text-earth-rust dark:text-rose-200 m-0">
            {loadError || 'Could not load your bookmarked questions.'}
          </p>
          <div className="flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => {
                void loadBookmarkedQuestions()
              }}
              className="px-4 py-2 rounded-zen text-xs font-medium bg-matcha-500 hover:bg-matcha-600 text-white transition-colors duration-150 motion-reduce:transition-none"
            >
              Retry Loading Questions
            </button>
            <StudyLink
              href="/study"
              className="px-4 py-2 rounded-zen text-xs font-medium text-ink-600 dark:text-sage-300 border border-rice-paper-400 dark:border-tea-slate-50/60 no-underline"
            >
              Return to Dashboard
            </StudyLink>
          </div>
        </div>
      ) : questions.length === 0 ? (
        <div className="rounded-card p-8 sm:p-10 text-center bg-rice-paper-50/90 dark:bg-tea-slate-200/65 border border-rice-paper-400/70 dark:border-tea-slate-50/50 shadow-zen-sm space-y-5 animate-study-feedback">
          <div className="space-y-2">
            <h2 className="font-serif text-xl font-medium text-ink-700 dark:text-sage-100 m-0">
              No Bookmarked Questions
            </h2>
            <p className="text-[0.9rem] text-ink-500 dark:text-sage-400 max-w-md mx-auto m-0 leading-relaxed">
              You do not have any bookmarked questions right now. Bookmark questions in Practice Mode or Result Review to practice them here.
            </p>
          </div>
          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <StudyLink
              href="/study/practice"
              className="px-5 py-2.5 rounded-zen text-[0.84rem] font-medium bg-matcha-500 hover:bg-matcha-600 text-white shadow-zen-sm no-underline transition-colors duration-150 motion-reduce:transition-none"
            >
              Go to Practice
            </StudyLink>
            <StudyLink
              href="/study"
              className="px-4 py-2.5 rounded-zen text-[0.84rem] font-medium text-ink-600 dark:text-sage-300 border border-rice-paper-400 dark:border-tea-slate-50/60 no-underline"
            >
              Return to Dashboard
            </StudyLink>
          </div>
        </div>
      ) : isCompleted ? (
        <div className="rounded-card p-8 sm:p-10 text-center bg-rice-paper-50/90 dark:bg-tea-slate-200/65 border border-rice-paper-400/70 dark:border-tea-slate-50/50 shadow-zen-sm space-y-5 animate-study-feedback">
          <div className="space-y-2">
            <p className="text-[0.7rem] uppercase tracking-[0.2em] font-medium text-matcha-600 dark:text-matcha-400 m-0">
              Practice Bookmarks Complete
            </p>
            <h2 className="font-serif text-2xl font-medium text-ink-700 dark:text-sage-100 m-0">
              Session Finished
            </h2>
            <p className="text-[0.9rem] text-ink-500 dark:text-sage-400 max-w-md mx-auto m-0">
              You went through {questions.length} bookmarked question{questions.length === 1 ? '' : 's'}. Answers in this mode stay temporary and do not modify Active Recall schedules.
            </p>
          </div>

          <div className="grid grid-cols-3 gap-2.5 max-w-sm mx-auto text-center">
            <div className="rounded-zen py-2.5 px-3 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 border border-rice-paper-400/50 dark:border-tea-slate-50/40">
              <div className="font-serif text-lg font-medium tabular-nums text-matcha-600 dark:text-matcha-300">
                {summary.correctCount}
              </div>
              <div className="text-[0.7rem] text-ink-400 dark:text-sage-500">Correct</div>
            </div>
            <div className="rounded-zen py-2.5 px-3 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 border border-rice-paper-400/50 dark:border-tea-slate-50/40">
              <div className="font-serif text-lg font-medium tabular-nums text-earth-rust dark:text-rose-300">
                {summary.incorrectCount}
              </div>
              <div className="text-[0.7rem] text-ink-400 dark:text-sage-500">Incorrect</div>
            </div>
            <div className="rounded-zen py-2.5 px-3 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 border border-rice-paper-400/50 dark:border-tea-slate-50/40">
              <div className="font-serif text-lg font-medium tabular-nums text-ink-700 dark:text-sage-100">
                {questions.length}
              </div>
              <div className="text-[0.7rem] text-ink-400 dark:text-sage-500">Bookmarked</div>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <button
              type="button"
              onClick={restartSession}
              className="px-5 py-2.5 rounded-zen text-[0.84rem] font-medium bg-matcha-500 hover:bg-matcha-600 text-white shadow-zen-sm transition-colors duration-150 motion-reduce:transition-none"
            >
              Practice Bookmarks Again
            </button>
            <StudyLink
              href="/study"
              className="px-4 py-2.5 rounded-zen text-[0.84rem] font-medium text-ink-600 dark:text-sage-300 border border-rice-paper-400 dark:border-tea-slate-50/60 no-underline"
            >
              Return to Dashboard
            </StudyLink>
          </div>
        </div>
      ) : currentQ ? (
        <PracticeQuestionCard
          question={currentQ}
          positionIndex={safeIndex}
          filteredTotal={questions.length}
          selectedOptionIds={selections[currentQ.questionId] || []}
          graded={results[currentQ.questionId]}
          isChecking={checkingId === currentQ.questionId}
          isAnyCheckInFlight={checkingId !== null}
          isFinishing={false}
          isSwitching={false}
          isBookmarked
          bookmarkMode="unbookmark_only"
          isUnbookmarking={unbookmarkingId === currentQ.questionId}
          canGoPrevious={canGoPrevious}
          canGoNext={canGoNext}
          showFinishPractice={showFinishPractice}
          canFinishPractice={canFinishPractice}
          showUnansweredPrompt={false}
          summary={summary}
          onToggleOption={toggleOption}
          onCheckAnswer={(qId, overrideSelected) => {
            void checkAnswer(qId, overrideSelected)
          }}
          onToggleBookmark={(qId) => {
            void unbookmarkQuestion(qId)
          }}
          onRetryBookmarkSync={() => {}}
          onPrevious={goPrevious}
          onNext={goNext}
          onFinishPractice={finishSession}
          onGoToFirstUnanswered={() => {}}
        />
      ) : null}
    </div>
  )
}
