import { requireStudyPageSession } from '../../lib/study/auth/guard'
import { createNotionStudyRepositories } from '../../lib/study/repositories'
import {
  getStudyDashboardOverview,
  type StudyDashboardOverviewResponse,
} from '../../lib/study/services/dashboard-service'
import StudyDashboardClient from '../../components/study/StudyDashboardClient'

export const dynamic = 'force-dynamic'

export default async function StudyHomePage() {
  const user = await requireStudyPageSession({ returnTo: '/study' })

  let initialOverview: StudyDashboardOverviewResponse | null = null
  try {
    const repos = createNotionStudyRepositories()
    initialOverview = await getStudyDashboardOverview(user.userId, repos)
  } catch {
    initialOverview = null
  }

  return <StudyDashboardClient initialOverview={initialOverview} />
}
