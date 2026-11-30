'use client'

import type { StudyQuestionPrompt } from '../../lib/study/types'
import StudyRichText from './StudyRichText'
import { StudyLink } from './StudyNavigationContext'
import type { PracticeResultEntry } from './practice/types'

interface PracticeCompletionProps {
  examTitle: string
  accuracyPercent: number
  answeredCount: number
  totalQuestions: number
  correctCount: number
  incorrectCount: number
  skippedCount: number
  bookmarkedCount: number
  questions: readonly StudyQuestionPrompt[]
  results: Readonly<Record<string, PracticeResultEntry>>
  onReviewIncorrect: () => void
  onReviewBookmarked: () => void
  onRestart: () => void
  disabled?: boolean
}

const RING_SIZE = 120
const RING_STROKE = 7
const RING_RADIUS = (RING_SIZE - RING_STROKE) / 2
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS

function getReviewOptionStyle(isCorrectOpt: boolean, isWrongSelection: boolean): {
  optionTone: string
  badgeTone: string
} {
  if (isCorrectOpt) {
    return {
      optionTone:
        'bg-matcha-50/85 dark:bg-matcha-900/35 border-matcha-400/80 dark:border-matcha-600/70 text-ink-700 dark:text-sage-100',
      badgeTone: 'bg-matcha-600 dark:bg-matcha-500 text-white',
    }
  }
  if (isWrongSelection) {
    return {
      optionTone:
        'bg-earth-rust/[0.09] dark:bg-earth-rust/[0.18] border-earth-rust/70 dark:border-earth-rust/75 text-ink-700 dark:text-sage-100',
      badgeTone: 'bg-earth-rust text-white',
    }
  }
  return {
    optionTone:
      'bg-rice-paper-100/60 dark:bg-tea-slate-300/45 border-rice-paper-400/50 dark:border-tea-slate-50/35 text-ink-500 dark:text-sage-400',
    badgeTone: 'bg-rice-paper-200 dark:bg-tea-slate-100 text-ink-600 dark:text-sage-300',
  }
}

export default function PracticeCompletion({
  examTitle,
  accuracyPercent,
  answeredCount,
  totalQuestions,
  correctCount,
  incorrectCount,
  skippedCount,
  bookmarkedCount,
  questions,
  results,
  onReviewIncorrect,
  onReviewBookmarked,
  onRestart,
  disabled = false,
}: PracticeCompletionProps) {
  const clampedAccuracy = Math.max(0, Math.min(100, accuracyPercent))
  const strokeDashoffset =
    RING_CIRCUMFERENCE - (clampedAccuracy / 100) * RING_CIRCUMFERENCE

  return (
    <div className="space-y-8 animate-study-feedback">
      <section
        aria-label="Practice completed summary"
        aria-busy={disabled || undefined}
        className={[
          'rounded-card p-6 sm:p-10 bg-rice-paper-50/95 dark:bg-tea-slate-200/70',
          'border border-rice-paper-400/75 dark:border-tea-slate-50/50 shadow-zen-sm',
          'space-y-8 transition-opacity duration-150 ease-zen motion-reduce:transition-none',
          disabled ? 'opacity-60' : 'opacity-100',
        ].join(' ')}
      >
        {/* ── Calm Header ── */}
        <header className="text-center space-y-2 max-w-lg mx-auto">
          <p className="text-[0.72rem] uppercase tracking-[0.18em] font-medium text-matcha-600 dark:text-matcha-400 m-0">
            {examTitle}
          </p>
          <h2 className="font-serif text-2xl sm:text-3xl font-medium text-ink-700 dark:text-sage-100 m-0">
            Practice Completed
          </h2>
          <p className="font-serif italic text-[0.95rem] text-ink-500 dark:text-sage-400 m-0">
            Small steps, lasting knowledge.
          </p>
        </header>

        {/* ── Circular Accuracy Indicator ── */}
        <div className="flex flex-col items-center gap-2">
          <div
            role="img"
            aria-label={`Practice accuracy: ${clampedAccuracy}%`}
            className="relative w-32 h-32 flex items-center justify-center"
          >
            <svg
              viewBox={`0 0 ${RING_SIZE} ${RING_SIZE}`}
              className="w-full h-full -rotate-90"
              aria-hidden="true"
            >
              <circle
                cx={RING_SIZE / 2}
                cy={RING_SIZE / 2}
                r={RING_RADIUS}
                fill="none"
                strokeWidth={RING_STROKE}
                className="stroke-rice-paper-300 dark:stroke-tea-slate-100"
              />
              <circle
                cx={RING_SIZE / 2}
                cy={RING_SIZE / 2}
                r={RING_RADIUS}
                fill="none"
                strokeWidth={RING_STROKE}
                strokeLinecap="round"
                strokeDasharray={RING_CIRCUMFERENCE}
                strokeDashoffset={strokeDashoffset}
                className="stroke-matcha-500 dark:stroke-matcha-400 transition-[stroke-dashoffset] duration-500 ease-zen motion-reduce:transition-none"
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
              <span className="font-serif text-3xl font-medium tabular-nums text-ink-700 dark:text-sage-100 leading-none">
                {clampedAccuracy}%
              </span>
              <span className="text-[0.68rem] uppercase tracking-[0.16em] text-ink-400 dark:text-sage-500 mt-1.5">
                Accuracy
              </span>
            </div>
          </div>
          {skippedCount > 0 && (
            <p className="text-[0.72rem] text-ink-400 dark:text-sage-500 m-0">
              Based on {answeredCount} answered{' '}
              {answeredCount === 1 ? 'question' : 'questions'} ({skippedCount} skipped)
            </p>
          )}
        </div>

        {/* ── Summary Metrics ── */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 text-center">
          <div className="rounded-zen py-3.5 px-3 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 border border-rice-paper-400/55 dark:border-tea-slate-50/40">
            <div className="font-serif text-xl font-medium tabular-nums text-ink-700 dark:text-sage-100">
              {answeredCount}
              <span className="text-xs font-mono text-ink-400 dark:text-sage-500 font-normal">
                /{totalQuestions}
              </span>
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Answered</div>
          </div>

          <div className="rounded-zen py-3.5 px-3 bg-matcha-50/85 dark:bg-matcha-900/30 border border-matcha-200/75 dark:border-matcha-700/50">
            <div className="font-serif text-xl font-medium tabular-nums text-matcha-700 dark:text-matcha-300">
              {correctCount}
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Correct</div>
          </div>

          <div className="rounded-zen py-3.5 px-3 bg-earth-rust/[0.07] dark:bg-earth-rust/[0.16] border border-earth-rust/30 dark:border-earth-rust/45">
            <div className="font-serif text-xl font-medium tabular-nums text-[#7A4932] dark:text-[#E2BBA2]">
              {incorrectCount}
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Incorrect</div>
          </div>

          <div className="rounded-zen py-3.5 px-3 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 border border-rice-paper-400/55 dark:border-tea-slate-50/40">
            <div className="font-serif text-xl font-medium tabular-nums text-ink-600 dark:text-sage-300">
              {skippedCount}
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Skipped</div>
          </div>

          <div className="col-span-2 sm:col-span-1 rounded-zen py-3.5 px-3 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 border border-rice-paper-400/55 dark:border-tea-slate-50/40">
            <div className="font-serif text-xl font-medium tabular-nums text-ink-700 dark:text-sage-100">
              {bookmarkedCount}
            </div>
            <div className="text-[0.74rem] text-ink-500 dark:text-sage-400 mt-0.5">Bookmarked</div>
          </div>
        </div>

        {/* ── Actions ── */}
        <div className="pt-2 border-t border-rice-paper-400/60 dark:border-tea-slate-50/40 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <button
              type="button"
              disabled={disabled || incorrectCount === 0}
              onClick={onReviewIncorrect}
              className="px-4 py-2.5 rounded-zen text-[0.84rem] font-medium bg-matcha-500 hover:bg-matcha-600 dark:bg-matcha-600 dark:hover:bg-matcha-500 text-white shadow-zen-sm transition-colors duration-150 motion-reduce:transition-none disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:bg-matcha-500 dark:disabled:hover:bg-matcha-600"
            >
              Review Incorrect Answers{incorrectCount > 0 ? ` (${incorrectCount})` : ''}
            </button>

            <button
              type="button"
              disabled={disabled || bookmarkedCount === 0}
              onClick={onReviewBookmarked}
              className="px-4 py-2.5 rounded-zen text-[0.84rem] font-medium text-ink-700 dark:text-sage-200 bg-rice-paper-100 dark:bg-tea-slate-300/70 border border-rice-paper-400/80 dark:border-tea-slate-50/60 hover:border-matcha-400/70 transition-colors duration-150 motion-reduce:transition-none disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Review Bookmarked Questions{bookmarkedCount > 0 ? ` (${bookmarkedCount})` : ''}
            </button>
          </div>

          <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
            <button
              type="button"
              disabled={disabled}
              onClick={onRestart}
              className="px-4 py-2 rounded-zen text-[0.82rem] font-medium text-ink-600 dark:text-sage-300 border border-rice-paper-400/80 dark:border-tea-slate-50/60 hover:border-matcha-400/70 hover:text-ink-700 dark:hover:text-sage-100 transition-colors duration-150 motion-reduce:transition-none disabled:opacity-40"
            >
              Retake Practice
            </button>

            <StudyLink
              href="/study"
              className="px-4 py-2 rounded-zen text-[0.82rem] font-medium text-ink-500 dark:text-sage-400 hover:text-matcha-600 dark:hover:text-matcha-300 no-underline transition-colors duration-150 motion-reduce:transition-none"
            >
              Return to Dashboard
            </StudyLink>
          </div>
        </div>
      </section>

      {/* ── Detailed Practice Review (Option Feedback & Explanations) ── */}
      {questions.length > 0 && (
        <section aria-label="Detailed practice review" className="space-y-4">
          <h3 className="font-serif text-lg font-medium text-ink-700 dark:text-sage-100 m-0">
            Detailed Review
          </h3>
          {questions.map((question, idx) => {
            const item = results[question.questionId]
            if (!item) return null
            const selectedSet = new Set(item.selectedOptionIds)
            const correctSet = new Set(item.correctOptionIds)
            const feedbackByOptionId = new Map<string, string>(
              item.optionFeedback.map((fb) => [fb.optionId, fb.feedback])
            )

            return (
              <article
                key={question.questionId}
                className="rounded-card p-5 sm:p-6 bg-rice-paper-50/90 dark:bg-tea-slate-200/60 border border-rice-paper-400/70 dark:border-tea-slate-50/50 space-y-3.5"
              >
                <div className="flex items-center justify-between text-xs">
                  <span className="font-mono text-ink-400 dark:text-sage-500">
                    Q{idx + 1} · {question.topic}
                  </span>
                  <span
                    className={`font-medium ${
                      item.isSkipped
                        ? 'text-ink-400 dark:text-sage-500'
                        : item.isCorrect
                          ? 'text-matcha-600 dark:text-matcha-300'
                          : 'text-earth-rust dark:text-rose-300'
                    }`}
                  >
                    {item.isSkipped ? 'Skipped' : item.isCorrect ? 'Correct' : 'Incorrect'}
                  </span>
                </div>

                <StudyRichText
                  text={question.questionText}
                  imageRefs={question.imageRefs}
                  placement="question"
                  className="font-serif text-base text-ink-700 dark:text-sage-100"
                />

                <ul className="space-y-2 list-none p-0 m-0">
                  {question.options.map((opt) => {
                    const isSelected = selectedSet.has(opt.id)
                    const isCorrectOpt = correctSet.has(opt.id)
                    const isWrongSelection = isSelected && !isCorrectOpt
                    const fbText = feedbackByOptionId.get(opt.id)
                    const { optionTone, badgeTone } = getReviewOptionStyle(
                      isCorrectOpt,
                      isWrongSelection
                    )

                    return (
                      <li
                        key={opt.id}
                        className={`rounded-zen px-3.5 py-2.5 border text-[0.86rem] ${optionTone}`}
                      >
                        <div className="flex items-start gap-2.5">
                          <span
                            className={`font-mono text-xs font-semibold px-1.5 py-0.5 rounded shrink-0 mt-0.5 ${badgeTone}`}
                          >
                            {opt.id}
                          </span>
                          <div className="flex-1 min-w-0">
                            <StudyRichText
                              text={opt.text}
                              imageRefs={question.imageRefs}
                              placement="option"
                              optionId={opt.id}
                            />
                            {fbText && (
                              <div className="mt-2 pt-2 border-t border-rice-paper-400/50 dark:border-tea-slate-50/30 text-xs text-ink-500 dark:text-sage-400">
                                <StudyRichText
                                  text={fbText}
                                  imageRefs={question.imageRefs}
                                  placement="feedback"
                                  optionId={opt.id}
                                />
                              </div>
                            )}
                          </div>
                        </div>
                      </li>
                    )
                  })}
                </ul>

                <div className="text-xs font-mono text-ink-500 dark:text-sage-400">
                  Your answer: {item.selectedOptionIds.join(', ') || 'None'} · Correct:{' '}
                  <strong className="text-matcha-700 dark:text-matcha-300">
                    {item.correctOptionIds.join(', ')}
                  </strong>
                </div>

                {item.explanation && (
                  <div className="rounded-zen p-3.5 bg-rice-paper-200/60 dark:bg-tea-slate-300/60 text-[0.85rem] leading-relaxed text-ink-600 dark:text-sage-300">
                    <StudyRichText
                      text={item.explanation}
                      imageRefs={question.imageRefs}
                      placement="explanation"
                    />
                  </div>
                )}
              </article>
            )
          })}
        </section>
      )}
    </div>
  )
}
