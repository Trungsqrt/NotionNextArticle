/**
 * lib/study/repositories/question-repo.ts — Notion-backed QuestionBankRepository
 */

import type { StudyQuestion, QuestionStatus } from '../types'
import { studyQuestionSchema } from '../schemas'
import type { StudyNotionClient } from '../notion-client'
import type { QuestionBankRepository } from './interfaces'
import {
  QUESTION_PROPS,
  mapNotionPageToStudyQuestion,
  mapStudyQuestionToNotionProperties,
} from './mappers'
import {
  getCachedPublishedQuestion,
  setCachedPublishedQuestion,
  getCachedPublishedQuestionsByExam,
  setCachedPublishedQuestionsByExam,
  invalidateCachedQuestion,
} from '../cache/content-cache'

// Notion compound `or` filters support at most 100 conditions; chunk safely at 50
const QUESTION_ID_QUERY_CHUNK_SIZE = 50

const EXPECTED_QUESTION_PROPS = [
  QUESTION_PROPS.questionId,
  QUESTION_PROPS.examId,
  QUESTION_PROPS.questionText,
  QUESTION_PROPS.optionsJson,
  QUESTION_PROPS.correctOptionIdsJson,
] as const

export function createNotionQuestionBankRepository(
  client: StudyNotionClient,
  databaseId: string,
  repoOptions?: { useContentCache?: boolean }
): QuestionBankRepository {
  const useCache = Boolean(repoOptions?.useContentCache)

  async function findPageByQuestionId(questionId: string) {
    const pages = await client.queryDatabaseAll(databaseId, {
      filter: {
        property: QUESTION_PROPS.questionId,
        title: { equals: questionId.trim() },
      },
      pageSize: 2,
      maxPages: 1,
      expectedProperties: EXPECTED_QUESTION_PROPS,
    })
    return pages[0] || null
  }

  return {
    async findByQuestionId(questionId: string): Promise<StudyQuestion | null> {
      const cleanId = questionId.trim()
      if (useCache) {
        const cached = getCachedPublishedQuestion(cleanId)
        if (cached) return cached
      }

      const page = await findPageByQuestionId(cleanId)
      if (!page) return null
      const mapped = mapNotionPageToStudyQuestion(page)
      if (useCache && mapped.status === 'published') {
        setCachedPublishedQuestion(mapped)
      }
      return mapped
    },

    async listByExamId(
      examId: string,
      options?: { status?: QuestionStatus }
    ): Promise<StudyQuestion[]> {
      const cleanExamId = examId.trim()
      if (useCache && options?.status === 'published') {
        const cached = getCachedPublishedQuestionsByExam(cleanExamId)
        if (cached) return cached
      }

      const filters: Array<Record<string, unknown>> = [
        {
          property: QUESTION_PROPS.examId,
          rich_text: { equals: cleanExamId },
        },
      ]

      if (options?.status) {
        filters.push({
          property: QUESTION_PROPS.status,
          select: { equals: options.status },
        })
      }

      const filter = filters.length === 1 ? filters[0] : { and: filters }
      const pages = await client.queryDatabaseAll(databaseId, {
        filter,
        sorts: [{ property: QUESTION_PROPS.questionId, direction: 'ascending' }],
        expectedProperties: EXPECTED_QUESTION_PROPS,
      })

      const mapped = pages.map(mapNotionPageToStudyQuestion)
      if (useCache && options?.status === 'published') {
        setCachedPublishedQuestionsByExam(cleanExamId, mapped)
      }
      return mapped
    },

    async listByQuestionIds(
      questionIds: string[],
      options?: { bypassCache?: boolean }
    ): Promise<StudyQuestion[]> {
      const uniqueIds = [...new Set(questionIds.map((id) => id.trim()).filter(Boolean))]
      if (uniqueIds.length === 0) return []

      const bypassCache = Boolean(options?.bypassCache)
      const results: StudyQuestion[] = []
      const missingIds: string[] = []

      if (useCache && !bypassCache) {
        for (const id of uniqueIds) {
          const cached = getCachedPublishedQuestion(id)
          if (cached) results.push(cached)
          else missingIds.push(id)
        }
      } else {
        missingIds.push(...uniqueIds)
      }

      const returnedIds = new Set<string>()
      for (let i = 0; i < missingIds.length; i += QUESTION_ID_QUERY_CHUNK_SIZE) {
        const slice = missingIds.slice(i, i + QUESTION_ID_QUERY_CHUNK_SIZE)
        const filter =
          slice.length === 1
            ? { property: QUESTION_PROPS.questionId, title: { equals: slice[0] } }
            : {
                or: slice.map((id) => ({
                  property: QUESTION_PROPS.questionId,
                  title: { equals: id },
                })),
              }

        const pages = await client.queryDatabaseAll(databaseId, {
          filter,
          expectedProperties: EXPECTED_QUESTION_PROPS,
        })
        for (const page of pages) {
          const mapped = mapNotionPageToStudyQuestion(page)
          returnedIds.add(mapped.questionId)
          if (useCache) {
            if (mapped.status === 'published') {
              setCachedPublishedQuestion(mapped)
            } else {
              invalidateCachedQuestion(mapped.questionId, mapped.examId)
            }
          }
          results.push(mapped)
        }
      }

      if (useCache && bypassCache) {
        for (const id of missingIds) {
          if (!returnedIds.has(id)) {
            invalidateCachedQuestion(id)
          }
        }
      }

      return results
    },

    async upsert(question: StudyQuestion): Promise<StudyQuestion> {
      const valid = studyQuestionSchema.parse(question)
      const properties = mapStudyQuestionToNotionProperties(valid)
      const existing = await findPageByQuestionId(valid.questionId)

      const saved = existing
        ? await client.updatePage(existing.id, properties)
        : await client.createPage(databaseId, properties, {
            expectedProperties: EXPECTED_QUESTION_PROPS,
          })

      const mapped = mapNotionPageToStudyQuestion(saved)
      if (useCache) {
        invalidateCachedQuestion(mapped.questionId, mapped.examId)
        if (mapped.status === 'published') {
          setCachedPublishedQuestion(mapped)
        }
      }
      return mapped
    },
  }
}
