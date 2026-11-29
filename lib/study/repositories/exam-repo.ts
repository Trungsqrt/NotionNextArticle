/**
 * lib/study/repositories/exam-repo.ts — Notion-backed ExamCollectionRepository
 */

import type { ExamCollection, ExamCollectionStatus } from '../types'
import { examCollectionSchema } from '../schemas'
import type { StudyNotionClient } from '../notion-client'
import type { ExamCollectionRepository } from './interfaces'
import {
  EXAM_PROPS,
  mapNotionPageToExamCollection,
  mapExamCollectionToNotionProperties,
} from './mappers'
import {
  getCachedPublishedExam,
  setCachedPublishedExam,
  getCachedPublishedExamsList,
  setCachedPublishedExamsList,
  invalidateCachedExam,
} from '../cache/content-cache'

const EXPECTED_EXAM_PROPS = [
  EXAM_PROPS.examId,
  EXAM_PROPS.title,
  EXAM_PROPS.status,
] as const

export function createNotionExamCollectionRepository(
  client: StudyNotionClient,
  databaseId: string,
  repoOptions?: { useContentCache?: boolean }
): ExamCollectionRepository {
  const useCache = Boolean(repoOptions?.useContentCache)

  async function findPageByExamId(examId: string) {
    const pages = await client.queryDatabaseAll(databaseId, {
      filter: {
        property: EXAM_PROPS.examId,
        title: { equals: examId.trim() },
      },
      pageSize: 2,
      maxPages: 1,
      expectedProperties: EXPECTED_EXAM_PROPS,
    })
    return pages[0] || null
  }

  return {
    async findByExamId(
      examId: string,
      options?: { bypassCache?: boolean }
    ): Promise<ExamCollection | null> {
      const cleanId = examId.trim()
      if (useCache && !options?.bypassCache) {
        const cached = getCachedPublishedExam(cleanId)
        if (cached) return cached
      }
      const page = await findPageByExamId(cleanId)
      if (!page) {
        if (useCache && options?.bypassCache) {
          invalidateCachedExam(cleanId)
        }
        return null
      }
      const mapped = mapNotionPageToExamCollection(page)
      if (useCache) {
        if (mapped.status === 'published') {
          setCachedPublishedExam(mapped)
        } else {
          invalidateCachedExam(mapped.examId)
        }
      }
      return mapped
    },

    async list(options?: { status?: ExamCollectionStatus }): Promise<ExamCollection[]> {
      if (useCache && options?.status === 'published') {
        const cached = getCachedPublishedExamsList()
        if (cached) return cached
      }

      const filter = options?.status
        ? {
            property: EXAM_PROPS.status,
            select: { equals: options.status },
          }
        : undefined

      const pages = await client.queryDatabaseAll(databaseId, {
        filter,
        sorts: [{ property: EXAM_PROPS.examId, direction: 'ascending' }],
        expectedProperties: EXPECTED_EXAM_PROPS,
      })

      const mapped = pages.map(mapNotionPageToExamCollection)
      if (useCache && options?.status === 'published') {
        setCachedPublishedExamsList(mapped)
      }
      return mapped
    },

    async upsert(exam: ExamCollection): Promise<ExamCollection> {
      const valid = examCollectionSchema.parse(exam)
      const properties = mapExamCollectionToNotionProperties(valid)
      const existing = await findPageByExamId(valid.examId)

      const saved = existing
        ? await client.updatePage(existing.id, properties)
        : await client.createPage(databaseId, properties, {
            expectedProperties: EXPECTED_EXAM_PROPS,
          })

      const mapped = mapNotionPageToExamCollection(saved)
      if (useCache) {
        invalidateCachedExam(mapped.examId)
        if (mapped.status === 'published') {
          setCachedPublishedExam(mapped)
        }
      }
      return mapped
    },
  }
}
