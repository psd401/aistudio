/**
 * Atrium publish service
 *
 * Issue #1051 (Epic #1059, Atrium Phase 1). Owns the canonical
 * `content_publications` row — the durable record that "version V of object O is
 * live".
 *
 * ## Publication is a STATE, not an audience (#1726)
 *
 * Publishing pins the head version, gives the object its `/c/{slug}` page, the
 * reader chrome, and a place in retrieval/library views — every one of which is
 * "this is finished and findable", never "who may read it". WHO may read it is
 * the object's visibility Level, written only by `visibilityService.setLevel`.
 * So this service NEVER reads or writes `visibility_level` or
 * `content_visibility_grants`, and `intranet`/`public_web` both fold onto the one
 * live row (`normalizeLiveDestination`). `/p/{slug}` is DERIVED: it resolves when
 * the object is Live and its Level is `public`.
 *
 * Flow (`publish`):
 *  1. Load the object's owner / visibility / current head / slug.
 *  2. `canView` gate FIRST (mask existence: a non-viewable object 404s, never
 *     403s, so private ids cannot be enumerated), then `assertCanEdit`.
 *  3. Connector-destination gate (§26.4) + per-collection review gate.
 *  4. Require a working head (`current_version_id`); nothing to publish otherwise.
 *  5. In a single transaction: mark the object `published` and upsert the
 *     publication row (idempotent on `(object_id, destination)`).
 *  6. AFTER the transaction commits, call the destination adapter for any
 *     external side effect (drizzle-client anti-pattern: external IO inside a tx).
 *
 * The adapter (`./publish-adapters`) abstracts *where a published version becomes
 * live*. `intranet` backs the live switch; `schoology` / `google` are governed
 * connector stubs that throw until wired, and are the only destinations that are
 * still public-facing (`isPublicDestination`) and behind the §26.4 gate.
 *
 * See docs/features/atrium-design-spec.md §15 (publishing) / §26.4 (public gate).
 */

import { and, eq, inArray } from "drizzle-orm";
import {
  executeQuery,
  executeTransaction,
  type DbTransaction,
} from "@/lib/db/drizzle-client";
import { contentObjects, contentPublications } from "@/lib/db/schema";
import { createLogger } from "@/lib/logger";
import {
  actorKindOf,
  assertCanEdit,
  authorUserIdOf,
  canPublishPublic,
  raisePublishApprovalRequired,
} from "./helpers";
import { visibilityService } from "./visibility-service";
import { versionService } from "./version-service";
import { retrievalService } from "./retrieval-service";
import { contentEvents } from "./events";
import {
  NotFoundError,
  ValidationError,
  VersionPreconditionFailedError,
} from "./errors";
import {
  collectionAccessSnapshot,
  isCollectionApprover,
} from "./collection-access";
import {
  isPublicDestination,
  LIVE_DESTINATION,
  LIVE_SURFACE_DESTINATIONS,
  normalizeLiveDestination,
  type PublishAdapter,
  type PublishDestination,
} from "./publish-adapters/types";
import { intranetAdapter } from "./publish-adapters/intranet";
import { publicWebAdapter } from "./publish-adapters/public-web";
import { schoologyAdapter } from "./publish-adapters/schoology";
import { googleAdapter } from "./publish-adapters/google";
import { okfAdapter } from "./publish-adapters/okf";
import { contentDeepLink, publicReaderLink } from "./reader-links";
import type { Requester, VisibilityLevel } from "./types";

/**
 * Per-publish input: the destination, and (for an approval replay) a pinned
 * version.
 *
 * There is deliberately NO `visibility` field (#1726). Publishing is a STATE
 * change — "this is finished and findable" — and never reads or writes
 * `visibility_level` or `content_visibility_grants`. Who may read the published
 * page is decided entirely by the object's Level, gated by
 * `visibilityService.setLevel`. The old bundled widen existed to reconcile a
 * second audience switch that no longer exists, and its one visible effect on
 * the authoring surface was wiping the author's grants
 * (`setLevelInTx` -> `applyGrantsInTx(tx, objectId, [])` for any non-group level).
 */
export interface PublishInput {
  destination: PublishDestination;
  /**
   * Publish a SPECIFIC version rather than the object's current head. Used by
   * the §26.4 approval replay (issue #1118): a request pins the raise-time head
   * so approving it publishes the REVIEWED version even if the author has since
   * edited a newer head. The version must belong to the object (validated below,
   * ValidationError otherwise). Omit to publish the current head (the default).
   */
  versionId?: string;
}

/**
 * The destination adapter registry (Phase 7, #1057).
 *
 * `intranet` backs the single live state (#1726) and is the only reader-backed
 * adapter that still runs: `public_web` is registered for completeness but is
 * UNREACHABLE, because `normalizeLiveDestination` folds that alias onto
 * `intranet` before the registry is consulted. `/p/{slug}` is derived from the
 * object's Level plus the live row, not from a second publication.
 *
 * `schoology` / `google` are connector STUBS (`implemented: false`), explicit v1
 * non-goals beyond a governed path (§2). A stub's adapter throws BEFORE the
 * publish transaction (see the `implemented === false` guard below), so a
 * not-yet-wired connector fails loudly rather than committing a publication row
 * with no live side effect. Those two are the only public-facing destinations
 * (`isPublicDestination`) and the only ones behind the §26.4 gate.
 */
const adapters: Record<PublishDestination, PublishAdapter> = {
  intranet: intranetAdapter,
  public_web: publicWebAdapter,
  schoology: schoologyAdapter,
  google: googleAdapter,
  // `okf` serializes a single object to a portable OKF concept bundle (Phase 8,
  // #1103, §36.2). Registered so the destination is pipeline-complete; the primary
  // collection-grained surface is `okfExportService` (export_okf).
  okf: okfAdapter,
};

/** A loaded object's fields the publish path needs. */
interface PublishableObject {
  ownerUserId: number;
  visibilityLevel: VisibilityLevel;
  currentVersionId: string | null;
  slug: string;
  title: string;
  collectionId: string | null;
}

function assertVersionPrecondition(
  expectedVersionId: string | null | undefined,
  currentVersionId: string | null
): void {
  if (
    expectedVersionId !== undefined &&
    currentVersionId !== expectedVersionId
  ) {
    throw new VersionPreconditionFailedError(
      expectedVersionId,
      currentVersionId
    );
  }
}

async function raiseDestinationPublishApproval(
  txInput: {
    req: Requester;
    objectId: string;
    slug: string;
    destination: PublishDestination;
    publishedVersionId: string;
  },
  expectedVersionId: string | null | undefined
): Promise<never> {
  const raiseApproval = (): never =>
    raisePublishApprovalRequired(
      txInput.req,
      "Publishing to a public destination requires approval",
      {
        objectId: txInput.objectId,
        slug: txInput.slug,
        destination: txInput.destination,
      },
      {
        destination: txInput.destination,
        objectId: txInput.objectId,
        versionId: txInput.publishedVersionId,
      }
    );

  if (expectedVersionId === undefined) return raiseApproval();
  await executeTransaction(
    async (tx: DbTransaction) => {
      const locked = await tx
        .select({
          id: contentObjects.id,
          currentVersionId: contentObjects.currentVersionId,
        })
        .from(contentObjects)
        .where(eq(contentObjects.id, txInput.objectId))
        .for("update")
        .limit(1);
      if (!locked[0]) {
        throw new NotFoundError("Content not found", {
          objectId: txInput.objectId,
        });
      }
      assertVersionPrecondition(
        expectedVersionId,
        locked[0].currentVersionId
      );
      return raiseApproval();
    },
    "publish.queueApprovalWithVersionPrecondition"
  );
  return raiseApproval();
}

/** Load the publish-relevant columns for an object, or null when absent. */
async function loadPublishable(
  objectId: string
): Promise<PublishableObject | null> {
  const rows = await executeQuery(
    (db) =>
      db
        .select({
          ownerUserId: contentObjects.ownerUserId,
          visibilityLevel: contentObjects.visibilityLevel,
          currentVersionId: contentObjects.currentVersionId,
          slug: contentObjects.slug,
          title: contentObjects.title,
          collectionId: contentObjects.collectionId,
        })
        .from(contentObjects)
        .where(eq(contentObjects.id, objectId))
        .limit(1),
    "publish.loadPublishable"
  );
  return rows[0] ?? null;
}

/**
 * Resolve which version a publish will make live: the caller's pinned
 * `input.versionId` (an approval replay of the raise-time head — issue #1118), or
 * the object's current working head. A pinned version MUST belong to the object
 * (an approval row could name a version of a different object only via corruption)
 * — `versionService.getById` scopes by object and returns null otherwise, which
 * we map to a ValidationError. A null head (no version) is "nothing to publish".
 * Runs OUTSIDE the transaction (a plain read), before the §26.4 gate.
 */
async function resolvePublishVersionId(
  objectId: string,
  obj: PublishableObject,
  input: PublishInput
): Promise<string> {
  if (input.versionId != null) {
    const version = await versionService.getById(objectId, input.versionId);
    if (!version) {
      throw new ValidationError("Version not found for this object", {
        objectId,
        versionId: input.versionId,
      });
    }
    return input.versionId;
  }
  if (obj.currentVersionId == null) {
    throw new ValidationError("Nothing to publish", { objectId });
  }
  return obj.currentVersionId;
}

/**
 * Post-commit publish side effects, both best-effort: a successful publish has
 * already committed, so neither a retrieval-index failure nor an event-bus
 * hiccup may roll it back. Extracted from `publish` so the method stays within
 * the length budget; the sequencing is unchanged — the retrieval index (§16.1)
 * is awaited so indexing happens inline on the publish path (its failure is
 * caught + logged, NOT an invariant — a later re-publish/re-index retries it),
 * then the `content.published` event (§27: connector pushes, notifications) is
 * emitted fire-and-forget (`void`), since `emit` swallows its own errors and
 * awaiting would only hold the response open for an SNS round-trip.
 */
async function runPublishSideEffects(args: {
  req: Requester;
  objectId: string;
  slug: string;
  publishedVersionId: string;
  destination: PublishDestination;
  log: ReturnType<typeof createLogger>;
}): Promise<void> {
  const { req, objectId, slug, publishedVersionId, destination, log } = args;
  try {
    // Index the version we just made LIVE, not the object's head — a §26.4
    // approval replay can publish an OLDER pinned version while the author has a
    // newer head (issue #1118); indexing the head would leak the unreviewed head
    // text to assistant retrieval while readers serve the reviewed version.
    await retrievalService.indexObject(objectId, publishedVersionId);
  } catch (indexError) {
    log.warn("Failed to index published content for retrieval", {
      objectId,
      error:
        indexError instanceof Error ? indexError.message : String(indexError),
    });
  }

  void contentEvents.emit("content.published", {
    objectId,
    slug,
    versionId: publishedVersionId,
    destination,
    actorKind: actorKindOf(req),
    agentLabel: req.kind === "user" ? null : req.agentLabel,
  });
}

/**
 * Post-commit destination side effect + external-ref recording (Phase 7, #1057).
 * Extracted from `publish` so the method stays within the max-lines budget; the
 * sequencing is unchanged.
 *
 * The publication row was already committed as `status: "live"`. This runs the
 * destination adapter AFTER the transaction (external IO inside a tx is a
 * drizzle-client anti-pattern) with two guarantees:
 *  1. Compensation: if the adapter throws — a real external adapter (Schoology/
 *     Google) failing to notify the destination, OR the `intranet` adapter's
 *     post-commit nav-item write (`ensureNavItem`) failing — flip the row to
 *     `failed` so a retry re-runs the adapter, and re-throw so the caller sees the
 *     failure. `public_web` DOES run here, but only computes a URL string (no
 *     I/O), so it never throws and thus never reaches this compensation branch;
 *     the Schoology/Google stubs throw BEFORE the tx and so never reach
 *     `runPublishAdapter` at all.
 *  2. External-ref recording: persist the adapter's returned `external_ref` (the
 *     `public_web` reader URL, a future connector resource id, …) so the row
 *     records WHERE the version went live. Skipped when the adapter has no
 *     external system (intranet returns null). Best-effort: the content is
 *     already live, so a failure to record the descriptive ref is logged, not
 *     thrown (it never un-publishes live content); republish overwrites it via
 *     this same UPDATE, so a stale ref cannot linger.
 */
async function runPublishAdapter(args: {
  adapter: PublishAdapter;
  objectId: string;
  slug: string;
  versionId: string;
  title: string;
  collectionId: string | null;
  publicationId: string;
  destination: PublishDestination;
  log: ReturnType<typeof createLogger>;
  /**
   * The adapter's `externalRef` — for `public_web` and `intranet` this is the
   * READER URL for the published content. Returned (#1336 C3) so `publish` can
   * hand it back to the caller, which previously had no way to reach it: it was
   * persisted to `content_publications.external_ref` and then dropped on the
   * floor, so no surface could ever show the user where their content went.
   */
}): Promise<string | null> {
  const {
    adapter,
    objectId,
    slug,
    versionId,
    title,
    collectionId,
    publicationId,
    destination,
    log,
  } = args;

  let externalRef: string | null = null;
  try {
    const adapterResult = await adapter.publish({
      objectId,
      slug,
      versionId,
      title,
      collectionId,
    });
    externalRef = adapterResult.externalRef;
  } catch (adapterError) {
    log.error("Publish adapter failed; marking publication failed", {
      objectId,
      destination,
      publicationId,
      error:
        adapterError instanceof Error ? adapterError.message : String(adapterError),
    });
    await executeQuery(
      (db) =>
        db
          .update(contentPublications)
          .set({ status: "failed", updatedAt: new Date() })
          .where(eq(contentPublications.id, publicationId)),
      "publish.markFailed"
    ).catch((markError) =>
      // Best-effort compensation: if even the status flip fails, surface the
      // ORIGINAL adapter error (more actionable) but log the marking failure.
      log.error("Failed to mark publication failed after adapter error", {
        publicationId,
        error: markError instanceof Error ? markError.message : String(markError),
      })
    );
    throw adapterError;
  }

  if (externalRef !== null) {
    await executeQuery(
      (db) =>
        db
          .update(contentPublications)
          .set({ externalRef, updatedAt: new Date() })
          .where(eq(contentPublications.id, publicationId)),
      "publish.persistExternalRef"
    ).catch((refError) =>
      log.warn("Failed to persist publication external_ref", {
        publicationId,
        destination,
        error: refError instanceof Error ? refError.message : String(refError),
      })
    );
  }

  return externalRef;
}

/**
 * Post-commit side effects of an unpublish: prune the retrieval index, then run
 * each retired destination's teardown. Extracted from `publishService.unpublish`
 * so that method stays within the max-lines / complexity budget; the ORDERING is
 * load-bearing and unchanged.
 *
 * The prune runs FIRST, deliberately. A teardown can throw (and is re-thrown to
 * the caller), and a retry would idempotently no-op at the `status = 'live'`
 * filter and never reach a prune placed after it — leaving unpublished content
 * indefinitely retrievable as assistant context (§16). The prune is itself
 * best-effort: the transaction has already committed, so a prune failure is
 * logged, never thrown.
 *
 * The teardown runs once per RETIRED row, not once for the requested
 * destination: taking the live switch off retires every live-surface row, and a
 * legacy dual-live object has two, each with its own adapter and external ref.
 */
async function runUnpublishSideEffects(args: {
  objectId: string;
  retired: readonly { destination: string; externalRef: string | null }[];
  anyLiveRemaining: boolean;
  log: ReturnType<typeof createLogger>;
}): Promise<void> {
  const { objectId, retired, anyLiveRemaining, log } = args;

  if (!anyLiveRemaining) {
    try {
      await retrievalService.removeFromIndex(objectId);
    } catch (pruneError) {
      log.warn("Failed to prune retrieval index after unpublish", {
        objectId,
        error:
          pruneError instanceof Error ? pruneError.message : String(pruneError),
      });
    }
  }

  // Every retired row's teardown is ATTEMPTED even when an earlier one throws:
  // they address different destinations, and skipping the rest would leave a
  // second live surface's external state up for a reason that has nothing to do
  // with it. The first failure is still surfaced to the caller afterwards, so a
  // teardown failure is never silent.
  let teardownError: unknown;
  for (const pub of retired) {
    const adapter = adapters[pub.destination as PublishDestination];
    if (!adapter?.unpublish) continue;
    try {
      await adapter.unpublish({ objectId, externalRef: pub.externalRef });
    } catch (adapterError) {
      log.error("Unpublish adapter teardown failed", {
        objectId,
        destination: pub.destination,
        error:
          adapterError instanceof Error
            ? adapterError.message
            : String(adapterError),
      });
      teardownError ??= adapterError;
    }
  }
  if (teardownError !== undefined) throw teardownError;
}

// §26.4 — this publish path's two gate sites (the pre-tx public-destination branch
// and the in-tx visibility-widen branch, below) both raise via the shared
// `raisePublishApprovalRequired` (in `./helpers`, also used by
// `visibilityService.setLevel`) so the message + emitted event shape stay
// identical across every §26.4 gate site.

/**
 * §26.4 — taking a public-facing destination (public_web/schoology/google) offline
 * requires the same authority as putting it up. Without this, `content:publish_internal`
 * alone could tear down already-live public content it could never have published,
 * which is backwards from a review-safety standpoint. Routes through the shared raise
 * (issue #1118 item 2) so a blocked unpublish PERSISTS a durable
 * `content_publish_requests` row (kind `unpublish`, replayed cleanly via `unpublish`
 * on approve) and appears in /admin/atrium — previously this was a raw throw that
 * queued nothing. The caller only invokes this once a live publication is confirmed,
 * so an already-offline destination is never gated or queued. `never`-typed when it
 * raises; a no-op when the destination is internal or the caller is authorized. Safe
 * pre-tx (no lock held), so no deadlock concern.
 */
function assertMayUnpublishPublicOrRaise(
  req: Requester,
  obj: PublishableObject,
  objectId: string,
  destination: PublishDestination,
  opts: { hasPublishPublicCapability?: boolean }
): void {
  if (
    isPublicDestination(destination) &&
    !canPublishPublic(req, opts.hasPublishPublicCapability ?? false)
  ) {
    raisePublishApprovalRequired(
      req,
      "Unpublishing from a public destination requires approval",
      { objectId, slug: obj.slug, destination },
      { destination, objectId, requestKind: "unpublish" }
    );
  }
}

/**
 * Per-collection review gate (migration 178). Raises `ApprovalRequiredError`
 * — persisting a durable `content_publish_requests` row pinned to the version
 * being published — when the object sits in a collection with
 * `requiresApproval` set and the caller is not one of its approvers.
 *
 * A no-op for unfiled content, for ungated collections (every collection by
 * default), and for approvers, so the overwhelmingly common publish path pays
 * one already-cached collection-access snapshot and nothing else.
 *
 * Pinning `versionId` is what makes approval meaningful: the approver replays
 * the version that was submitted, not whatever the author edited it into while
 * the request sat in the queue (#1118).
 */
async function raiseCollectionReviewApproval(args: {
  req: Requester;
  obj: PublishableObject;
  objectId: string;
  destination: PublishDestination;
  publishedVersionId: string;
}): Promise<void> {
  const { req, obj, objectId, destination, publishedVersionId } = args;
  if (!obj.collectionId) return;

  const access = await collectionAccessSnapshot(req);
  const collection = access.byId.get(obj.collectionId);
  if (!collection?.requiresApproval) return;
  if (isCollectionApprover(req, collection, access)) return;

  raisePublishApprovalRequired(
    req,
    `Publishing from "${collection.name}" requires approval`,
    { objectId, slug: obj.slug, destination },
    {
      destination,
      objectId,
      requestKind: "publish",
      // Pins the queued row to the version submitted for review, so approving
      // replays what was reviewed rather than whatever the author has since
      // edited it into (#1118).
      versionId: publishedVersionId,
      collectionId: collection.id,
    }
  );
}

/**
 * The publish transaction body: lock the object row, mark the object
 * `published`, and upsert its publication row. Extracted from
 * `publishService.publish` so that method stays under the max-lines-per-function
 * lint — the ordering and locking semantics are unchanged.
 *
 * It does NOT touch visibility (#1726). Publishing is a state change; the
 * audience is the object's Level and is only ever written by
 * `visibilityService.setLevel`, which carries its own §26.4 gate. The lock is
 * still taken so two concurrent publishes of the same object serialize here
 * rather than racing on the publication upsert.
 *
 * It DOES read the locked Level, for two decisions that depend on it:
 *
 *  - the §26.4 gate below, because going Live is half of the anonymous exposure
 *    of a `public` object, and
 *  - `becamePubliclyReachable`, the transition the allow-then-notify policy
 *    records.
 *
 * Both are evaluated against the FOR-UPDATE-locked row rather than the pre-tx
 * load, exactly as `visibilityService.setLevel` evaluates its own widen gate, so
 * a concurrent widen to `public` cannot slip an ungated publish past either one.
 */
async function runPublishTx(
  tx: DbTransaction,
  args: {
    req: Requester;
    objectId: string;
    destination: PublishDestination;
    publishedVersionId: string;
    publishedBy: number | null;
    mayPublishPublic: boolean;
    expectedVersionId?: string | null;
  }
): Promise<{
  publicationId: string;
  becamePubliclyReachable: boolean;
  /**
   * The Level as read under the row lock. Returned so the caller derives the
   * reader URL from the same value the gate above judged, rather than from the
   * pre-tx load a concurrent `setLevel` could have moved underneath it.
   */
  visibilityLevel: VisibilityLevel;
  /**
   * The slug as read under the row lock (#1791). A rename of a never-published
   * object re-slugs it under this same lock; a publish that loaded the object
   * first and then waited here must address the object by the slug it will
   * actually be served at, not the pre-tx load's.
   */
  slug: string;
}> {
  const {
    req,
    objectId,
    destination,
    publishedVersionId,
    publishedBy,
    mayPublishPublic,
    expectedVersionId,
  } = args;

  // Lock the content row FOR UPDATE at the start of the transaction so two
  // concurrent publishes of the same object serialize here rather than both
  // reaching the publication upsert. The standalone `visibilityService.setLevel`
  // acquires the same lock, so a publish and a visibility save of the same object
  // also serialize — the two writes touch different columns, but ordering them
  // keeps the status/level pair consistent for any reader that loads both. The
  // row was confirmed to exist via `loadPublishable` above, but re-select inside
  // the tx (a concurrent delete could have removed it between the load and this
  // lock); a missing row 404s.
  const locked = await tx
    .select({
      id: contentObjects.id,
      currentVersionId: contentObjects.currentVersionId,
      visibilityLevel: contentObjects.visibilityLevel,
      slug: contentObjects.slug,
    })
    .from(contentObjects)
    .where(eq(contentObjects.id, objectId))
    .for("update")
    .limit(1);
  if (!locked[0]) {
    throw new NotFoundError("Content not found", { objectId });
  }
  const slug = locked[0].slug;
  assertVersionPrecondition(expectedVersionId, locked[0].currentVersionId);

  // §26.4 — the live switch on a `public` object.
  //
  // `/p/[slug]` resolves on `public` AND Live, so for an object whose Level is
  // already `public` this write is the half of the anonymous exposure that
  // publishing controls: before it the world gets a 404, after it the page is
  // served and the sitemap advertises it. #1726 dropped `public_web` from
  // `PUBLIC_DESTINATIONS` on the reasoning that being Live "changes no
  // audience" — true for every other Level, and false for this one, which left
  // a caller holding `content:publish_internal` alone able to finish an
  // exposure the same caller could never have started (widening TO `public` is
  // gated in `setLevel`, and `public_web` used to be gated here).
  //
  // Gated on the RESULT, not on a transition: a republish pins a new version
  // onto a page the world is already reading, which is the same authority
  // question. `raisePublishApprovalRequired` is safe to call under this lock —
  // it queues the durable row on its own connection and throws, and the throw
  // rolls this transaction back (see its docblock on why it cannot be awaited).
  const visibilityLevel = locked[0].visibilityLevel as VisibilityLevel;
  const publiclyReachable =
    destination === LIVE_DESTINATION && visibilityLevel === "public";
  if (publiclyReachable && !mayPublishPublic) {
    raisePublishApprovalRequired(
      req,
      "Making public content live requires approval",
      { objectId, slug, destination },
      { destination, objectId, versionId: publishedVersionId }
    );
  }

  // Whether the object was ALREADY Live, read under the same lock. Drives
  // `becamePubliclyReachable`, which the in-app surface notifies on: keyed off
  // `publiclyReachable` alone, every routine republish of a public page would
  // file a fresh "went public" notice, the same flooding `becamePublic` avoids
  // in `setLevel`.
  const liveBefore = publiclyReachable
    ? await tx
        .select({ id: contentPublications.id })
        .from(contentPublications)
        .where(
          and(
            eq(contentPublications.objectId, objectId),
            inArray(contentPublications.destination, [
              ...LIVE_SURFACE_DESTINATIONS,
            ]),
            eq(contentPublications.status, "live")
          )
        )
        .limit(1)
    : [];

  await tx
    .update(contentObjects)
    .set({ status: "published", updatedAt: new Date() })
    .where(eq(contentObjects.id, objectId));

  // Idempotent upsert: republishing the same destination updates the live
  // version + status in place (unique on (object_id, destination)).
  const upserted = await tx
    .insert(contentPublications)
    .values({
      objectId,
      destination,
      publishedVersionId,
      status: "live",
      publishedBy,
    })
    .onConflictDoUpdate({
      target: [contentPublications.objectId, contentPublications.destination],
      set: {
        publishedVersionId,
        status: "live",
        publishedBy,
        updatedAt: new Date(),
      },
    })
    .returning({ id: contentPublications.id });

  const row = upserted[0];
  if (!row) {
    // INSERT ... RETURNING should always yield a row; guard rather than crash.
    throw new ValidationError("Failed to record publication", { objectId });
  }
  return {
    publicationId: row.id,
    becamePubliclyReachable: publiclyReachable && !liveBefore[0],
    visibilityLevel,
    slug,
  };
}

/** One live publication of an object, as surfaced to authoring UIs (#1336). */
export interface LivePublicationDTO {
  destination: PublishDestination;
  /**
   * The destination's reader URL: the persisted `external_ref` when the adapter
   * recorded one (`public_web` → `/p/{slug}`), else DERIVED from the slug for
   * both reader destinations, else null.
   *
   * Both derivations matter. `intranet`'s adapter deliberately records a null
   * `external_ref` (it addresses the object by slug), so its link is only ever
   * derived. `public_web`'s adapter does return one — but `runPublishAdapter`
   * catches a failure to PERSIST it and leaves the publication live rather than
   * unwinding a working `/p/{slug}` page, so a live public row can carry a null
   * ref. Deriving it here too means the Share dialog still offers the copyable
   * public link after such a transient failure, and for legacy rows written
   * before the ref was recorded.
   */
  readerUrl: string | null;
  publishedVersionId: string | null;
  publishedAt: string | null;
}

/**
 * The reader URL a destination serves an object at, derived from its slug —
 * the fallback for a publication row with no persisted `external_ref`.
 *
 * Kept as one function rather than two inline ternaries so the two call sites
 * (`listLive` and `publish`) cannot drift: both must agree on which
 * destinations have a reader at all, and the previous inline form already
 * disagreed — it derived `intranet` and returned null for a `public_web` row
 * whose ref failed to persist, hiding a working `/p/{slug}` page from Share.
 *
 * The remaining destinations (`schoology`, `google`, `okf`) publish through a
 * connector and have no slug-addressable reader of ours, so null is correct
 * for them, not a gap.
 */
function derivedReaderUrl(
  destination: PublishDestination,
  slug: string,
  visibilityLevel: VisibilityLevel
): string | null {
  switch (destination) {
    case LIVE_DESTINATION:
    case "public_web":
      // The public address is DERIVED (#1726): a Live object whose Level is
      // `public` IS served at `/p/{slug}`, and that is the link its author means
      // to hand out. Returning `/c/{slug}` for it — which every publish did once
      // `public_web` stopped being a destination anything writes — gives an API
      // caller or an agent a sign-in-required URL for a page the world can open,
      // the same dead-link class PR #1699 fixed for agent-authored messages.
      //
      // Level, not destination, decides. A legacy `public_web` row on a
      // non-public object is the live row of a NON-public object, so it takes
      // the internal link too.
      return visibilityLevel === "public"
        ? publicReaderLink(slug)
        : contentDeepLink(slug);
    default:
      return null;
  }
}

export const publishService = {
  /**
   * The object's LIVE publications (#1336). Read-only and permission-masked the
   * same way as `publish`: a caller who cannot view the object gets a 404 rather
   * than a 403, so private object ids cannot be enumerated.
   *
   * Deliberately requires only `canView`, NOT `assertCanEdit`: the set of places
   * an object is published is part of "where can I read this", not privileged
   * authoring state, and read-only viewers need it to resolve a working reader
   * link. Callers that expose publish CONTROLS still gate those on edit rights
   * separately.
   */
  async listLive(
    req: Requester,
    objectId: string
  ): Promise<LivePublicationDTO[]> {
    const obj = await loadPublishable(objectId);
    if (!obj) {
      throw new NotFoundError("Content not found", { objectId });
    }
    const viewable = await visibilityService.canView(req, {
      id: objectId,
      ownerUserId: obj.ownerUserId,
      collectionId: obj.collectionId,
      visibilityLevel: obj.visibilityLevel,
    });
    if (!viewable) {
      throw new NotFoundError("Content not found", { objectId });
    }

    const rows = await executeQuery(
      (db) =>
        db
          .select({
            destination: contentPublications.destination,
            externalRef: contentPublications.externalRef,
            publishedVersionId: contentPublications.publishedVersionId,
            publishedAt: contentPublications.updatedAt,
          })
          .from(contentPublications)
          .where(
            and(
              eq(contentPublications.objectId, objectId),
              eq(contentPublications.status, "live")
            )
          ),
      "publish.listLive"
    );

    return rows.map((row) => {
      const destination = row.destination as PublishDestination;
      // Reader URLs surface ONLY for the two first-party reader destinations.
      // This method is canView-gated (any viewer of the object can call it),
      // but a connector row's external_ref is an external handle, not a reader
      // page — and okf's is a presigned S3 URL for the full portable export
      // bundle, which requires EDIT rights to create. Preferring external_ref
      // unconditionally here handed that bundle URL to ordinary viewers. For
      // intranet/public_web the ref is just the /c/ / /p/ reader link (with
      // slug-derived fallback); for every connector destination this is null
      // regardless of what external_ref holds.
      const readerUrl =
        destination === "intranet" || destination === "public_web"
          ? (row.externalRef ??
            derivedReaderUrl(destination, obj.slug, obj.visibilityLevel))
          : null;
      return {
        destination,
        readerUrl,
        publishedVersionId: row.publishedVersionId ?? null,
        publishedAt: row.publishedAt ? row.publishedAt.toISOString() : null,
      };
    });
  },

  /**
   * Publish (or republish) an object's working head to a destination. Idempotent
   * on `(object_id, destination)`: republishing updates the live version in
   * place. Returns the publication row id and the version that is now live.
   *
   * Since #1726 this NEVER reads or writes `visibility_level` or
   * `content_visibility_grants`. `intranet` and `public_web` both resolve to the
   * single live row (`normalizeLiveDestination`), so "published" is one state
   * with one audience — the object's Level.
   */
  async publish(
    req: Requester,
    objectId: string,
    input: PublishInput,
    /**
     * Surface-resolved authorization context. `hasPublishPublicCapability` lets
     * the in-app server-action surface pass a non-admin human's
     * `content.publish_public` capability into the §26.4 gate; API/MCP surfaces
     * omit it (agents are scope-gated, admins pass via `req.isAdmin`).
     */
    opts: {
      hasPublishPublicCapability?: boolean;
      expectedVersionId?: string | null;
    } = {}
  ): Promise<{
    publicationId: string;
    publishedVersionId: string;
    /**
     * The destination actually written, AFTER `normalizeLiveDestination` (#1726).
     * Returned so a caller that echoes a destination back — the REST response
     * body, the audit row, the MCP tool result — names the row that exists rather
     * than the alias the caller happened to send. A response saying `public_web`
     * over a row saying `intranet` is the kind of small disagreement the whole
     * issue is about.
     */
    destination: PublishDestination;
    /**
     * The destination's READER URL (#1336 C3) — `/c/{slug}` for the live switch,
     * or null for a destination with no reader (the connector stubs). Callers
     * surface it so the author can actually copy the link they just created;
     * before #1336 the URL was persisted to `content_publications.external_ref`
     * and then dropped on the floor, so no surface could ever show it.
     *
     * Derived, not merely echoed: the intranet adapter deliberately records a
     * NULL `external_ref` (it addresses the object by slug, not by an external
     * id), so its reader link is computed here from the same slug the adapter
     * published under. For an object whose Level is `public` that derivation
     * yields `/p/{slug}` — the address the world can actually open — because the
     * public page IS this live row plus that Level (#1726).
     */
    readerUrl: string | null;
    /**
     * The object went from not-Live to Live while its Level was `public` — i.e.
     * THIS call is what put the page in front of anonymous visitors. Observed
     * inside the transaction, against the locked row, so it reports what
     * happened rather than what the caller asked for.
     *
     * The in-app surface notifies admins on it (allow-then-notify, #1336): the
     * audience half of that policy is recorded by `setVisibilityAction` on the
     * transition to `public`, and this is the publish half. Without it an author
     * who set Public first and went Live second produced a world-readable page
     * that no notification covered.
     */
    becamePubliclyReachable: boolean;
  }> {
    const log = createLogger({ action: "publish.publish" });

    // Load owner + visibility + head + slug, and run the permission checks
    // OUTSIDE the transaction. `canView` may issue its own `executeQuery` (grant
    // lookup), which acquires a second pooled connection — doing that inside an
    // `executeTransaction` callback (which already holds one) risks a pool
    // deadlock under concurrency (mirrors versionService.rollback).
    const obj = await loadPublishable(objectId);
    if (!obj) {
      throw new NotFoundError("Content not found", { objectId });
    }
    // Mask existence from callers who cannot view the object *before* revealing
    // edit/publish state: a non-viewable object must 404 (not 403), so private
    // object ids cannot be enumerated (403 = exists, 404 = absent).
    const viewable = await visibilityService.canView(req, {
      id: objectId,
      ownerUserId: obj.ownerUserId,
      collectionId: obj.collectionId,
      visibilityLevel: obj.visibilityLevel,
    });
    if (!viewable) {
      throw new NotFoundError("Content not found", { objectId });
    }
    assertCanEdit(req, obj.ownerUserId);

    // Fast preflight for normal API callers. Approval replays omit this option
    // because their explicit input.versionId intentionally pins an older,
    // reviewed version.
    assertVersionPrecondition(
      opts.expectedVersionId,
      obj.currentVersionId
    );

    // Whether this caller holds the §26.4 public-publish authority (pure, no IO).
    const mayPublishPublic = canPublishPublic(
      req,
      opts.hasPublishPublicCapability ?? false
    );

    // ONE live row (#1726): `public_web` is a legacy alias for the live switch,
    // so it is folded here — at the single point every surface funnels through —
    // rather than at each caller, where the two could drift back apart.
    const destination = normalizeLiveDestination(input.destination);
    const adapter = adapters[destination];

    // Resolve the version to publish (the current head, or the specific version an
    // approval replay pinned — issue #1118). This CHEAP business validation runs
    // BEFORE the §26.4 gate (issue #1118 item 6): a request that can never
    // succeed — nothing to publish (null head), or a pinned version that does not
    // belong to the object — must fail with a plain ValidationError instead of
    // being persisted to the approval queue as a doomed row that just re-hits the
    // same error on approve. It leaks nothing the caller (already past
    // `assertCanEdit`) doesn't know. The §26.4 authorization ORDER is unchanged
    // (canView → assertCanEdit → gate); only this validation moved ahead of it.
    const publishedVersionId = await resolvePublishVersionId(objectId, obj, input);

    // A destination whose adapter is not yet implemented (schoology/google — later
    // phases) must fail BEFORE any write, and — issue #1118 item 6 — BEFORE the
    // §26.4 gate so an unauthorized schoology/google publish (doomed: the adapter
    // throws on approve too) is not queued. The revealed fact ("destination not
    // yet wired") is static and non-sensitive. Otherwise the status change below
    // would commit, the post-commit adapter call would throw, and the object would
    // be left flagged `published` with no live publication.
    if (adapter.implemented === false) {
      throw new ValidationError(
        `Publishing to '${destination}' is not yet available`,
        { destination }
      );
    }

    // §26.4 gate (destination), evaluated pre-transaction because it does NOT
    // depend on the object's current visibility: a CONNECTOR destination pushes a
    // copy into an external family-facing system, which is always an exposure
    // regardless of Level.
    //
    // The live switch is NOT gated here, because whether it exposes anything
    // depends on the object's Level — a question that has to be asked of the
    // locked row, not of the pre-tx load a concurrent widen can invalidate. It is
    // gated inside `runPublishTx` instead.
    if (isPublicDestination(destination) && !mayPublishPublic) {
      // If the caller supplied If-Match, make the approval decision against a
      // locked head too. Otherwise a version could advance after preflight but
      // before the durable request is raised.
      await raiseDestinationPublishApproval(
        {
          req,
          destination,
          objectId,
          slug: obj.slug,
          publishedVersionId,
        },
        opts.expectedVersionId
      );
    }

    // PER-COLLECTION REVIEW GATE (migration 178).
    //
    // Independent of §26.4 above, and deliberately narrower. §26.4 asks "is
    // this exposure public?"; this asks "does this SECTION require review?".
    // The district-wide policy is untouched and stays allow-then-notify
    // (the CIO, 2026-07-25) — publishing is immediate everywhere except the
    // sections an administrator has explicitly switched review on for, which
    // in practice means the staff intranet and the SOP set, where an
    // unreviewed page going live is the failure mode worth paying a queue for.
    //
    // Reuses the SAME `content_publish_requests` queue and the SAME admin
    // surface rather than introducing a second approval mechanism. The pending
    // dedupe index is (object_id, request_kind, destination), so an intranet
    // review request cannot collide with a §26.4 public request for the same
    // object — they carry different destinations.
    //
    // Runs AFTER the doomed-request validations above (no head, bad pinned
    // version, unimplemented adapter) for the same reason §26.4 does: a request
    // that can only fail on approve must not be queued for a human to discover
    // that for us.
    await raiseCollectionReviewApproval({
      req,
      obj,
      objectId,
      destination,
      publishedVersionId,
    });

    // The actor recording the publish. Guests/autonomous agents have no user id;
    // `published_by` is nullable, so a null here is persisted as "system".
    const publishedBy = authorUserIdOf(req);

    const {
      publicationId,
      becamePubliclyReachable,
      visibilityLevel: publishedLevel,
      slug,
    } = await executeTransaction(
      (tx: DbTransaction) =>
        runPublishTx(tx, {
          req,
          objectId,
          destination,
          publishedVersionId,
          publishedBy,
          mayPublishPublic,
          expectedVersionId: opts.expectedVersionId,
        }),
      "publish.publish"
    );

    // Post-commit: run the destination adapter (external IO outside the tx) with
    // compensation, then record its external_ref. Extracted so `publish` stays
    // within the max-lines budget.
    // `slug` is the LOCKED row's: a concurrent rename re-slugs under the same
    // lock, so the pre-tx `obj.slug` can be stale by now (#1791).
    const externalRef = await runPublishAdapter({
      adapter,
      objectId,
      slug,
      versionId: publishedVersionId,
      title: obj.title,
      collectionId: obj.collectionId,
      publicationId,
      destination,
      log,
    });

    log.info("Published content", {
      objectId,
      destination,
      publishedVersionId,
    });

    // After-commit side effects (retrieval index §16.1 + `content.published`
    // event §27), both best-effort so neither can roll back the committed publish.
    await runPublishSideEffects({
      req,
      objectId,
      slug,
      publishedVersionId,
      destination,
      log,
    });

    return {
      publicationId,
      publishedVersionId,
      destination,
      readerUrl:
        externalRef ?? derivedReaderUrl(destination, slug, publishedLevel),
      becamePubliclyReachable,
    };
  },

  /**
   * Unpublish an object from a destination (Phase 4, §15.3 / §21). Marks the
   * publication `unpublished`, reverts the object to `draft`, then runs the
   * destination adapter's `unpublish` teardown (for the intranet adapter: hide
   * the object's nav item) AFTER the transaction commits — same
   * external-IO-outside-the-tx discipline as `publish`.
   *
   * Permission + existence-masking mirror `publish`: a non-viewable object 404s
   * (never 403, so private ids cannot be enumerated), then `assertCanEdit`. A
   * no-op-safe call when there is no live publication (returns `unpublished:
   * false`) rather than throwing — unpublishing an already-unpublished object is
   * idempotent from the caller's view.
   *
   * Once NO destination remains live, the retrieval index entry is pruned
   * post-commit (best-effort) so unpublished content stops surfacing as
   * assistant context (§16); while any other destination is still live the
   * index is kept.
   */
  async unpublish(
    req: Requester,
    objectId: string,
    requestedDestination: PublishDestination,
    opts: { hasPublishPublicCapability?: boolean } = {}
  ): Promise<{
    unpublished: boolean;
    /**
     * The destination actually acted on, AFTER `normalizeLiveDestination`
     * (#1726) — see `publish`'s field of the same name.
     */
    destination: PublishDestination;
  }> {
    const log = createLogger({ action: "publish.unpublish" });

    // ONE live row (#1726): "unpublish from public_web" and "unpublish from the
    // intranet" are the same request — take the object OFF Live.
    const destination = normalizeLiveDestination(requestedDestination);

    // Which rows this call actually retires. Normalizing the REQUEST is not
    // enough: an object written before #1726 can be live at `public_web` — alone,
    // or alongside `intranet` — and every reader gate accepts either
    // (`LIVE_SURFACE_DESTINATIONS`, so a public page keeps serving across the
    // deploy). Retiring only the normalized row would tell the author their page
    // was taken down while `/c/{slug}` and `/p/{slug}` kept serving it from the
    // row nothing touched, with no UI left that could reach it. Taking the live
    // switch off means retiring EVERY live-surface row, exactly as
    // `retractAllPublications` does. A connector retires only itself.
    const targets: readonly PublishDestination[] =
      destination === LIVE_DESTINATION ? LIVE_SURFACE_DESTINATIONS : [destination];

    const obj = await loadPublishable(objectId);
    if (!obj) {
      throw new NotFoundError("Content not found", { objectId });
    }
    // Mask existence before revealing edit state (404, not 403).
    const viewable = await visibilityService.canView(req, {
      id: objectId,
      ownerUserId: obj.ownerUserId,
      collectionId: obj.collectionId,
      visibilityLevel: obj.visibilityLevel,
    });
    if (!viewable) {
      throw new NotFoundError("Content not found", { objectId });
    }
    assertCanEdit(req, obj.ownerUserId);

    // Idempotent no-op check BEFORE the §26.4 gate (issue #1118 review, P2): if
    // nothing is LIVE at this destination there is nothing to take offline and no
    // public exposure to gate — return the documented `{ unpublished: false }`
    // rather than throwing ApprovalRequiredError and queuing an approval whose
    // replay would only re-run the same no-op. This read leaks nothing (the caller
    // already passed assertCanEdit) and mirrors item 6's "don't queue doomed
    // requests" discipline. Read outside the tx (no lock); the transaction below
    // re-checks the live row under FOR UPDATE, so a concurrent publish landing
    // between this read and the tx is still handled correctly there.
    const liveNow = await executeQuery(
      (db) =>
        db
          .select({ id: contentPublications.id })
          .from(contentPublications)
          .where(
            and(
              eq(contentPublications.objectId, objectId),
              inArray(contentPublications.destination, [...targets]),
              eq(contentPublications.status, "live")
            )
          )
          .limit(1),
      "publish.unpublish.liveCheck"
    );
    if (!liveNow[0]) {
      return { unpublished: false, destination };
    }

    // §26.4 gate (only reached when a live publication actually exists — see the
    // no-op check above, so an already-offline destination is never gated/queued).
    assertMayUnpublishPublicOrRaise(req, obj, objectId, destination, opts);

    // Mark the publication(s) unpublished and revert the object to draft atomically.
    // Lock the row FOR UPDATE so a concurrent publish/unpublish serializes here.
    // Resolves to undefined when nothing was live (idempotent no-op), else the
    // rows this call retired — each with its own destination and external ref, so
    // the post-commit teardown can run per row — plus whether any LIVE-SURFACE row
    // survives (which drives both the draft revert and the retrieval-index prune).
    const outcome = await executeTransaction(
      async (tx: DbTransaction) => {
        const locked = await tx
          .select({ id: contentObjects.id })
          .from(contentObjects)
          .where(eq(contentObjects.id, objectId))
          .for("update")
          .limit(1);
        if (!locked[0]) {
          throw new NotFoundError("Content not found", { objectId });
        }

        // Find the live publication(s) this call retires. No live row → nothing
        // to unpublish; the status revert is skipped and the caller is told
        // `unpublished: false`.
        const pubs = await tx
          .select({
            id: contentPublications.id,
            destination: contentPublications.destination,
            externalRef: contentPublications.externalRef,
          })
          .from(contentPublications)
          .where(
            and(
              eq(contentPublications.objectId, objectId),
              inArray(contentPublications.destination, [...targets]),
              eq(contentPublications.status, "live")
            )
          )
          // Exactly bounded: `targets` is either the two live-surface aliases or
          // a single connector, and the table is unique on
          // (object_id, destination), so this can never truncate a live row.
          .limit(targets.length);
        if (pubs.length === 0) return undefined;

        await tx
          .update(contentPublications)
          .set({ status: "unpublished", updatedAt: new Date() })
          .where(
            inArray(
              contentPublications.id,
              pubs.map((pub) => pub.id)
            )
          );

        // Revert the object to draft ONLY when no LIVE-SURFACE row is left. The
        // rows just flipped to `unpublished` above are excluded by the
        // `status = 'live'` filter, and — pre-migration-180 — an object can be
        // live at both aliases, so this is what stops a partial retire from
        // drafting an object another row still serves.
        //
        // Scoped to `LIVE_SURFACE_DESTINATIONS`, the SAME definition of Live the
        // readers use (#1726). An unscoped check counted an `okf` row — a
        // portable export bundle in S3, with no reader page — as "still live",
        // which left an unpublished object at `status = 'published'` with its
        // retrieval index intact. The Share dialog said Draft (it asks `isLive`,
        // which excludes `okf`) and `/c/{slug}` and `/p/{slug}` both 404'd, while
        // assistant retrieval kept serving the content the author had just taken
        // down. Three predicates over one table have to agree, or the disagreement
        // shows up as content that is invisible everywhere except RAG.
        //
        // Visibility is intentionally NOT narrowed here — unpublishing removes the
        // live surface, not the grant set; a later republish reuses the same
        // visibility.
        const stillLive = await tx
          .select({ id: contentPublications.id })
          .from(contentPublications)
          .where(
            and(
              eq(contentPublications.objectId, objectId),
              inArray(contentPublications.destination, [
                ...LIVE_SURFACE_DESTINATIONS,
              ]),
              eq(contentPublications.status, "live")
            )
          )
          .limit(1);
        if (!stillLive[0]) {
          await tx
            .update(contentObjects)
            .set({ status: "draft", updatedAt: new Date() })
            .where(eq(contentObjects.id, objectId));
        }

        return {
          retired: pubs,
          anyLiveRemaining: Boolean(stillLive[0]),
        };
      },
      "publish.unpublish"
    );

    if (outcome === undefined) {
      // No live publication existed — idempotent no-op.
      return { unpublished: false, destination };
    }
    const { retired, anyLiveRemaining } = outcome;

    await runUnpublishSideEffects({
      objectId,
      retired,
      anyLiveRemaining,
      log,
    });

    log.info("Unpublished content", {
      objectId,
      destination,
      retiredDestinations: retired.map((pub) => pub.destination),
    });

    // Emit after the commit + adapter teardown, only when a live publication was
    // actually removed (the `unpublished: false` no-op path returned above).
    // Fire-and-forget (`void`, not `await`): best-effort, never blocks the response.
    void contentEvents.emit("content.unpublished", {
      objectId,
      slug: obj.slug,
      destination,
      actorKind: actorKindOf(req),
      agentLabel: req.kind === "user" ? null : req.agentLabel,
    });

    return { unpublished: true, destination };
  },

  /**
   * Take an object OFFLINE at every destination — the takedown cascade for a
   * status transition OUT of `published` (`draft` or `archived`) via
   * `contentService.update` (#1059).
   *
   * This is a removal, so unlike `unpublish` it is NOT §26.4-gated: pulling public
   * content DOWN is always the safe direction, and the caller has already run
   * `assertCanEdit`. It flips every live `content_publications` row for the object
   * to `unpublished` in one FOR-UPDATE-locked transaction, then runs each
   * destination adapter's teardown (e.g. the intranet nav-item hide) post-commit.
   *
   * Without this, setting a published object to `draft` or `archived` left it
   * reachable at its permanent public/intranet reader URL — both readers gate ONLY
   * on a live publication, never on `content_objects.status` — a content-exposure
   * footgun that contradicts what "draft"/"archived" imply. The caller writes the
   * new status; this method never touches status. Idempotent: no live publication
   * (already unpublished, or never published) → no-op.
   */
  async retractAllPublications(objectId: string): Promise<void> {
    const log = createLogger({ action: "publish.retractAllPublications" });

    const torn = await executeTransaction(
      async (tx: DbTransaction) => {
        const locked = await tx
          .select({ id: contentObjects.id })
          .from(contentObjects)
          .where(eq(contentObjects.id, objectId))
          .for("update")
          .limit(1);
        if (!locked[0]) {
          throw new NotFoundError("Content not found", { objectId });
        }
        const live = await tx
          .select({
            destination: contentPublications.destination,
            externalRef: contentPublications.externalRef,
          })
          .from(contentPublications)
          .where(
            and(
              eq(contentPublications.objectId, objectId),
              eq(contentPublications.status, "live")
            )
          );
        if (live.length === 0) return [];
        await tx
          .update(contentPublications)
          .set({ status: "unpublished", updatedAt: new Date() })
          .where(
            and(
              eq(contentPublications.objectId, objectId),
              eq(contentPublications.status, "live")
            )
          );
        return live;
      },
      "publish.retractAllPublications"
    );

    // Adapter teardown AFTER the commit (secondary IO). Best-effort PER
    // destination: the publication is already flipped `unpublished`, so the live
    // reader surface is gone regardless of a nav-hide failure — log and continue
    // so one failing destination cannot leave the others' teardown unrun.
    for (const pub of torn) {
      const adapter = adapters[pub.destination as PublishDestination];
      if (!adapter?.unpublish) continue;
      try {
        await adapter.unpublish({ objectId, externalRef: pub.externalRef });
      } catch (adapterError) {
        log.warn("Archive teardown failed for a destination", {
          objectId,
          destination: pub.destination,
          error:
            adapterError instanceof Error
              ? adapterError.message
              : String(adapterError),
        });
      }
    }
    if (torn.length > 0) {
      log.info("Retracted all live publications for archive", {
        objectId,
        destinations: torn.map((p) => p.destination),
      });
    }
  },

  /**
   * The current publication for an object at a destination, or null when it has
   * never been published there.
   */
  async currentPublication(
    objectId: string,
    destination: PublishDestination
  ): Promise<{ id: string; publishedVersionId: string; status: string } | null> {
    const rows = await executeQuery(
      (db) =>
        db
          .select({
            id: contentPublications.id,
            publishedVersionId: contentPublications.publishedVersionId,
            status: contentPublications.status,
          })
          .from(contentPublications)
          .where(
            and(
              eq(contentPublications.objectId, objectId),
              eq(contentPublications.destination, destination)
            )
          )
          .limit(1),
      "publish.currentPublication"
    );
    return rows[0] ?? null;
  },

  /**
   * The destinations at which an object is currently LIVE (status = 'live'), in no
   * particular order. Empty when the object is published nowhere.
   *
   * Read-only, no lock — a fast pre-check for the hard-delete guard ("unpublish
   * everywhere first") and the UI's disabled-Delete state. The AUTHORITATIVE
   * delete guard re-checks the same condition on the FOR-UPDATE-locked object row
   * inside the delete transaction, so this racy read is only an early rejection /
   * a UI hint, never the security boundary.
   */
  async liveDestinations(objectId: string): Promise<PublishDestination[]> {
    const rows = await executeQuery(
      (db) =>
        db
          .select({ destination: contentPublications.destination })
          .from(contentPublications)
          .where(
            and(
              eq(contentPublications.objectId, objectId),
              eq(contentPublications.status, "live")
            )
          ),
      "publish.liveDestinations"
    );
    return rows.map((r) => r.destination as PublishDestination);
  },

  /**
   * Resolve a `live` publication by the object's slug at a destination — the
   * lookup the in-app reader (`/c/[slug]`) uses to find which version to serve.
   * Returns null when no object has that slug or it is not live at the
   * destination. Visibility is NOT enforced here: the reader applies `canView`
   * against the resolved object.
   */
  async getPublishedBySlug(
    slug: string,
    destination: PublishDestination
  ): Promise<{ objectId: string; publishedVersionId: string } | null> {
    const rows = await executeQuery(
      (db) =>
        db
          .select({
            objectId: contentObjects.id,
            publishedVersionId: contentPublications.publishedVersionId,
          })
          .from(contentObjects)
          .innerJoin(
            contentPublications,
            eq(contentPublications.objectId, contentObjects.id)
          )
          .where(
            and(
              eq(contentObjects.slug, slug),
              eq(contentPublications.destination, destination),
              eq(contentPublications.status, "live")
            )
          )
          .limit(1),
      "publish.getPublishedBySlug"
    );
    return rows[0] ?? null;
  },
};
