import { NextResponse } from 'next/server'
import { requireStudyApiSession } from '../../../../../lib/study/auth/guard'
import {
  NO_STORE_PRIVATE_HEADERS,
  getClientIp,
  checkApiRateLimit,
} from '../../../../../lib/study/auth/security'
import { createNotionStudyRepositories } from '../../../../../lib/study/repositories'
import { BookmarkServiceError } from '../../../../../lib/study/services/bookmark-service'
import { getBookmarkedPracticePayload } from '../../../../../lib/study/services/practice-service'

export const dynamic = 'force-dynamic'

export async function GET(request: Request) {
  const rate = checkApiRateLimit(
    getClientIp(request),
    'study-practice-bookmarks-load',
    60,
    60 * 1000
  )
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many requests' },
      {
        status: 429,
        headers: { ...NO_STORE_PRIVATE_HEADERS, 'Retry-After': String(rate.retryAfterSec) },
      }
    )
  }

  const guard = await requireStudyApiSession(request)
  if (!guard.ok) return guard.response

  try {
    const repos = createNotionStudyRepositories()
    const payload = await getBookmarkedPracticePayload(guard.user.userId, repos)
    return NextResponse.json(
      { ...payload, userId: guard.user.userId },
      { status: 200, headers: NO_STORE_PRIVATE_HEADERS }
    )
  } catch (err) {
    if (err instanceof BookmarkServiceError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    return NextResponse.json(
      { error: 'Unable to load bookmarked practice questions right now.' },
      { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }
}
