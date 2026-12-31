import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireStudyApiSession } from '../../../../../lib/study/auth/guard'
import {
  NO_STORE_PRIVATE_HEADERS,
  getClientIp,
  checkApiRateLimit,
} from '../../../../../lib/study/auth/security'
import { createNotionStudyRepositories } from '../../../../../lib/study/repositories'
import { stableIdSchema } from '../../../../../lib/study/schemas'
import { normalizeIanaTimeZone } from '../../../../../lib/study/timezone'
import {
  RecallServiceError,
  getRecallQueue,
  type RecallQueueMode,
} from '../../../../../lib/study/services/recall-service'

export const dynamic = 'force-dynamic'

const recallQueueModeSchema = z.enum(['normal', 'early'])

const recallQueuePostSchema = z.object({
  examId: z.string().trim().max(128).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  mode: recallQueueModeSchema.optional(),
  expectedUserId: stableIdSchema.optional(),
  timeZone: z.string().trim().max(100).optional(),
})

function logUnexpectedRecallQueueError(method: 'GET' | 'POST', err: unknown): void {
  const e = (err && typeof err === 'object' ? err : {}) as {
    name?: string
    code?: string
    status?: number
    notionCode?: string
  }
  console.error('[study-recall-queue] unexpected_error', {
    route: '/api/study/recall/queue',
    method,
    errorName: typeof e.name === 'string' ? e.name : 'UnknownError',
    code:
      typeof e.code === 'string'
        ? e.code
        : typeof e.notionCode === 'string'
          ? e.notionCode
          : undefined,
    status: typeof e.status === 'number' ? e.status : undefined,
  })
}

async function handleRecallQueueRequest(
  request: Request,
  method: 'GET' | 'POST',
  extractParams: (
    userId: string
  ) => Promise<
    | {
        ok: true
        examId?: string
        limit: number
        mode: RecallQueueMode
        expectedUserId?: string
        timeZone: string
      }
    | { ok: false; response: NextResponse }
  >
): Promise<NextResponse> {
  const rate = checkApiRateLimit(getClientIp(request), 'study-recall-queue', 60, 60 * 1000)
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

  const extracted = await extractParams(guard.user.userId)
  if (!extracted.ok) return extracted.response

  if (extracted.expectedUserId && extracted.expectedUserId !== guard.user.userId) {
    return NextResponse.json(
      {
        error: 'Signed-in account changed. Please refresh Active Recall.',
        code: 'ACCOUNT_MISMATCH',
      },
      { status: 403, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  try {
    const repos = createNotionStudyRepositories()
    if (!repos.bookmarks) {
      return NextResponse.json(
        { error: 'Study Bookmarks database is not configured.' },
        { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    // Authoritative server-side bookmarks are loaded inside getRecallQueue for guard.user.userId
    const queue = await getRecallQueue(guard.user.userId, repos, {
      examId: extracted.examId,
      limit: extracted.limit,
      mode: extracted.mode,
      expectedUserId: extracted.expectedUserId,
      timeZone: extracted.timeZone,
    })
    return NextResponse.json(
      { ...queue, userId: guard.user.userId },
      { status: 200, headers: NO_STORE_PRIVATE_HEADERS }
    )
  } catch (err) {
    if (err instanceof RecallServiceError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    logUnexpectedRecallQueueError(method, err)
    return NextResponse.json(
      { error: 'Unable to load recall queue right now.' },
      { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }
}

export async function GET(request: Request) {
  return handleRecallQueueRequest(request, 'GET', async () => {
    const { searchParams } = new URL(request.url)
    const examId = searchParams.get('examId')?.trim() || undefined
    const rawLimit = Number.parseInt(searchParams.get('limit') || '20', 10)
    const limit = Number.isFinite(rawLimit) ? rawLimit : 20
    const timeZone = normalizeIanaTimeZone(searchParams.get('timeZone'))

    let mode: RecallQueueMode = 'normal'
    if (searchParams.has('mode')) {
      const parsedMode = recallQueueModeSchema.safeParse(searchParams.get('mode')?.trim())
      if (!parsedMode.success) {
        return {
          ok: false,
          response: NextResponse.json(
            { error: 'Invalid recall queue mode' },
            { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
          ),
        }
      }
      mode = parsedMode.data
    }

    let expectedUserId: string | undefined
    if (searchParams.has('expectedUserId')) {
      const parsedExpected = stableIdSchema.safeParse(searchParams.get('expectedUserId'))
      if (!parsedExpected.success) {
        return {
          ok: false,
          response: NextResponse.json(
            { error: 'Invalid expectedUserId' },
            { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
          ),
        }
      }
      expectedUserId = parsedExpected.data
    }

    return { ok: true, examId, limit, mode, expectedUserId, timeZone }
  })
}

export async function POST(request: Request) {
  return handleRecallQueueRequest(request, 'POST', async () => {
    let body: unknown
    try {
      body = await request.json()
    } catch {
      return {
        ok: false,
        response: NextResponse.json(
          { error: 'Invalid JSON request body.' },
          { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
        ),
      }
    }

    const parsed = recallQueuePostSchema.safeParse(body)
    if (!parsed.success) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: 'Invalid recall queue request parameters.' },
          { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
        ),
      }
    }

    return {
      ok: true,
      examId: parsed.data.examId || undefined,
      limit: parsed.data.limit ?? 20,
      mode: parsed.data.mode ?? 'normal',
      expectedUserId: parsed.data.expectedUserId,
      timeZone: normalizeIanaTimeZone(parsed.data.timeZone),
    }
  })
}
