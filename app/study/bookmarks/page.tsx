import { requireStudyPageSession } from '../../../lib/study/auth/guard'
import PracticeBookmarksClient from '../../../components/study/PracticeBookmarksClient'

export const dynamic = 'force-dynamic'

export default async function StudyPracticeBookmarksPage() {
  const user = await requireStudyPageSession({ returnTo: '/study/bookmarks' })

  return <PracticeBookmarksClient userId={user.userId} />
}
