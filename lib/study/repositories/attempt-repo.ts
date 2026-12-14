/**
 * lib/study/repositories/attempt-repo.ts - Notion-backed Study Attempts repositories
 * ───────────────────────────────────────────────────────────────────────────────────
 * Persists completed Practice and Mock Exam attempt summaries (and optional
 * per-question answer records) in private Notion Study System databases using
 * append-only idempotent creation keyed by `Attempt ID` / `Answer Record ID`.
 */

import type { StudyAttemptAnswerRecord, StudyAttemptRecord } from '../types'
import { studyAttemptAnswerRecordSchema, studyAttemptRecordSchema } from '../schemas'
import type { StudyNotionClient } from '../notion-client'
import type {
  AppendAttemptAnswerResult,
  AppendAttemptResult,
  StudyAttemptAnswerRepository,
  StudyAttemptRepository,
} from './interfaces'
import {
  ATTEMPT_ANSWER_PROPS,
  ATTEMPT_PROPS,
  mapNotionPageToStudyAttemptAnswerRecord,
  mapNotionPageToStudyAttemptRecord,
  mapStudyAttemptAnswerRecordToNotionProperties,
  mapStudyAttemptRecordToNotionProperties,
} from './mappers'

const EXPECTED_ATTEMPT_PROPS = [
  ATTEMPT_PROPS.attemptId,
  ATTEMPT_PROPS.userId,
  ATTEMPT_PROPS.examId,
  ATTEMPT_PROPS.mode,
  ATTEMPT_PROPS.completedAt,
  ATTEMPT_PROPS.scorePercent,
] as const

const EXPECTED_ATTEMPT_ANSWER_PROPS = [
  ATTEMPT_ANSWER_PROPS.answerRecordId,
  ATTEMPT_ANSWER_PROPS.attemptId,
  ATTEMPT_ANSWER_PROPS.userId,
  ATTEMPT_ANSWER_PROPS.questionId,
  ATTEMPT_ANSWER_PROPS.questionOrder,
  ATTEMPT_ANSWER_PROPS.result,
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

export function createNotionStudyAttemptAnswerRepository(
  client: StudyNotionClient,
  databaseId: string
): StudyAttemptAnswerRepository {
  async function findByRecordId(
    answerRecordId: string
  ): Promise<StudyAttemptAnswerRecord | null> {
    const cleanId = answerRecordId.trim()
    if (!cleanId) return null
    const pages = await client.queryDatabaseAll(databaseId, {
      filter: {
        property: ATTEMPT_ANSWER_PROPS.answerRecordId,
        title: { equals: cleanId },
      },
      pageSize: 2,
      maxPages: 1,
      expectedProperties: EXPECTED_ATTEMPT_ANSWER_PROPS,
    })
    return pages[0] ? mapNotionPageToStudyAttemptAnswerRecord(pages[0]) : null
  }

  return {
    async listByAttemptId(attemptId: string): Promise<StudyAttemptAnswerRecord[]> {
      const cleanId = attemptId.trim()
      if (!cleanId) return []
      const pages = await client.queryDatabaseAll(databaseId, {
        filter: {
          property: ATTEMPT_ANSWER_PROPS.attemptId,
          rich_text: { equals: cleanId },
        },
        sorts: [{ property: ATTEMPT_ANSWER_PROPS.questionOrder, direction: 'ascending' }],
        expectedProperties: EXPECTED_ATTEMPT_ANSWER_PROPS,
      })
      return pages.map(mapNotionPageToStudyAttemptAnswerRecord)
    },

    async createIfNotExists(
      answer: StudyAttemptAnswerRecord,
      options?: { skipExistenceCheck?: boolean }
    ): Promise<AppendAttemptAnswerResult> {
      const valid = studyAttemptAnswerRecordSchema.parse(answer)
      if (!options?.skipExistenceCheck) {
        const existing = await findByRecordId(valid.answerRecordId)
        if (existing) {
          return { answer: existing, created: false }
        }
      }

      const properties = mapStudyAttemptAnswerRecordToNotionProperties(valid)
      const created = await client.createPage(databaseId, properties, {
        expectedProperties: EXPECTED_ATTEMPT_ANSWER_PROPS,
      })
      return { answer: mapNotionPageToStudyAttemptAnswerRecord(created), created: true }
    },
  }
}
