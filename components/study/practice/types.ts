import type { GradedQuestionResult } from '../../../lib/study/services/grading'

export type PracticeFilter = 'all' | 'incorrect' | 'bookmarked'

export type PracticeFetchStatus = 'idle' | 'loading' | 'switching' | 'error' | 'loaded'

export type PracticeResultEntry = GradedQuestionResult & {
  /** Content version of the question when this result was graded on the server. */
  contentVersion?: number
  /** Legacy flag retained for type compatibility. */
  restored?: boolean
}

export interface LegacyBookmarkImportCandidate {
  examId: string
  questionIds: string[]
}
