import {
  getContentSafetyService,
  getPIIDetectionService,
  type PIIEntity,
} from "@/lib/safety"
import { ContentSafetyBlockedError } from "@/lib/streaming/types"
import { createLogger } from "@/lib/logger"
import { getSetting } from "@/lib/settings-manager"
import type {
  NexusMemoryCategory,
  NexusMemorySource,
} from "@/lib/db/schema"
import { generateMemoryEmbedding } from "./memory-embeddings"
import { MAX_NEXUS_MEMORY_CONTENT_CHARS } from "./memory-constants"
import {
  drizzleMemoryRepository,
  type MemoryRepository,
  type MemoryWriteResult,
  type StoredNexusMemory,
} from "./memory-repository"

const log = createLogger({ module: "nexus-memory-service" })

export const MEMORY_DEDUP_THRESHOLD = 0.9
const DEFAULT_RETRIEVAL_THRESHOLD = 0.3
const DEFAULT_RETRIEVAL_TOP_K = 6
const MAX_RETRIEVAL_TOP_K = 20
export const MAX_PROFILE_MEMORIES_PER_TURN = 20
interface SafetyResult {
  allowed: boolean
  processedContent: string
  blockedMessage?: string
  blockedCategories?: string[]
}

interface MemoryServiceDependencies {
  repository: MemoryRepository
  processInput(content: string, sessionId: string): Promise<SafetyResult>
  detectPII(content: string): Promise<PIIEntity[]>
  generateEmbedding(content: string): Promise<number[]>
  getSetting(key: string): Promise<string | null>
}

export interface SaveMemoryInput {
  userId: number
  sessionId: string
  content: string
  category: NexusMemoryCategory
  source: NexusMemorySource
  sourceConversationId?: string
}

export interface UpdateMemoryInput {
  memoryId: string
  userId: number
  sessionId: string
  content: string
  category: NexusMemoryCategory
}

export interface RetrieveMemoryInput {
  userId: number
  query: string
}

export interface NexusMemoryService {
  save(input: SaveMemoryInput): Promise<MemoryWriteResult>
  update(input: UpdateMemoryInput): Promise<StoredNexusMemory | null>
  retrieve(input: RetrieveMemoryInput): Promise<StoredNexusMemory[]>
  forget(memoryId: string, userId: number): Promise<boolean>
}

function boundedTopK(raw: string | null): number {
  const parsed =
    raw === null || raw.trim() === "" ? Number.NaN : Number(raw)
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return DEFAULT_RETRIEVAL_TOP_K
  }
  return Math.min(parsed, MAX_RETRIEVAL_TOP_K)
}

function boundedThreshold(raw: string | null): number {
  const parsed =
    raw === null || raw.trim() === "" ? Number.NaN : Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1
    ? parsed
    : DEFAULT_RETRIEVAL_THRESHOLD
}

function validateInput(input: {
  userId: number
  content: string
}): string {
  if (!Number.isSafeInteger(input.userId) || input.userId <= 0) {
    throw new Error("A positive Nexus memory owner id is required")
  }
  const content = input.content.trim()
  if (!content) {
    throw new Error("Memory content cannot be empty")
  }
  if (content.length > MAX_NEXUS_MEMORY_CONTENT_CHARS) {
    throw new Error(
      `Memory content cannot exceed ${MAX_NEXUS_MEMORY_CONTENT_CHARS} characters`,
    )
  }
  return content
}

function piiTypeCounts(
  entities: readonly PIIEntity[],
): Record<string, number> {
  const counts: Record<string, number> = Object.create(null)
  for (const entity of entities) {
    counts[entity.type] = (counts[entity.type] ?? 0) + 1
  }
  return counts
}

/**
 * Detect-only telemetry. A memory is the user's own record of their own life,
 * so names, relationships, dates, ages, and contact details are exactly what
 * it is for: refusing them made the feature useless. This records what was
 * detected — types and counts only, never offsets or values — and always
 * lets the write proceed. Do not restore blocking here without the CIO's
 * explicit approval.
 */
async function recordPIITelemetry(
  dependencies: MemoryServiceDependencies,
  input: { userId: number; content: string; source?: NexusMemorySource },
): Promise<void> {
  let entities: PIIEntity[]
  try {
    // Scans the submitted content, not safety.processedContent. Every return
    // in ContentSafetyService.processInput passes content through unchanged,
    // so the two are identical today; if that ever stops being true, what the
    // user actually submitted is the more faithful thing to report.
    entities = await dependencies.detectPII(input.content)
  } catch (error) {
    // Fails open: an unavailable scan is an observability gap, not a reason
    // to lose the user's memory.
    log.warn("Nexus memory PII screening unavailable; saving anyway", {
      userId: input.userId,
      source: input.source,
      error: error instanceof Error ? error.message : String(error),
    })
    return
  }
  if (entities.length === 0) return
  // `source` makes the unattended path queryable on its own. Auto-extraction
  // is prompted not to capture third-party identifiers, and that prompt is now
  // the only control on it — so a source:"auto" line here is the signal that
  // the prompt did not hold, and the thing to alert on.
  log.info("Nexus memory contains detected personal information", {
    userId: input.userId,
    source: input.source,
    piiEntityCount: entities.length,
    piiTypes: piiTypeCounts(entities),
  })
}

async function sanitizeMemoryContent(
  dependencies: MemoryServiceDependencies,
  input: {
    userId: number
    sessionId: string
    content: string
    source?: NexusMemorySource
  },
): Promise<string> {
  const content = validateInput(input)

  // Non-negotiable safety choke point: EVERY current and future write enters
  // here before embedding or database access. System-prompt memory is not
  // re-screened later, so reordering this would expose raw user content.
  const safety = await dependencies.processInput(content, input.sessionId)
  if (!safety.allowed) {
    throw new ContentSafetyBlockedError(
      safety.blockedMessage || "This memory cannot be saved",
      safety.blockedCategories || [],
      "input",
    )
  }
  await recordPIITelemetry(dependencies, {
    userId: input.userId,
    source: input.source,
    content,
  })
  const sanitized = safety.processedContent.trim()
  if (!sanitized) {
    throw new Error("Memory content is empty after safety processing")
  }
  return sanitized
}

export function createMemoryService(
  dependencies: MemoryServiceDependencies,
): NexusMemoryService {
  return {
    async save(input) {
      const sanitized = await sanitizeMemoryContent(dependencies, input)
      if (
        input.sourceConversationId &&
        !(await dependencies.repository.conversationIsOwned(
          input.sourceConversationId,
          input.userId,
        ))
      ) {
        throw new Error("Memory source conversation not found")
      }

      // Side effect stays outside the retryable database transaction.
      const embedding = await dependencies.generateEmbedding(sanitized)
      return dependencies.repository.saveWithDedup(
        {
          userId: input.userId,
          content: sanitized,
          category: input.category,
          source: input.source,
          sourceConversationId: input.sourceConversationId,
          embedding,
        },
        MEMORY_DEDUP_THRESHOLD,
      )
    },

    async update(input) {
      const sanitized = await sanitizeMemoryContent(dependencies, input)
      const embedding = await dependencies.generateEmbedding(sanitized)
      return dependencies.repository.updateOwned(input.memoryId, input.userId, {
        content: sanitized,
        category: input.category,
        embedding,
      })
    },

    async retrieve(input) {
      try {
        const profilePromise =
          dependencies.repository.listProfileMemories(
            input.userId,
            MAX_PROFILE_MEMORIES_PER_TURN,
          )
        const relevantInputPromise = input.query.trim()
          ? (async (): Promise<{
              embedding: number[]
              threshold: number
              limit: number
            } | null> => {
              try {
                const [thresholdSetting, topKSetting, embedding] =
                  await Promise.all([
                    dependencies.getSetting("MEMORY_RETRIEVAL_THRESHOLD"),
                    dependencies.getSetting("MEMORY_RETRIEVAL_TOP_K"),
                    dependencies.generateEmbedding(input.query),
                  ])
                return {
                  embedding,
                  threshold: boundedThreshold(thresholdSetting),
                  limit: boundedTopK(topKSetting),
                }
              } catch (error) {
                // Profile facts are always injected. A relevance failure must
                // not discard profile rows that do not need query embedding.
                log.warn(
                  "Nexus relevant-memory retrieval failed; using profile only",
                  {
                    userId: input.userId,
                    error:
                      error instanceof Error ? error.message : String(error),
                  },
                )
                return null
              }
            })()
          : Promise.resolve(null)
        const [profile, relevantInput] = await Promise.all([
          profilePromise,
          relevantInputPromise,
        ])
        if (!relevantInput) return profile

        let relevant: StoredNexusMemory[]
        try {
          // Exclude profiles already loaded for unconditional injection before
          // semantic LIMIT is applied. Otherwise they can consume the entire
          // top-K and hide older relevant profile/preference/context memories.
          relevant =
            await dependencies.repository.findRelevantMemories(
              input.userId,
              relevantInput.embedding,
              relevantInput.threshold,
              relevantInput.limit,
              profile.map((memory) => memory.id),
            )
        } catch (error) {
          log.warn(
            "Nexus relevant-memory retrieval failed; using profile only",
            {
              userId: input.userId,
              error:
                error instanceof Error ? error.message : String(error),
            },
          )
          return profile
        }
        const seen = new Set(profile.map((memory) => memory.id))
        return [
          ...profile,
          ...relevant.filter((memory) => !seen.has(memory.id)),
        ]
      } catch (error) {
        // Profile/database failures are fail-open: memory never takes chat down.
        log.warn("Nexus memory retrieval failed; continuing without memory", {
          userId: input.userId,
          error: error instanceof Error ? error.message : String(error),
        })
        return []
      }
    },

    forget(memoryId, userId) {
      return dependencies.repository.softDeleteOwned(memoryId, userId)
    },
  }
}

export const memoryService = createMemoryService({
  repository: drizzleMemoryRepository,
  processInput: (content, sessionId) =>
    getContentSafetyService().processInput(content, sessionId),
  detectPII: (content) => getPIIDetectionService().detectPII(content),
  generateEmbedding: generateMemoryEmbedding,
  getSetting,
})

export type { StoredNexusMemory }
