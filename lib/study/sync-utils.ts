/**
 * lib/study/sync-utils.ts - Domain-independent client sync timing utilities
 * ─────────────────────────────────────────────────────────────────────────
 * Shared pure helpers used by both Bookmark Sync and Active Recall Review Sync
 * without coupling their domain logic or controller lifecycles.
 */

export function parseRetryAfterHeaderMs(
  headerValue: string | null,
  maxRetryAfterMs: number = 30_000,
  nowMs: number = Date.now()
): number | null {
  if (!headerValue) return null
  const trimmed = headerValue.trim()
  if (!trimmed) return null

  const numericSeconds = Number.parseFloat(trimmed)
  if (Number.isFinite(numericSeconds) && numericSeconds > 0) {
    return Math.min(Math.ceil(numericSeconds * 1000), maxRetryAfterMs)
  }

  const parsedDateMs = Date.parse(trimmed)
  if (!Number.isNaN(parsedDateMs)) {
    const deltaMs = parsedDateMs - nowMs
    if (deltaMs > 0) {
      return Math.min(deltaMs, maxRetryAfterMs)
    }
  }

  return null
}

export function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(new Error('Aborted'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Aborted'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}
