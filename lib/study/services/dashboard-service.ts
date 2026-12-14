/**
 * lib/study/services/dashboard-service.ts - Real persisted Study Dashboard metrics
 * ─────────────────────────────────────────────────────────────────────────────────
 * Computes all dashboard metrics strictly from persisted Notion Study System
 * repositories (ExamCollection, StudyQuestion, FsrsCardState, ReviewEvent).
 */

import type { StudyRepositories } from '../repositories'
import type {
  FsrsCardState,
  ReviewEvent,
  StudyAttemptRecord,
  StudyQuestion,
  StudyRating,
} from '../types'
import { EXAM_PASS_THRESHOLD_PERCENT } from './exam-service'
import type {
  DashboardExamItem,
  DashboardOverviewMetrics,
  ExamDashboardMetrics,
  MockExamCollectionStatus,
  PracticeCollectionStatus,
} from '../local-progress/dashboard'

export interface UpcomingReviewBuckets {
  tomorrow: number
  next3Days: number
  next7Days: number
  later: number
}

export interface ExamProgressSummary {
  examId: string
  title: string
  certificationCategory: string
  totalQuestions: number
  studiedCount: number
  dueCount: number
  masteredCount: number
}

export interface TopicProgressSummary {
  topic: string
  totalQuestions: number
  studiedCount: number
  dueCount: number
  masteredCount: number
}

export interface RecentReviewItem {
  eventId: string
  questionId: string
  examId: string
  topic: string
  rating: StudyRating
  resultingState: string
  reviewedAt: string
  nextDue: string
}

export interface StudyDashboardData {
  generatedAt: string
  dueToday: number
  newCards: number
  totalCardsStudied: number
  totalPublishedQuestions: number
  studyStreakDays: number
  upcomingReviews: UpcomingReviewBuckets
  progressByExam: ExamProgressSummary[]
  progressByTopic: TopicProgressSummary[]
  recentlyReviewed: RecentReviewItem[]
}

function toUtcDayKey(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10)
}

export function computeUtcStudyStreak(
  reviewEvents: ReviewEvent[],
  nowIso: string
): number {
  if (reviewEvents.length === 0) return 0

  const reviewedDays = new Set<string>()
  for (const ev of reviewEvents) {
    if (ev.reviewedAt && !Number.isNaN(Date.parse(ev.reviewedAt))) {
      reviewedDays.add(toUtcDayKey(ev.reviewedAt))
    }
  }
  if (reviewedDays.size === 0) return 0

  const nowDate = new Date(nowIso)
  const dayMs = 24 * 60 * 60 * 1000
  const todayUtc = Date.UTC(
    nowDate.getUTCFullYear(),
    nowDate.getUTCMonth(),
    nowDate.getUTCDate()
  )

  let cursorMs = todayUtc
  const todayKey = new Date(todayUtc).toISOString().slice(0, 10)
  const yesterdayKey = new Date(todayUtc - dayMs).toISOString().slice(0, 10)

  if (!reviewedDays.has(todayKey)) {
    if (!reviewedDays.has(yesterdayKey)) return 0
    cursorMs = todayUtc - dayMs
  }

  let streak = 0
  while (reviewedDays.has(new Date(cursorMs).toISOString().slice(0, 10))) {
    streak += 1
    cursorMs -= dayMs
  }
  return streak
}

export interface StudyDashboardCatalogExam {
  examId: string
  title: string
  certificationCategory: string
  questionCount: number
}

export interface StudyDashboardCatalog {
  generatedAt: string
  exams: StudyDashboardCatalogExam[]
}

export interface StudyDashboardOverviewResponse extends DashboardOverviewMetrics {
  generatedAt: string
}

/**
 * Computes the exact Study Dashboard overview metrics from database-backed
 * completed Practice and Mock Exam attempts, matching the existing Dashboard
 * calculation definitions identically without touching LocalStorage.
 */
export function computeDashboardOverviewFromAttempts(
  exams: readonly DashboardExamItem[],
  attempts: readonly StudyAttemptRecord[],
  expectedUserId?: string
): DashboardOverviewMetrics {
  const scopedAttempts = expectedUserId
    ? attempts.filter((a) => a.userId === expectedUserId)
    : attempts

  const practiceByExam = new Map<string, StudyAttemptRecord[]>()
  const mockExamByExam = new Map<string, StudyAttemptRecord[]>()

  for (const attempt of scopedAttempts) {
    if (attempt.mode === 'practice') {
      const list = practiceByExam.get(attempt.examId) || []
      list.push(attempt)
      practiceByExam.set(attempt.examId, list)
    } else if (attempt.mode === 'mock_exam') {
      const list = mockExamByExam.get(attempt.examId) || []
      list.push(attempt)
      mockExamByExam.set(attempt.examId, list)
    }
  }

  let completedPracticeCount = 0
  let completedMockExamCount = 0
  let latestPracticeAccuracy: number | null = null
  let latestPracticeTimestampMs = -1
  let bestExamScore: number | null = null

  const pickLatest = (list: StudyAttemptRecord[]): StudyAttemptRecord | null => {
    if (list.length === 0) return null
    let latest = list[0]
    let latestMs = Date.parse(latest.completedAt)
    for (let i = 1; i < list.length; i++) {
      const ts = Date.parse(list[i].completedAt)
      if (!Number.isNaN(ts) && (Number.isNaN(latestMs) || ts >= latestMs)) {
        latest = list[i]
        latestMs = ts
      }
    }
    return latest
  }

  const examMetrics: ExamDashboardMetrics[] = exams.map((exam) => {
    const totalQuestions = exam.questionCount
    const practiceAttempts = practiceByExam.get(exam.examId) || []
    const latestPractice = pickLatest(practiceAttempts)

    let practiceStatus: PracticeCollectionStatus = 'not_started'
    let checkedCount = 0
    let accuracyPercent: number | null = null
    let actionLabel: ExamDashboardMetrics['practice']['actionLabel'] = 'Start Practice'

    if (latestPractice) {
      const answeredQuestions = latestPractice.correctAnswers + latestPractice.incorrectAnswers
      practiceStatus = 'completed'
      checkedCount =
        answeredQuestions > 0
          ? Math.min(answeredQuestions, totalQuestions || answeredQuestions)
          : 0
      accuracyPercent = latestPractice.scorePercent
      actionLabel = 'Practice Again'
      completedPracticeCount += 1

      const ts = Date.parse(latestPractice.completedAt)
      if (!Number.isNaN(ts) && ts >= latestPracticeTimestampMs) {
        latestPracticeTimestampMs = ts
        latestPracticeAccuracy = latestPractice.scorePercent
      }
    }

    const progressPercent =
      totalQuestions > 0 ? Math.min(100, Math.round((checkedCount / totalQuestions) * 100)) : 0

    const mockAttempts = mockExamByExam.get(exam.examId) || []
    const latestMock = pickLatest(mockAttempts)

    let mockExamStatus: MockExamCollectionStatus = 'not_attempted'
    let latestScorePercent: number | null = null
    let bestScorePercent: number | null = null
    let latestPassed: boolean | null = null
    let bestPassed: boolean | null = null

    if (latestMock) {
      completedMockExamCount += 1
      latestScorePercent = latestMock.scorePercent
      latestPassed = latestMock.scorePercent >= EXAM_PASS_THRESHOLD_PERCENT
      bestScorePercent = mockAttempts.reduce(
        (max, item) => Math.max(max, item.scorePercent),
        latestMock.scorePercent
      )
      bestPassed = bestScorePercent >= EXAM_PASS_THRESHOLD_PERCENT
      mockExamStatus = latestPassed ? 'passed' : 'not_passed'
      if (bestExamScore === null || bestScorePercent > bestExamScore) {
        bestExamScore = bestScorePercent
      }
    }

    return {
      exam,
      practice: {
        status: practiceStatus,
        checkedCount,
        totalQuestions,
        progressPercent,
        accuracyPercent,
        hasOngoingAttempt: false,
        hasCompletedSummary: Boolean(latestPractice),
        actionLabel,
      },
      mockExam: {
        status: mockExamStatus,
        latestScorePercent,
        bestScorePercent,
        latestPassed,
        bestPassed,
        attemptsCount: mockAttempts.length,
      },
    }
  })

  return {
    totalCollections: exams.length,
    completedPracticeCount,
    completedMockExamCount,
    latestPracticeAccuracy,
    bestExamScore,
    exams: examMetrics,
  }
}

/**
 * Loads the authoritative database-backed Study Dashboard overview for the
 * authenticated user from published ExamCollections (cached) and persisted
 * Study Attempts (scoped strictly by `userId`).
 */
export async function getStudyDashboardOverview(
  userId: string,
  repos: StudyRepositories,
  nowIso: string = new Date().toISOString()
): Promise<StudyDashboardOverviewResponse> {
  const [exams, attempts] = await Promise.all([
    repos.exams.list({ status: 'published' }),
    repos.attempts ? repos.attempts.listByUser(userId) : Promise.resolve([]),
  ])

  const examItems: DashboardExamItem[] = exams.map((exam) => ({
    examId: exam.examId,
    title: exam.title,
    certificationCategory: exam.certificationCategory,
    questionCount: exam.questionCount,
  }))

  const metrics = computeDashboardOverviewFromAttempts(examItems, attempts, userId)
  return {
    generatedAt: nowIso,
    ...metrics,
  }
}

/**
 * Lightweight Dashboard catalog query: fetches only published exam collections
 * without touching FSRS card states or review event history.
 */
export async function getStudyDashboardCatalog(
  repos: StudyRepositories,
  nowIso: string = new Date().toISOString()
): Promise<StudyDashboardCatalog> {
  const exams = await repos.exams.list({ status: 'published' })
  return {
    generatedAt: nowIso,
    exams: exams.map((exam) => ({
      examId: exam.examId,
      title: exam.title,
      certificationCategory: exam.certificationCategory,
      questionCount: exam.questionCount,
    })),
  }
}

export async function getStudyDashboardData(
  userId: string,
  repos: StudyRepositories,
  nowIso: string = new Date().toISOString()
): Promise<StudyDashboardData> {
  const [exams, cardStates, reviewEvents] = await Promise.all([
    repos.exams.list({ status: 'published' }),
    repos.cardStates.listByUser(userId),
    repos.reviewEvents.listByUser(userId, { limit: 200 }),
  ])

  const questionsByExam = new Map<string, StudyQuestion[]>()
  const questionById = new Map<string, StudyQuestion>()

  for (const exam of exams) {
    const qs = await repos.questions.listByExamId(exam.examId, { status: 'published' })
    questionsByExam.set(exam.examId, qs)
    for (const q of qs) {
      questionById.set(q.questionId, q)
    }
  }

  const stateByQuestionId = new Map<string, FsrsCardState>()
  for (const st of cardStates) {
    stateByQuestionId.set(st.questionId, st)
  }

  const nowMs = Date.parse(nowIso)
  const endOfTodayDate = new Date(nowMs)
  endOfTodayDate.setUTCHours(23, 59, 59, 999)
  const endOfTodayMs = endOfTodayDate.getTime()
  const dayMs = 24 * 60 * 60 * 1000

  let dueToday = 0
  let newCards = 0
  let totalCardsStudied = 0
  const upcomingReviews: UpcomingReviewBuckets = {
    tomorrow: 0,
    next3Days: 0,
    next7Days: 0,
    later: 0,
  }

  const topicMap = new Map<string, TopicProgressSummary>()

  const progressByExam: ExamProgressSummary[] = exams.map((exam) => {
    const qs = questionsByExam.get(exam.examId) || []
    let studiedCount = 0
    let dueCount = 0
    let masteredCount = 0

    for (const q of qs) {
      const st = stateByQuestionId.get(q.questionId)
      const topicEntry = topicMap.get(q.topic) || {
        topic: q.topic,
        totalQuestions: 0,
        studiedCount: 0,
        dueCount: 0,
        masteredCount: 0,
      }
      topicEntry.totalQuestions += 1

      if (!st || st.card.reps === 0 || st.card.state === 'New') {
        newCards += 1
      } else {
        totalCardsStudied += 1
        studiedCount += 1
        topicEntry.studiedCount += 1

        const isMastered = st.card.state === 'Review' && st.card.scheduledDays >= 7
        if (isMastered) {
          masteredCount += 1
          topicEntry.masteredCount += 1
        }

        const dueMs = Date.parse(st.due)
        if (!Number.isNaN(dueMs)) {
          if (dueMs <= endOfTodayMs) {
            dueToday += 1
            dueCount += 1
            topicEntry.dueCount += 1
          } else if (dueMs <= endOfTodayMs + dayMs) {
            upcomingReviews.tomorrow += 1
          } else if (dueMs <= endOfTodayMs + 3 * dayMs) {
            upcomingReviews.next3Days += 1
          } else if (dueMs <= endOfTodayMs + 7 * dayMs) {
            upcomingReviews.next7Days += 1
          } else {
            upcomingReviews.later += 1
          }
        }
      }

      topicMap.set(q.topic, topicEntry)
    }

    return {
      examId: exam.examId,
      title: exam.title,
      certificationCategory: exam.certificationCategory,
      totalQuestions: qs.length,
      studiedCount,
      dueCount,
      masteredCount,
    }
  })

  const progressByTopic = [...topicMap.values()].sort((a, b) =>
    a.topic.localeCompare(b.topic)
  )

  const recentlyReviewed: RecentReviewItem[] = reviewEvents.slice(0, 15).map((ev) => {
    const q = questionById.get(ev.questionId)
    return {
      eventId: ev.eventId,
      questionId: ev.questionId,
      examId: q?.examId || 'unknown',
      topic: q?.topic || 'General',
      rating: ev.rating,
      resultingState: ev.resultingState.state,
      reviewedAt: ev.reviewedAt,
      nextDue: ev.resultingState.due,
    }
  })

  return {
    generatedAt: nowIso,
    dueToday,
    newCards,
    totalCardsStudied,
    totalPublishedQuestions: questionById.size,
    studyStreakDays: computeUtcStudyStreak(reviewEvents, nowIso),
    upcomingReviews,
    progressByExam,
    progressByTopic,
    recentlyReviewed,
  }
}
