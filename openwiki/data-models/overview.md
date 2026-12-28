---
type: Data Model Overview
title: "Data Models: Drizzle Schema, Key Tables, Migrations"
description: Drizzle ORM schema organization on Aurora PostgreSQL, the key tables behind conversations, content, repositories, agent schedules and OAuth, and the migration rules (immutable 001-005 files, new migrations 010+ registered in infra/database/migrations.json).
tags: [database, schema, drizzle, postgresql, migrations]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-164e2da859b5277df81c7d94
    resource: repo://.github/workflows/ci.yml
  - id: openwiki-source-8037e2358a2c4f9b2c722a11
    resource: repo://AGENTS.md
  - id: openwiki-source-0ec504d4b2bc48a669486a67
    resource: repo://drizzle.config.ts
  - id: openwiki-source-6e0cd6d7636d3fcbc905fe06
    resource: repo://infra/database/migrations.json
  - id: openwiki-source-ef8e28861e5fd42c923f3530
    resource: repo://infra/database/schema/005-initial-data.sql
  - id: openwiki-source-1be586637cbf010ba1889755
    resource: repo://infra/database/schema/017-add-user-roles-updated-at.sql
  - id: openwiki-source-0c146138c08c765edd2c9e74
    resource: repo://infra/database/schema/053-oauth-provider-tables.sql
  - id: openwiki-source-297c9f7737f78cd8e8bff02f
    resource: repo://infra/database/schema/085-atrium-content.sql
  - id: openwiki-source-3a8a445ac27a976134d92cd7
    resource: repo://infra/database/schema/157-rooms.sql
  - id: openwiki-source-07c1b67849a1c7bb98838e77
    resource: repo://infra/database/schema/168-repository-item-cancelled-status.sql
  - id: openwiki-source-bbcef72c874dee82aa158a3a
    resource: repo://infra/database/schema/183-nexus-workspace-chat-iteration.sql
  - id: openwiki-source-34bd571d17b5827ab31cc3c1
    resource: repo://lib/content/content-service.ts
  - id: openwiki-source-7b0442ccd9c611c800a20e5b
    resource: repo://lib/db/drizzle-client.ts
  - id: openwiki-source-64e923e496a2f86460516b40
    resource: repo://lib/db/query-error.ts
  - id: openwiki-source-2ff1d02a3512ebb3f24b40f6
    resource: repo://lib/db/schema/index.ts
  - id: openwiki-source-8a1c237140d40b00c9a68fd4
    resource: repo://lib/db/schema/tables/agent-scheduled-runs.ts
  - id: openwiki-source-45c136cc118e5be3b74087f5
    resource: repo://lib/db/schema/tables/nexus-conversations.ts
  - id: openwiki-source-250698baaefdca92a82a756a
    resource: repo://lib/db/schema/tables/oauth-clients.ts
  - id: openwiki-source-0dd85066458424258bf4f810
    resource: repo://lib/db/schema/tables/repository-items.ts
  - id: openwiki-source-261aae8d7c019cc50d8ef107
    resource: repo://tests/unit/db-migration-manifest.test.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Data Models

AI Studio stores its state in Aurora Serverless v2 (PostgreSQL) and reads and writes it through Drizzle ORM with the postgres.js driver. The Drizzle schema in `/lib/db/schema/` is the typed view of the database; the SQL files in `/infra/database/schema/` are what actually builds and changes it in each environment. The two must be kept in step, which is why most of the rules on this page concern migrations.

## ORM & Connection

### Drizzle ORM Configuration

- **Driver**: postgres.js (direct PostgreSQL connection), wired in `/lib/db/drizzle-client.ts`.
- **Schema entry**: `/lib/db/schema/index.ts` is the barrel export; `/drizzle.config.ts` points drizzle-kit at it with `dialect: "postgresql"` and `strict: true`.
- **Location**: `/lib/db/`.

The client is created lazily. `getDb()` builds the postgres.js client on first use, and the exported `db` is a Proxy that delegates to it, so Next.js static builds never open a connection.

Pool settings come from environment variables with these defaults:

| Setting | Default | Source |
|---------|---------|--------|
| `DB_MAX_CONNECTIONS` | 20 per container | `getPgClient()` |
| `DB_IDLE_TIMEOUT` | 20 s | `createPgClient()` |
| `DB_CONNECT_TIMEOUT` | 10 s | `createPgClient()` |
| `max_lifetime` | 3600 s, to pick up Aurora credential rotation | `createPgClient()` |
| `DB_STATEMENT_TIMEOUT_MS` | 60 s outside production, none in production | `createPgClient()` |
| `DB_SSL` | `require` unless set to `false` | `createPgClient()` |

Advisory-lock sessions use a second client, `getUnretriedSessionPgClient()`, capped at 4 connections (configurable up to 8 with `DB_ADVISORY_SESSION_MAX_CONNECTIONS`).

### Key Files

| File | Purpose |
|------|---------|
| `/lib/db/drizzle-client.ts` | Database client, `executeQuery`, `executeTransaction`, pool guard integration |
| `/lib/db/schema/index.ts` | Barrel export of all table schemas |
| `/lib/db/schema/tables/*.ts` | Individual table definitions |
| `/lib/db/schema/relations.ts` | Drizzle relation definitions for typed joins |
| `/lib/db/types/jsonb/` | JSONB type definitions |
| `/lib/db/drizzle/*.ts` | Domain-specific query functions |
| `/lib/db/query-error.ts` | Driver error inspection helpers |

### Query Patterns

Use Drizzle query builders for every query, and route all work through the two helpers in `drizzle-client.ts`:

```typescript
import { eq, and, desc } from "drizzle-orm";
import { executeQuery, executeTransaction } from "@/lib/db/drizzle-client";
import { users, userRoles, roles } from "@/lib/db/schema";

// SELECT with type safety
const user = await executeQuery(
  (db) => db.select().from(users).where(eq(users.id, userId)).limit(1),
  "getUserById"
);

// Transaction with automatic rollback
await executeTransaction(
  async (tx) => {
    await tx.delete(userRoles).where(eq(userRoles.userId, userId));
    await tx.insert(userRoles).values(roleIds.map(id => ({ userId, roleId: id })));
  },
  "updateUserRoles"
);
```

**Critical rules**

- Use `executeTransaction(async (tx) => ...)` for multi-statement work. Never nest `db.transaction()` inside `executeQuery()`; the rule is stated in the `executeTransaction` doc comment in `/lib/db/drizzle-client.ts`.
- `executeTransaction` retries the whole callback on transient failures, so the callback must contain only database work through `tx`. Emails, external API calls, S3 writes, and queue publishes belong after the transaction commits.
- Transactions accept `isolationLevel`, `accessMode`, and `deferrable` options, and parallel queries inside a transaction are safe with postgres.js.

### Clearable Fields in `.set()`

Drizzle drops `undefined` values from `.set()`, so an optional field that a caller meant to clear is silently not written. For every clearable column, assign with `?? null` at the write site, for example `values.coverGradient = patch.coverGradient ?? null` in `/lib/content/content-service.ts`. The same convention is required by `/AGENTS.md`.

### Error Diagnostics

**Source**: `/lib/db/query-error.ts`

Drizzle wraps driver failures with `Failed query: <SQL>` messages, hiding the SQLSTATE code and constraint name in `.cause`. Use `describeQueryErrorCause()` to surface the real error for logging:

```typescript
import { describeQueryErrorCause } from "@/lib/db/query-error";

try {
  await executeQuery(/* ... */);
} catch (error) {
  log.error("Database operation failed", {
    error: error instanceof Error ? error.message : String(error),
    ...describeQueryErrorCause(error), // causeCode, causeConstraint, causeTable
  });
}
```

The function extracts `causeCode`, `causeConstraint`, and `causeTable` without logging raw row values from Postgres DETAIL lines.

### Wedged-Pool Recovery

`rebuildWedgedPool()` in `/lib/db/drizzle-client.ts` discards a pool whose queries are stuck before reaching a connection. The pool guard triggers it after consecutive deadline failures; application code should not call it directly. Rebuilds are rate-limited to one per 60 seconds, and the old client is closed with a 5-second timeout that also rejects queued zombie queries.

---

## Schema Organization

The schema is grouped by domain in `/lib/db/schema/index.ts`: enums, users and roles, AI models, assistant architects, Nexus conversations and projects, Nexus MCP, documents, knowledge repositories, prompt library, ideas, jobs, and the rest. Relationship declarations are in `/lib/db/schema/relations.ts`. The lists below are the tables that most application code touches, grouped by domain.

### Core Domain Tables

**Users & Authentication**
| Table | Purpose |
|-------|---------|
| `users` | User accounts keyed by `cognito_sub`; a unique index `uq_users_email_lower` enforces one row per lower-cased email (migration 112) |
| `roles` | Available roles seeded by migration 005: `administrator`, `staff`, `student` |
| `user_roles` | User-role associations (managed via group sync) |
| `capabilities` | Role-gated UI feature registry (synced from `/lib/capabilities/manifest.ts`) |
| `role_capabilities` | Role-to-capability mappings |

**Groups** (Google Directory Sync)
| Table | Purpose |
|-------|---------|
| `groups` | Google Directory groups |
| `group_members` | Group membership |
| `group_role_mappings` | Group-to-role automatic assignments |
| `group_selection_rules` | Admin-configured sync rules |

**Nexus Conversations**
| Table | Purpose |
|-------|---------|
| `nexus_conversations` | Main chat conversation storage, with `workspace_object_id` for panel restore (see below) |
| `nexus_folders` | Conversation organization |
| `nexus_projects` | Project-based grouping; each project owns one auto-provisioned private repository through `project_repository_id` |
| `nexus_messages` | Individual chat messages |

**Content & Atrium**
| Table | Purpose |
|-------|---------|
| `content_objects` | Atrium content objects (documents and artifacts) |
| `content_versions` | Version snapshots with `author_label` for surface provenance (see below) |
| `content_publications` | Live/Draft state, destination, shared visibility |
| `content_visibility_grants` | Per-object visibility grants (specific users, groups, roles) |
| `content_collections` | Sections (folders for content) |
| `content_collection_grants` | Section-level visibility grants |
| `content_user_favorites` | User-starred content |

### Key Column Notes

**`nexus_conversations.workspace_object_id`** (migration 183, #1791):
- Nullable UUID referencing `content_objects.id` with `ON DELETE SET NULL`. The SQL foreign key is added in migration 183; the Drizzle column is declared without `.references()` to avoid an import cycle between the Nexus and Atrium schemas.
- Records which Atrium artifact or document a conversation worked on.
- Enables panel restoration when reopening from the sidebar, and lets "Ask the agent" continue the bound conversation instead of starting fresh.
- Partial index `idx_nexus_conversations_workspace_object` on `(user_id, workspace_object_id, last_message_at DESC)` WHERE `workspace_object_id IS NOT NULL`.

**`content_versions.author_label`** (migration 183, #1791):
- `VARCHAR(64)` free-text surface label (for example `"nexus-chat"`). It is NULL for versions a person wrote directly.
- Distinguishes versions the Nexus chat model wrote under the user's own requester from human-edited content.
- Authorization stays in `author_actor` and `author_user_id`; the label is never a substitute for them.

**`content_collections.default_visibility_level`** (#2034):
- Governs who may open and browse the collection. It is not applied to content created or moved into the collection, which starts `private` (see [app-features](../app-features/overview.md#create-time-visibility-in-collections-2034)).
- Migration `192-atrium-private-by-default.sql` reset `content_objects` at `visibility_level = 'internal'` back to `private`, except objects with a successful `set_visibility` audit row (written by the REST or MCP visibility path, not the Share dialog) and objects owned by user id 1.
- Each reset is recorded as a `set_visibility` row in `content_audit_logs` with surface `migration` and `details.previousLevel`, so it is reversible. The rollback SQL is in the migration header and only restores objects still `private`.

**`content_objects.data_access`** (migration 179; `content_versions.data_access` added by migration 184): an enum (`records`, `query`, `none`) that selects the sandbox data-bridge mode for artifacts. It defaults to `records`, and the modes are mutually exclusive by design.

### Core Entity Relationships

The diagram shows the few core entities whose foreign keys are declared in the Drizzle schema or added by the SQL migrations named in the table notes.

```mermaid
erDiagram
    USERS ||--o{ NEXUS_CONVERSATIONS : "owns"
    USERS ||--o{ CONTENT_OBJECTS : "owns"
    USERS ||--o{ NEXUS_PROJECTS : "owns"
    USERS ||--o{ OAUTH_CLIENTS : "created"
    CONTENT_OBJECTS ||--o{ NEXUS_CONVERSATIONS : "bound workspace"
    NEXUS_PROJECTS ||--|| KNOWLEDGE_REPOSITORIES : "project repository"
    KNOWLEDGE_REPOSITORIES ||--o{ REPOSITORY_ITEMS : "contains"
```

Caption: core ownership and binding relationships. The `CONTENT_OBJECTS` to `NEXUS_CONVERSATIONS` link is the optional `workspace_object_id` column, whose SQL foreign key is defined in migration 183.

---

### AI & Models

**Model Management**
| Table | Purpose |
|-------|---------|
| `ai_models` | Registered AI models with provider metadata. `provider_metadata.defaultReasoningEffort` sets the default effort for Bedrock GPT rows (see [Reasoning Effort Resolution](../architecture/streaming.md#reasoning-effort-resolution)) |
| `ai_streaming_jobs` | Active streaming job tracking |
| `model_comparisons` | Side-by-side comparison results |
| `model_replacement_audit` | Model substitution audit trail |

**Nexus Conversations**
| Table | Purpose |
|-------|---------|
| `nexus_conversations` | Conversation containers |
| `nexus_messages` | Individual messages with routing metadata |
| `nexus_folders` | User organization folders |
| `nexus_shares` | Cross-user conversation sharing |
| `nexus_templates` | Reusable conversation templates |
| `nexus_user_preferences` | Per-user Nexus settings |
| `nexus_provider_metrics` | Provider performance tracking |

**Nexus MCP**
| Table | Purpose |
|-------|---------|
| `nexus_mcp_servers` | Registered MCP servers |
| `nexus_mcp_connections` | Active connections |
| `nexus_mcp_capabilities` | Server capabilities |
| `nexus_mcp_audit_logs` | MCP operation audit |
| `nexus_mcp_user_tokens` | Per-user MCP authentication |

---

### Content & Documents

**Atrium Content**
| Table | Purpose |
|-------|---------|
| `content_collections` | Content namespaces (sections) |
| `content_objects` | Documents and artifacts, including the `data_access` enum for artifact data bridge mode (migration 179) |
| `content_versions` | Version history, including the `data_access` stamp for version-scoped artifact data bridge mode (migration 184) |
| `content_visibility_grants` | Access permissions |
| `content_publications` | Published content |
| `content_user_favorites` | Per-user favorites (stars) for library home personalization |
| `content_data_records` | Artifact data persistence for sandboxed interactive content (AtriumData.submit/list); append-only, with no `updated_at` |
| `atrium_doc_state` | Live collaborative state (Yjs CRDT) |
| `atrium_doc_comments` | Comments and track changes |
| `content_audit_logs` | Content modification audit, the source for the usage dashboard |
| `content_publish_requests` | Public publish approval queue |

**Knowledge Repositories**
| Table | Purpose |
|-------|---------|
| `knowledge_repositories` | Repository definitions with `repository_kind`, `lifecycle_status`, retention, and the active index generation |
| `repository_items` | Items with `lifecycle_status` (`active`, `unavailable`, `expired`, `deleting`, `deleted`) and `processing_status` (`pending`, `processing`, `completed`, `failed`, `cancelled`; the `cancelled` value was added by migration 168) |
| `repository_item_chunks` | Vector-searchable chunks, with a partial index for embedding-less rows (migration 182) |
| `repository_access` | Repository permissions |
| `documents` | Legacy document storage |
| `document_chunks` | Legacy chunk storage |

Repository readiness is derived from item counts, connector state, and generation status by `/lib/repositories/readiness-service.ts`. Readiness states include `empty`, `processing`, `searchable`, `degraded`, `disconnected`, `unavailable`, and `failed`. The Nexus conversation gate uses `blocksRepositorySearch()` in that file: empty repositories pass (there is no index to be stale), and the other states fail closed. See **[app-features/overview.md#repository-readiness-gate](../app-features/overview.md#repository-readiness-gate)** for gate behavior and contract.

**Performance Optimization** (migration 182): a partial index on `repository_item_chunks(embedding IS NULL)` (`idx_repository_chunks_missing_embedding`) makes the `chunks_missing_embeddings` and `items_searchable_without_embeddings` metrics in `/lib/repositories/content-platform/operational-metrics.ts` avoid full table scans. Source: `/infra/database/schema/182-index-chunks-missing-embedding.sql`.

---

### Assistant Architect

| Table | Purpose |
|-------|---------|
| `assistant_architects` | Custom assistant definitions |
| `chain_prompts` | Prompt chain configurations |
| `tool_input_fields` | Tool input definitions |
| `tool_executions` | Tool run history |
| `tool_edits` | Tool configuration changes |
| `prompt_results` | Chain execution results |
| `assistant_architect_events` | Execution events |

---

### Agent Platform

**Agent Telemetry**
| Table | Purpose |
|-------|---------|
| `agent_messages` | Agent communications |
| `agent_sessions` | Session tracking; `updated_at` is maintained by the Router Lambda, not a trigger |
| `agent_feedback` | User feedback on agent actions |
| `agent_health_snapshots` | Health monitoring |
| `agent_failures` | Failure tracking |
| `agent_patterns` | Pattern recognition |

**Agent Skills**
| Table | Purpose |
|-------|---------|
| `agent_skills` | Published skill definitions |
| `agent_skill_audit` | Skill management audit |
| `agent_identities` | Agent identity tracking |

**Agent Workspace**
| Table | Purpose |
|-------|---------|
| `agent_workspace_tokens` | Token manifest |
| `agent_workspace_consent_nonces` | One-time consent URLs, including `credential_entry` links whose `token_kind` was added by migration 187 (see [Credential Entry](../agent-platform/credential-entry.md)) |

**Agent Schedules**
| Table | Purpose |
|-------|---------|
| `agent_scheduled_runs` | One row per scheduled fire, keyed by `fire_key` (unique where not null), with `status` (`success`, `error`, `skipped`, `promoted`, `deferred`) and `owner_notified_at`, the stamp that records the one run of a failure streak that carried the owner's DM (migration 188). A partial index `idx_agent_scheduled_runs_streak` covers the streak-deciding statuses (`success`, `error`, `deferred`). See [Schedule Failure Streaks and Owner Notices](../agent-platform/schedule-failure-notices.md). Schedule definitions themselves are not in this table; see [Agent Schedules](../agent-platform/agent-schedules.md). |

**Credential Management**
| Table | Purpose |
|-------|---------|
| `agent_credentials_audit` | Credential access audit |
| `agent_credential_reads` | Every credential read |
| `agent_credential_requests` | Permission requests |

Several agent tables have an `updated_at` column with no database trigger. Their migration headers and Drizzle comments state that application code sets `updatedAt` on every update (for example `/lib/db/schema/tables/agent-skills.ts`, migration 070). New tables should follow the trigger rule in the Migrations section instead.

---

### API & OAuth

**API Keys**
| Table | Purpose |
|-------|---------|
| `api_keys` | API key definitions with scopes |
| `api_key_usage` | Usage tracking |

**OAuth2/OIDC Provider**
| Table | Purpose |
|-------|---------|
| `oauth_clients` | Registered OAuth applications. Each row carries `access_token_ttl` (default 900 seconds) and `refresh_token_ttl` (default 86400 seconds), plus `allowed_scopes`. The first-party OpenClaw client's `allowed_scopes` was widened with `repositories:write` and `repositories:create` by migration 189 (#1907), see [API Platform](../api-integration/overview.md#openclaw-client-scopes-migration-189). The two Atrium Capture first-party clients gained `assistants:execute` in `allowed_scopes` by migration 191, see [API Platform](../api-integration/overview.md#atrium-capture-execute-scope-migration-191) |
| `oauth_authorization_codes` | Authorization code flow |
| `oauth_access_tokens` | Issued access tokens, tracked by `jti` for revocation and introspection |
| `oauth_refresh_tokens` | Refresh tokens with rotation (`rotated_at`, `rotated_to_id`) and revocation |
| `jwks_keys` | JWT signing key metadata |
| `oauth_consent_decisions` | User consent records |

---

### Scheduling & Jobs

| Table | Purpose |
|-------|---------|
| `jobs` | Job definitions |
| `scheduled_executions` | Legacy scheduled run configurations (decommissioned by migration 133) |
| `execution_results` | Job output storage |
| `user_notifications` | Notification queue |

---

### Supporting Tables

**Navigation**
| Table | Purpose |
|-------|---------|
| `navigation_items` | Nav bar entries |
| `navigation_item_roles` | Role-based visibility |

**Prompt Library**
| Table | Purpose |
|-------|---------|
| `prompt_library` | Shared prompts |
| `prompt_tags` | Tag definitions |
| `prompt_library_tags` | Prompt-tag associations |
| `prompt_usage_events` | Usage tracking |

**Ideas**
| Table | Purpose |
|-------|---------|
| `ideas` | User-submitted ideas |
| `idea_votes` | Voting records |
| `idea_notes` | Staff notes on ideas |

**Settings**
| Table | Purpose |
|-------|---------|
| `settings` | Database-first configuration |

**Migration Tracking**
| Table | Purpose |
|-------|---------|
| `migration_log` | Migration history |
| `migration_mappings` | ID mappings for migrations |

**Context Graph**
| Table | Purpose |
|-------|---------|
| `graph_nodes` | State graph nodes |
| `graph_edges` | State transitions |

---

## JSONB Type Safety

JSONB columns are typed via `.$type<T>()` in schema definitions:

```typescript
// Schema definition
settings: jsonb("settings").$type<UserSettings>(),

// Type definition
export interface UserSettings {
  theme: "light" | "dark" | "system";
  notifications: boolean;
  // ...
}

// Query - TypeScript knows the shape
user.settings.theme;  // Type-safe access
```

Type definitions live in `/lib/db/types/jsonb/`. The Drizzle type is a compile-time hint only; the database column is not constrained by it.

---

## Migrations

The Drizzle schema is the source for drizzle-kit, but production and local databases are changed only by the SQL files in `/infra/database/schema/`, applied in the order listed in `/infra/database/migrations.json`.

### Manifest

`/infra/database/migrations.json` has two arrays:

- `initialSetupFiles`: `001-enums.sql` through `005-initial-data.sql`. These are the immutable baseline.
- `migrationFiles`: every later migration, in order, from `010-knowledge-repositories.sql` through `198-agent-consent-request-detail.sql`.

The manifest is the only source of truth for execution. `scripts/db/run-migrations.ts` and the deploy Lambda iterate only these two arrays, with no directory scan, so a SQL file that is not listed never runs.

### Migration Workflow

1. Modify schema in `/lib/db/schema/tables/`.
2. Generate migration: `bun run drizzle:generate` (drizzle-kit writes to `/drizzle/migrations/`, which holds only a `.gitkeep` in the repository).
3. Prepare for Lambda: `bun run migration:prepare` (formats the output into `/infra/database/schema/`).
4. Add the new filename to the end of `migrationFiles` in `/infra/database/migrations.json`.
5. Deploy via CDK. The deploy Lambda and `scripts/db/run-migrations.ts` run the listed files.

Use `bun run migration:create` for hand-written SQL and `bun run migration:list` to inspect the manifest. The detailed procedure is in [docs/database/drizzle-migration-guide.md](../../docs/database/drizzle-migration-guide.md).

### Migration Rules

- **Files 001-005 are IMMUTABLE.** Never modify `001-enums.sql` through `005-initial-data.sql` (`/AGENTS.md`). The manifest lists them under `initialSetupFiles`, and no later migration edits them.
- **Only add migrations numbered 010 or higher.** Numbering continues from the highest existing file (currently 198, so the next new file is 199). Two legacy entries, `11_textract_jobs.sql` and `12_textract_usage.sql`, predate this rule and are kept as they are.
- **Always register new files in `migrationFiles`.** `/AGENTS.md` requires it, and `tests/unit/db-migration-manifest.test.ts` fails when a schema file on disk is not listed, when a listed file is missing, or when a file is listed twice.
- **Rollback scripts are not forward migrations.** Files named `*-rollback.sql` (for example `028-nexus-schema-rollback.sql`) are operator-run recovery scripts. The manifest test excludes them on purpose.
- **Every `updated_at` table needs the trigger.** A table with an `updated_at` column needs a `CREATE TRIGGER ... BEFORE UPDATE ... EXECUTE FUNCTION update_updated_at_column()` in its migration, as in migrations 085, 096, 116, and 157. The function itself is defined in migration 017. The trigger is a single statement with no `DO $$` block, which keeps it compatible with the statement splitter.
- **CI replays the manifest in two passes.** The `unified-content-integration` job in `.github/workflows/ci.yml`, which runs on pull requests to `main` and `dev` against a pgvector PostgreSQL service, replays every manifest entry numbered below 116 with `ON_ERROR_STOP=0` (the historical bootstrap, replayed the same way as `init-local.sh`). Migrations from 116 onward run with `ON_ERROR_STOP=1`, so a failing strict migration fails the PR, and the job then seeds the database with `scripts/db/seed-local.sql`.

### Documentation

- `/docs/database/drizzle-migration-guide.md`: complete migration guide
- `/docs/database/drizzle-patterns.md`: common patterns
- `/docs/database/drizzle-migration-workflow.md`: hybrid drizzle-kit and Lambda workflow

---

## Aurora Serverless v2 Configuration

Aurora capacity is configured per environment in the CDK stacks; `/infra/README.md` documents the capacity settings. Dev environments can auto-pause. Production runs with a higher minimum capacity so that it stays available.

**Connection Management**:
- `DATABASE_URL` for local development; `drizzle.config.ts` and `drizzle-client.ts` also accept `DB_HOST`, `DB_USER`, and `DB_PASSWORD` (ECS task credentials come from Secrets Manager).
- The pool manages connections per container up to `DB_MAX_CONNECTIONS` (default 20), as described in the connection table above.

---

## Related Concepts

- **[architecture/overview.md](../architecture/overview.md)**: ORM usage patterns
- **[operations/overview.md](../operations/overview.md)**: database operations and deployment
- **[testing/overview.md](../testing/overview.md)**: migration and schema test coverage
