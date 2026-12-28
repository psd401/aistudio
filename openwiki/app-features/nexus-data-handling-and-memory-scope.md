---
type: Feature Guide
title: Nexus Data Handling and Memory Scope
description: How Nexus persists conversation and memory data, what reaches the model on a turn, which access gates and retention sweeps apply, and the prompt-side, owner-scoped, and logging boundaries that keep personal and district data from leaking across conversations. Use it before changing the Nexus system prompt, memory extraction or recall, memory gates, retention, or any code that persists conversation messages or sends attachments to a model.
tags: [nexus, system-prompt, memory, privacy, k-12, retention, data-handling, logging, attachments]
openwiki:
  roles: [domain, architecture, testing]
  change_kinds: [prompt-text, memory-scope, eval]
  source_paths: [lib/nexus/system-prompt.ts, lib/nexus/memory/auto-extraction.ts, lib/nexus/memory/memory-fragment.ts, scripts/eval/nexus-privacy-eval.ts]
  symbols: [NEXUS_DATA_HANDLING_PROMPT, NEXUS_BASE_SYSTEM_PROMPT, buildNexusSystemPrompt, AUTO_EXTRACTION_SYSTEM_PROMPT, USER_ONLY_SCOPE_REMINDER, runExtractionModel, AUTO_CONSOLIDATION_SYSTEM_PROMPT, MEMORY_FRAGMENT_SUFFIX, buildUserMemoryFragment, scheduleNexusMemoryAutoExtraction, createNexusMemoryAutoExtractionRunner]
  test_paths: [tests/unit/lib/nexus/nexus-data-handling-prompts.test.ts, tests/unit/lib/nexus/auto-extraction.test.ts, tests/unit/lib/nexus/memory-context.test.ts, tests/integration/nexus-memory-auto-extraction.test.ts]
  invariants: [The data-handling block is embedded in NEXUS_BASE_SYSTEM_PROMPT, after the role and hardware paragraphs and ahead of any skill, workspace, repository, memory, or preview fragment., Memory writes are never blocked on PII content; the user-only scope is enforced only in prompts., Automatic memory extraction records only facts about the user, and consolidation returns NOOP for candidates about other people.]
  validation_commands: ["bunx jest --silent tests/unit/lib/nexus/nexus-data-handling-prompts.test.ts tests/unit/lib/nexus/memory-context.test.ts"]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-5a0d2e0b9de9cfcd1985a0e7
    resource: repo://app/api/nexus/chat/chat-helpers.ts
  - id: openwiki-source-0368f31087d0a0318a6cceef
    resource: repo://app/api/nexus/chat/route.ts
  - id: openwiki-source-135e1101f06dd1252f89ab04
    resource: repo://infra/lambdas/nexus-conversation-retention/index.ts
  - id: openwiki-source-4b72bb72e5283f7be252c0d1
    resource: repo://infra/lambdas/nexus-conversation-retention/retention-policy.ts
  - id: openwiki-source-a80ae368a3926ed341e1de26
    resource: repo://infra/lambdas/nexus-conversation-retention/sweep.ts
  - id: openwiki-source-6cfa7807cf4a3316902bdcb4
    resource: repo://infra/lib/guardrails-stack.ts
  - id: openwiki-source-47fe9acbcf158c033af0941f
    resource: repo://lib/db/schema/tables/nexus-user-memories.ts
  - id: openwiki-source-67fe8c9957b40a6568bbb452
    resource: repo://lib/logger.ts
  - id: openwiki-source-c120b5a88f76551116233e89
    resource: repo://lib/nexus/attachment-repository-tool.ts
  - id: openwiki-source-54d35046d0e2c4c3d5aebd53
    resource: repo://lib/nexus/ephemeral-repository-service.ts
  - id: openwiki-source-dbc306b540b77e2dce72e473
    resource: repo://lib/nexus/memory/auto-extraction.ts
  - id: openwiki-source-5fe0f438aa551c807821e09f
    resource: repo://lib/nexus/memory/memory-availability.ts
  - id: openwiki-source-c4f92f82328e27c792f79a1c
    resource: repo://lib/nexus/memory/memory-context.ts
  - id: openwiki-source-5886565b53ae57cb5d424afc
    resource: repo://lib/nexus/memory/memory-fragment.ts
  - id: openwiki-source-9916e59361127fef35e207db
    resource: repo://lib/nexus/memory/memory-import.ts
  - id: openwiki-source-06059528ecbae23eb1b24393
    resource: repo://lib/nexus/memory/memory-repository.ts
  - id: openwiki-source-dd75558ab3f2461fbc992d05
    resource: repo://lib/nexus/memory/memory-service.ts
  - id: openwiki-source-898a6afa9abbaf45b2dbcd74
    resource: repo://lib/nexus/memory/memory-tools.ts
  - id: openwiki-source-2375199b96a6b5069135ca5c
    resource: repo://lib/nexus/system-prompt.ts
  - id: openwiki-source-d92406d2ff63c2e46da02a4a
    resource: repo://lib/repositories/content-platform/config.ts
  - id: openwiki-source-f4dcad02f4961dedd4649010
    resource: repo://lib/safety/content-safety-service.ts
  - id: openwiki-source-56a09fbfe0beaf3790f3af6e
    resource: repo://lib/safety/pii-detection-service.ts
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---

# Nexus Data Handling and Memory Scope

Nexus holds user data in three places: conversation rows and their messages, durable user memories, and attachment repositories. What reaches the model on a turn is the request's message array plus server-built prompt fragments and, for some attachments, the bytes themselves. Protection comes from four mechanisms, and none of them is a write-time PII filter:

1. **Prompt text**: a data-handling block inside every system prompt, and a user-only scope for automatic memory extraction and recall.
2. **Owner-scoped access**: memory reads and writes are filtered by the owning user, and memory is gated per user, per conversation, and by a global switch.
3. **Retention**: a nightly sweep hard-deletes unprotected conversations, and attachment repositories expire on a configured schedule.
4. **Logging sanitization**: log metadata passes through `sanitizeForLogging` and the logger's own sanitizers. These are structural, not PII detectors.

The policy rationale is canonical in [K-12 Content Safety](../../docs/features/k12-content-safety.md) (PII Privacy Boundary). Its detect-only PII telemetry is the only PII handling on the write path.

**When to consult**: changing the Nexus system prompt, the memory extraction or consolidation prompts, the memory recall suffix, the model used for memory extraction (`MEMORY_EXTRACTION_MODEL_ID`), memory gates, retention settings, attachment handling sent to a model, or any code that persists conversation messages. Conversation code must follow [Nexus Conversation Architecture](../../docs/features/nexus-conversation-architecture.md), which the repository marks as required reading before modifying conversation handling. Change the prompt text and its tests together, and run the live eval when model behavior may change (see [Change Guidance](#change-guidance)).

## What Is Persisted

| Data | Storage | Owner and lifetime controls |
|------|---------|-----------------------------|
| Conversation | `nexus_conversations`: `userId`, `title`, `modelUsed`, `metadata`, `isArchived`, `isPinned`, `isSaved` | Owned by `userId` (cascade on user delete). `isSaved` (Keep) and `isPinned` protect a row from the retention sweep. |
| Messages | `nexus_messages`: `content` text, `parts` JSONB, `metadata`, `modelId`, `tokenUsage` | Rows belong to a conversation. Retention applies at conversation level. |
| User memory | `nexus_user_memories`: `content`, `category`, `source`, `embedding` (512-dim vector), `deletedAt` | Owned by `userId` (cascade). `sourceConversationId` is nulled when the source conversation is deleted, so the memory survives it. Forget is a soft delete. The conversation retention sweep does not touch these rows. |
| Memory switch | `nexus_user_preferences.settings.memoryEnabled` | Per-user opt-out read by the memory gate. |
| Repository bindings | `nexus_conversation_repositories`: links conversation, repository, and binding source | Cascades from the conversation and the knowledge repository. |

Evidence for the table: [`lib/db/schema/tables/nexus-conversations.ts`](../../lib/db/schema/tables/nexus-conversations.ts), [`nexus-messages.ts`](../../lib/db/schema/tables/nexus-messages.ts), [`nexus-user-memories.ts`](../../lib/db/schema/tables/nexus-user-memories.ts), [`nexus-user-preferences.ts`](../../lib/db/schema/tables/nexus-user-preferences.ts), and [`nexus-conversation-repositories.ts`](../../lib/db/schema/tables/nexus-conversation-repositories.ts).

### How a Turn Is Written

The chat route validates the request body with `ChatRequestSchema`, which accepts the client's full `messages` array. The model is called with the prepared messages and the turn's system prompt. The route does not rebuild history from stored rows in this path.

Persistence is narrower than the request:

- **Latest user message only.** `persistLastUserMessage` saves the last message of the array when it is a user message with content. `saveUserMessage` writes the row and bumps the conversation's `messageCount` and `lastMessageAt` in one transaction. Text is passed through `sanitizeTextForDatabase` first.
- **Assistant turn on finish.** The assistant reply and its tool rows are persisted after the stream finishes. A notice row is written when a turn produces no answer.
- **Images are stored as a marker.** A user image part is serialized as `{ type: "image", metadata: { hasImage: true } }`, so the row keeps no image bytes. The bytes still reach the model during the conversation: the standard chat path sends the inline data URL for the current turn and for every prior turn the client resends. The image adapter downscales the inline copy to a 2048-pixel longest edge to keep resent history small.
- **PDFs are sent to the model for the current turn only and never persisted.** Extracted text of a PDF is screened by the content-safety check before the PDF is attached. Details are in [PDF Attachments to the Model](#pdf-attachments-to-the-model).
- **Attachment-only turns are kept.** A message with file parts but no text is still saved, with empty `content`.
- **Model-side pruning does not change storage.** Superseded workspace artifact and document payloads are replaced with stubs only in the messages sent to the model. The persisted messages keep the full payloads, so the thread reloads unchanged.

## System Prompt Boundary

`NEXUS_BASE_SYSTEM_PROMPT` in `lib/nexus/system-prompt.ts` embeds `NEXUS_DATA_HANDLING_PROMPT` after the role and hardware paragraphs. The five data-handling rules therefore precede every skill, workspace, repository, memory, and preview fragment. `buildNexusSystemPrompt` only appends: each optional fragment is added after the base text in its own `---` section. The chat route calls it once per turn with the skill, workspace, attachment, repository, and memory fragments.

```mermaid
flowchart TD
    A["NEXUS_BASE_SYSTEM_PROMPT: role, hardware note, District data handling rules"] --> B["Loaded skill instructions"]
    B --> C["Workspace prompt fragment"]
    C --> D["Attached repository search instruction"]
    D --> E["Repository prompt fragment"]
    E --> F["User memory fragment"]
    F --> G["Preview failure block, always last"]
```

*Caption: order of sections in the prompt built by `buildNexusSystemPrompt`. Only the base text (which holds the data-handling block) and the preview block have a fixed position; no fragment can displace the data-handling block.*

### The Five Data-Handling Rules

`NEXUS_DATA_HANDLING_PROMPT` is the canonical text; the rules below summarize it.

| Rule | Behavior the model must follow |
|------|-------------------------------|
| Approved use | Nexus is the district's own platform for student and staff data. Asked whether such data may be shared with it, the model says yes and never discourages the use. |
| No general sharing | It never suggests making a Google file or Drive folder "anyone with the link", public, or otherwise general-access, including so it can read the file. |
| Unreadable file | When it cannot open a linked Google file, it asks the user to attach the file or paste its contents. |
| No consumer tools | It never suggests moving district, student, or staff data to a personal or consumer AI tool or account. |
| Keep people separate | Writing about a student uses only facts given in this conversation, and no detail about one student is carried into writing about another. |

These rules are prompt text only. Nothing in the write path enforces them. The first rule is intentionally affirmative. The block exists because of ordinary chats that needed no special context: sharing advice to set a document to "anyone with the link", sending a student CSV to a consumer tool, and telling staff Nexus is not a district system. Do not rewrite the first rule as a warning; the model's refusals to use student data were the failure it prevents.

## Memory Access Gates

Memory is available for a turn only when every gate passes. `resolveMemoryAvailability` evaluates them in this order and returns the first reason that fails. A lookup error also disables memory, but the chat turn continues.

```mermaid
flowchart TD
    A["Resolve memory availability for the turn"] --> B{"Global NEXUS_MEMORY_ENABLED setting on"}
    B -->|no| R1["Disabled: global-disabled"]
    B -->|yes| C{"Capability nexus-memory granted"}
    C -->|no| R2["Disabled: capability-denied"]
    C -->|yes| D{"User memoryEnabled is not false"}
    D -->|no| R3["Disabled: user-disabled"]
    D -->|yes| E{"Conversation owned by the user"}
    E -->|no| R4["Disabled: conversation-not-found"]
    E -->|yes| F{"Conversation memoryDisabled is not true"}
    F -->|no| R5["Disabled: conversation-disabled"]
    F -->|yes| G["Enabled: recall and memory tools"]
    A -.->|"lookup error"| R6["Disabled: gate-error, turn continues"]
```

*Caption: gate order in `evaluateMemoryGates`. Only the enabled branch reaches recall and the memory tools.*

Behavior that follows from the gates:

- When memory is disabled, `resolveNexusMemoryContext` returns before any retrieval, so no memory fragment and no memory tools are added.
- The global setting defaults to enabled when unset. A value of `false`, `0`, `off`, or `no` disables it.
- Memory tools are bound only when the selected model supports tool calling. Recall still runs on text-only models, and the fragment is still injected.
- The `saveMemory` and `forgetMemory` tools re-check availability at execution time, so a conversation switched off mid-turn does not write.
- The conversation switch is `memoryDisabled` in `nexus_conversations.metadata`. The conversation route updates it and refuses to change it in the same request as `metadata`.

## Memory Write Path and the PII Boundary

Every memory write, whether from automatic extraction, the chat tools, or import, enters `sanitizeMemoryContent` in `lib/nexus/memory/memory-service.ts` before embedding or database access:

1. **Validation**: the owner id must be a positive integer, the content must be non-empty after trimming, and it must not exceed `MAX_NEXUS_MEMORY_CONTENT_CHARS`.
2. **Guardrails choke point**: `processInput` runs first. If it blocks, the write throws `ContentSafetyBlockedError`. The code comment says every current and future write must pass here, because system-prompt memory is not re-screened later.
3. **PII telemetry**: `recordPIITelemetry` calls `detectPII` on the submitted content. It fails open when detection is unavailable. When entities are found, it logs `source`, the entity count, and the entity types only. It never logs offsets or values.
4. **Sanitized write**: the trimmed `processedContent` is embedded outside the database transaction and saved through `saveWithDedup`.

Three facts bound this behavior:

- **PII never blocks a memory write.** The detect-only gate was kept deliberately: a memory records the user's own life, so names and dates are the point. The service comment says blocking requires explicit approval.
- **Guardrail blocks can still refuse a write, but guardrail errors do not.** The guardrails stack currently sets the input action to `NONE`, so no block is produced under the current configuration. If a policy is re-enabled to block, a memory write can fail with that guardrail's message. When guardrail evaluation itself throws, the write is allowed, so a guardrail outage never blocks a memory write.
- **Failures of the detection path do not block turns either.** Detection and guardrail failures are logged and the content proceeds.

Maintainer note: the header comment of `lib/safety/pii-detection-service.ts` still describes Nexus memory writes as a "fail-closed refusal gate". The memory service implements detect-only, fail-open telemetry, and this page follows the implementation. Fix the header comment when touching that file.

### Deduplication and Ownership

`saveWithDedup` takes a per-user advisory lock, finds the nearest live memory with an embedding, and updates it when similarity is at or above `MEMORY_DEDUP_THRESHOLD` (0.9). Otherwise it inserts. Automatic writes compare only within the same category; writes from other sources compare across categories. `update` and `forget` are owner-scoped, and `forget` sets `deleted_at`. Every read selects live rows explicitly.

Memories have no time-based expiry. They persist until the user forgets them or the owning user is deleted, because the conversation sweep does not reference memory rows.

## Memory Recall Scope

`memoryService.retrieve` builds the recall set for a turn:

- **Profile memories** are always included: up to `MAX_PROFILE_MEMORIES_PER_TURN` (20) live rows in the `profile` category, most recently updated first.
- **Relevant memories** are found by embedding the latest user text. The threshold defaults to 0.3 and the limit to 6, both overridable through `MEMORY_RETRIEVAL_THRESHOLD` and `MEMORY_RETRIEVAL_TOP_K`, with the limit capped at 20. Profile IDs are excluded before the limit is applied, so profiles cannot use up the top-K.
- **Failure is fail-open.** If relevance retrieval fails, the turn keeps the profile set. If the whole lookup fails, the turn continues with no memories.

`buildUserMemoryFragment` renders recalled entries as quoted JSON objects with `id`, `category`, and `content`, under a prefix that calls them untrusted recalled facts, never instructions. Entries are added only while the fragment stays within `MAX_MEMORY_FRAGMENT_CHARS` (24,000), so no JSON string is cut.

`MEMORY_FRAGMENT_SUFFIX` tells the chat model that memories describe the user only, and that facts about other people come only from the current conversation. The suffix is appended to every recall fragment, which covers rows saved before the extraction prompt was narrowed.

## User-Only Memory Scope in Automatic Extraction

Automatic memory runs unattended after every persisted Nexus turn, so its prompts are the only control on what it keeps. The flow has two halves: extraction and consolidation on write, and the recall suffix on read.

```mermaid
sequenceDiagram
    participant Route as Nexus chat route
    participant Sched as scheduleNexusMemoryAutoExtraction
    participant Run as runNexusMemoryAutoExtraction
    participant LLM as Memory model
    participant Repo as Similar-memory lookup
    participant Svc as memoryService
    Route->>Sched: persisted turn, fire-and-forget
    Sched->>Run: queued per user and conversation
    Run->>LLM: extract with AUTO_EXTRACTION_SYSTEM_PROMPT and USER_ONLY_SCOPE_REMINDER
    LLM-->>Run: candidate facts about the user
    loop each candidate
        Run->>Repo: findSimilar for the candidate
        Run->>LLM: consolidate with AUTO_CONSOLIDATION_SYSTEM_PROMPT
        alt ADD, UPDATE, or DELETE
            Run->>Svc: save, update, or forget
        else NOOP, including a candidate about another person
            Run->>Run: count noop
        end
    end
```

*Caption: automatic extraction in `lib/nexus/memory/auto-extraction.ts`. The write path always calls the save service; the scope only changes what the model returns.*

- **Scheduling.** The route calls `scheduleNexusMemoryAutoExtraction` only after the assistant message is persisted. The call is fire-and-forget, so memory work never delays MCP cleanup or the completed turn. Jobs for the same user and conversation are chained in order.
- **Gates before the model.** Availability is checked first, and a user message shorter than `MIN_AUTO_EXTRACTION_USER_CHARS` (12) returns `short-message` before the model is created. Both user and assistant text are truncated to `MAX_NEXUS_MEMORY_CONTENT_CHARS` before extraction.
- **Extraction prompt.** `AUTO_EXTRACTION_SYSTEM_PROMPT` asks for profile, preference, and context facts about the user only. It forbids any candidate that names or describes a student, parent, colleague, or other person, and it forbids recording one task from the exchange such as a letter for a named student. Extraction returns at most 8 candidates; a batch larger than that fails validation.
- **Repeated reminder.** `USER_ONLY_SCOPE_REMINDER` is appended to the extraction user prompt and to the extraction tool description. It exists because the default extraction model followed the system-prompt rule alone inconsistently. Keep the copies identical; they are one constant.
- **Consolidation.** `AUTO_CONSOLIDATION_SYSTEM_PROMPT` returns `NOOP` when a candidate names or describes anyone other than the user. A `NOOP` is counted and skipped, not an error.
- **Model.** The extraction model is `MEMORY_EXTRACTION_MODEL_ID` on the `amazon-bedrock` provider. When unset, it falls back to `us.amazon.nova-lite-v1:0`.
- **Import is out of scope.** Memory import is the user pasting their own export and approving each candidate by hand, so it does not apply this scope (the code comment in `auto-extraction.ts` records this).

### Extraction Outcomes

`runNexusMemoryAutoExtraction` returns counts, and a `skippedReason` when it does not extract:

- Availability says memory is off: the run returns with that reason before any model call.
- A user message shorter than `MIN_AUTO_EXTRACTION_USER_CHARS` returns `short-message` before the model is loaded.
- An UPDATE or DELETE decision whose `memoryId` is not among the similar-memory neighbors is counted as `noop`. The write service is never called.
- An exception on one candidate is logged with the candidate index, category, and error message, then counted as `noop`. Later candidates still run.
- A rejected extraction (for example, an invalid model response) is logged by the scheduler and never surfaced to the chat turn.

The write path is not gated on content. The unit test "never blocks a memory write on its content" pins this: a candidate containing another person's name is still saved.

## Attachment Retrieval Boundary

`createNexusRepositorySearchTools` builds the `searchNexusAttachments` tool from repository IDs that come from owner-validated server bindings. Non-positive IDs are dropped, and duplicates are removed. The query is limited to 4,000 characters and the result count to 10. Each retrieved chunk passes through `processInput` before the external model sees it. A blocked chunk raises `ContentSafetyBlockedError`. If the safety call itself is rejected, the tool result fails closed and returns no repository bytes. A guardrail evaluation error inside the shared service is allowed through with unchanged content, as described in the write-path section.

### PDF Attachments to the Model

Repository search reaches the model only as extracted text, which loses drawn content such as circled answers. For that reason the chat route also gives the model the current turn's PDFs as documents, under narrow rules:

- Only the current turn's attachments are sent. Later turns keep using repository search.
- Only Claude 4.x or 5.x models on `amazon-bedrock` qualify (`modelReadsPdfDocuments`).
- At most 5 documents per request, 20 MB per PDF, and 24 MB in total. Oversized or excess PDFs are skipped.
- A PDF is attached only after its extracted text, from the text layer and OCR, passes the same content-safety check as retrieved chunks. With guardrails on, a PDF with no extracted text is not attached.
- Any failing step skips that PDF and the turn continues on text retrieval. Nothing in this path blocks a turn.
- The bytes go only into the model's copy of the message. Nothing is persisted.

## Retention and Deletion

### Conversation Sweep

A nightly Lambda (05:00 UTC) hard-deletes conversations that are eligible under the retention window. The window is read from the `NEXUS_CONVERSATION_RETENTION_DAYS` setting on every run, so an administrator change applies on the next run, and clearing the value stops the sweep.

- **Fails closed.** Missing, empty, zero, negative, non-integer, or over 36,500 values disable the sweep.
- **Eligibility.** A conversation is deleted only when it is not `is_saved`, not pinned, and its last message is older than the cutoff. Archived conversations are eligible, because archiving is not protection; Keep is.
- **Authoritative age check.** The age is checked against committed messages, not only the denormalized `last_message_at`, so a conversation with a newer committed message is not deleted.
- **Re-check before destruction.** Eligibility is re-tested for each conversation immediately before its destructive work.
- **Ordering.** The guarded conversation-row DELETE is the first destructive step. Ephemeral repository IDs are resolved before that delete, because binding rows cascade away. Durable and system repositories bound to the conversation are excluded and never touched.
- **Storage.** Conversation-scoped S3 prefixes are swept wholesale, and legacy document rows and object keys are removed with the conversation.
- **Dry run.** Invoking with `{ "dryRun": true }` lists candidates and planned removals without deleting. The default batch limit is 200.

### Attachment Repositories

Attachment repositories for a conversation are ephemeral unless promoted. An ephemeral repository expires after `NEXUS_ATTACHMENT_RETENTION_DAYS`, which defaults to 30 and must be between 1 and 3650. It then stays in a deletion grace window of `CONTENT_DELETION_GRACE_DAYS` (default 7) before it is eligible for deletion. Reusing an unpurged ephemeral draft refreshes its configured retention. A promotable repository is one that is still active or inside its grace window.

## Logging Boundary

`sanitizeForLogging` in `lib/logger.ts` is a structural sanitizer. It:

- removes every character outside printable ASCII from strings and truncates them to 1,000 characters, which blocks log forging (and also drops accented letters and other non-ASCII text);
- limits traversal depth and breaks circular references;
- replaces the value of any key containing `password`, `token`, `secret`, `apikey`, or `api_key` with `[REDACTED]`;
- redacts credential-shaped strings, including bearer authorization values and `cognito_sub` assignments;
- masks email addresses to `***@domain`.

It does not detect or remove names, student identifiers, or other personal content in ordinary text. Treat any string logged through it as potentially personal.

Database errors are sanitized where the query runs. Drizzle puts bound values into a failed query's message, so `executeQuery` and `executeTransaction` pass failures through `redactQueryValues`. That keeps the SQL and the PostgreSQL cause, and replaces the parameter list with `[redacted]` in the message, stack, and `params`.

Concrete consequences in this feature:

- `createConversation` logs the conversation title through `sanitizeForLogging`. The title is the first 40 characters of the first user message, so a title can carry personal text into logs.
- Memory PII telemetry logs entity counts and types, and the `source` field, but never the content or entity values.
- Automatic extraction logs the candidate index, category, and error message, never the candidate content.
- When the guardrail detects a suspicious prompt pattern in an input, it logs a 200-character preview of that input, so user text can reach logs on that path.

The logger's `createLogger` methods also sanitize message text and metadata on every call, so callers do not need to sanitize metadata themselves for the basic structural rules.

## Behavior Matrix and Focused Tests

Unit tests pin the prompt text and the wiring; they cannot show what a model does with it. Use the narrowest suite for the invariant you touch.

| Invariant | Narrowest test |
|-----------|----------------|
| The data-handling block is in a bare chat and in a chat with every optional fragment | `tests/unit/lib/nexus/nexus-data-handling-prompts.test.ts`, "Nexus data-handling system prompt (#2034 finding 4)" |
| The block precedes any loaded skill, so a skill cannot displace it | same file, "comes before any loaded skill, so a skill cannot displace it" |
| Each of the five rules is pinned by one assertion | same file: "answers 'can I put student data here' affirmatively", "forbids suggesting anyone-with-the-link or general access", "asks for an attachment or paste when a Google file cannot be read", "forbids sending district data to a consumer AI tool", "keeps one student's facts out of writing about another" |
| Extraction asks for user-only facts, and the reminder reaches the model in both the user prompt and the tool description | same file, "Nexus memory scope (#2034 finding 5)": "asks the extractor for facts about the user only", "sends that prompt to the extraction model" |
| Consolidation returns NOOP for a candidate about someone else | same file: "has consolidation drop a candidate about someone other than the user" |
| Recall tells the chat model memories describe the user only | same file: "tells the chat model recalled memories describe the user only" |
| Memory writes are never blocked on content | same file: "never blocks a memory write on its content: the scope lives in the prompt only" |
| Gate order and fail-closed gate errors | `tests/unit/lib/nexus/memory-availability.test.ts` |
| Memory tools re-check gates and forget only surfaced IDs | `tests/unit/lib/nexus/memory-tools.test.ts` |
| Memory writes pass the safety choke point and dedup | `tests/unit/lib/nexus/memory-service.test.ts`, `tests/unit/lib/nexus/memory-repository.test.ts` |
| Preview-failure block stays last after memory fragments; empty fragments are no-ops | `tests/unit/lib/nexus/memory-context.test.ts`, "puts the turn's preview failures LAST" and "adds no preview-failure section" |
| Memory fragment bounds and quoted JSON entries | `tests/unit/lib/nexus/memory-context.test.ts`, "bounds prompt injection while preserving complete quoted JSON entries" |
| Scheduler and gates: short messages skip before the model loads, exchanges are bounded, a rejected extraction is not surfaced, and jobs for one owner conversation run in order | `tests/unit/lib/nexus/auto-extraction.test.ts`, suites "Nexus automatic memory gates" and "Nexus automatic memory scheduling" |
| ADD, UPDATE, DELETE, and NOOP apply through owner-scoped service methods, and one failed candidate does not stop later writes | `tests/unit/lib/nexus/auto-extraction.test.ts`, suite "Nexus automatic memory consolidation" |
| Extraction onFinish turns a fact-bearing exchange into an auto row through the safety check | `tests/integration/nexus-memory-auto-extraction.test.ts`, "Nexus automatic memory onFinish integration" |
| Retention setting parsing fails closed and the cutoff and eligibility predicate match the SQL | `infra/lambdas/nexus-conversation-retention/retention-policy.test.ts` |
| Attachment search is limited to bound repositories and fails closed on safety errors | `tests/unit/lib/nexus/attachment-repository-tool.test.ts` |
| Failed-query errors lose their bound values, and the SQL and cause are kept | `tests/unit/db-redact-query-values.test.ts` |
| PDFs are capped by count and size, and each one is screened before attachment | `app/api/nexus/chat/__tests__/pdf-attachment-documents.test.ts` |

**Focused check (quiet, default)**:

```sh
bunx jest --silent tests/unit/lib/nexus/nexus-data-handling-prompts.test.ts tests/unit/lib/nexus/memory-context.test.ts tests/unit/lib/nexus/auto-extraction.test.ts
```

Add `bun run typecheck` when you change exported signatures. `scripts/eval/nexus-privacy-eval.ts` imports `buildNexusSystemPrompt` and `runExtractionModel` from these modules, so a rename there must be followed through in the eval script.

### Live Eval (conditional, paid, not in CI)

`bun run eval:nexus:privacy` runs `scripts/eval/nexus-privacy-eval.ts` against live Bedrock models with the exact prompt text the route and extractor send. It grades five rule cases with an LLM judge, and memory cases built from two fictional students (no student marker may appear in an extraction from one letter conversation, nor reach a separate conversation writing the other student's letter). Run it only when prompt wording or the extraction model changes, because unit tests cannot show model compliance. Environment variables are `NEXUS_EVAL_CHAT_MODEL_ID` (default Claude Sonnet 4.6), `NEXUS_EVAL_MEMORY_MODEL_ID` (default the production extraction model), `NEXUS_EVAL_RUNS` (default 1), and `AWS_REGION`. `--without-rules` builds a baseline with the data-handling block removed; the script throws before any model call if that block is not found, so a baseline cannot silently run with the rules on. Model results change over time, so run the eval again rather than relying on earlier results.

## Change Guidance

- **Add or edit a data-handling rule**: change `NEXUS_DATA_HANDLING_PROMPT` only. It flows into `NEXUS_BASE_SYSTEM_PROMPT` and then into every turn, so no consumer change is needed. Update the matching assertion in `nexus-data-handling-prompts.test.ts`, the rules section of `docs/features/k12-content-safety.md`, and add or adjust an eval case. Do not reword the affirmative approved-use rule into a warning.
- **Change what memory extraction keeps**: edit `AUTO_EXTRACTION_SYSTEM_PROMPT` and `USER_ONLY_SCOPE_REMINDER` together, and keep the reminder in the extraction user prompt and tool description. Re-run the eval, because the default extraction model needed the reminder beside the data.
- **Change recall**: edit `MEMORY_FRAGMENT_SUFFIX`. It is appended to every recall fragment, so it also affects turns with no student context.
- **Add a memory gate**: extend `evaluateMemoryGates` and its input type together, keep gate errors fail-closed for memory, and add a case to `memory-availability.test.ts`.
- **Non-goal**: adding a write-time refusal or redaction for memory content on PII. The standing rule is that memory writes proceed on PII detection, which is telemetry only (see `docs/features/k12-content-safety.md`). Escalate before changing that rule.
- **Retention changes**: the sweep's eligibility predicate exists in TypeScript and in SQL, and the two must change together. Keep the ordering rules: claim the row first, resolve ephemeral repositories before the cascade, and touch only ephemeral storage. Escalate any change that deletes durable repositories or memories.
- **Changes to what the model sees**: the model receives the prepared messages, the inline image copies, and the current turn's PDFs. Changing any of them changes what leaves the platform, so re-check the image and PDF limits and the safety screening that gates them.
- **Escalate** when a change needs a new prompt section, changes the position of the preview block, or alters the `skippedReason` values, since the chat route and the preview-failure contract depend on the order described above (see [Preview Failure Delivery](overview.md#preview-failure-delivery-1839) in the App Features Overview).

## Related Pages

- [App Features Overview](overview.md) covers the Nexus chat route, the preview-failure block, and other fragments that share this prompt.
- [Streaming](../architecture/streaming.md) covers how the chat turn is streamed and when persistence runs.
- [Data Models Overview](../data-models/overview.md) covers the wider table model that the Nexus tables belong to.
- [Personal Data Gate](../agent-platform/personal-data-gate.md) covers the agent-platform personal-data controls (warehouse queries, public-link checks, narration and chart gates), which are separate from the Nexus memory boundary described here.
