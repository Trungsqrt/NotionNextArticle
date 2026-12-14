/**
 * lib/study/repositories/attempt-repo.ts - Notion-backed Study Attempts repository
 * ─────────────────────────────────────────────────────────────────────────────────
 * Persists one immutable aggregated summary record per completed Practice or Mock
 * Exam attempt in the private Notion `Study Attempts` database, keyed by
 * `Attempt ID` for idempotent append-only creation.
 */

import type { StudyAttemptRecord } from '../types'
import { studyAttemptRecordSchema } from '../schemas'
import type { StudyNotionClient } from '../notion-client'
import type { AppendAttemptResult, StudyAttemptRepository } from './interfaces'
import {
  ATTEMPT_PROPS,
  mapNotionPageToStudyAttemptRecord,
  mapStudyAttemptRecordToNotionProperties,
} from './mappers'

const EXPECTED_ATTEMPT_PROPS = [
  ATTEMPT_PROPS.attemptId,
  ATTEMPT_PROPS.userId,
  ATTEMPT_PROPS.examId,
  ATTEMPT_PROPS.mode,
  ATTEMPT_PROPS.completedAt,
  ATTEMPT_PROPS.totalQuestions,
  ATTEMPT_PROPS.correctAnswers,
  ATTEMPT_PROPS.incorrectAnswers,
  ATTEMPT_PROPS.skippedQuestions,
  ATTEMPT_PROPS.scorePercent,
] as const

export function createNotionStudyAttemptRepository(
  client: StudyNotionClient,
  databaseId: string
): StudyAttemptRepository {
  async function findByAttemptId(attemptId: string): Promise<StudyAttemptRecord | null> {
    const cleanId = attemptId.trim()
    if (!cleanId) return null
    const pages = await client.queryDatabaseAll(databaseId, {
      filter: {
        property: ATTEMPT_PROPS.attemptId,
        title: { equals: cleanId },
      },
      pageSize: 2,
      maxPages: 1,
      expectedProperties: EXPECTED_ATTEMPT_PROPS,
    })
    return pages[0] ? mapNotionPageToStudyAttemptRecord(pages[0]) : null
  }

  return {
    findByAttemptId,

    async listByUser(userId: string): Promise<StudyAttemptRecord[]> {
      const cleanUserId = userId.trim()
      if (!cleanUserId) return []
      const pages = await client.queryDatabaseAll(databaseId, {
        filter: {
          property: ATTEMPT_PROPS.userId,
          rich_text: { equals: cleanUserId },
        },
        sorts: [{ property: ATTEMPT_PROPS.completedAt, direction: 'descending' }],
        expectedProperties: EXPECTED_ATTEMPT_PROPS,
      })
      return pages.map(mapNotionPageToStudyAttemptRecord)
    },

    async createIfNotExists(
      attempt: StudyAttemptRecord,
      options?: { skipExistenceCheck?: boolean }
    ): Promise<AppendAttemptResult> {
      const valid = studyAttemptRecordSchema.parse(attempt)
      if (!options?.skipExistenceCheck) {
        const existing = await findByAttemptId(valid.attemptId)
        if (existing) {
          return { attempt: existing, created: false }
        }
      }

      const properties = mapStudyAttemptRecordToNotionProperties(valid)
      const created = await client.createPage(databaseId, properties, {
        expectedProperties: EXPECTED_ATTEMPT_PROPS,
      })
      return { attempt: mapNotionPageToStudyAttemptRecord(created), created: true }
    },
  }
}
