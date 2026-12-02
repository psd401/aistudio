/**
 * Skill publish pipeline helpers (Issue #925).
 *
 * Bridges the web app to the existing infra-side skill scan pipeline:
 *   1. Upload the serialized SKILL.md folder to the agent workspace S3 bucket
 *      under the same `skills/user/{email}/drafts/{slug}/` prefix the
 *      psd-skills-meta `author` command uses (infra/.../common.js).
 *   2. (Best-effort) invoke the `agent-skill-builder` Lambda to scan + promote.
 *
 * The web app writes the `psd_agent_skills` row directly via Drizzle (it has a
 * direct postgres.js connection), so the Lambda invoke is purely the scan +
 * S3 promotion step. If the Lambda ARN is not wired into the ECS task, the
 * invoke is skipped and the skill remains a `draft`/`pending` row that an admin
 * can review — matching the non-fatal behaviour of the infra-side author flow.
 */

import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} from "@aws-sdk/client-s3"
import { LambdaClient, InvokeCommand } from "@aws-sdk/client-lambda"
import { randomUUID } from "node:crypto"
import { createLogger } from "@/lib/logger"
import { getSetting } from "@/lib/settings-manager"
import {
  acquireResourceAdmission,
  isCapacityDenial,
  releaseResourceAdmission,
} from "@/lib/resource-admission"

const log = createLogger({ service: "skill-publish-pipeline" })

const REGION = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "us-east-1"
const ENVIRONMENT = process.env.ENVIRONMENT || "dev"

/**
 * Resolve the agent workspace bucket name. Wired into the ECS task as
 * AGENT_WORKSPACE_BUCKET (mirrors infra SSM /aistudio/{env}/agent-workspace-bucket-name).
 */
export async function getSkillsBucket(): Promise<string | null> {
  // Settings table is canonical (admin-configurable, no redeploy). getSetting
  // falls back to the AGENT_WORKSPACE_BUCKET env var — CDK-injected on ECS,
  // set in .env.local for local dev.
  return (
    (await getSetting("AGENT_WORKSPACE_BUCKET")) ||
    (await getSetting("WORKSPACE_BUCKET")) ||
    null
  )
}

/** Resolve the skill-builder Lambda ARN if it has been provisioned to ECS. */
export async function getSkillBuilderLambdaArn(): Promise<string | null> {
  // Settings table first, env fallback (CDK-injected on ECS). Absent ⇒ the scan
  // invoke is skipped and the skill stays a reviewable draft.
  return (await getSetting("SKILL_BUILDER_LAMBDA_ARN")) || null
}

export interface SkillFile {
  /** Relative path within the skill folder, e.g. "SKILL.md". */
  path: string
  /** Text or binary content. */
  content: string | Uint8Array
  contentType?: string
}

export interface UploadSkillParams {
  ownerEmail: string
  slug: string
  files: SkillFile[]
}

export interface UploadSkillResult {
  /** S3 key prefix where the draft skill folder was written. */
  draftPrefix: string
  /** Where the scan pipeline would promote a clean skill. */
  destinationPrefix: string
}

/** RFC-lite email check (mirrors infra common.js validateUserEmail). */
const EMAIL_RE = /^[^\s@/]+@[^\s@/]+\.[^\s@/]+$/
/** S3/path-safe slug check (mirrors infra common.js SAFE_NAME_RE). */
const SAFE_SLUG_RE = /^[a-zA-Z0-9_.-]+$/

/**
 * Validate the components that flow into the S3 key. Both are validated again
 * here (defense in depth) even though the serializer produces a safe slug and
 * the email comes from the authenticated session — neither must ever be able
 * to inject "/" or ".." into the object key.
 */
function assertSafeKeyParts(ownerEmail: string, slug: string): void {
  if (!EMAIL_RE.test(ownerEmail) || ownerEmail.includes("..")) {
    throw new Error(`Invalid owner email for skill S3 key: "${ownerEmail}"`)
  }
  if (!SAFE_SLUG_RE.test(slug) || slug.includes("..")) {
    throw new Error(`Invalid skill slug for S3 key: "${slug}"`)
  }
}

let s3ClientSingleton: S3Client | null = null
function getS3(): S3Client {
  if (!s3ClientSingleton) {
    s3ClientSingleton = new S3Client({ region: REGION })
  }
  return s3ClientSingleton
}

let lambdaClientSingleton: LambdaClient | null = null
function getLambda(): LambdaClient {
  if (!lambdaClientSingleton) {
    lambdaClientSingleton = new LambdaClient({ region: REGION })
  }
  return lambdaClientSingleton
}

/**
 * Upload a serialized skill folder to the draft prefix in the workspace bucket.
 * Tags objects identically to the infra author flow so existing lifecycle and
 * tag-based IAM rules apply.
 *
 * @throws Error if the bucket is not configured.
 */
export async function uploadSkillDraft(
  params: UploadSkillParams
): Promise<UploadSkillResult> {
  const bucket = await getSkillsBucket()
  if (!bucket) {
    throw new Error(
      "Agent workspace bucket is not configured (AGENT_WORKSPACE_BUCKET). " +
        "Cannot publish skill to S3."
    )
  }

  const { ownerEmail, slug, files } = params
  assertSafeKeyParts(ownerEmail, slug)
  const generation = randomUUID()
  const draftPrefix = `skills/user/${ownerEmail}/drafts/${slug}/versions/${generation}`
  const destinationPrefix = `skills/user/${ownerEmail}/approved/${slug}/versions/${generation}`
  const safeOwnerEmail = ownerEmail.replace(/[^a-zA-Z0-9\s+=\-._ :/@]/g, "_")
  const tagging = `Environment=${ENVIRONMENT}&ManagedBy=cdk&Scope=draft&Owner=${encodeURIComponent(
    safeOwnerEmail
  )}`

  const s3 = getS3()
  for (const file of files) {
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: `${draftPrefix}/${file.path}`,
        Body: file.content,
        ContentType: file.contentType ?? "text/markdown",
        Tagging: tagging,
      })
    )
  }

  log.info("Uploaded skill draft to S3", {
    bucket,
    draftPrefix,
    fileCount: files.length,
  })

  return { draftPrefix, destinationPrefix }
}

export interface InvokeScanParams {
  skillId: string
  ownerKey: string
  version: number
  draftPrefix: string
  destinationPrefix: string
  idempotencyKey: string
}

const SKILL_SCAN_LIMITS = {
  contextActive: 1,
  ownerActive: 2,
  globalActive: 100,
  contextHourlyUnits: 2,
  ownerHourlyUnits: 10,
  globalHourlyUnits: 200,
  leaseMs: 10 * 60 * 1000,
} as const

/**
 * Best-effort invocation of the skill-builder Lambda for scanning + promotion.
 * Returns true if the invoke was dispatched, false if skipped (no ARN) or it
 * failed. Never throws — a failed scan-invoke leaves the skill as a pending
 * draft that an admin can review/retry, exactly like the infra author flow.
 */
export async function invokeSkillScan(
  params: InvokeScanParams
): Promise<boolean> {
  const arn = await getSkillBuilderLambdaArn()
  if (!arn) {
    log.info("Skill-builder Lambda ARN not configured; skill stays as pending draft", {
      skillId: params.skillId,
    })
    return false
  }

  const admission = await acquireResourceAdmission({
    kind: "skill-scan-events",
    ownerKey: params.ownerKey,
    contextKey: `${params.skillId}:${params.version}`,
    idempotencyKey: params.idempotencyKey,
    units: 1,
    limits: SKILL_SCAN_LIMITS,
  })
  // OBSERVE-ONLY (2026-07-27, the CIO): a scan-rate threshold must not silently
  // refuse to publish a skill. Measure it, log it, carry on.
  if (!admission.allowed && !isCapacityDenial(admission)) {
    // Replayed idempotency key — the scan was already dispatched.
    log.warn("Skill scan already dispatched (duplicate)", {
      skillId: params.skillId,
      reason: admission.reason,
    })
    return false
  }
  if (!admission.allowed) {
    log.warn("Skill scan over threshold (observe-only — scan proceeding)", {
      skillId: params.skillId,
      reason: admission.reason,
    })
  }
  // No leaseId on a denial; the scan still runs, it just is not lease-bound.
  const scanLeaseId = admission.allowed ? admission.leaseId : null

  try {
    const client = getLambda()
    await client.send(
      new InvokeCommand({
        FunctionName: arn,
        InvocationType: "Event", // async — do not block the request
        Payload: Buffer.from(
          JSON.stringify({
            skillId: params.skillId,
            ownerKey: params.ownerKey.toLowerCase(),
            version: params.version,
            scanLeaseId,
            idempotencyKey: params.idempotencyKey,
            s3Key: params.draftPrefix,
            destinationPrefix: params.destinationPrefix,
            scope: "user",
            ownerUserId: null, // resolved in the Lambda from the DB
          })
        ),
      })
    )
    log.info("Dispatched skill-builder scan", { skillId: params.skillId })
    return true
  } catch (error) {
    if (scanLeaseId) await releaseResourceAdmission(scanLeaseId)
    log.error("Skill-builder invoke failed (non-fatal)", {
      skillId: params.skillId,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

// ---------------------------------------------------------------------------
// Reads — used by the user-facing catalog (SKILL.md preview) and zip export.
// These read from the SAME workspace bucket the publish flow writes to, NOT the
// documents bucket that lib/aws/s3-client.ts targets.
// ---------------------------------------------------------------------------

/**
 * Bounds on a single skill's exportable folder. Only clean-scanned approved
 * skills reach the zip export, so these are guardrails against a pathological /
 * corrupted folder spiking ECS task memory — not a product limit on authoring.
 */
export const MAX_EXPORT_FILES = 50
export const MAX_EXPORT_TOTAL_BYTES = 10 * 1024 * 1024 // 10 MB
export const MAX_INJECTED_REFERENCE_FILES = 10
export const MAX_INJECTED_REFERENCE_BYTES = 512 * 1024 // 512 KiB

export interface DownloadedSkillFile {
  /** Relative path within the skill folder, e.g. "SKILL.md". */
  path: string
  /** Raw object bytes; ZIP export must not UTF-8-decode binary assets. */
  content: Uint8Array
}

async function requireBucket(): Promise<string> {
  const bucket = await getSkillsBucket()
  if (!bucket) {
    throw new Error(
      "Agent workspace bucket is not configured (AGENT_WORKSPACE_BUCKET). " +
        "Cannot read skill artifacts."
    )
  }
  return bucket
}

/**
 * List object keys under a skill's S3 prefix. Paginates fully. Returns absolute
 * S3 keys (including the prefix). `node_modules/` entries are excluded — they are
 * build artifacts from the scan pipeline, not part of the authored skill folder.
 */
export async function listSkillObjectKeys(s3Prefix: string): Promise<string[]> {
  const bucket = await requireBucket()
  const s3 = getS3()
  const prefix = s3Prefix.endsWith("/") ? s3Prefix : `${s3Prefix}/`
  const keys: string[] = []
  let continuationToken: string | undefined

  do {
    const res = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
      })
    )
    for (const obj of res.Contents ?? []) {
      if (!obj.Key) continue
      const relative = obj.Key.slice(prefix.length)
      // Skip the prefix marker, scan-pipeline build artifacts, and any key whose
      // relative path could escape the skill folder once zipped. `../` cannot
      // occur in a normal upload (assertSafeKeyParts guards publish time), but a
      // corrupted/rogue object key must never be able to write outside the folder.
      if (
        relative === "" ||
        relative.startsWith("node_modules/") ||
        relative.includes("../") ||
        relative.startsWith("/")
      )
        continue
      keys.push(obj.Key)
    }
    continuationToken = res.IsTruncated ? res.NextContinuationToken : undefined
  } while (continuationToken)

  return keys
}

/** Download a single S3 object as UTF-8 text. */
export async function downloadSkillObject(key: string): Promise<string> {
  const bucket = await requireBucket()
  const s3 = getS3()
  const res = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key })
  )
  if (!res.Body) {
    throw new Error(`No body returned from S3 for key "${key}"`)
  }
  // AWS SDK v3 Node stream helper.
  return res.Body.transformToString("utf-8")
}

/** Download a single S3 object without decoding or changing its bytes. */
export async function downloadSkillObjectBytes(
  key: string
): Promise<Uint8Array> {
  const bucket = await requireBucket()
  const s3 = getS3()
  const res = await s3.send(
    new GetObjectCommand({ Bucket: bucket, Key: key })
  )
  if (!res.Body) {
    throw new Error(`No body returned from S3 for key "${key}"`)
  }
  return res.Body.transformToByteArray()
}

interface SkillMarkdownReference {
  path: string
  content: string
}

async function readBundledMarkdownReferences(
  s3Prefix: string
): Promise<SkillMarkdownReference[]> {
  const prefix = s3Prefix.endsWith("/") ? s3Prefix.slice(0, -1) : s3Prefix
  const referencesPrefix = `${prefix}/references`
  const keyPrefix = `${referencesPrefix}/`
  const keys = (await listSkillObjectKeys(referencesPrefix))
    .filter((key) => key.toLowerCase().endsWith(".md"))
    .sort()

  if (keys.length > MAX_INJECTED_REFERENCE_FILES) {
    throw new Error(
      `Skill has ${keys.length} Markdown references, exceeding the injection limit of ${MAX_INJECTED_REFERENCE_FILES}.`
    )
  }

  const references = await Promise.all(
    keys.map(async (key) => ({
      path: `references/${key.slice(keyPrefix.length)}`,
      content: await downloadSkillObject(key),
    }))
  )
  const totalBytes = references.reduce(
    (sum, reference) =>
      sum + Buffer.byteLength(reference.content, "utf-8"),
    0
  )
  if (totalBytes > MAX_INJECTED_REFERENCE_BYTES) {
    throw new Error(
      `Skill Markdown references total ${totalBytes} bytes, exceeding the injection limit of ${MAX_INJECTED_REFERENCE_BYTES} bytes.`
    )
  }
  return references
}

function appendBundledMarkdownReferences(
  skillMd: string,
  references: SkillMarkdownReference[]
): string {
  if (references.length === 0) return skillMd
  const sections = references.map(
    (reference) =>
      `### ${reference.path}\n\n${reference.content.trimEnd()}`
  )
  return [
    skillMd.trimEnd(),
    "## Catalog-loaded references",
    "The bundled reference files requested above are already loaded below. Use this content directly when a filesystem `Read` tool is unavailable.",
    ...sections,
    "",
  ].join("\n\n")
}

/**
 * Read a skill's SKILL.md from its S3 prefix. Returns null if it is missing (the
 * skill row may exist before the folder is fully written, or the artifact may be
 * absent for legacy rows). For reviewed bundled skills, append bounded Markdown
 * references so catalog consumers that have no agent-image filesystem (Nexus,
 * internal/MCP execution) receive the same required knowledge.
 */
export async function readSkillMarkdown(s3Prefix: string): Promise<string | null> {
  const prefix = s3Prefix.endsWith("/") ? s3Prefix.slice(0, -1) : s3Prefix
  try {
    const skillMd = await downloadSkillObject(`${prefix}/SKILL.md`)
    if (!prefix.startsWith("skills/bundled/")) {
      return skillMd
    }
    const references = await readBundledMarkdownReferences(prefix)
    return appendBundledMarkdownReferences(skillMd, references)
  } catch (error) {
    log.warn("Skill instructions not readable for skill prefix", {
      s3Prefix,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/**
 * Download all authored files in a skill folder (for zip export). Returns each
 * file's path relative to the skill folder plus its unmodified object bytes.
 */
export async function downloadSkillFolder(
  s3Prefix: string
): Promise<DownloadedSkillFile[]> {
  const prefix = s3Prefix.endsWith("/") ? s3Prefix : `${s3Prefix}/`
  const keys = await listSkillObjectKeys(s3Prefix)

  // Cap file count before fanning out the downloads so a folder with thousands
  // of objects cannot issue thousands of concurrent GetObject calls.
  if (keys.length > MAX_EXPORT_FILES) {
    throw new Error(
      `Skill folder has ${keys.length} files, exceeding the export limit of ${MAX_EXPORT_FILES}.`
    )
  }

  const files = await Promise.all(
    keys.map(async (key) => ({
      path: key.slice(prefix.length),
      content: await downloadSkillObjectBytes(key),
    }))
  )

  // Cap total raw size so an oversized folder cannot spike ECS task memory
  // while the zip is built in-memory.
  const totalBytes = files.reduce(
    (sum, file) => sum + file.content.byteLength,
    0
  )
  if (totalBytes > MAX_EXPORT_TOTAL_BYTES) {
    throw new Error(
      `Skill folder is ${totalBytes} bytes, exceeding the export limit of ${MAX_EXPORT_TOTAL_BYTES} bytes.`
    )
  }

  return files
}
