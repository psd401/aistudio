/**
 * Take one workspace back to the checkpoint it had at an earlier time.
 *
 * Only the checkpoint manifest and its finalization journal are put back. The
 * storage broker does the rest on the owner's next turn: files that differ from
 * the manifest are copied back from the versions it names, and files that are
 * not in it get a delete marker (`recoverWorkspaceCheckpoint`). Nothing here or
 * there removes an object version, so a rollback can itself be undone.
 *
 * Run it only while no agent is running. S3 keeps replaced versions for 30
 * days, so it works for that long after the time given.
 */

import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
  paginateListObjectsV2,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3"
import { isCheckpointManagedWorkspacePath } from "@/lib/agent-workspace/path-policy"
import {
  checkpointAnchorKey,
  checkpointManifestKey,
  ownerWorkspaceKey,
  versionedCopySource,
  workspaceFinalizationJournalKey,
  workspaceGenerationFromEntries,
} from "@/lib/agent-workspace/storage-broker"

const HEAD_CONCURRENCY = 16

export type RollbackOutcome =
  /** Not saved since the time given, so there is nothing to undo. */
  | "unchanged"
  /** Goes back to its checkpoint from before the time given. */
  | "restore"
  /** Everything in it was saved after the time given, so it starts empty. */
  | "empty"
  /** Can't go back in full. `problem` says why, and nothing is written. */
  | "blocked"

export type RollbackResult = {
  outcome: RollbackOutcome
  filesToRestore: number
  filesToRemove: number
  problem?: string
}

type ObjectVersion = {
  versionId: string
  eTag: string
  deleted: boolean
  latest: boolean
  modified: number
}

type ManifestEntry = {
  path: string
  size: number
  eTag: string
  source: "target" | "anchor"
  versionId: string
  sourceETag: string
}

type CurrentFile = { size: number; eTag: string }

/** Versions of exactly one key, newest first, which is how S3 lists them. */
async function versionsOf(
  client: S3Client,
  bucket: string,
  key: string,
  before: Date,
): Promise<{ latest?: ObjectVersion; earlier?: ObjectVersion }> {
  let latest: ObjectVersion | undefined
  let keyMarker: string | undefined
  let versionIdMarker: string | undefined
  do {
    const page = await client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: key,
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      }),
    )
    const versions: ObjectVersion[] = [
      ...(page.Versions ?? []).map((item) => ({
        ...item,
        eTag: item.ETag ?? "",
        deleted: false,
      })),
      ...(page.DeleteMarkers ?? []).map((item) => ({
        ...item,
        eTag: "",
        deleted: true,
      })),
    ]
      .filter((item) => item.Key === key)
      .map((item) => ({
        versionId: item.VersionId ?? "",
        eTag: item.eTag,
        deleted: item.deleted,
        latest: item.IsLatest === true,
        modified: item.LastModified?.getTime() ?? 0,
      }))
    latest ??= versions.find((version) => version.latest)
    const earlier = versions
      .filter((version) => version.modified < before.getTime())
      .sort((left, right) => right.modified - left.modified)[0]
    if (earlier) return { latest, earlier }
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
    versionIdMarker = page.NextVersionIdMarker
  } while (keyMarker)
  return { latest }
}

async function currentFiles(
  client: S3Client,
  bucket: string,
  workspacePrefix: string,
): Promise<{ files: Map<string, CurrentFile>; oldest: number }> {
  const files = new Map<string, CurrentFile>()
  let oldest = Number.POSITIVE_INFINITY
  for await (const page of paginateListObjectsV2(
    { client },
    { Bucket: bucket, Prefix: `${workspacePrefix}/` },
  )) {
    for (const object of page.Contents ?? []) {
      const path = object.Key?.slice(workspacePrefix.length + 1)
      if (!path || !isCheckpointManagedWorkspacePath(path)) continue
      files.set(path, { size: object.Size ?? 0, eTag: object.ETag ?? "" })
      oldest = Math.min(oldest, object.LastModified?.getTime() ?? 0)
    }
  }
  return { files, oldest }
}

async function readManifestEntries(
  client: S3Client,
  bucket: string,
  key: string,
  versionId: string,
): Promise<ManifestEntry[]> {
  const response = await client.send(
    new GetObjectCommand({ Bucket: bucket, Key: key, VersionId: versionId }),
  )
  const manifest = JSON.parse(
    (await response.Body?.transformToString("utf-8")) ?? "",
  ) as { entries?: ManifestEntry[] }
  if (!Array.isArray(manifest.entries)) throw new Error("invalid manifest")
  return manifest.entries
}

/** Count the files whose saved version is gone or is not the one recorded. */
async function countUnavailable(
  client: S3Client,
  bucket: string,
  workspacePrefix: string,
  entries: readonly ManifestEntry[],
): Promise<number> {
  const pending = [...entries]
  let unavailable = 0
  await Promise.all(
    Array.from({ length: HEAD_CONCURRENCY }, async () => {
      for (let entry = pending.pop(); entry; entry = pending.pop()) {
        const key =
          entry.source === "target"
            ? ownerWorkspaceKey(workspacePrefix, entry.path)
            : checkpointAnchorKey(workspacePrefix, entry.path)
        try {
          const saved = await client.send(
            new HeadObjectCommand({
              Bucket: bucket,
              Key: key,
              VersionId: entry.versionId,
            }),
          )
          if (
            saved.ContentLength !== entry.size ||
            saved.ETag !== entry.sourceETag
          ) {
            unavailable += 1
          }
        } catch (error) {
          const status = (error as { $metadata?: { httpStatusCode?: number } })
            .$metadata?.httpStatusCode
          if (status !== 404 && status !== 405) throw error
          unavailable += 1
        }
      }
    }),
  )
  return unavailable
}

async function putBack(
  client: S3Client,
  bucket: string,
  key: string,
  version: ObjectVersion | undefined,
): Promise<void> {
  if (!version || version.deleted) {
    // No VersionId: this adds a delete marker and keeps every version.
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
    return
  }
  await client.send(
    new CopyObjectCommand({
      Bucket: bucket,
      Key: key,
      CopySource: versionedCopySource(bucket, key, version.versionId),
      MetadataDirective: "COPY",
      Tagging: "Scope=checkpoint",
      TaggingDirective: "REPLACE",
    }),
  )
}

/** Work out what going back means for one workspace and, with `apply`, do it. */
export async function rollBackWorkspace(options: {
  client: S3Client
  bucket: string
  workspacePrefix: string
  before: Date
  apply: boolean
}): Promise<RollbackResult> {
  const { client, bucket, workspacePrefix, before, apply } = options
  const manifestKey = checkpointManifestKey(workspacePrefix)
  const journalKey = workspaceFinalizationJournalKey(workspacePrefix)
  const [manifest, journal] = await Promise.all([
    versionsOf(client, bucket, manifestKey, before),
    versionsOf(client, bucket, journalKey, before),
  ])
  const nothing = { filesToRestore: 0, filesToRemove: 0 }
  const { latest, earlier } = manifest
  if (!latest) return { outcome: "unchanged", ...nothing }
  // The second test makes a repeated run a no-op once the first one is done.
  if (
    earlier &&
    (earlier.versionId === latest.versionId ||
      (!earlier.deleted && !latest.deleted && earlier.eTag === latest.eTag))
  ) {
    return { outcome: "unchanged", ...nothing }
  }

  const current = await currentFiles(client, bucket, workspacePrefix)
  if (!earlier || earlier.deleted) {
    // An empty checkpoint is what an earlier run leaves here.
    if (
      !latest.deleted &&
      (await readManifestEntries(client, bucket, manifestKey, latest.versionId))
        .length === 0
    ) {
      return { outcome: "unchanged", ...nothing }
    }
    if (current.oldest < before.getTime()) {
      return {
        outcome: "blocked",
        ...nothing,
        problem: "has files from before that time but no checkpoint from then",
      }
    }
    if (apply) {
      await putBack(client, bucket, journalKey, undefined)
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: manifestKey,
          Body: JSON.stringify({
            version: 2,
            signedWorkspacePrefix: workspacePrefix,
            workspaceGeneration: workspaceGenerationFromEntries([]),
            entries: [],
          }),
          ContentType: "application/json",
          Tagging: "Scope=checkpoint",
        }),
      )
    }
    return {
      outcome: "empty",
      filesToRestore: 0,
      filesToRemove: current.files.size,
    }
  }

  const entries = await readManifestEntries(
    client,
    bucket,
    manifestKey,
    earlier.versionId,
  )
  const kept = new Set(entries.map((entry) => entry.path))
  const changed = entries.filter((entry) => {
    const file = current.files.get(entry.path)
    return !file || file.size !== entry.size || file.eTag !== entry.eTag
  })
  const counts = {
    filesToRestore: changed.length,
    filesToRemove: [...current.files.keys()].filter((path) => !kept.has(path))
      .length,
  }
  const unavailable = await countUnavailable(
    client,
    bucket,
    workspacePrefix,
    changed,
  )
  if (unavailable > 0) {
    return {
      outcome: "blocked",
      ...counts,
      problem: `${unavailable} saved file version(s) are gone`,
    }
  }
  if (apply) {
    await putBack(client, bucket, journalKey, journal.earlier)
    await putBack(client, bucket, manifestKey, earlier)
  }
  return { outcome: "restore", ...counts }
}
