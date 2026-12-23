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
import {
  isCheckpointManagedWorkspacePath,
  workspaceRelativePathRejectionReason,
} from "@/lib/agent-workspace/path-policy"
import {
  checkpointAnchorKey,
  checkpointManifestKey,
  ownerWorkspaceKey,
  versionedCopySource,
  workspaceFinalizationJournalKey,
  workspaceGenerationFromEntries,
} from "@/lib/agent-workspace/storage-broker"

const HEAD_CONCURRENCY = 16
/** How long the bucket's lifecycle rule keeps a replaced version. */
const REPLACED_VERSION_DAYS = 30

export type RollbackOutcome =
  /** Not saved since the time given, so there is nothing to undo. */
  | "unchanged"
  /** Goes back to what it held before the time given. */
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
  key: string
  versionId: string
  eTag: string
  size: number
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

/** Every version and delete marker under a prefix. A key's newest come first. */
async function* versionsUnder(
  client: S3Client,
  bucket: string,
  prefix: string,
): AsyncGenerator<ObjectVersion> {
  let keyMarker: string | undefined
  let versionIdMarker: string | undefined
  do {
    const page = await client.send(
      new ListObjectVersionsCommand({
        Bucket: bucket,
        Prefix: prefix,
        KeyMarker: keyMarker,
        VersionIdMarker: versionIdMarker,
      }),
    )
    const found = [
      ...(page.Versions ?? []).map((item) => ({
        ...item,
        eTag: item.ETag ?? "",
        size: item.Size ?? 0,
        deleted: false,
      })),
      ...(page.DeleteMarkers ?? []).map((item) => ({
        ...item,
        eTag: "",
        size: 0,
        deleted: true,
      })),
    ]
    for (const item of found) {
      yield {
        key: item.Key ?? "",
        versionId: item.VersionId ?? "",
        eTag: item.eTag,
        size: item.size,
        deleted: item.deleted,
        latest: item.IsLatest === true,
        modified: item.LastModified?.getTime() ?? 0,
      }
    }
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
    versionIdMarker = page.NextVersionIdMarker
  } while (keyMarker)
}

/** The current version of one key, and the one that was current at `before`. */
async function versionsOf(
  client: S3Client,
  bucket: string,
  key: string,
  before: Date,
): Promise<{ latest?: ObjectVersion; earlier?: ObjectVersion }> {
  let latest: ObjectVersion | undefined
  let earlier: ObjectVersion | undefined
  for await (const version of versionsUnder(client, bucket, key)) {
    if (version.key !== key) continue
    if (version.latest) latest = version
    if (
      version.modified < before.getTime() &&
      version.modified > (earlier?.modified ?? -1)
    ) {
      earlier = version
    }
  }
  return { latest, earlier }
}

async function currentFiles(
  client: S3Client,
  bucket: string,
  workspacePrefix: string,
): Promise<Map<string, CurrentFile>> {
  const files = new Map<string, CurrentFile>()
  for await (const page of paginateListObjectsV2(
    { client },
    { Bucket: bucket, Prefix: `${workspacePrefix}/` },
  )) {
    for (const object of page.Contents ?? []) {
      const path = object.Key?.slice(workspacePrefix.length + 1)
      if (!path || !isCheckpointManagedWorkspacePath(path)) continue
      files.set(path, { size: object.Size ?? 0, eTag: object.ETag ?? "" })
    }
  }
  return files
}

/**
 * What a checkpoint taken at that time would have held, for a workspace that had
 * none: not used since checkpoints began, or made later, which gives no files.
 */
async function filesAt(
  client: S3Client,
  bucket: string,
  workspacePrefix: string,
  before: Date,
): Promise<ManifestEntry[]> {
  const newest = new Map<string, ObjectVersion>()
  const prefix = `${workspacePrefix}/`
  for await (const version of versionsUnder(client, bucket, prefix)) {
    if (version.modified >= before.getTime()) continue
    const newestAt = newest.get(version.key)?.modified ?? -1
    // S3 times are whole seconds, and it lists files before delete markers. On a
    // tie the current one is the newer. Between two older ones the file is kept:
    // bringing back a deleted file does less harm than losing one.
    if (
      version.modified > newestAt ||
      (version.modified === newestAt && version.latest)
    ) {
      newest.set(version.key, version)
    }
  }
  return [...newest.values()]
    .filter(({ deleted }) => !deleted)
    .map(({ key, size, eTag, versionId }) => ({
      path: key.slice(prefix.length),
      size,
      eTag,
      source: "target" as const,
      versionId,
      sourceETag: eTag,
    }))
    .filter(({ path }) => isCheckpointManagedWorkspacePath(path))
}

function compare(
  entries: readonly ManifestEntry[],
  current: ReadonlyMap<string, CurrentFile>,
) {
  const kept = new Set(entries.map((entry) => entry.path))
  const changed = entries.filter((entry) => {
    const file = current.get(entry.path)
    return !file || file.size !== entry.size || file.eTag !== entry.eTag
  })
  return {
    changed,
    counts: {
      filesToRestore: changed.length,
      filesToRemove: [...current.keys()].filter((path) => !kept.has(path))
        .length,
    },
  }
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

type RollbackOptions = {
  client: S3Client
  bucket: string
  workspacePrefix: string
  before: Date
  apply: boolean
}

/** Write the checkpoint that this workspace would have had at that time. */
async function rollBackWithoutCheckpoint(
  options: RollbackOptions,
  latest: ObjectVersion,
  current: ReadonlyMap<string, CurrentFile>,
): Promise<RollbackResult> {
  const { client, bucket, workspacePrefix, before, apply } = options
  const manifestKey = checkpointManifestKey(workspacePrefix)
  const journalKey = workspaceFinalizationJournalKey(workspacePrefix)
  // Without a checkpoint to name them, versions that S3 has already removed look
  // like files that were never there, and their current copies would go.
  if (Date.now() - before.getTime() >= REPLACED_VERSION_DAYS * 86_400_000) {
    return {
      outcome: "blocked",
      filesToRestore: 0,
      filesToRemove: 0,
      problem: `had no checkpoint, and S3 keeps replaced files ${REPLACED_VERSION_DAYS} days`,
    }
  }
  const entries = await filesAt(client, bucket, workspacePrefix, before)
  const invalid = entries.some(
    (entry) => workspaceRelativePathRejectionReason(entry.path) !== null,
  )
  if (invalid) {
    return {
      outcome: "blocked",
      filesToRestore: 0,
      filesToRemove: 0,
      problem: "had a file name the storage broker refuses",
    }
  }
  const generation = workspaceGenerationFromEntries(entries)
  // The checkpoint that an earlier run of this left here.
  if (
    !latest.deleted &&
    workspaceGenerationFromEntries(
      await readManifestEntries(client, bucket, manifestKey, latest.versionId),
    ) === generation
  ) {
    return { outcome: "unchanged", filesToRestore: 0, filesToRemove: 0 }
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
          workspaceGeneration: generation,
          entries,
        }),
        ContentType: "application/json",
        Tagging: "Scope=checkpoint",
      }),
    )
  }
  return {
    outcome: entries.length > 0 ? "restore" : "empty",
    ...compare(entries, current).counts,
  }
}

/** Work out what going back means for one workspace and, with `apply`, do it. */
export async function rollBackWorkspace(
  options: RollbackOptions,
): Promise<RollbackResult> {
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
    return rollBackWithoutCheckpoint(options, latest, current)
  }

  const entries = await readManifestEntries(
    client,
    bucket,
    manifestKey,
    earlier.versionId,
  )
  const { changed, counts } = compare(entries, current)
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
