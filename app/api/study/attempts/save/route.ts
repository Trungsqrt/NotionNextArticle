import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireStudyApiSession } from '../../../../../lib/study/auth/guard'
import {
  NO_STORE_PRIVATE_HEADERS,
  getClientIp,
  checkApiRateLimit,
} from '../../../../../lib/study/auth/security'
import { getStudyAuthConfig } from '../../../../../lib/study/config'
import { createNotionStudyRepositories } from '../../../../../lib/study/repositories'
import {
  DistributedLockLostError,
  DistributedLockUnavailableError,
} from '../../../../../lib/study/concurrency/distributed-lock'
import { stableIdSchema } from '../../../../../lib/study/schemas'
import {
  AttemptServiceError,
  retryPersistAttemptFromReceipt,
} from '../../../../../lib/study/services/attempt-service'

export const dynamic = 'force-dynamic'

const saveAttemptBodySchema = z.object({
  saveReceiptToken: z.string().min(20).max(200_000),
  expectedUserId: stableIdSchema.optional(),
})

export async function POST(request: Request) {
  const rate = checkApiRateLimit(getClientIp(request), 'study-attempt-save', 30, 60 * 1000)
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

  let body: unknown
  try {
    body = await request.json()
  } catch {
    return NextResponse.json(
      { error: 'Invalid request body' },
      { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  const parsed = saveAttemptBodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid attempt save payload' },
      { status: 400, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  if (parsed.data.expectedUserId && parsed.data.expectedUserId !== guard.user.userId) {
    return NextResponse.json(
      {
        error: 'Signed-in account changed. Sign in with your original account to save this result.',
        code: 'ATTEMPT_USER_MISMATCH',
      },
      { status: 403, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }

  try {
    const authConfig = getStudyAuthConfig()
    const repos = createNotionStudyRepositories()
    const saved = await retryPersistAttemptFromReceipt(
      {
        userId: guard.user.userId,
        saveReceiptToken: parsed.data.saveReceiptToken,
        sessionSecret: authConfig.sessionSecret,
      },
      repos
    )
    return NextResponse.json(
      { persistence: saved, userId: guard.user.userId },
      { status: 200, headers: NO_STORE_PRIVATE_HEADERS }
    )
  } catch (err) {
    if (err instanceof AttemptServiceError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    if (err instanceof DistributedLockLostError) {
      return NextResponse.json(
        { error: 'Concurrent save detected. Please retry.', code: err.code },
        { status: 409, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    if (err instanceof DistributedLockUnavailableError) {
      return NextResponse.json(
        { error: 'Save service is temporarily busy. Please retry.', code: err.code },
        { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
      )
    }
    const e = (err && typeof err === 'object' ? err : {}) as {
      name?: string
      status?: number
      notionCode?: string
    }
    console.error('[study-attempts] retry_save_unexpected_error', {
      route: '/api/study/attempts/save',
      errorName: typeof e.name === 'string' ? e.name : 'UnknownError',
      status: typeof e.status === 'number' ? e.status : undefined,
      notionCode: typeof e.notionCode === 'string' ? e.notionCode : undefined,
    })
    return NextResponse.json(
      { error: 'Unable to save result right now. Please try again.' },
      { status: 503, headers: NO_STORE_PRIVATE_HEADERS }
    )
  }
}
