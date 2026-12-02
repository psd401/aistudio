import { UIMessage, type ToolSet } from 'ai';
import { z } from 'zod';
import { getServerSession } from '@/lib/auth/server-session';
import { getCurrentUserAction } from '@/actions/db/get-current-user-action';
import { createLogger, generateRequestId, startTimer, sanitizeForLogging } from '@/lib/logger';
import { hasCapability } from '@/lib/ai/capability-utils';
import { processMessagesWithAttachments } from '@/lib/services/attachment-storage-service';
import { unifiedStreamingService } from '@/lib/streaming/unified-streaming-service';
import type { StreamRequest } from '@/lib/streaming/types';
import { ContentSafetyBlockedError } from '@/lib/streaming/types';
import { getContentSafetyService } from '@/lib/safety';
import { getModelConfig } from '@/lib/ai/model-config';
import { modelSupportsFunctionCalling } from '@/lib/ai/model-router/core';
import type {
  ImageGenerationResult,
  ReferenceImage,
} from '@/lib/ai/image-generation-service';
import { userCanAccessResource } from '@/lib/db/drizzle/resource-access';
import { getConnectorTools } from '@/lib/mcp/connector-service';
import type { McpConnectorToolsResult } from '@/lib/mcp/connector-types';
import { createUniversalTools } from '@/lib/tools/provider-native-tools';
import { createWebFetchTool, skillPinAllowsWebFetch } from '@/lib/tools/web-fetch-tool';
import {
  createDocumentCreateTool,
  skillPinAllowsDocumentCreate,
} from '@/lib/tools/document-create-tool';
import { DOCUMENT_CREATE_TOOL_NAME } from '@/lib/tools/document-create-contract';
import {
  createNexusAttachmentTools,
  createNexusRepositorySearchTools,
} from '@/lib/nexus/attachment-repository-tool';
import { prepareRepositoryAttachmentMessages } from '@/lib/nexus/repository-attachment-messages';
import { pruneStaleWorkspaceToolPayloads } from '@/lib/nexus/workspace-tool-history';
import {
  bindConversationWorkspace,
  workspaceIdForTurn,
} from '@/lib/nexus/workspace-conversation-binding';
import {
  resolveNexusAttachmentImageSources,
  resolveNexusConversationRepositoryIds,
  type NexusAttachmentReference,
} from '@/lib/nexus/ephemeral-repository-service';
import {
  bindNexusRequestAttachmentReferences,
  NexusAttachmentBindingCleanupError,
  NexusAttachmentBindingRejectedError,
  rollbackNewNexusAttachmentConversation,
} from '@/lib/nexus/request-attachment-binding';
import {
  NexusAttachmentTurnLimitError,
  preflightNexusAttachmentReferences,
  type NexusAttachmentRequestPreflight,
} from '@/lib/nexus/request-attachment-preflight';
import {
  applyProcessedInlineAttachmentValues,
  canonicalizeInlineAttachmentMessages,
  NexusInlineAttachmentValidationError,
  scanCanonicalInlineAttachments,
} from '@/lib/nexus/inline-attachment-security';

import {
  extractImagePrompt,
  validateImagePrompt,
  extractReferenceImages,
  extractCanonicalRepositoryImages,
  resolvePreviousGeneratedImageReferences,
  buildBoundImagePrompt,
  getImageRoutingContext,
  hasOnlyImageAttachments,
  persistImageExchange,
  deleteUnpersistedGeneratedImage,
  buildNoImageMessage,
  createImageStreamResponse,
  createNoImageResponse,
  handleImageGenerationError,
  respondToImageFailure,
  persistNoImageExchange,
} from './image-generation-handler';
import { NEXUS_ATTACHMENT_SEARCH_TOOL_NAME } from '@/lib/nexus/attachment-search-tool-name';
import { splitRoutingToolNames } from '@/lib/nexus/routing-tool-names';

import {
  generateConversationTitle,
  createConversation,
  extractLatestUserText,
  extractUserContent,
  saveUserMessage,
  convertMessagesToPartsFormat,
  saveAssistantMessage,
  type StepData,
  incompleteTurnReason,
  persistAssistantTurn,
  turnNeedsEmptyNotice,
} from './chat-helpers';
import { EMPTY_TURN_PERSIST_NOTICE } from '@/lib/streaming/empty-turn-notice';
import { sanitizeStreamErrorMessage } from '@/lib/streaming/stream-error-message';
import { replaceUnsupportedImageParts } from '@/lib/nexus/unsupported-image-parts';

import { eq, and } from 'drizzle-orm';
import { executeQuery } from '@/lib/db/drizzle-client';
import { nexusConversations } from '@/lib/db/schema';
import { getScopesForRoles } from '@/lib/api-keys/scopes';
import { toolCatalogInstance } from '@/lib/tools/catalog/catalog';
import {
  intersectSkillAllowedTools,
  getApprovedSkillSession,
  filterConnectorToolsByPin,
  type ApprovedSkillSession,
} from '@/lib/skills/skill-tool-enforcement';
import { readSkillMarkdown } from '@/lib/skills/skill-publish-pipeline';
import {
  buildWorkspaceChatTools,
  type WorkspacePreviewDiagnostics,
} from '@/lib/nexus/workspace-chat-tools';
import {
  PREVIEW_DIAGNOSTICS_UNCONSUMED_HEADER,
  PREVIEW_DIAGNOSTICS_UNCONSUMED_VALUE,
} from '@/lib/nexus/preview-diagnostics-header';
import {
  ARTIFACT_BRIDGE_ERROR_CODES,
  MAX_ARTIFACT_BRIDGE_ERROR_MESSAGE_LENGTH,
} from '@/lib/content/artifact-bridge-errors';
import { MAX_PREVIEW_DIAGNOSTICS } from '@/lib/atrium/artifact-preview-diagnostics';
import {
  resolveWorkspace,
  type ResolvedWorkspace,
} from '@/lib/nexus/workspace-routing-context';
import {
  WORKSPACE_PSD_DATA_UNAVAILABLE_GUIDANCE,
  reconnectableConnectorIds,
  withPsdDataConnectorLast,
  workspacePsdDataToolsMissing,
  type NexusWorkspaceRoutingContext,
} from '@/lib/nexus/workspace-routing-contract';
import { resolveMaxSteps } from "@/lib/nexus/chat-step-budget";
import { resolveNexusMemoryContext } from '@/lib/nexus/memory/memory-context';
import { scheduleNexusMemoryAutoExtraction } from '@/lib/nexus/memory/auto-extraction';
import { buildNexusSystemPrompt } from '@/lib/nexus/system-prompt';
import { mergeRoutedToolNames, routeNexusRequest } from '@/lib/nexus/model-router/router';
import { NexusSpecialistUnavailableError } from '@/lib/nexus/model-router/errors';
import {
  nexusExperienceModeSchema,
  nexusModelFamilySchema,
  type NexusRoutingMetadata,
} from '@/lib/nexus/model-router/types';
import {
  NexusProjectAccessError,
  resolveNexusProjectChatContext,
} from '@/lib/nexus/projects/project-service';
import {
  ConversationRepositoryBindingError,
  getConversationRepositoryBindings,
  loadValidatedConversationRepositoryContext,
  replaceConversationRepositoryBindings,
  repositoryBindingErrorResponse,
} from '@/lib/nexus/conversation-repository-service';
import { RepositoryReadinessError } from '@/lib/repositories/readiness-service';
import { buildNexusStreamHeaders } from './stream-headers';
import { pdfContentSafetyCheck, withAttachedPdfDocuments } from './pdf-attachment-documents';
import {
  isProviderConfigurationError,
  providerConfigurationErrorResponse,
} from './configuration-error-response';

// Allow streaming responses up to 30 minutes. Deep Research runs take 5–25
// minutes; standard chat and image-gen finish well within this window.
// Platforms that enforce maxDuration (e.g. Vercel) will terminate the request
// if it exceeds this value, so it must cover the worst-case Deep Research run.
export const maxDuration = 1800;

/**
 * Build the onFinish callback for streaming
 */
/**
 * Close all MCP connector clients, ignoring errors.
 * Called after streaming completes (onFinish) or on error to release connections.
 */
/**
 * Clients already closed, so a second cleanup pass is a no-op.
 *
 * A turn can reach cleanup from more than one place: onFinish, onError, and the
 * outer catch. An ABORTED stream hits two of them — the adapter's onAbort raises
 * through onError, and AI SDK v6 then fires onFinish anyway — so without this the
 * exact path this PR adds visibility for would close every connector twice.
 * `Promise.allSettled` hid the double close rather than preventing it.
 *
 * A WeakSet keeps this per-client and non-mutating (the caller's array is still
 * read by header/tool assembly earlier in the request) and cannot leak.
 */
const closedMcpClients = new WeakSet<McpConnectorToolsResult>();

async function closeMcpClients(
  connectorToolResults: McpConnectorToolsResult[],
  log: ReturnType<typeof createLogger>,
  context: string
) {
  const pending = connectorToolResults.filter(result => !closedMcpClients.has(result));
  if (pending.length === 0) return;
  for (const result of pending) closedMcpClients.add(result);
  log.debug('Closing MCP clients', { context, clientCount: pending.length });
  await Promise.allSettled(pending.map(r => r.close()));
}

/**
 * Write the durable empty-turn notice row (#1899).
 *
 * Reached from two places — a turn that produced nothing at all, and a turn
 * whose tool rows were saved but which never wrote prose — so the row shape and
 * the log line stay in one place.
 */
async function saveEmptyTurnNotice(params: {
  conversationId: string;
  dbModelId: number;
  finishReason?: string;
  routingMetadata: NexusRoutingMetadata;
  log: ReturnType<typeof createLogger>;
  reason: string;
}): Promise<void> {
  params.log.warn('Persisting empty-turn notice', {
    conversationId: params.conversationId,
    finishReason: params.finishReason,
    reason: params.reason,
  });
  await persistAssistantTurn({
    conversationId: params.conversationId,
    text: EMPTY_TURN_PERSIST_NOTICE,
    dbModelId: params.dbModelId,
    finishReason: params.finishReason || 'no_content',
    metadata: { routing: params.routingMetadata, emptyTurn: true },
  });
}

function createOnFinishCallback(params: {
  conversationId: string;
  userId: number;
  cognitoSub: string;
  requestId: string;
  latestUserText: string;
  dbModelId: number;
  connectorToolResults: McpConnectorToolsResult[];
  log: ReturnType<typeof createLogger>;
  timer: (data: Record<string, unknown>) => void;
  routingMetadata: NexusRoutingMetadata;
}) {
  const {
    conversationId,
    userId,
    cognitoSub,
    requestId,
    latestUserText,
    dbModelId,
    connectorToolResults,
    log,
    timer,
    routingMetadata,
  } = params;

  return async ({
    text,
    usage,
    finishReason,
    toolCalls,
    steps,
    aborted,
  }: {
    text: string;
    usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
    finishReason?: string;
    toolCalls?: Array<{
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      result?: unknown;
    }>;
    steps?: StepData[];
    aborted?: boolean;
  }) => {
    log.info('Stream finished, saving assistant message', {
      conversationId,
      hasText: !!text,
      textLength: text?.length || 0,
      toolCallCount: toolCalls?.length || 0,
      stepCount: steps?.length ?? 0,
      aborted: !!aborted,
    });

    const skipReason = incompleteTurnReason({ text, aborted, steps, toolCalls });
    if (skipReason === 'stream_aborted') {
      log.warn('Skipping assistant message persistence — incomplete turn', {
        conversationId,
        reason: skipReason,
        finishReason,
      });
      // Still release MCP clients — the cleanup below is not reached on this
      // path, and an aborted turn would otherwise leak connector clients.
      await closeMcpClients(connectorToolResults, log, 'onFinish');
      timer({ status: 'error', conversationId, tokensUsed: usage?.totalTokens });
      return;
    }

    if (skipReason === 'no_content') {
      // #1899, cases 1 and 2: the stream has already told the user this turn
      // produced no answer (`buildAbortAwareResponse`). Skipping the write made
      // that notice vanish on reload, leaving the prompt looking unanswered —
      // which is what drove people to resend the same message two to six times.
      // Persist the notice instead, as a plain text row that replays safely
      // (no tool_use block without its result).
      await saveEmptyTurnNotice({
        conversationId,
        dbModelId,
        finishReason,
        routingMetadata,
        log,
        reason: 'turn produced no answer',
      });
      await closeMcpClients(connectorToolResults, log, 'onFinish');
      timer({ status: 'success', conversationId, tokensUsed: usage?.totalTokens });
      return;
    }

    // Writes the real reply, or a notice row if that write fails, so a reload
    // never shows a prompt with no reply at all (#1899, case 4).
    const { persisted: assistantMessagePersisted } = await persistAssistantTurn({
      conversationId,
      text,
      steps,
      usage,
      finishReason,
      toolCalls,
      dbModelId,
      metadata: { routing: routingMetadata },
    });

    // #1899 case 2: the tool rows above are the history worth keeping, but on
    // reload they are tool cards and nothing else — the notice the stream
    // appended is transient. Follow them with the durable notice, AFTER the
    // tool rows so it reads last. Skipped when a direct-render tool ran: the
    // chart or document IS the answer.
    if (
      assistantMessagePersisted &&
      turnNeedsEmptyNotice({ text, steps, toolCalls })
    ) {
      await saveEmptyTurnNotice({
        conversationId,
        dbModelId,
        finishReason,
        routingMetadata,
        log,
        reason: 'text-free tool turn',
      });
    }

    if (assistantMessagePersisted) {
      // Deliberately fire-and-forget after persistence. Automatic memory must
      // never delay MCP cleanup, request timing, or the completed chat turn.
      scheduleNexusMemoryAutoExtraction({
        userId,
        cognitoSub,
        conversationId,
        requestId,
        userMessage: latestUserText,
        assistantMessage: text,
      });
    }

    // Close MCP clients AFTER all tool executions and message saving complete.
    // Previously in a try/finally that ran immediately after Response creation,
    // which closed clients before the stream's multi-step tool calls could execute.
    await closeMcpClients(connectorToolResults, log, 'onFinish');

    timer({ status: 'success', conversationId, tokensUsed: usage?.totalTokens });
  };
}

/**
 * Pre-merge the adapter (universal) tools with per-user MCP connector tools and
 * the server-built workspace, attachment, and memory tools. Server-built tools
 * take precedence over adapter tools on a name collision.
 *
 * `web_fetch` (#1696) is included on every Nexus turn unless a bound skill's
 * `allowed-tools` pin excludes it: it is a network-capable tool, so a pin must be
 * able to keep it out, as it does for connector and workspace tools. With no
 * other pre-merged
 * source, only `web_fetch` is returned, and the streaming service merges the
 * adapter tools (from `enabledTools`) under it. It lives here rather than in
 * `createUniversalTools()` because Nexus is the surface with a multi-step
 * budget for it (`resolveMaxSteps`). Single-step unified-streaming callers would
 * end the turn on the tool result.
 *
 * `generate_document` (#1898) is attached on the same terms and for the same
 * reason: a user who asks for a Word file or a deck cannot know they were meant
 * to enable a toggle first. It is built from the authenticated `userId` and this
 * turn's `conversationId`, never from model input, so the model cannot write a
 * document into someone else's conversation.
 */
async function buildMergedChatTools(params: {
  enabledTools: string[];
  connectorToolResults: McpConnectorToolsResult[];
  workspaceTools?: ToolSet;
  attachmentTools?: ToolSet;
  memoryTools?: ToolSet;
  /** False when a bound skill's `allowed-tools` pin excludes `web_fetch`. */
  webFetchAllowed: boolean;
  /** False when a bound skill's pin excludes `generate_document`. */
  documentCreateAllowed: boolean;
  /** Authenticated user id, for the server-built document tool. */
  userId: number;
  /** This turn's conversation id, for the server-built document tool. */
  conversationId: string;
}): Promise<ToolSet | undefined> {
  const {
    enabledTools,
    connectorToolResults,
    workspaceTools,
    attachmentTools,
    memoryTools,
    webFetchAllowed,
    documentCreateAllowed,
    userId,
    conversationId,
  } = params;
  const documentTool = documentCreateAllowed
    ? createDocumentCreateTool({ userId, conversationId })
    : undefined;
  // Assigned LAST (see `attachNexusBuiltInTools`) so no connector or workspace
  // tool of the same name can replace a server-built built-in.
  const attachBuiltIns = (target: ToolSet): ToolSet =>
    attachNexusBuiltInTools(target, { webFetchAllowed, documentTool });
  const hasWorkspaceTools = !!workspaceTools && Object.keys(workspaceTools).length > 0;
  const hasAttachmentTools =
    !!attachmentTools && Object.keys(attachmentTools).length > 0;
  const hasMemoryTools = !!memoryTools && Object.keys(memoryTools).length > 0;
  if (
    connectorToolResults.length === 0 &&
    !hasWorkspaceTools &&
    !hasAttachmentTools &&
    !hasMemoryTools
  ) {
    const builtIns = attachBuiltIns({});
    return Object.keys(builtIns).length > 0 ? builtIns : undefined;
  }
  const merged: ToolSet = { ...(await createUniversalTools(enabledTools)) };
  for (const result of connectorToolResults) {
    Object.assign(merged, result.tools);
  }
  if (hasWorkspaceTools) {
    Object.assign(merged, workspaceTools);
  }
  if (hasAttachmentTools) {
    // This server-built tool is scoped to owner-validated conversation
    // bindings. It is core input handling (like image input), not a client
    // selectable capability, so a skill pin cannot remove or widen it.
    Object.assign(merged, attachmentTools);
  }
  if (hasMemoryTools) {
    // Memory tools are server-built from the authenticated owner and current
    // conversation. Like attachment tools, they are core chat behavior rather
    // than client-selected skill tools, so a skill allowed-tools pin cannot
    // silently disable or widen them.
    Object.assign(merged, memoryTools);
  }
  return attachBuiltIns(merged);
}

/**
 * Attach the Nexus-only built-in tools, overwriting any same-named entry.
 *
 * Applied LAST in the merge so a connector or workspace tool that happens to be
 * named `web_fetch` cannot replace the SSRF-guarded, content-fenced built-in,
 * and nothing can replace the conversation-scoped `generate_document` whose
 * result shape the download card depends on. A skill `allowed-tools` pin that
 * excludes one of these deletes any same-named external tool too, rather than
 * leaving a look-alike in its place.
 */
function attachNexusBuiltInTools(
  target: ToolSet,
  options: { webFetchAllowed: boolean; documentTool?: ToolSet[string] },
): ToolSet {
  if (options.webFetchAllowed) {
    target.web_fetch = createWebFetchTool();
  } else {
    delete target.web_fetch;
  }
  if (options.documentTool) {
    target[DOCUMENT_CREATE_TOOL_NAME] = options.documentTool;
  } else {
    delete target[DOCUMENT_CREATE_TOOL_NAME];
  }
  return target;
}

function addConnectorToolHeader(
  headers: Record<string, string>,
  connectorToolResults: McpConnectorToolsResult[],
  log: ReturnType<typeof createLogger>,
): void {
  if (connectorToolResults.length === 0) return;
  const toolMapping: Record<string, { serverId: string; serverName: string }> =
    {};
  for (const result of connectorToolResults) {
    for (const toolName of Object.keys(result.tools)) {
      toolMapping[toolName] = {
        serverId: result.serverId,
        serverName: result.serverName,
      };
    }
  }
  const encoded = encodeURIComponent(JSON.stringify(toolMapping));
  if (encoded.length <= 8192) {
    headers["X-Connector-Tools"] = encoded;
    return;
  }
  log.warn(
    "X-Connector-Tools header too large, omitting — branded tool UI will use generic fallback",
    {
      sizeBytes: encoded.length,
      toolCount: Object.keys(toolMapping).length,
    },
  );
}

function buildStreamingResponseHeaders(params: {
  requestId: string;
  supportsReasoning: boolean;
  routingMetadata: NexusRoutingMetadata;
  conversationId?: string;
  conversationIdValue?: string;
  conversationTitle: string;
  failedConnectorIds: string[];
  connectorToolResults: McpConnectorToolsResult[];
  log: ReturnType<typeof createLogger>;
}): Record<string, string> {
  const isNewConversation = !params.conversationIdValue && !!params.conversationId;
  const headers = buildNexusStreamHeaders({
    requestId: params.requestId,
    routingMetadata: params.routingMetadata,
    conversationId: isNewConversation ? params.conversationId : undefined,
    conversationTitle: isNewConversation
      ? params.conversationTitle || "New Conversation"
      : undefined,
    extraHeaders: {
      "X-Unified-Streaming": "true",
      "X-Supports-Reasoning": params.supportsReasoning.toString(),
    },
  });
  const safeIds = params.failedConnectorIds.filter((id) =>
    /^[\da-f-]{36}$/i.test(id),
  );
  if (safeIds.length > 0) {
    headers["X-Connector-Reconnect"] = safeIds.join(",");
  }
  addConnectorToolHeader(headers, params.connectorToolResults, params.log);
  return headers;
}

/**
 * The stream's lifecycle callbacks. Extracted so `executeStreaming` stays within
 * the module's function-length budget; the behaviour is unchanged.
 */
function buildStreamCallbacks(params: {
  conversationId: string;
  userId: number;
  sessionId: string;
  requestId: string;
  latestUserText: string;
  dbModelId: number;
  connectorToolResults: McpConnectorToolsResult[];
  log: ReturnType<typeof createLogger>;
  timer: (data: Record<string, unknown>) => void;
  routingMetadata: NexusRoutingMetadata;
}): StreamRequest["callbacks"] {
  const { connectorToolResults, log, conversationId } = params;
  return {
    onFinish: createOnFinishCallback({
      conversationId,
      userId: params.userId,
      cognitoSub: params.sessionId,
      requestId: params.requestId,
      latestUserText: params.latestUserText,
      dbModelId: params.dbModelId,
      connectorToolResults,
      log,
      timer: params.timer,
      routingMetadata: params.routingMetadata,
    }),
    onError: async (error: Error) => {
      log.warn("Stream error — closing MCP clients", {
        conversationId,
        error: error.message,
      });
      await closeMcpClients(connectorToolResults, log, "onError");
    },
  };
}

/**
 * Execute streaming and return response
 */

async function executeStreaming(params: {
  messages: UIMessage[];
  modelConfig: { provider: string; model_id: string };
  userId: number;
  sessionId: string;
  conversationId: string;
  conversationIdValue?: string;
  conversationTitle: string;
  enabledTools: string[];
  enabledConnectors: string[];
  connectorToolResults: McpConnectorToolsResult[];
  failedConnectorIds: string[];
  /** Bound skill's SKILL.md content, injected into the system prompt (#925). */
  skillInstructions?: string;
  /** Bound skill's name (labels the injected instruction block). */
  skillName?: string;
  /** Server-built AI SDK tools for the open workspace object (Atrium §1087). */
  workspaceTools?: ToolSet;
  /** System-prompt line describing the open workspace object + how to edit it. */
  workspacePromptFragment?: string;
  /**
   * #1839: this turn's artifact preview failures, as their own system-prompt
   * block. Separate from `workspacePromptFragment` because it is scoped to one
   * turn and it survives a skill pin that filtered the workspace tools away.
   */
  workspacePreviewDiagnosticsFragment?: string;
  /** Owner-validated search over repositories attached to this conversation. */
  attachmentTools?: ToolSet;
  /** Server-derived project and skill repository instructions. */
  repositoryPromptFragment?: string;
  /** Owner-scoped save/forget tools, present only when all memory gates pass. */
  memoryTools?: ToolSet;
  /** False when a bound skill's `allowed-tools` pin excludes `web_fetch`. */
  webFetchAllowed: boolean;
  /** False when a bound skill's pin excludes `generate_document` (#1898). */
  documentCreateAllowed: boolean;
  /** Sanitized, owner-scoped memory context for this turn. */
  userMemoryFragment?: string;
  /** Guardrail-processed latest user text used for post-turn extraction. */
  latestUserText: string;
  /** Unset = each model's own default (or its admin-set default). */
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
  responseMode: "standard" | "flex" | "priority";
  requestId: string;
  dbModelId: number;
  log: ReturnType<typeof createLogger>;
  timer: (data: Record<string, unknown>) => void;
  routingMetadata: NexusRoutingMetadata;
}): Promise<Response> {
  const {
    messages,
    modelConfig,
    userId,
    sessionId,
    conversationId,
    conversationIdValue,
    conversationTitle,
    enabledTools,
    enabledConnectors,
    connectorToolResults,
    failedConnectorIds,
    skillInstructions,
    skillName,
    workspaceTools,
    workspacePromptFragment,
    workspacePreviewDiagnosticsFragment,
    attachmentTools,
    repositoryPromptFragment,
    memoryTools,
    webFetchAllowed,
    documentCreateAllowed,
    userMemoryFragment,
    latestUserText,
    reasoningEffort,
    responseMode,
    requestId,
    dbModelId,
    log,
    timer,
    routingMetadata,
  } = params;

  const hasRepositoryTools =
    !!attachmentTools && Object.keys(attachmentTools).length > 0;
  const hasAttachmentTools =
    !!attachmentTools &&
    Object.hasOwn(attachmentTools, NEXUS_ATTACHMENT_SEARCH_TOOL_NAME);
  const systemPrompt = buildNexusSystemPrompt({
    skillInstructions,
    skillName,
    workspacePromptFragment,
    workspacePreviewDiagnosticsFragment,
    hasAttachmentTools,
    repositoryPromptFragment,
    userMemoryFragment,
  });

  const hasWorkspaceTools =
    !!workspaceTools && Object.keys(workspaceTools).length > 0;
  const multiStepToolsActive =
    connectorToolResults.length > 0 ||
    hasWorkspaceTools ||
    hasRepositoryTools ||
    (!!memoryTools && Object.keys(memoryTools).length > 0);

  // Pre-merge adapter + connector + workspace tools, plus the Nexus-only `web_fetch`.
  const mergedTools = await buildMergedChatTools({
    enabledTools,
    connectorToolResults,
    workspaceTools: hasWorkspaceTools ? workspaceTools : undefined,
    attachmentTools: hasRepositoryTools ? attachmentTools : undefined,
    memoryTools,
    webFetchAllowed,
    documentCreateAllowed,
    userId,
    conversationId,
  });

  const streamRequest: StreamRequest = {
    messages,
    modelId: modelConfig.model_id,
    provider: modelConfig.provider,
    userId: userId.toString(),
    sessionId,
    conversationId,
    source: "nexus",
    systemPrompt,
    // Always pass the scoped enabledTools: when `tools` is also set (connector /
    // workspace merge), the streaming service now merges the model's
    // provider-native tools UNDER the pre-merged set so web search / code
    // interpreter aren't dropped just because a connector or workspace is active
    // (PR #1136 review). Without `tools`, this is the sole tool source as before.
    enabledTools,
    enabledConnectors,
    tools: mergedTools,
    // maxSteps enables multi-step tool use (agent loop). Needed when MCP,
    // workspace, repository, or memory tools are active. See
    // `lib/nexus/chat-step-budget.ts` for why a workspace turn gets a wider bound.
    maxSteps: resolveMaxSteps({ multiStepToolsActive, hasWorkspaceTools }),
    options: { reasoningEffort, responseMode },
    callbacks: buildStreamCallbacks({
      conversationId,
      userId,
      sessionId,
      requestId,
      latestUserText,
      dbModelId,
      connectorToolResults,
      log,
      timer,
      routingMetadata,
    }),
  };

  log.info("Starting unified streaming service", {
    provider: modelConfig.provider,
    model: modelConfig.model_id,
    conversationId,
  });

  // MCP client cleanup is handled in onFinish (after all tool executions complete)
  // and in the catch block below (for pre-stream errors).
  // Do NOT use try/finally here — the finally block runs immediately after the
  // Response is created, before the streaming body is consumed, which closes
  // MCP clients while tool calls are still in-flight.
  const streamResponse = await unifiedStreamingService.stream(streamRequest);

  const responseHeaders = buildStreamingResponseHeaders({
    requestId,
    supportsReasoning: streamResponse.capabilities.supportsReasoning,
    routingMetadata,
    conversationId,
    conversationIdValue,
    conversationTitle,
    failedConnectorIds,
    connectorToolResults,
    log,
  });

  return streamResponse.result.toUIMessageStreamResponse({
    headers: responseHeaders,
  });
}

/**
 * The workspace preview's recent failures, as reported by the client (#1787).
 *
 * Client-supplied, so bounded hard: at most `MAX_PREVIEW_DIAGNOSTICS` entries of
 * capped length. The entries describe the VIEWER'S OWN preview of the object
 * they have open and end up in that same viewer's model context — but they are
 * still treated as data, never as instruction, and the tool that surfaces them
 * verifies `contentId` against the object the server actually bound.
 */
const workspacePreviewDiagnosticsSchema = z.object({
  contentId: z.string().min(1).max(200),
  entries: z
    .array(
      z.object({
        kind: z.enum(["data", "script"]),
        code: z.enum(ARTIFACT_BRIDGE_ERROR_CODES).optional(),
        message: z.string().min(1).max(MAX_ARTIFACT_BRIDGE_ERROR_MESSAGE_LENGTH),
        sql: z.string().max(MAX_ARTIFACT_BRIDGE_ERROR_MESSAGE_LENGTH).optional(),
        at: z.number().int().nonnegative().optional(),
      })
    )
    .max(MAX_PREVIEW_DIAGNOSTICS),
});

// Flexible message validation that accepts various formats from the UI
const ChatRequestSchema = z.object({
  messages: z.array(z.object({
    id: z.string(),
    role: z.enum(['system', 'user', 'assistant']),
    parts: z.array(z.any()).optional(),
    content: z.any().optional(),
    metadata: z.any().optional(),
  })),
  modelId: z.string(),
  provider: z.string().optional(),
  conversationId: z.string().nullable().optional(),
  enabledTools: z.array(z.string()).optional(),
  enabledConnectors: z.array(z.string().uuid()).max(10).optional(),
  // When the session is bound to a published skill ("use in chat"), the skill's
  // `allowed-tools` pin is enforced server-side over the client tool list (#925 AC#6).
  skillId: z.string().uuid().optional(),
  projectId: z.string().uuid().optional(),
  repositoryIds: z.array(z.number().int().positive()).max(20).optional(),
  // When a workspace document/artifact is open beside the chat (`?workspace=<id|slug>`),
  // the server binds read/edit tools for THAT object (Atrium §1087). Loose validation
  // only — the tool builder canView/canEdit-gates server-side; cap length like other params.
  workspaceId: z.string().min(1).max(200).optional(),
  // #1791: the client is still restoring this conversation's bound workspace
  // panel (an async lookup after reopen). With no `workspaceId`, the server
  // uses the persisted binding for this turn instead of silently running it
  // without the artifact. Never set once the person has closed the panel.
  restoreBoundWorkspace: z.boolean().optional(),
  // #1787: what the open artifact's PREVIEW failed with since the last turn, as
  // observed in the user's own browser. The model that wrote the code otherwise
  // has no way to learn that its queries failed, so it reports success over a
  // dead dashboard. Strictly bounded here AND re-bounded in the tool; the
  // `contentId` is checked against the object actually bound before the model
  // sees anything, so a stale/mismatched buffer is dropped rather than reported.
  workspacePreviewDiagnostics: workspacePreviewDiagnosticsSchema.optional(),
  reasoningEffort: z.enum(['none', 'minimal', 'low', 'medium', 'high']).optional(),
  responseMode: z.enum(['standard', 'priority', 'flex']).optional(),
  nexusMode: nexusExperienceModeSchema.default('standard'),
  modelFamily: nexusModelFamilySchema.default('auto'),
}).refine(
  value => value.nexusMode === 'standard' || value.modelFamily !== 'auto',
  { path: ['modelFamily'], message: 'Advanced mode requires ChatGPT, Claude, or Gemini' }
);

async function resolveImageReferences(params: {
  messages: z.infer<typeof ChatRequestSchema>["messages"];
  attachmentReferences: NexusAttachmentReference[];
  conversationId: string;
  existingConversationId?: string;
  userId: number;
}): Promise<ReferenceImage[]> {
  let referenceImages: ReferenceImage[];
  if (params.attachmentReferences.length > 0) {
    const sources = await resolveNexusAttachmentImageSources({
      ownerId: params.userId,
      conversationId: params.conversationId,
      references: params.attachmentReferences,
    });
    if (!sources) {
      throw Object.assign(
        new Error("Canonical image attachment is unavailable"),
        { type: "INVALID_ATTACHMENT" },
      );
    }
    referenceImages = await extractCanonicalRepositoryImages(sources);
  } else {
    referenceImages = await extractReferenceImages(
      params.messages[params.messages.length - 1],
      params.conversationId,
    );
  }
  if (
    params.attachmentReferences.length === 0 &&
    params.existingConversationId &&
    referenceImages.length === 0
  ) {
    return resolvePreviousGeneratedImageReferences(
      params.existingConversationId,
      params.userId,
    );
  }
  return referenceImages;
}

async function persistGeneratedImage(params: {
  conversationId: string;
  imagePrompt: string;
  persistenceMessages: z.infer<typeof ChatRequestSchema>["messages"];
  imageResult: ImageGenerationResult;
  dbModelId: number;
  routingMetadata: NexusRoutingMetadata;
  log: ReturnType<typeof createLogger>;
}): Promise<void> {
  const lastMessage =
    params.persistenceMessages[params.persistenceMessages.length - 1];
  const persistedUser =
    lastMessage?.role === "user"
      ? extractUserContent(lastMessage as UIMessage)
      : {
          content: params.imagePrompt,
          parts: [{ type: "text", text: params.imagePrompt }],
        };
  try {
    await persistImageExchange({
      conversationId: params.conversationId,
      imagePrompt: params.imagePrompt,
      userContent: persistedUser.content,
      userParts: persistedUser.parts,
      imageResult: params.imageResult,
      dbModelId: params.dbModelId,
      routingMetadata: { ...params.routingMetadata },
    });
  } catch (error) {
    try {
      await deleteUnpersistedGeneratedImage({
        conversationId: params.conversationId,
        s3Key: params.imageResult.s3Key,
      });
    } catch (cleanupError) {
      params.log.error("Failed to remove an unpersisted generated image", {
        conversationId: params.conversationId,
        error:
          cleanupError instanceof Error
            ? cleanupError.message
            : "Unknown cleanup error",
      });
    }
    throw error;
  }
}

async function rollbackFailedImageConversation(params: {
  /**
   * This turn created the conversation. Every such conversation is removed on
   * failure — with or without attachments — because the client never gets its
   * id, and a Project/Skill one also carries repository bindings.
   */
  created: boolean;
  conversationId: string;
  userId: number;
  requestId: string;
  log: ReturnType<typeof createLogger>;
  timer: (data: Record<string, unknown>) => void;
}): Promise<Response | null> {
  if (!params.created) return null;
  try {
    await rollbackNewNexusAttachmentConversation({
      ownerId: params.userId,
      conversationId: params.conversationId,
    });
    return null;
  } catch (error) {
    params.log.error("Failed to compensate a failed image attachment turn", {
      conversationId: params.conversationId,
      error: error instanceof Error ? error.message : "Unknown cleanup error",
    });
    params.timer({
      status: "error",
      reason: "attachment_binding_cleanup_failed",
    });
    return new Response(
      JSON.stringify({
        error: "Unable to attach repository content",
        requestId: params.requestId,
      }),
      { status: 500, headers: { "Content-Type": "application/json" } },
    );
  }
}

/**
 * Handle image generation models
 */

/**
 * Create or reuse the conversation for an image turn. The standard setup, not
 * an image-only insert: an image request in a Project or Skill conversation
 * reaches this path, and the conversation must keep those bindings, pass the
 * same ownership, project-match and approved-skill checks as any turn, and
 * store the repository bindings its next text turn routes and searches from.
 */
async function setupImageConversation(params: {
  existingConversationId?: string;
  messages: z.infer<typeof ChatRequestSchema>["messages"];
  userId: number;
  provider: string;
  modelId: string;
  bindings: ConversationBindings;
  attachmentReferences: NexusAttachmentReference[];
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
}): Promise<
  | {
      conversationId: string;
      conversationTitle: string;
      created: boolean;
      skillId?: string;
    }
  | { error: Response }
> {
  const convResult = await setupConversation({
    conversationIdValue: params.existingConversationId,
    messages: params.messages,
    userId: params.userId,
    provider: params.provider,
    modelId: params.modelId,
    requestId: params.requestId,
    log: params.log,
    projectId: params.bindings.projectBinding?.projectId,
    skillId: params.bindings.skillId,
  });
  if ("error" in convResult) return convResult;
  // A conversation this turn just created never reaches the client unless the
  // turn succeeds, so any failure from here on — returned or thrown — removes
  // it, exactly as the standard path compensates a failed first turn.
  const rollbackIfCreated = async (): Promise<void> => {
    if (!convResult.created) return;
    await rollbackNewNexusAttachmentConversation({
      ownerId: params.userId,
      conversationId: convResult.conversationId,
    });
  };
  let repositoryBindingError: Response | null;
  try {
    // Attachments first, as `prepareConversationRepositories` does: a rejected
    // attachment must not leave this turn's repository selections committed.
    // A returned error here has already compensated a new conversation.
    const attachmentError = await bindAttachmentReferencesOrError({
      ownerId: params.userId,
      conversationId: convResult.conversationId,
      references: params.attachmentReferences,
      conversationCreated: convResult.created,
      requestId: params.requestId,
      timer: params.timer,
      log: params.log,
    });
    if (attachmentError) return { error: attachmentError };
    repositoryBindingError = await persistConversationRepositoryBindings({
      conversationId: convResult.conversationId,
      userId: params.userId,
      requestedRepositoryIds: params.bindings.requestedRepositoryIds,
      projectBinding: params.bindings.projectBinding,
      skillId: convResult.skillId,
      requestId: params.requestId,
    });
  } catch (error) {
    await rollbackIfCreated().catch((cleanupError: unknown) => {
      params.log.error("Failed to compensate a failed image conversation setup", {
        conversationId: convResult.conversationId,
        error: cleanupError instanceof Error ? cleanupError.message : "Unknown cleanup error",
      });
    });
    throw error;
  }
  if (repositoryBindingError) {
    await rollbackIfCreated();
    return { error: repositoryBindingError };
  }
  return {
    conversationId: convResult.conversationId,
    conversationTitle: convResult.conversationTitle,
    created: convResult.created,
    skillId: convResult.skillId,
  };
}

/**
 * The image prompt with the conversation's Project instructions and Skill
 * SKILL.md applied; see `buildBoundImagePrompt`. The persisted user message
 * stays the user's own words — only the provider sees the combined prompt.
 */
async function boundImagePrompt(
  imagePrompt: string,
  projectBinding: SuccessfulProjectBinding,
  skillId: string | undefined,
  log: ReturnType<typeof createLogger>,
): Promise<string> {
  const skill = await loadBoundSkill(skillId, log);
  return buildBoundImagePrompt(imagePrompt, [
    ...(projectBinding
      ? [{ label: `Project "${projectBinding.name}"`, instructions: projectBinding.instructions }]
      : []),
    ...(skill ? [{ label: `Skill "${skill.name}"`, instructions: skill.instructions }] : []),
  ]);
}

async function handleImageGeneration(params: {
  messages: z.infer<typeof ChatRequestSchema>["messages"];
  persistenceMessages: z.infer<typeof ChatRequestSchema>["messages"];
  attachmentReferences: NexusAttachmentReference[];
  modelConfig: { provider: string; model_id: string };
  modelId: string;
  dbModelId: number;
  userId: number;
  existingConversationId?: string;
  bindings: ConversationBindings;
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
  routingMetadata: NexusRoutingMetadata;
}): Promise<Response> {
  const {
    messages,
    persistenceMessages,
    attachmentReferences,
    modelConfig,
    modelId,
    dbModelId,
    userId,
    existingConversationId,
    requestId,
    timer,
    log,
    routingMetadata,
  } = params;

  log.info("Image generation model detected - using direct API call");

  // Extract and validate prompt
  const imagePrompt = extractImagePrompt(messages);
  const validation = validateImagePrompt(imagePrompt);
  if (!validation.valid && validation.error) {
    return validation.error;
  }

  const imageProvider = modelConfig.provider === "google" ? "google" : "openai";
  const convResult = await setupImageConversation({
    existingConversationId,
    messages,
    userId,
    provider: imageProvider,
    modelId,
    bindings: params.bindings,
    attachmentReferences,
    requestId,
    timer,
    log,
  });
  if ("error" in convResult) {
    return convResult.error;
  }
  const { conversationId, conversationTitle } = convResult;

  try {
    const referenceImages = await resolveImageReferences({
      messages,
      attachmentReferences,
      conversationId,
      existingConversationId,
      userId,
    });

    log.info("Image generation - extracted reference images", {
      referenceImageCount: referenceImages.length,
    });

    // Generate the image
    const { generateImageForNexus } =
      await import("@/lib/ai/image-generation-service");
    const generationPrompt = await boundImagePrompt(
      imagePrompt, params.bindings.projectBinding, convResult.skillId, log,
    );

    log.info("Starting image generation", {
      provider: imageProvider,
      modelId: modelConfig.model_id,
      promptLength: generationPrompt.length,
      referenceImageCount: referenceImages.length,
    });

    const imageResult = await generateImageForNexus({
      prompt: generationPrompt,
      modelId: modelConfig.model_id,
      provider: imageProvider as "openai" | "google",
      conversationId,
      userId: userId.toString(),
      size: "1024x1024",
      quality: "standard",
      referenceImages: referenceImages.length > 0 ? referenceImages : undefined,
    });

    await persistGeneratedImage({
      conversationId,
      imagePrompt,
      persistenceMessages,
      imageResult,
      dbModelId,
      routingMetadata,
      log,
    });

    timer({ status: "success", conversationId });

    return createImageStreamResponse({
      imageResult,
      conversationId,
      conversationTitle,
      isNewConversation: !existingConversationId,
      requestId,
      routingMetadata: { ...routingMetadata },
    });
  } catch (imageError) {
    return respondToImageFailure({
      error: imageError,
      conversationId,
      replyWithExplanation: (explanation) =>
        respondWithNoImage({
          explanation,
          conversationId,
          conversationTitle,
          existingConversationId,
          imagePrompt,
          persistenceMessages,
          dbModelId,
          routingMetadata,
          requestId,
          log,
          timer,
        }),
      rollback: () =>
        rollbackFailedImageConversation({
          created: convResult.created,
          conversationId,
          userId,
          requestId,
          log,
          timer,
        }),
      toErrorResponse: (failure) =>
        handleImageGenerationError(failure, conversationId, requestId),
    });
  }
}

/**
 * Turn a model's text-instead-of-image answer into an ordinary assistant
 * reply (#1900).
 *
 * Throws if the exchange cannot be saved: a reply that vanishes on reload,
 * over a new conversation left with no messages, is worse than an error, so
 * the caller rolls back exactly as it does for a failed image save.
 */
async function respondWithNoImage(params: {
  explanation: string;
  conversationId: string;
  conversationTitle: string;
  existingConversationId?: string;
  imagePrompt: string;
  persistenceMessages: z.infer<typeof ChatRequestSchema>["messages"];
  dbModelId: number;
  routingMetadata: NexusRoutingMetadata;
  requestId: string;
  log: ReturnType<typeof createLogger>;
  timer: (data: Record<string, unknown>) => void;
}): Promise<Response> {
  const text = buildNoImageMessage(params.explanation);
  const lastMessage =
    params.persistenceMessages[params.persistenceMessages.length - 1];
  const persistedUser =
    lastMessage?.role === "user"
      ? extractUserContent(lastMessage as UIMessage)
      : {
          content: params.imagePrompt,
          parts: [{ type: "text", text: params.imagePrompt }],
        };
  await persistNoImageExchange({
    conversationId: params.conversationId,
    userContent: persistedUser.content,
    userParts: persistedUser.parts,
    assistantText: text,
    dbModelId: params.dbModelId,
    routingMetadata: { ...params.routingMetadata },
  });
  params.log.info("Image generation returned no image; returning the model's text", {
    conversationId: params.conversationId,
    requestId: params.requestId,
  });
  params.timer({ status: "success", reason: "no_image", conversationId: params.conversationId });
  return createNoImageResponse({
    text,
    conversationId: params.conversationId,
    conversationTitle: params.conversationTitle,
    isNewConversation: !params.existingConversationId,
    requestId: params.requestId,
    routingMetadata: { ...params.routingMetadata },
  });
}

/**
 * Format the Deep Research report body with optional citations.
 * Used for both the streamed message and the persisted DB content, keeping
 * the two representations in sync from a single source of truth.
 */
function formatDeepResearchReport(
  report: string,
  citations: Array<{ url: string; title?: string }>
): string {
  let body = report.trim();
  if (citations.length > 0) {
    body += '\n\n**Sources:**\n';
    body += citations
      .map((c, i) => `${i + 1}. [${c.title?.trim() || c.url}](${c.url})`)
      .join('\n');
  }
  return body;
}

/**
 * Keep a failed Deep Research turn readable after a reload (#1899, case 4).
 *
 * The user message is written before the research starts, so a failure that is
 * only streamed leaves the prompt with no reply the next time the conversation
 * loads. A failure of this write is logged, never thrown — the stream and the
 * research lease still have to unwind.
 */
async function persistDeepResearchFailure(
  params: DeepResearchResponseParams,
  text: string,
): Promise<void> {
  try {
    await params.persistAssistantMessage({
      conversationId: params.conversationId,
      text,
      finishReason: "error",
      dbModelId: params.dbModelId,
      metadata: { routing: params.routingMetadata, deepResearchFailed: true },
    });
  } catch (persistError) {
    params.log.error("Failed to persist Deep Research failure notice", {
      conversationId: params.conversationId,
      error:
        persistError instanceof Error
          ? persistError.message
          : String(persistError),
    });
  }
}

/** Everything `createDeepResearchResponse` and its helpers need for one run. */
interface DeepResearchResponseParams {
  prompt: string;
  modelId: string;
  dbModelId: number;
  conversationId: string;
  conversationTitle: string;
  isNewConversation: boolean;
  requestId: string;
  abortSignal: AbortSignal;
  routingMetadata: NexusRoutingMetadata;
  deepResearchLeaseId: string | null;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
  runDeepResearch: (typeof import("@/lib/ai/gemini-deep-research-service"))["runDeepResearch"];
  persistAssistantMessage: typeof saveAssistantMessage;
  createUIMessageStream: (typeof import("ai"))["createUIMessageStream"];
  createUIMessageStreamResponse: (typeof import("ai"))["createUIMessageStreamResponse"];
  releaseDeepResearch: (typeof import("@/lib/ai/deep-research-budget"))["releaseDeepResearch"];
}

function createDeepResearchResponse(params: DeepResearchResponseParams): Response {
  const messageId = `dr-${Date.now()}`;
  const headers = buildNexusStreamHeaders({
    requestId: params.requestId,
    routingMetadata: params.routingMetadata,
    conversationId: params.conversationId,
    conversationTitle: params.isNewConversation
      ? params.conversationTitle
      : undefined,
    extraHeaders: { "X-Deep-Research": "true" },
  });
  return params.createUIMessageStreamResponse({
    status: 200,
    headers,
    stream: params.createUIMessageStream({
      async execute({ writer }) {
        writer.write({ type: "text-start", id: messageId });
        writer.write({
          type: "text-delta",
          id: messageId,
          delta:
            "🔍 **Deep Research in progress** — this typically takes 5–15 minutes. " +
            "The full report will appear below when ready.\n\n",
        });
        let lastStatusEmitted = "";
        let streamEnded = false;
        try {
          const result = await params.runDeepResearch({
            prompt: params.prompt,
            modelId: params.modelId,
            abortSignal: params.abortSignal,
            onStatus: ({ message }) => {
              if (message === lastStatusEmitted) return;
              lastStatusEmitted = message;
              writer.write({
                type: "text-delta",
                id: messageId,
                delta: `_${message}_\n\n`,
              });
            },
          });
          const reportBody = formatDeepResearchReport(
            result.report,
            result.citations,
          );
          writer.write({
            type: "text-delta",
            id: messageId,
            delta: `\n---\n\n${reportBody}\n`,
          });
          try {
            await params.persistAssistantMessage({
              conversationId: params.conversationId,
              text: `🔍 **Deep Research Report**\n\n${reportBody}`,
              finishReason: "stop",
              dbModelId: params.dbModelId,
              metadata: { routing: params.routingMetadata },
            });
          } catch (error) {
            params.log.error("Failed to persist Deep Research message", {
              conversationId: params.conversationId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          writer.write({ type: "text-end", id: messageId });
          streamEnded = true;
          params.timer({
            status: "success",
            conversationId: params.conversationId,
            durationMs: result.durationMs,
          });
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          const errorType =
            error && typeof error === "object" && "type" in error
              ? (error as { type: string }).type
              : "UNKNOWN";
          params.log.error("Deep Research failed", {
            conversationId: params.conversationId,
            errType: errorType,
            message,
          });
          if (!streamEnded) {
            // #1899: the raw provider/tool message can carry request ids and
            // prompt fragments, and "An error occurred."-grade text tells the
            // user nothing. Say which kind of failure it was instead — and
            // persist it, or the prompt reloads with no reply under it at all
            // (the user message was saved before the research started).
            const notice = `\n\n**Research failed:** ${sanitizeStreamErrorMessage(error)}`;
            writer.write({
              type: "text-delta",
              id: messageId,
              delta: notice,
            });
            writer.write({ type: "text-end", id: messageId });
            await persistDeepResearchFailure(params, notice.trim());
          }
          params.timer({
            status: "error",
            conversationId: params.conversationId,
            errType: errorType,
          });
        } finally {
          if (params.deepResearchLeaseId) {
            await params
              .releaseDeepResearch(params.deepResearchLeaseId)
              .catch((error: unknown) => {
                params.log.error(
                  "Failed to release Deep Research concurrency lease",
                  {
                    leaseId: params.deepResearchLeaseId,
                    error:
                      error instanceof Error ? error.message : String(error),
                  },
                );
              });
          }
        }
      },
    }),
  });
}

/**
 * Handle Gemini Deep Research models (e.g. deep-research-preview-04-2026).
 *
 * These run via Google's Interactions API, not generateContent. Lifecycle is
 * minutes-long polling, so the response shape is:
 *   1. Immediately stream a heads-up message so the user knows we're working.
 *   2. Internally poll Google every 10 s; surface periodic progress as
 *      additional streamed lines (one per minute, kept terse to avoid noise).
 *   3. When the agent completes, stream the full markdown report + cited
 *      sources, then close.
 *   4. On failure, stream a user-readable error and close cleanly.
 *
 * The heavy lifting lives in lib/ai/gemini-deep-research-service.ts; this
 * function is just the SSE writer + DB persistence shim.
 */

async function handleDeepResearch(params: {
  messages: z.infer<typeof ChatRequestSchema>["messages"];
  modelConfig: { provider: string; model_id: string };
  modelId: string;
  dbModelId: number;
  userId: number;
  existingConversationId?: string;
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
  abortSignal: AbortSignal;
  routingMetadata: NexusRoutingMetadata;
}): Promise<Response> {
  const {
    messages,
    modelConfig,
    modelId,
    dbModelId,
    userId,
    existingConversationId,
    requestId,
    timer,
    log,
    abortSignal,
    routingMetadata,
  } = params;

  log.info("Deep Research model detected — using Interactions API", {
    modelId: modelConfig.model_id,
  });

  // Validate prompt BEFORE creating a conversation to avoid orphaned DB state.
  // extractImagePrompt extracts the last user message text — the name is
  // image-specific but the logic is generic ("get the last user message text").
  const prompt = extractImagePrompt(messages);
  if (!prompt) {
    return new Response(
      JSON.stringify({
        error: "Deep Research requires a text prompt",
        requestId,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }

  // Lazy imports keep the cold start of the standard chat path unchanged.
  const [
    { runDeepResearch },
    { saveAssistantMessage: persistAssistantMessage },
    { createUIMessageStream, createUIMessageStreamResponse },
    { reserveDeepResearch, releaseDeepResearch },
  ] = await Promise.all([
    import("@/lib/ai/gemini-deep-research-service"),
    import("./chat-helpers"),
    import("ai"),
    import("@/lib/ai/deep-research-budget"),
  ]);

  // Admission is deliberately before conversation creation and user-message
  // persistence. A denied request must not leave durable chat state, and every
  // failure before the stream takes ownership must release the active lease.
  const reservation = await reserveDeepResearch(userId);
  // OBSERVE-ONLY (2026-07-27, the CIO): the #1353 thresholds were set without
  // data on real consumption, so crossing one is telemetry, not a refusal.
  // A denial carries no leaseId, hence the nullable lease below.
  if (!reservation.allowed) {
    log.warn("Deep Research over threshold (observe-only — request allowed)", {
      requestId,
      reason: reservation.reason,
    });
  }
  const deepResearchLeaseId = reservation.allowed ? reservation.leaseId : null;

  // Conversation setup — same shape the standard flow uses, so the
  // conversation list, history, and resume work without special-casing.
  let convSetup: Awaited<ReturnType<typeof setupConversation>>;
  try {
    convSetup = await setupConversation({
      conversationIdValue: existingConversationId,
      messages,
      userId,
      provider: modelConfig.provider,
      modelId,
      requestId,
      log,
    });
    if ("error" in convSetup) {
      if (deepResearchLeaseId) await releaseDeepResearch(deepResearchLeaseId);
      return convSetup.error;
    }
    await persistLastUserMessage({
      conversationId: convSetup.conversationId,
      messages,
      dbModelId,
    });
  } catch (error) {
    if (deepResearchLeaseId)
      await releaseDeepResearch(deepResearchLeaseId).catch(
        (releaseError: unknown) => {
          log.error("Failed to release Deep Research pre-stream lease", {
            leaseId: deepResearchLeaseId,
            error:
              releaseError instanceof Error
                ? releaseError.message
                : String(releaseError),
          });
        },
      );
    throw error;
  }
  const { conversationId, conversationTitle } = convSetup;

  return createDeepResearchResponse({
    prompt,
    modelId: modelConfig.model_id,
    dbModelId,
    conversationId,
    conversationTitle,
    isNewConversation: !existingConversationId,
    requestId,
    abortSignal,
    routingMetadata,
    deepResearchLeaseId,
    timer,
    log,
    runDeepResearch,
    persistAssistantMessage,
    createUIMessageStream,
    createUIMessageStreamResponse,
    releaseDeepResearch,
  });
}

/**
 * Capability-based dispatch for non-streaming model paths. Returns the
 * Response when one of these handlers owns the request, or null when the
 * caller should continue down the standard streaming path.
 *
 * Extracted to keep POST() under the cyclomatic-complexity threshold and
 * to centralize the place where new "special" model classes get added.
 */
/**
 * Add `PREVIEW_DIAGNOSTICS_UNCONSUMED_HEADER` to `response` when the request
 * carried preview failures this turn never looked at (#1839).
 *
 * Returns the SAME response when there was nothing to report, so an ordinary turn
 * is untouched. Otherwise it rebuilds the response around the identical body —
 * `Response.headers` is immutable on a constructed response — preserving status and
 * every existing header, which matters because the bodies here stream.
 */
function markPreviewDiagnosticsUnconsumed(
  response: Response,
  diagnostics: WorkspacePreviewDiagnostics | undefined
): Response {
  if (!diagnostics || diagnostics.entries.length === 0) return response;
  const headers = new Headers(response.headers);
  headers.set(
    PREVIEW_DIAGNOSTICS_UNCONSUMED_HEADER,
    PREVIEW_DIAGNOSTICS_UNCONSUMED_VALUE
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function routeSpecialModel(params: {
  isImageGenerationModel: boolean;
  isDeepResearchModel: boolean;
  messages: z.infer<typeof ChatRequestSchema>['messages'];
  persistenceMessages: z.infer<typeof ChatRequestSchema>['messages'];
  attachmentReferences: NexusAttachmentReference[];
  modelConfig: { provider: string; model_id: string };
  modelId: string;
  dbModelId: number;
  userId: number;
  existingConversationId?: string;
  bindings: ConversationBindings;
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
  abortSignal: AbortSignal;
  routingMetadata: NexusRoutingMetadata;
}): Promise<Response | null> {
  if (params.isImageGenerationModel) {
    // Note: abortSignal is intentionally not forwarded to handleImageGeneration.
    // Image generation is a fast single-shot API call (seconds, not minutes),
    // so cancellation support is not needed. Deep Research is the only path
    // that requires abort propagation due to its 5–25 minute polling lifecycle.
    return handleImageGeneration({
      messages: params.messages,
      persistenceMessages: params.persistenceMessages,
      attachmentReferences: params.attachmentReferences,
      modelConfig: params.modelConfig,
      modelId: params.modelId,
      dbModelId: params.dbModelId,
      userId: params.userId,
      existingConversationId: params.existingConversationId,
      bindings: params.bindings,
      requestId: params.requestId,
      timer: params.timer,
      log: params.log,
      routingMetadata: params.routingMetadata,
    });
  }
  if (params.isDeepResearchModel) {
    return handleDeepResearch({
      messages: params.messages,
      modelConfig: params.modelConfig,
      modelId: params.modelId,
      dbModelId: params.dbModelId,
      userId: params.userId,
      existingConversationId: params.existingConversationId,
      requestId: params.requestId,
      timer: params.timer,
      log: params.log,
      abortSignal: params.abortSignal,
      routingMetadata: params.routingMetadata,
    });
  }
  return null;
}

type ValidationResult = {
  valid: true;
  data: z.infer<typeof ChatRequestSchema>;
} | {
  valid: false;
  error: Response;
};

/**
 * Validate request and return parsed data or error response
 */
function validateRequest(body: unknown, requestId: string, log: ReturnType<typeof createLogger>): ValidationResult {
  const result = ChatRequestSchema.safeParse(body);
  if (!result.success) {
    log.warn('Invalid request format', {
      errors: result.error.issues.map(issue => ({
        path: issue.path.join('.'),
        message: issue.message
      }))
    });
    return {
      valid: false,
      error: new Response(
        JSON.stringify({ error: 'Invalid request format', details: result.error.issues, requestId }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )
    };
  }
  return { valid: true, data: result.data };
}

/**
 * Validate conversation ID format
 */
function validateConversationId(id: string | undefined, requestId: string, log: ReturnType<typeof createLogger>): Response | null {
  if (!id) return null;

  const uuidValidation = z.string().uuid().safeParse(id);
  if (!uuidValidation.success) {
    log.warn('Invalid conversation ID format', { conversationId: id });
    return new Response(
      JSON.stringify({ error: 'Invalid conversation ID format', details: 'Conversation ID must be a valid UUID', requestId }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );
  }
  return null;
}

/**
 * Authenticate user and return user ID or error response
 */
async function authenticateUser(
  log: ReturnType<typeof createLogger>,
  timer: (data: Record<string, unknown>) => void
): Promise<{ userId: number; userRoleNames: string[]; session: { sub: string; idToken?: string } } | { error: Response }> {
  const session = await getServerSession();
  if (!session) {
    log.warn('Unauthorized request - no session');
    timer({ status: 'error', reason: 'unauthorized' });
    return { error: new Response('Unauthorized', { status: 401 }) };
  }

  const currentUser = await getCurrentUserAction();
  if (!currentUser.isSuccess) {
    log.error('Failed to get current user');
    return { error: new Response('Unauthorized', { status: 401 }) };
  }

  const userRoleNames = currentUser.data.roles.map(r => r.name);
  return { userId: currentUser.data.user.id, userRoleNames, session };
}

/**
 * Protect classifier traffic with the same K-12 guardrail boundary as
 * response-model traffic without rewriting the routing text.
 */
async function prepareRoutingText(text: string, sessionId: string): Promise<string> {
  if (!text.trim()) return text;
  const result = await getContentSafetyService().processInput(text, sessionId);
  if (!result.allowed) {
    throw new ContentSafetyBlockedError(
      result.blockedMessage || 'Content blocked by safety guardrails',
      result.blockedCategories || [],
      'input'
    );
  }
  return text;
}

async function resolveRequestRouting(args: {
  messages: z.infer<typeof ChatRequestSchema>['messages'];
  fallbackModelId: string;
  nexusMode: z.infer<typeof nexusExperienceModeSchema>;
  modelFamily: z.infer<typeof nexusModelFamilySchema>;
  manuallyEnabledConnectors: string[];
  manuallyEnabledTools: string[];
  bindingToolNames: string[];
  /** `itemType` of each canonical attachment on the latest message. */
  attachmentItemTypes: string[];
  userId: number;
  sessionId: string;
  existingConversationId?: string;
  workspace: NexusWorkspaceRoutingContext | null;
}): Promise<{
  routing: Awaited<ReturnType<typeof routeNexusRequest>>;
  specialRouteMessages: z.infer<typeof ChatRequestSchema>['messages'];
  protectedLatestUserText: string;
}> {
  const rawRoutingText = extractLatestUserText(
    args.messages as UIMessage[],
  );
  const protectedRoutingText = await prepareRoutingText(rawRoutingText, args.sessionId);
  const imageContext = await getImageRoutingContext({
    messages: args.messages,
    conversationId: args.existingConversationId,
    userId: args.userId,
  });
  const routing = await routeNexusRequest({
    text: protectedRoutingText,
    fallbackModelId: args.fallbackModelId,
    experienceMode: args.nexusMode,
    requestedFamily: args.nexusMode === 'advanced' ? args.modelFamily : 'auto',
    enabledConnectorIds: args.manuallyEnabledConnectors,
    enabledToolNames: args.manuallyEnabledTools,
    bindingToolNames: args.bindingToolNames,
    userId: args.userId,
    hasImageInput: imageContext.hasImageInput,
    hasOnlyImageAttachments: await hasOnlyImageAttachments({
      imageContext,
      attachmentItemTypes: args.attachmentItemTypes,
      conversationId: args.existingConversationId,
      userId: args.userId,
    }),
    hasPreviousGeneratedImage: imageContext.hasPreviousGeneratedImage,
    workspace: args.workspace,
  });
  return {
    routing,
    protectedLatestUserText: protectedRoutingText,
    specialRouteMessages: args.messages,
  };
}

/**
 * Get and validate model configuration
 */
async function getValidatedModelConfig(
  modelId: string,
  log: ReturnType<typeof createLogger>
): Promise<{
  modelConfig: NonNullable<Awaited<ReturnType<typeof getModelConfig>>>;
  dbModelId: number;
  isImageGenerationModel: boolean;
  isDeepResearchModel: boolean;
} | { error: Response }> {
  const modelConfig = await getModelConfig(modelId);
  if (!modelConfig) {
    log.error('Model not found', { modelId });
    return {
      error: new Response(
        JSON.stringify({ error: 'Selected model not found' }),
        { status: 404, headers: { 'Content-Type': 'application/json' } }
      )
    };
  }

  const dbModelId = modelConfig.id;
  // REV-PERF-002: derive capability flags from the row getModelConfig already
  // fetched — the previous getAIModelById(dbModelId) here was a second SELECT of the
  // identical ai_models row on every chat/image/deep-research request.
  const isImageGenerationModel = hasCapability(modelConfig.capabilities, 'imageGeneration');
  const isDeepResearchModel = hasCapability(modelConfig.capabilities, 'deepResearch');

  return { modelConfig, dbModelId, isImageGenerationModel, isDeepResearchModel };
}

/** Create a conversation or verify ownership of an existing one. */
// eslint-disable-next-line complexity -- Ownership plus durable project/skill identity checks must complete before any message write.
async function setupConversation(params: {
  conversationIdValue?: string;
  messages: z.infer<typeof ChatRequestSchema>['messages'];
  userId: number;
  provider: string;
  modelId: string;
  requestId: string;
  log: ReturnType<typeof createLogger>;
  projectId?: string;
  skillId?: string;
}): Promise<{
  conversationId: string;
  conversationTitle: string;
  created: boolean;
  skillId?: string;
} | { error: Response }> {
  const {
    conversationIdValue,
    messages,
    userId,
    provider,
    modelId,
    requestId,
    log,
    projectId,
    skillId: requestedSkillId,
  } = params;

  let conversationId = conversationIdValue || '';
  let conversationTitle = 'New Conversation';
  let created = false;
  let effectiveSkillId: string | undefined;

  if (requestedSkillId) {
    const approvedSkill = await getApprovedSkillSession(requestedSkillId);
    if (!approvedSkill) {
      log.warn("Rejected unavailable Nexus skill binding", {
        skillId: requestedSkillId,
        userId,
      });
      return {
        error: Response.json(
          {
            error: "The requested skill is no longer available",
            code: "SKILL_NOT_AVAILABLE",
            requestId,
          },
          { status: 409 }
        ),
      };
    }
  }

  if (!conversationId) {
    conversationTitle = generateConversationTitle(messages as UIMessage[]);
    const convResult = await createConversation({
      userId,
      provider,
      modelId,
      title: conversationTitle,
      projectId,
      skillId: requestedSkillId,
    });
    if ('error' in convResult) return convResult;
    conversationId = convResult.conversationId;
    created = true;
    effectiveSkillId = requestedSkillId;
  } else {
    // Verify the authenticated user owns this conversation before appending messages.
    // Without this check any authenticated user can inject messages into any conversation.
    const owned = await executeQuery(
      (db) => db
        .select({
          id: nexusConversations.id,
          projectId: nexusConversations.projectId,
          skillId: nexusConversations.skillId,
        })
        .from(nexusConversations)
        .where(and(
          eq(nexusConversations.id, conversationId),
          eq(nexusConversations.userId, userId)
        ))
        .limit(1),
      'verifyConversationOwnership'
    );
    if (!owned || owned.length === 0) {
      log.warn('Conversation ownership check failed — access denied', { conversationId, userId });
      return {
        error: new Response(
          JSON.stringify({ error: 'Conversation not found or access denied', requestId }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        )
      };
    }
    if (owned[0]?.projectId !== (projectId ?? null)) {
      log.warn('Conversation project binding check failed', {
        conversationId,
        userId,
        requestedProjectId: projectId,
      });
      return {
        error: new Response(
          JSON.stringify({ error: 'Conversation not found or access denied', requestId }),
          { status: 404, headers: { 'Content-Type': 'application/json' } }
        )
      };
    }
    const storedSkillId = owned[0]?.skillId ?? undefined;
    if (
      storedSkillId &&
      requestedSkillId &&
      storedSkillId !== requestedSkillId
    ) {
      log.warn("Conversation skill binding check failed", {
        conversationId,
        userId,
        storedSkillId,
        requestedSkillId,
      });
      return {
        error: Response.json(
          {
            error: "Conversation is bound to a different skill",
            code: "SKILL_BINDING_CONFLICT",
            requestId,
          },
          { status: 409 }
        ),
      };
    }
    effectiveSkillId = storedSkillId ?? requestedSkillId;
    if (!storedSkillId && requestedSkillId) {
      await executeQuery(
        (db) =>
          db
            .update(nexusConversations)
            .set({ skillId: requestedSkillId, updatedAt: new Date() })
            .where(
              and(
                eq(nexusConversations.id, conversationId),
                eq(nexusConversations.userId, userId)
              )
            ),
        "bindNexusConversationSkill"
      );
    }
  }

  return {
    conversationId,
    conversationTitle,
    created,
    skillId: effectiveSkillId,
  };
}

async function bindAttachmentReferencesOrError(params: {
  ownerId: number;
  conversationId: string;
  references: NexusAttachmentReference[];
  conversationCreated: boolean;
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
}): Promise<Response | null> {
  if (params.references.length === 0) return null;
  try {
    await bindNexusRequestAttachmentReferences({
      ownerId: params.ownerId,
      conversationId: params.conversationId,
      references: params.references,
      conversationCreated: params.conversationCreated,
    });
    return null;
  } catch (error) {
    params.log.warn("Nexus attachment binding rejected", {
      ownerId: params.ownerId,
      conversationId: params.conversationId,
      referenceCount: params.references.length,
    });
    if (error instanceof NexusAttachmentBindingCleanupError) {
      params.log.error("Failed to remove rejected empty Nexus conversation", {
        conversationId: params.conversationId,
        error: error.message,
      });
      params.timer({
        status: "error",
        reason: "attachment_binding_cleanup_failed",
      });
      return new Response(
        JSON.stringify({
          error: "Unable to attach repository content",
          requestId: params.requestId,
        }),
        {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }
      );
    }
    if (!(error instanceof NexusAttachmentBindingRejectedError)) throw error;
    params.timer({ status: "error", reason: "attachment_not_found" });
    return new Response(
      JSON.stringify({
        error: "Attachment not found or access denied",
        requestId: params.requestId,
      }),
      {
        status: 404,
        headers: { "Content-Type": "application/json" },
      }
    );
  }
}

async function preflightAttachmentReferencesOrError(params: {
  ownerId: number;
  messages: z.infer<typeof ChatRequestSchema>['messages'];
  inlineAttachmentCount: number;
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
}): Promise<
  | { preflight: NexusAttachmentRequestPreflight }
  | { error: Response }
> {
  try {
    const preflight = await preflightNexusAttachmentReferences({
      ownerId: params.ownerId,
      messages: params.messages,
      additionalAttachmentCount: params.inlineAttachmentCount,
    });
    if (preflight) return { preflight };
    params.timer({ status: "error", reason: "attachment_not_found" });
    return {
      error: new Response(
        JSON.stringify({
          error: "Attachment not found or access denied",
          requestId: params.requestId,
        }),
        {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }
      ),
    };
  } catch (error) {
    if (!(error instanceof NexusAttachmentTurnLimitError)) throw error;
    params.timer({ status: "error", reason: "attachment_limit" });
    return {
      error: new Response(
        JSON.stringify({
          error: error.message,
          requestId: params.requestId,
        }),
        {
          status: 400,
          headers: { "Content-Type": "application/json" },
        }
      ),
    };
  }
}

function canonicalizeInlineAttachmentsOrError(params: {
  messages: z.infer<typeof ChatRequestSchema>['messages'];
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
}):
  | {
      messages: z.infer<typeof ChatRequestSchema>['messages'];
      inlineAttachmentCount: number;
    }
  | { error: Response } {
  try {
    const canonical = canonicalizeInlineAttachmentMessages(params.messages);
    return {
      messages: canonical.messages,
      inlineAttachmentCount: canonical.inlineAttachmentCount,
    };
  } catch (error) {
    if (!(error instanceof NexusInlineAttachmentValidationError)) throw error;
    params.log.warn('Invalid inline attachment payload rejected', {
      reason: error.message,
    });
    params.timer({ status: 'error', reason: 'invalid_inline_attachment' });
    return {
      error: new Response(
        JSON.stringify({
          error: 'Invalid inline attachment payload',
          requestId: params.requestId,
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      ),
    };
  }
}

async function persistLastUserMessage(params: {
  conversationId: string;
  messages: z.infer<typeof ChatRequestSchema>['messages'];
  dbModelId: number;
}): Promise<void> {
  const { conversationId, messages, dbModelId } = params;
  // Guard against truly empty messages (no parts, no content)
  // while preserving attachment-only turns. The guard checks the ORIGINAL message
  // from the client (which includes file/attachment parts), not the extracted content.
  // extractUserContent() only serializes text/image parts, so attachment-only messages
  // arrive at saveUserMessage with content='' and parts=[] — but they ARE still saved
  // because hasOriginalContent is true (the original message had file parts).
  const lastMessage = messages[messages.length - 1];
  if (lastMessage && lastMessage.role === 'user') {
    const hasOriginalContent = (lastMessage.parts && lastMessage.parts.length > 0) ||
      (typeof lastMessage.content === 'string' && lastMessage.content.trim().length > 0) ||
      (Array.isArray(lastMessage.content) && lastMessage.content.length > 0);

    if (hasOriginalContent) {
      const { content, parts } = extractUserContent(lastMessage as UIMessage);
      await saveUserMessage({ conversationId, content, parts, dbModelId });
    }
  }
}

/**
 * Resolve MCP connector tools for all enabled connectors (parallel fetch). Pure:
 * returns the resolved results and the list of connector IDs that failed, without
 * mutating any caller-supplied array. Extracted from POST to keep the route
 * handler's cyclomatic complexity within bounds.
 */
async function resolveConnectorTools(params: {
  enabledConnectors: string[];
  userId: number;
  userRoleNames: string[];
  idToken?: string;
  log: ReturnType<typeof createLogger>;
}): Promise<{ resolved: McpConnectorToolsResult[]; failedIds: string[] }> {
  const { enabledConnectors, userId, userRoleNames, idToken, log } = params;
  const resolved: McpConnectorToolsResult[] = [];
  const failedIds: string[] = [];
  if (enabledConnectors.length === 0) return { resolved, failedIds };

  log.info('Resolving MCP connector tools', { connectorCount: enabledConnectors.length });
  const connectorOptions = idToken ? { idToken } : undefined;
  const results = await Promise.allSettled(
    enabledConnectors.map(serverId => getConnectorTools(serverId, userId, userRoleNames, connectorOptions))
  );
  for (const [i, result] of results.entries()) {
    if (result.status === 'fulfilled') {
      resolved.push(result.value);
    } else {
      failedIds.push(enabledConnectors[i]);
      log.warn('Failed to resolve connector tools', {
        serverId: enabledConnectors[i],
        error: result.reason instanceof Error ? result.reason.message : String(result.reason)
      });
    }
  }
  log.info('MCP connector tools resolved', {
    requested: enabledConnectors.length,
    resolved: resolved.length,
    failed: failedIds.length,
    totalTools: resolved.reduce((sum, r) => sum + Object.keys(r.tools).length, 0)
  });
  return { resolved, failedIds };
}

/**
 * Scope-gate built-in (AI SDK) tools via the unified tool catalog (#924). The
 * client-supplied `enabledTools` is untrusted; the catalog drops any AI SDK tool
 * the caller's role-derived scopes don't permit. Uncataloged tool names pass
 * through unchanged (downstream model-capability filtering still applies).
 */
async function scopeFilterEnabledTools(
  enabledTools: string[],
  userRoleNames: string[],
  log: ReturnType<typeof createLogger>
): Promise<string[]> {
  const callerScopes = getScopesForRoles(userRoleNames);
  const scoped = await toolCatalogInstance.filterAiSdkToolNames(enabledTools, callerScopes);
  if (scoped.length !== enabledTools.length) {
    log.info('Tool catalog filtered enabled tools by scope', {
      requested: enabledTools.length,
      allowed: scoped.length,
    });
  }
  return scoped;
}

function assertAutomaticToolsAvailable(
  automaticToolNames: string[],
  availableToolNames: string[]
): void {
  const available = new Set(availableToolNames);
  if (automaticToolNames.some(toolName => !available.has(toolName))) {
    throw new NexusSpecialistUnavailableError(
      'web-search',
      'Web search is not available for your account or the currently loaded skill. Ask an administrator to enable the Web Search tool.'
    );
  }
}

async function scopeRoutedEnabledTools(args: {
  manuallyEnabledToolNames: string[];
  automaticToolNames: string[];
  userRoleNames: string[];
  log: ReturnType<typeof createLogger>;
}): Promise<string[]> {
  const requested = mergeRoutedToolNames(
    args.manuallyEnabledToolNames,
    args.automaticToolNames
  );
  const scoped = await scopeFilterEnabledTools(requested, args.userRoleNames, args.log);
  assertAutomaticToolsAvailable(args.automaticToolNames, scoped);
  return scoped;
}

/**
 * Load the session's bound skill (#925 AC#4/#6 — epic #922 completion audit).
 * Returns the approved skill's session data (allowed-tools pin + name + s3Key)
 * plus its SKILL.md instructions, or null when no skill is bound or the id is
 * unknown/unapproved (callers must then neither loosen tools nor inject
 * instructions). The SKILL.md read is best-effort: a missing artifact still
 * enforces the pin, it just injects nothing.
 */
async function loadBoundSkill(
  skillId: string | undefined,
  log: ReturnType<typeof createLogger>
): Promise<(ApprovedSkillSession & { instructions: string | null }) | null> {
  if (!skillId) return null;
  const session = await getApprovedSkillSession(skillId);
  if (!session) {
    log.warn('Session bound to unknown/unapproved skill; not enforcing tool pin', { skillId });
    return null;
  }
  const instructions = await readSkillMarkdown(session.s3Key);
  if (instructions === null) {
    log.warn('Bound skill has no readable SKILL.md; enforcing pin without instructions', {
      skillId,
    });
  }
  return { ...session, instructions };
}

/**
 * Apply a bound skill's session binding over the already-scope-filtered tool
 * list (#925 — epic #922 completion audit): intersect the built-in tools with
 * the skill's `allowed-tools`, filter the MCP connector tool sets by the same
 * pin (leaving connectors unpinned let a skill-bound session call any external
 * tool), and surface the skill's SKILL.md for system-prompt injection. With no
 * skillId (or an unknown/unapproved one) everything passes through unchanged.
 */
async function applySkillSessionBinding(args: {
  scopedEnabledTools: string[];
  connectorToolResults: McpConnectorToolsResult[];
  skillId: string | undefined;
  log: ReturnType<typeof createLogger>;
}): Promise<{
  scopedEnabledTools: string[];
  effectiveConnectorToolResults: McpConnectorToolsResult[];
  skillInstructions: string | undefined;
  skillName: string | undefined;
  /**
   * The bound skill's `allowed-tools` pin (empty = no pin / no skill). Callers
   * apply it to ANY additional tool set they add after this binding — e.g. the
   * workspace content tools (§1087) — so a restrictive skill can't be widened by
   * opening a workspace (PR #1136 review, codex P2).
   */
  skillAllowedTools: string[];
  skillRepositoryIds: number[];
}> {
  const { connectorToolResults, skillId, log } = args;
  const boundSkill = await loadBoundSkill(skillId, log);
  if (!boundSkill) {
    return {
      scopedEnabledTools: args.scopedEnabledTools,
      effectiveConnectorToolResults: connectorToolResults,
      skillInstructions: undefined,
      skillName: undefined,
      skillAllowedTools: [],
      skillRepositoryIds: [],
    };
  }
  const scopedEnabledTools = intersectSkillAllowedTools(
    args.scopedEnabledTools,
    boundSkill.allowedTools
  );
  const effectiveConnectorToolResults = filterConnectorToolsByPin(
    connectorToolResults,
    boundSkill.allowedTools
  );
  log.info('Skill session binding applied', {
    skillId,
    toolsBefore: args.scopedEnabledTools.length,
    toolsAfter: scopedEnabledTools.length,
    connectorToolsAfter: effectiveConnectorToolResults.reduce(
      (n, r) => n + Object.keys(r.tools).length,
      0
    ),
    hasInstructions: boundSkill.instructions !== null,
  });
  return {
    scopedEnabledTools,
    effectiveConnectorToolResults,
    skillInstructions: boundSkill.instructions ?? undefined,
    skillName: boundSkill.name,
    skillAllowedTools: boundSkill.allowedTools,
    skillRepositoryIds: boundSkill.repositoryIds,
  };
}

/**
 * Apply a bound skill's `allowed-tools` pin to the workspace content tools
 * (§1087 — PR #1136 review): with a non-empty pin, keep only workspace tools the
 * skill explicitly allows (by tool name); an empty pin (no skill / unpinned)
 * leaves them untouched. Prevents a restrictive skill from being silently widened
 * with document/artifact-edit tools just because a workspace is open.
 */
function filterWorkspaceToolsBySkillPin(
  tools: ToolSet | undefined,
  skillAllowedTools: string[]
): ToolSet | undefined {
  if (!tools || skillAllowedTools.length === 0) return tools;
  const allowedNames = intersectSkillAllowedTools(Object.keys(tools), skillAllowedTools);
  const allowed = new Set(allowedNames);
  return Object.fromEntries(
    Object.entries(tools).filter(([name]) => allowed.has(name))
  ) as ToolSet;
}

/**
 * Bind the open-workspace content tools for the chat request (Atrium §1087), or
 * null when no workspace is open. Extracted so POST stays under the complexity
 * budget; `buildWorkspaceChatTools` already canView/canEdit-gates and returns
 * null on a bad/unviewable id.
 */
async function bindWorkspaceTools(
  workspaceId: string | undefined,
  userId: number,
  requestId: string,
  resolved: ResolvedWorkspace | null,
  previewDiagnostics: WorkspacePreviewDiagnostics | undefined
): Promise<Awaited<ReturnType<typeof buildWorkspaceChatTools>>> {
  // `resolved` is this same object, already fetched for routing earlier in the
  // request (#1786), and it is the ONLY resolution this turn may bind from.
  // When routing's lookup failed, the PSD Data attach and the do-not-guess
  // guidance were both decided from "no workspace"; re-resolving here and
  // succeeding would hand the model edit tools with neither safeguard. A
  // transient failure costs one turn without workspace tools instead.
  if (!workspaceId || !resolved) return null;
  return buildWorkspaceChatTools({
    workspaceIdOrSlug: workspaceId,
    userId,
    requestId,
    preloaded: { requester: resolved.requester, object: resolved.object },
    previewDiagnostics,
  });
}

/**
 * Bind the §1087 workspace tools AND apply the bound skill's allowed-tools pin to
 * them, returning the (possibly empty) tool set + the matching prompt fragment.
 * Extracted so POST stays under the complexity budget (PR #1136 review).
 */
async function bindWorkspaceToolsForChat(args: {
  workspaceId: string | undefined;
  userId: number;
  requestId: string;
  skillAllowedTools: string[];
  resolvedWorkspace: ResolvedWorkspace | null;
  /** #1787: the preview failures the client observed since the last turn. */
  previewDiagnostics: WorkspacePreviewDiagnostics | undefined;
  /** False for a model without function calling: no tool is usable this turn. */
  modelCanCallTools: boolean;
}): Promise<{
  workspaceTools: ToolSet | undefined;
  workspacePromptFragment: string | undefined;
  workspacePreviewDiagnosticsFragment: string | undefined;
}> {
  const workspace = await bindWorkspaceTools(
    args.workspaceId,
    args.userId,
    args.requestId,
    args.resolvedWorkspace,
    args.previewDiagnostics
  );
  const workspaceTools = filterWorkspaceToolsBySkillPin(workspace?.tools, args.skillAllowedTools);
  // Drop the object description when the pin filtered every workspace tool away,
  // or when the model cannot call functions at all: either way it promises
  // tools (read_workspace_content, update_workspace_artifact) the model cannot
  // use, and would contradict the preview-failure block below, which is told
  // those tools are unavailable.
  const hasTools = !!workspaceTools && Object.keys(workspaceTools).length > 0;
  return {
    workspaceTools,
    workspacePromptFragment:
      hasTools && args.modelCanCallTools ? workspace?.systemPromptFragment : undefined,
    // #1839: NOT gated on `hasTools`. A model that can no longer fix the artifact
    // can still tell the user their preview is broken, which beats answering "I
    // can't see your browser" — the failure reached the server either way, and
    // the client already emptied its buffer to send it. The renderer is told
    // which tools are USABLE — surviving the pin is not enough when the model
    // cannot call functions at all — so it never points at a tool it cannot use.
    workspacePreviewDiagnosticsFragment: workspace?.renderPreviewDiagnosticsPrompt?.({
      readToolAvailable: args.modelCanCallTools && !!workspaceTools?.read_workspace_content,
      updateToolAvailable: args.modelCanCallTools && !!workspaceTools?.update_workspace_artifact,
    }),
  };
}

async function resolveChatProjectBinding(input: {
  requestedProjectId?: string;
  conversationId?: string;
  userId: number;
  requestId: string;
  log: ReturnType<typeof createLogger>;
}): Promise<
  | {
      projectId: string;
      name: string;
      instructions: string;
      repositoryIds: number[];
    }
  | null
  | { error: Response }
> {
  let projectId = input.requestedProjectId;
  if (!projectId && input.conversationId) {
    const conversationId = input.conversationId;
    const [conversation] = await executeQuery(
      (db) =>
        db
          .select({ projectId: nexusConversations.projectId })
          .from(nexusConversations)
          .where(
            and(
              eq(nexusConversations.id, conversationId),
              eq(nexusConversations.userId, input.userId)
            )
          )
          .limit(1),
      "resolveNexusConversationProject"
    );
    projectId = conversation?.projectId ?? undefined;
  }
  if (!projectId) return null;
  try {
    const context = await resolveNexusProjectChatContext({
      projectId,
      userId: input.userId,
    });
    return { projectId, ...context };
  } catch (error) {
    if (!(error instanceof NexusProjectAccessError)) throw error;
    input.log.warn("Nexus project binding denied", {
      userId: input.userId,
      projectId,
    });
    return {
      error: new Response(
        JSON.stringify({
          error: "Project not found or access denied",
          requestId: input.requestId,
        }),
        { status: 404, headers: { "Content-Type": "application/json" } }
      ),
    };
  }
}

type ChatRequestData = z.infer<typeof ChatRequestSchema>;
type ChatMessages = ChatRequestData['messages'];
type ChatSession = { sub: string; idToken?: string };
type SuccessfulProjectBinding = Exclude<
  Awaited<ReturnType<typeof resolveChatProjectBinding>>,
  { error: Response }
>;

/** The request's Project, Skill and picked repositories, for turn setup. */
interface ConversationBindings {
  projectBinding: SuccessfulProjectBinding;
  skillId?: string;
  requestedRepositoryIds?: number[];
}

function conversationBindingsOf(prepared: PreparedChatRequest): ConversationBindings {
  return {
    projectBinding: prepared.projectBinding,
    skillId: prepared.skillId,
    requestedRepositoryIds: prepared.validationData.repositoryIds,
  };
}

interface PreparedChatRequest {
  validationData: ChatRequestData;
  conversationIdValue?: string;
  enabledTools: string[];
  manuallyEnabledConnectors: string[];
  skillId?: string;
  workspaceId?: string;
  /**
   * The open workspace object, resolved once for ROUTING (#1786) and reused to
   * bind the §1087 content tools later in the same request. Null when none is
   * open or it is not viewable.
   */
  workspace: ResolvedWorkspace | null;
  userId: number;
  userRoleNames: string[];
  session: ChatSession;
  projectBinding: SuccessfulProjectBinding;
  attachmentPreflight: NexusAttachmentRequestPreflight;
  safePersistenceMessages: ChatMessages;
  safeModelMessages: ChatMessages;
  routingEnabledTools: string[];
  routingBindingTools: string[];
}

type PreparedChatResult =
  | { ok: true; context: PreparedChatRequest }
  | { ok: false; response: Response };

type ValidatedModelConfig = Exclude<
  Awaited<ReturnType<typeof getValidatedModelConfig>>,
  { error: Response }
>;
type SuccessfulConversationSetup = Exclude<
  Awaited<ReturnType<typeof setupConversation>>,
  { error: Response }
>;

interface ResolvedChatRequest {
  routing: Awaited<ReturnType<typeof resolveRequestRouting>>['routing'];
  modelId: string;
  enabledConnectors: string[];
  catalogScopedEnabledTools: string[];
  modelConfig: ValidatedModelConfig['modelConfig'];
  dbModelId: number;
  messagesWithParts: UIMessage[];
  persistenceMessagesWithParts: UIMessage[];
  protectedLatestUserText: string;
}

type ResolvedChatResult =
  | { ok: true; context: ResolvedChatRequest }
  | { ok: false; response: Response };

interface ConversationRepositoryContext {
  lightweightMessages: UIMessage[];
  attachmentTools: ToolSet;
  projectTools: ToolSet;
  conversationTools: ToolSet;
  durableRepositoryIds: number[];
}

type ConversationRepositoryResult =
  | { ok: true; context: ConversationRepositoryContext }
  | { ok: false; response: Response };

/** Routing tools for this turn; see `splitRoutingToolNames`. */
async function buildRoutingEnabledTools(params: {
  conversationId?: string;
  userId: number;
  attachmentPreflight: NexusAttachmentRequestPreflight;
  enabledTools: string[];
  hasProjectBinding: boolean;
  hasSkillBinding: boolean;
  skillId?: string;
  /** This request's picker selection; undefined when the client sent none. */
  requestedRepositoryIds?: number[];
}): Promise<{ tools: string[]; bindingTools: string[] }> {
  const requestedRepositoryIds = params.requestedRepositoryIds ?? [];
  const attachmentRepositoryIds = params.conversationId
    ? await resolveNexusConversationRepositoryIds({
        ownerId: params.userId,
        conversationId: params.conversationId,
      })
    : [];
  const requiresAttachmentTools =
    attachmentRepositoryIds.length > 0 ||
    params.attachmentPreflight.requiresAttachmentTools;
  const durableBindings = params.conversationId
    ? await getConversationRepositoryBindings({
        conversationId: params.conversationId,
        userId: params.userId,
      })
    : [];
  const hasDurableRepositoryBinding =
    durableBindings.length > 0 ||
    requestedRepositoryIds.length > 0 ||
    params.hasProjectBinding ||
    params.hasSkillBinding;
  return splitRoutingToolNames({
    enabledTools: params.enabledTools,
    requiresAttachmentTools,
    hasDurableRepositoryBinding,
    requestedRepositoryIds: params.requestedRepositoryIds,
    hasStoredDirectBinding: durableBindings.some(
      (binding) => binding.source === "direct",
    ),
    hasProjectBinding: params.hasProjectBinding,
    hasSkillBinding: params.hasSkillBinding,
    skillPinnedTools: await skillPinnedTools({
      skillId: params.skillId,
      conversationId: params.conversationId,
      userId: params.userId,
    }),
  });
}

/**
 * The `allowed-tools` of the Skill this turn runs under, from the approved
 * skill record. After the first turn the client drops `skillId` from the URL
 * but keeps sending the pinned tools, so the conversation's STORED skill is
 * used when the request names none — otherwise those tools look hand-picked
 * again and an image request goes back to a text model. Used only to tell
 * pinned tools from picked ones; it adds no tool to the turn.
 */
async function skillPinnedTools(params: {
  skillId?: string;
  conversationId?: string;
  userId: number;
}): Promise<string[]> {
  let skillId = params.skillId;
  if (!skillId && params.conversationId) {
    const conversationId = params.conversationId;
    const rows = await executeQuery(
      (db) =>
        db
          .select({ skillId: nexusConversations.skillId })
          .from(nexusConversations)
          .where(
            and(
              eq(nexusConversations.id, conversationId),
              eq(nexusConversations.userId, params.userId),
            ),
          )
          .limit(1),
      "routingStoredConversationSkill",
    );
    skillId = rows[0]?.skillId ?? undefined;
  }
  if (!skillId) return [];
  return (await getApprovedSkillSession(skillId))?.allowedTools ?? [];
}

async function prepareChatRequest(params: {
  req: Request;
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
}): Promise<PreparedChatResult> {
  const body = await params.req.json();
  const validation = validateRequest(body, params.requestId, params.log);
  if (!validation.valid) return { ok: false, response: validation.error };
  const data = validation.data;
  const conversationIdValue = data.conversationId || undefined;
  const conversationError = validateConversationId(
    conversationIdValue,
    params.requestId,
    params.log,
  );
  if (conversationError) {
    return { ok: false, response: conversationError };
  }
  params.log.info(
    "Request parsed",
    sanitizeForLogging({
      messageCount: data.messages.length,
      fallbackModelId: data.modelId,
      nexusMode: data.nexusMode,
      modelFamily: data.modelFamily,
      hasConversationId: !!conversationIdValue,
      enabledTools: data.enabledTools ?? [],
    }),
  );
  const auth = await authenticateUser(params.log, params.timer);
  if ("error" in auth) return { ok: false, response: auth.error };

  const canonical = canonicalizeInlineAttachmentsOrError({
    messages: data.messages,
    requestId: params.requestId,
    timer: params.timer,
    log: params.log,
  });
  if ("error" in canonical) {
    return { ok: false, response: canonical.error };
  }
  const projectBinding = await resolveChatProjectBinding({
    requestedProjectId: data.projectId,
    conversationId: conversationIdValue,
    userId: auth.userId,
    requestId: params.requestId,
    log: params.log,
  });
  if (projectBinding && "error" in projectBinding) {
    return { ok: false, response: projectBinding.error };
  }
  const preflight = await preflightAttachmentReferencesOrError({
    ownerId: auth.userId,
    messages: canonical.messages,
    inlineAttachmentCount: canonical.inlineAttachmentCount,
    requestId: params.requestId,
    timer: params.timer,
  });
  if ("error" in preflight) {
    return { ok: false, response: preflight.error };
  }
  const prepared = prepareRepositoryAttachmentMessages(
    canonical.messages as UIMessage[],
    preflight.preflight.resolutions.map((resolution) => ({
      bindingId: resolution.bindingId,
      itemId: resolution.itemId,
      name: resolution.itemName,
    })),
  );
  const enabledTools = data.enabledTools ?? [];
  const routingTools = await buildRoutingEnabledTools({
    conversationId: conversationIdValue,
    userId: auth.userId,
    attachmentPreflight: preflight.preflight,
    enabledTools,
    hasProjectBinding: !!projectBinding,
    hasSkillBinding: !!data.skillId,
    skillId: data.skillId,
    requestedRepositoryIds: data.repositoryIds,
  });
  // #1786: routing needs to know an artifact is open BEFORE the classifier runs,
  // so a follow-up like "add a school dropdown" keeps the PSD Data tools. The
  // whole resolution is kept so the §1087 tool binding later in this same
  // request reuses it instead of resolving the object a second time.
  const workspaceId = await workspaceIdForTurn({
    requestedWorkspaceId: data.workspaceId,
    restoreBoundWorkspace: data.restoreBoundWorkspace === true,
    conversationId: conversationIdValue,
    userId: auth.userId,
    requestId: params.requestId,
  });
  const workspace = await resolveWorkspace({
    workspaceIdOrSlug: workspaceId,
    userId: auth.userId,
    requestId: params.requestId,
  });
  // An inline image no model can read (an iPhone HEIC from before attach-time
  // conversion) would fail this turn and every later one, because the client
  // resends the whole history. Swap it for a text note in what the MODEL sees;
  // `safePersistenceMessages` keeps the original part.
  const modelImages = replaceUnsupportedImageParts(prepared.modelMessages as UIMessage[]);
  if (modelImages.replaced > 0) {
    params.log.warn("Replaced unsupported inline image parts in model history", {
      replaced: modelImages.replaced,
      conversationId: conversationIdValue,
    });
  }
  return {
    ok: true,
    context: {
      validationData: data,
      conversationIdValue,
      enabledTools,
      manuallyEnabledConnectors: data.enabledConnectors ?? [],
      skillId: data.skillId,
      workspaceId,
      workspace,
      userId: auth.userId,
      userRoleNames: auth.userRoleNames,
      session: auth.session,
      projectBinding,
      attachmentPreflight: preflight.preflight,
      safePersistenceMessages: prepared.messages as ChatMessages,
      // #1791 finding 7: drop superseded artifact/document sources — and, since
      // #1898, the bodies of earlier generated documents — from what the MODEL
      // sees. `safePersistenceMessages` above keeps them, so the thread still
      // reloads byte-for-byte; only the re-sent history shrinks.
      safeModelMessages: pruneStaleWorkspaceToolPayloads(
        modelImages.messages
      ) as ChatMessages,
      routingEnabledTools: routingTools.tools,
      routingBindingTools: routingTools.bindingTools,
    },
  };
}

function createSpecialModelCompatibilityError(params: {
  isDeepResearchModel: boolean;
  hasAttachmentReferences: boolean;
  hasProjectBinding: boolean;
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
}): Response | null {
  if (
    params.isDeepResearchModel &&
    (params.hasAttachmentReferences || params.hasProjectBinding)
  ) {
    params.timer({
      status: "error",
      reason: "deep_research_attachment_unsupported",
    });
    return new Response(
      JSON.stringify({
        error:
          "Deep Research does not support repository-backed project content. Choose a chat model for this request.",
        requestId: params.requestId,
      }),
      { status: 400, headers: { "Content-Type": "application/json" } },
    );
  }
  return null;
}

async function resolveChatModel(params: {
  prepared: PreparedChatRequest;
  abortSignal: AbortSignal;
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
}): Promise<ResolvedChatResult> {
  const { prepared, requestId, timer, log } = params;
  const {
    routing,
    specialRouteMessages,
    protectedLatestUserText,
  } = await resolveRequestRouting({
    messages: prepared.safeModelMessages,
    fallbackModelId: prepared.validationData.modelId,
    nexusMode: prepared.validationData.nexusMode,
    modelFamily: prepared.validationData.modelFamily,
    manuallyEnabledConnectors: prepared.manuallyEnabledConnectors,
    manuallyEnabledTools: prepared.routingEnabledTools,
    bindingToolNames: prepared.routingBindingTools,
    attachmentItemTypes: prepared.attachmentPreflight.resolutions.map((r) => r.itemType),
    userId: prepared.userId,
    sessionId: prepared.session.sub,
    existingConversationId: prepared.conversationIdValue,
    workspace: prepared.workspace?.context ?? null,
  });
  const modelId = routing.modelId;
  const catalogScopedEnabledTools = await scopeRoutedEnabledTools({
    manuallyEnabledToolNames: prepared.enabledTools,
    automaticToolNames: routing.automaticToolNames,
    userRoleNames: prepared.userRoleNames,
    log,
  });
  const modelResult = await getValidatedModelConfig(modelId, log);
  if ("error" in modelResult) {
    return { ok: false, response: modelResult.error };
  }
  const {
    modelConfig,
    dbModelId,
    isImageGenerationModel,
    isDeepResearchModel,
  } = modelResult;
  log.info(
    "Model configured",
    sanitizeForLogging({
      provider: modelConfig.provider,
      modelId: modelConfig.model_id,
      dbId: dbModelId,
      isImageGeneration: isImageGenerationModel,
      isDeepResearch: isDeepResearchModel,
    }),
  );
  if (!(await userCanAccessResource(prepared.userId, "model", dbModelId))) {
    log.warn("Forbidden model for user", {
      userId: prepared.userId,
      dbModelId,
      modelId: modelConfig.model_id,
    });
    timer({ status: "error", reason: "forbidden_model" });
    return {
      ok: false,
      response: new Response(
        JSON.stringify({
          success: false,
          message: "You do not have access to this model",
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    };
  }
  const inlineSafetyResult = await scanCanonicalInlineAttachments({
    messages: convertMessagesToPartsFormat(
      prepared.safeModelMessages as UIMessage[],
    ),
    sessionId: prepared.session.sub,
    safetyProcessor: getContentSafetyService(),
    onFailure: (error) => {
      log.error(
        "Pre-flight attachment privacy scan failed — attachment quarantined",
        {
          requestId,
          error: error instanceof Error ? error.message : "Unknown error",
        },
      );
    },
  });
  const persistenceMessagesWithParts = applyProcessedInlineAttachmentValues(
    convertMessagesToPartsFormat(
      prepared.safePersistenceMessages as UIMessage[],
    ),
    inlineSafetyResult.processedValues,
  );
  const specialRouteMessagesWithParts = applyProcessedInlineAttachmentValues(
    convertMessagesToPartsFormat(specialRouteMessages as UIMessage[]),
    inlineSafetyResult.processedValues,
  );
  const compatibilityError = createSpecialModelCompatibilityError({
    isDeepResearchModel,
    hasAttachmentReferences: prepared.attachmentPreflight.references.length > 0,
    hasProjectBinding: !!prepared.projectBinding,
    requestId,
    timer,
  });
  if (compatibilityError) {
    return { ok: false, response: compatibilityError };
  }
  const specialRoute = await routeSpecialModel({
    isImageGenerationModel,
    isDeepResearchModel,
    messages: specialRouteMessagesWithParts as ChatMessages,
    persistenceMessages: persistenceMessagesWithParts as ChatMessages,
    attachmentReferences: prepared.attachmentPreflight.references,
    modelConfig,
    modelId,
    dbModelId,
    userId: prepared.userId,
    existingConversationId: prepared.conversationIdValue,
    bindings: conversationBindingsOf(prepared),
    requestId,
    timer,
    log,
    abortSignal: params.abortSignal,
    routingMetadata: routing.metadata,
  });
  if (specialRoute) {
    // #1839: an image-generation or Deep Research turn returns here, long before
    // the workspace tools or the preview-failure block are built — so this turn
    // consumed nothing, while the client already EMPTIED its one-shot buffer to
    // send it. Tell the client to put the entries back, or the next ordinary turn
    // (the one that could actually fix the artifact) has no record of the failure
    // unless the preview happens to hit it again. (PR #1842 review, Codex P2.)
    return {
      ok: false,
      response: markPreviewDiagnosticsUnconsumed(
        specialRoute,
        prepared.validationData.workspacePreviewDiagnostics
      ),
    };
  }
  return {
    ok: true,
    context: {
      routing,
      modelId,
      enabledConnectors: routing.connectorIds,
      catalogScopedEnabledTools,
      modelConfig,
      dbModelId,
      messagesWithParts: inlineSafetyResult.messages,
      persistenceMessagesWithParts,
      protectedLatestUserText,
    },
  };
}

/**
 * Store the conversation's durable repository bindings: the user's direct
 * picks, its Project's repositories, and its Skill's. Later turns route and
 * search from these rows, so every path that runs a turn must write them —
 * an image turn that skipped this left an image-first Skill or Project
 * conversation with nothing to search on its next text turn.
 *
 * Returns an error response for a binding the user can fix; rethrows
 * anything else.
 */
async function persistConversationRepositoryBindings(params: {
  conversationId: string;
  userId: number;
  requestedRepositoryIds?: number[];
  projectBinding: SuccessfulProjectBinding;
  skillId?: string;
  requestId: string;
}): Promise<Response | null> {
  try {
    if (params.requestedRepositoryIds !== undefined) {
      await replaceConversationRepositoryBindings({
        conversationId: params.conversationId,
        userId: params.userId,
        repositoryIds: params.requestedRepositoryIds,
        source: "direct",
      });
    }
    if (params.projectBinding) {
      await replaceConversationRepositoryBindings({
        conversationId: params.conversationId,
        userId: params.userId,
        repositoryIds: params.projectBinding.repositoryIds,
        source: "project",
        sourceId: params.projectBinding.projectId,
      });
    }
    if (params.skillId) {
      const skill = await getApprovedSkillSession(params.skillId);
      if (!skill) {
        return Response.json(
          {
            error: "The skill bound to this conversation is unavailable",
            code: "SKILL_NOT_AVAILABLE",
            requestId: params.requestId,
          },
          { status: 409 }
        );
      }
      await replaceConversationRepositoryBindings({
        conversationId: params.conversationId,
        userId: params.userId,
        repositoryIds: skill.repositoryIds,
        source: "skill",
        sourceId: params.skillId,
      });
    }
    return null;
  } catch (error) {
    if (
      error instanceof ConversationRepositoryBindingError ||
      error instanceof RepositoryReadinessError
    ) {
      return repositoryBindingErrorResponse(error, params.requestId);
    }
    throw error;
  }
}

async function prepareConversationRepositories(params: {
  prepared: PreparedChatRequest;
  resolved: ResolvedChatRequest;
  conversation: SuccessfulConversationSetup;
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
}): Promise<ConversationRepositoryResult> {
  const { prepared, resolved, conversation, requestId, timer, log } = params;
  const bindingError = await bindAttachmentReferencesOrError({
    ownerId: prepared.userId,
    conversationId: conversation.conversationId,
    references: prepared.attachmentPreflight.references,
    conversationCreated: conversation.created,
    requestId,
    timer,
    log,
  });
  if (bindingError) {
    return { ok: false, response: bindingError };
  }
  const repositoryBindingError = await persistConversationRepositoryBindings({
    conversationId: conversation.conversationId,
    userId: prepared.userId,
    requestedRepositoryIds: prepared.validationData.repositoryIds,
    projectBinding: prepared.projectBinding,
    skillId: conversation.skillId,
    requestId,
  });
  if (repositoryBindingError) {
    return { ok: false, response: repositoryBindingError };
  }
  const attachmentRepositoryIds = await resolveNexusConversationRepositoryIds({
    ownerId: prepared.userId,
    conversationId: conversation.conversationId,
  });
  let durableContext;
  try {
    durableContext = await loadValidatedConversationRepositoryContext({
      conversationId: conversation.conversationId,
      userId: prepared.userId,
    });
  } catch (error) {
    if (
      error instanceof ConversationRepositoryBindingError ||
      error instanceof RepositoryReadinessError
    ) {
      return {
        ok: false,
        response: repositoryBindingErrorResponse(error, requestId),
      };
    }
    throw error;
  }
  await persistLastUserMessage({
    conversationId: conversation.conversationId,
    messages: resolved.persistenceMessagesWithParts as ChatMessages,
    dbModelId: resolved.dbModelId,
  });
  const attachmentTools = attachmentRepositoryIds.length > 0
    ? createNexusAttachmentTools({
        repositoryIds: attachmentRepositoryIds,
        userCognitoSub: prepared.session.sub,
      })
    : {};
  const projectTools = buildProjectSearchTools({
    projectBinding: prepared.projectBinding,
    searchableRepositoryIds: durableContext.searchableRepositoryIds,
    userCognitoSub: prepared.session.sub,
  });
  const conversationTools =
    durableContext.searchableRepositoryIds.length > 0
      ? createNexusRepositorySearchTools({
          repositoryIds: durableContext.searchableRepositoryIds,
          userCognitoSub: prepared.session.sub,
          toolName: "searchConversationRepositories",
          description:
            "Search every durable repository bound to this Nexus conversation. Use this before making repository-dependent claims and cite the returned sources.",
        })
      : {};
  const { lightweightMessages } = await processMessagesWithAttachments(
    conversation.conversationId,
    resolved.messagesWithParts,
  );
  return {
    ok: true,
    context: {
      lightweightMessages,
      attachmentTools,
      projectTools,
      conversationTools,
      durableRepositoryIds: durableContext.searchableRepositoryIds,
    },
  };
}

/**
 * Project repositories are bound to the conversation before readiness is
 * validated, so the searchable set covers them. A brand-new project's only
 * repository is empty: offer no search tool rather than one that can only
 * return nothing.
 */
function buildProjectSearchTools(params: {
  projectBinding: SuccessfulProjectBinding;
  searchableRepositoryIds: number[];
  userCognitoSub: string;
}): ToolSet {
  const { projectBinding } = params;
  if (!projectBinding) return {};
  const searchable = new Set(params.searchableRepositoryIds);
  const repositoryIds = projectBinding.repositoryIds.filter((id) =>
    searchable.has(id),
  );
  if (repositoryIds.length === 0) return {};
  return createNexusRepositorySearchTools({
    repositoryIds,
    userCognitoSub: params.userCognitoSub,
    toolName: "searchProjectRepositories",
    description:
      `Search the repositories connected to the Nexus project "${projectBinding.name}". ` +
      "Use this before making project-specific claims and cite returned sources.",
  });
}

function buildRepositoryPromptFragment(params: {
  projectBinding: SuccessfulProjectBinding;
  projectSearchable: boolean;
  skillRepositoryIds: number[];
  durableRepositoryIds: number[];
}): string | undefined {
  // Only name a search tool that was actually offered this turn.
  const projectSearchHint = params.projectSearchable
    ? "\n\nUse searchProjectRepositories for project repository questions."
    : "";
  const fragments = [
    params.durableRepositoryIds.length > 0
      ? "This conversation has durable repository bindings. Use searchConversationRepositories before making repository-dependent claims, and cite the returned source labels."
      : null,
    params.projectBinding
      ? `You are working in the Nexus project "${params.projectBinding.name}". Follow these project instructions for this conversation:\n\n${params.projectBinding.instructions || "(No additional instructions.)"}${projectSearchHint}`
      : null,
    params.skillRepositoryIds.length > 0
      ? "The loaded skill has repository bindings. Use searchSkillRepositories before applying repository-dependent instructions."
      : null,
  ].filter((value): value is string => value !== null);
  return fragments.join("\n\n---\n\n") || undefined;
}

/**
 * Let the model SEE this turn's attached PDFs (circled answers, handwriting),
 * not only their extracted text. Model copy only; fail-open (see
 * pdf-attachment-documents.ts).
 */
async function modelMessagesWithAttachedPdfs(
  prepared: {
    attachmentPreflight: { references: NexusAttachmentReference[] };
    userId: number;
    session: { sub: string };
  },
  resolved: { modelConfig: { provider: string; model_id: string } },
  conversation: { conversationId: string },
  repositories: { lightweightMessages: UIMessage[] },
  log: ReturnType<typeof createLogger>,
): Promise<UIMessage[]> {
  const { messages } = await withAttachedPdfDocuments({
    messages: repositories.lightweightMessages,
    references: prepared.attachmentPreflight.references,
    ownerId: prepared.userId,
    conversationId: conversation.conversationId,
    modelConfig: resolved.modelConfig,
    log,
    isPdfContentAllowed: pdfContentSafetyCheck(prepared.session.sub),
  });
  return messages;
}

async function resolveToolsAndStream(params: {
  prepared: PreparedChatRequest;
  resolved: ResolvedChatRequest;
  conversation: SuccessfulConversationSetup;
  repositories: ConversationRepositoryContext;
  connectorToolResults: McpConnectorToolsResult[];
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
}): Promise<Response> {
  const { prepared, resolved, conversation, repositories, log } = params;
  const { resolved: connectorTools, failedIds } = await resolveConnectorTools({
    enabledConnectors: resolved.enabledConnectors,
    userId: prepared.userId,
    userRoleNames: prepared.userRoleNames,
    idToken: prepared.session.idToken,
    log,
  });
  params.connectorToolResults.push(...connectorTools);
  const failedAutomaticConnectorIds =
    resolved.routing.automaticConnectorIds.filter((connectorId) =>
      failedIds.includes(connectorId),
    );
  if (failedAutomaticConnectorIds.length > 0) {
    throw new NexusSpecialistUnavailableError(
      "psd-data",
      "PSD Data could not be connected for this request. Reconnect the service or try again shortly.",
      failedAutomaticConnectorIds,
    );
  }
  const skillBinding = await applySkillSessionBinding({
    scopedEnabledTools: resolved.catalogScopedEnabledTools,
    connectorToolResults: connectorTools,
    skillId: conversation.skillId,
    log,
  });
  assertAutomaticToolsAvailable(
    resolved.routing.automaticToolNames,
    skillBinding.scopedEnabledTools,
  );
  // Skill repositories are bound to the conversation too; scope the tool to the
  // ones that can serve results, exactly like the conversation and project tools.
  const durableSearchableIds = new Set(repositories.durableRepositoryIds);
  const skillRepositoryIds = skillBinding.skillRepositoryIds.filter((id) =>
    durableSearchableIds.has(id),
  );
  const skillRepositoryTools =
    skillRepositoryIds.length > 0
      ? createNexusRepositorySearchTools({
          repositoryIds: skillRepositoryIds,
          userCognitoSub: prepared.session.sub,
          toolName: "searchSkillRepositories",
          description:
            "Search the repositories bound to the loaded skill. Use current results before following repository-dependent skill instructions and cite returned sources.",
        })
      : {};
  const repositoryTools: ToolSet = {
    ...repositories.attachmentTools,
    ...repositories.conversationTools,
    ...repositories.projectTools,
    ...skillRepositoryTools,
  };
  const toolCallingSupported = modelSupportsFunctionCalling({
    provider: resolved.modelConfig.provider,
    providerMetadata: resolved.modelConfig.providerMetadata,
  });
  const { workspaceTools, workspacePromptFragment, workspacePreviewDiagnosticsFragment } =
    await bindWorkspaceToolsForChat({
      workspaceId: prepared.workspaceId,
      userId: prepared.userId,
      requestId: params.requestId,
      skillAllowedTools: skillBinding.skillAllowedTools,
      resolvedWorkspace: prepared.workspace,
      previewDiagnostics:
        prepared.validationData.workspacePreviewDiagnostics,
      modelCanCallTools: toolCallingSupported,
    });
  // #1786: the artifact-authoring guidance tells the model to explore the data
  // first. When this turn ended up with no PSD Data tools, say so in the same
  // breath so it does not invent a schema and report success.
  //
  // Decided HERE, not in the router, and only once every later gate has run:
  // connector access control, a failed/downed MCP server and the skill's
  // `allowed-tools` pin can each strip those tools after routing chose them.
  // Ungated by `workspacePromptFragment` on purpose — a skill pin that filters
  // every workspace tool away drops that fragment, and dropping the warning
  // with it is exactly how the model ends up guessing column names again.
  const effectiveWorkspacePromptFragment = workspacePsdDataToolsMissing({
    workspace: prepared.workspace?.context ?? null,
    connectorId: resolved.routing.workspacePsdDataConnectorId,
    connectorToolResults: skillBinding.effectiveConnectorToolResults,
    // A model that cannot call tools cannot call THESE tools, so a connector
    // that bound them perfectly well still leaves this turn unable to verify a
    // schema. Without this, selecting a non-function-calling model (Latimer,
    // say) would SUPPRESS the warning on exactly the turn that needs it most.
    modelCanCallTools: toolCallingSupported,
  })
    ? (workspacePromptFragment ?? "") + WORKSPACE_PSD_DATA_UNAVAILABLE_GUIDANCE
    : workspacePromptFragment;
  const memoryContext = await resolveNexusMemoryContext({
    userId: prepared.userId,
    cognitoSub: prepared.session.sub,
    conversationId: conversation.conversationId,
    latestUserText: resolved.protectedLatestUserText,
    requestId: params.requestId,
    toolCallingSupported,
  });
  log.info("Nexus memory turn context resolved", {
    conversationId: conversation.conversationId,
    enabled: memoryContext.enabled,
    reason: memoryContext.reason,
    hasFragment: !!memoryContext.userMemoryFragment,
    toolsBound: !!memoryContext.tools,
  });
  return executeStreaming({
    // The model's copy also carries this turn's PDFs to read visually.
    messages: await modelMessagesWithAttachedPdfs(prepared, resolved, conversation, repositories, log),
    modelConfig: resolved.modelConfig,
    userId: prepared.userId,
    sessionId: prepared.session.sub,
    conversationId: conversation.conversationId,
    conversationIdValue: prepared.conversationIdValue,
    conversationTitle: conversation.conversationTitle,
    enabledTools: skillBinding.scopedEnabledTools,
    enabledConnectors: resolved.enabledConnectors,
    // PSD Data last so it wins a tool-name collision in the merge, matching
    // what `workspacePsdDataToolsMissing` saw above.
    connectorToolResults: withPsdDataConnectorLast(
      skillBinding.effectiveConnectorToolResults,
      resolved.routing.workspacePsdDataConnectorId,
    ),
    failedConnectorIds: reconnectableConnectorIds({
      failedIds,
      workspaceConnectorId: resolved.routing.workspacePsdDataConnectorId,
      manuallyEnabledIds: prepared.validationData.enabledConnectors ?? [],
    }),
    skillInstructions: skillBinding.skillInstructions,
    skillName: skillBinding.skillName,
    workspaceTools,
    workspacePromptFragment: effectiveWorkspacePromptFragment,
    workspacePreviewDiagnosticsFragment,
    attachmentTools: repositoryTools,
    repositoryPromptFragment: buildRepositoryPromptFragment({
      projectBinding: prepared.projectBinding,
      projectSearchable: Object.hasOwn(
        repositories.projectTools,
        "searchProjectRepositories",
      ),
      skillRepositoryIds,
      durableRepositoryIds: repositories.durableRepositoryIds,
    }),
    memoryTools: memoryContext.tools,
    webFetchAllowed: skillPinAllowsWebFetch(skillBinding.skillAllowedTools),
    documentCreateAllowed: skillPinAllowsDocumentCreate(
      skillBinding.skillAllowedTools,
    ),
    userMemoryFragment: memoryContext.userMemoryFragment,
    latestUserText: resolved.protectedLatestUserText,
    reasoningEffort: prepared.validationData.reasoningEffort,
    responseMode: prepared.validationData.responseMode || "standard",
    requestId: params.requestId,
    dbModelId: resolved.dbModelId,
    log,
    timer: params.timer,
    routingMetadata: resolved.routing.metadata,
  });
}

async function compensateFailedNewConversation(params: {
  prepared: PreparedChatRequest;
  conversation: SuccessfulConversationSetup;
  log: ReturnType<typeof createLogger>;
}): Promise<void> {
  if (!params.conversation.created) return;
  try {
    await rollbackNewNexusAttachmentConversation({
      ownerId: params.prepared.userId,
      conversationId: params.conversation.conversationId,
    });
  } catch (cleanupError) {
    params.log.error(
      "Failed to compensate a failed first Nexus turn",
      {
        conversationId: params.conversation.conversationId,
        error:
          cleanupError instanceof Error
            ? cleanupError.message
            : "Unknown cleanup error",
      },
    );
    throw cleanupError;
  }
}

async function executeStandardChatTurn(params: {
  prepared: PreparedChatRequest;
  resolved: ResolvedChatRequest;
  connectorToolResults: McpConnectorToolsResult[];
  requestId: string;
  timer: (data: Record<string, unknown>) => void;
  log: ReturnType<typeof createLogger>;
}): Promise<Response> {
  const conversation = await setupConversation({
    conversationIdValue: params.prepared.conversationIdValue,
    messages: params.resolved.messagesWithParts as ChatMessages,
    userId: params.prepared.userId,
    provider: params.resolved.modelConfig.provider,
    modelId: params.resolved.modelId,
    requestId: params.requestId,
    log: params.log,
    projectId: params.prepared.projectBinding?.projectId,
    skillId: params.prepared.skillId,
  });
  if ("error" in conversation) return conversation.error;
  // #1791 finding 1: record which Atrium object this conversation worked on, so
  // reopening it restores the panel and the editor can route "Ask the agent"
  // back to the chat that already knows the artifact. The RESOLVED object id is
  // used, never the raw `?workspace=` param (which may be a slug), and only from
  // a resolution that already passed the canView gate. Never fatal: a binding
  // that fails to record costs the NEXT visit, not this turn.
  if (params.prepared.workspace) {
    await bindConversationWorkspace({
      conversationId: conversation.conversationId,
      userId: params.prepared.userId,
      workspaceObjectId: params.prepared.workspace.object.id,
      requestId: params.requestId,
    });
  }
  try {
    const repositories = await prepareConversationRepositories({
      prepared: params.prepared,
      resolved: params.resolved,
      conversation,
      requestId: params.requestId,
      timer: params.timer,
      log: params.log,
    });
    if (!repositories.ok) {
      await compensateFailedNewConversation({
        prepared: params.prepared,
        conversation,
        log: params.log,
      });
      return repositories.response;
    }
    return await resolveToolsAndStream({
      prepared: params.prepared,
      resolved: params.resolved,
      conversation,
      repositories: repositories.context,
      connectorToolResults: params.connectorToolResults,
      requestId: params.requestId,
      timer: params.timer,
      log: params.log,
    });
  } catch (turnError) {
    await compensateFailedNewConversation({
      prepared: params.prepared,
      conversation,
      log: params.log,
    });
    throw turnError;
  }
}

/**
 * Nexus Chat API - Native Streaming with AI SDK v5
 */

export async function POST(req: Request) {
  const requestId = generateRequestId();
  const timer = startTimer("api.nexus.chat");
  const log = createLogger({ requestId, route: "api.nexus.chat" });
  const connectorToolResults: McpConnectorToolsResult[] = [];

  log.info(
    "POST /api/nexus/chat - Processing chat request with native streaming",
  );

  try {
    const prepared = await prepareChatRequest({
      req,
      requestId,
      timer,
      log,
    });
    if (!prepared.ok) return prepared.response;

    const resolved = await resolveChatModel({
      prepared: prepared.context,
      abortSignal: req.signal,
      requestId,
      timer,
      log,
    });
    if (!resolved.ok) return resolved.response;

    return await executeStandardChatTurn({
      prepared: prepared.context,
      resolved: resolved.context,
      connectorToolResults,
      requestId,
      timer,
      log,
    });
  } catch (error) {
    await closeMcpClients(connectorToolResults, log, "catch");
    return buildChatErrorResponse(error, requestId, log, timer);
  }
}

/**
 * Map a pre-stream POST error to an HTTP Response. Content-safety blocks return
 * 400 with category detail; a provider-configuration error (missing/invalid
 * provider credentials) returns 503 PROVIDER_NOT_CONFIGURED (#1849); everything
 * else returns a generic 500. Extracted
 * from POST to keep the route handler's cyclomatic complexity within bounds.
 */
function buildChatErrorResponse(
  error: unknown,
  requestId: string,
  log: ReturnType<typeof createLogger>,
  timer: (data: Record<string, unknown>) => void
): Response {
  if (
    error instanceof ConversationRepositoryBindingError ||
    error instanceof RepositoryReadinessError
  ) {
    log.warn("Nexus repository preflight rejected the turn", {
      code: error.code,
    });
    timer({ status: "error", reason: error.code.toLowerCase() });
    return repositoryBindingErrorResponse(error, requestId);
  }

  if (error instanceof NexusSpecialistUnavailableError) {
    log.warn('Nexus specialist unavailable', {
      specialist: error.specialist,
      reconnectConnectorCount: error.reconnectConnectorIds.length,
    });
    timer({ status: 'error', reason: `${error.specialist}_unavailable` });
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Request-Id': requestId,
    };
    if (error.reconnectConnectorIds.length > 0) {
      headers['X-Connector-Reconnect'] = error.reconnectConnectorIds.join(',');
    }
    return new Response(
      JSON.stringify({
        error: error.message,
        code: 'NEXUS_SPECIALIST_UNAVAILABLE',
        specialist: error.specialist,
        requestId,
      }),
      { status: 503, headers }
    );
  }

  if (error instanceof ContentSafetyBlockedError) {
    log.warn('Content blocked by safety guardrails', {
      error: { message: error.message, name: error.name },
      categories: error.blockedCategories,
      source: error.source
    });
    timer({ status: 'blocked' });
    return new Response(
      JSON.stringify({
        error: error.message,
        code: 'CONTENT_BLOCKED',
        categories: error.blockedCategories,
        source: error.source,
        requestId,
      }),
      { status: 400, headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId } }
    );
  }

  if (isProviderConfigurationError(error)) {
    log.error('Nexus model provider is not configured', {
      error: { message: error.message, name: error.name, code: error.code },
    });
    timer({ status: 'error', reason: 'provider_not_configured' });
    return providerConfigurationErrorResponse(requestId);
  }

  log.error('Nexus chat API error', {
    error: error instanceof Error ? { message: error.message, name: error.name } : String(error)
  });
  timer({ status: 'error' });
  return new Response(
    JSON.stringify({ error: 'Failed to process chat request', requestId }),
    { status: 500, headers: { 'Content-Type': 'application/json', 'X-Request-Id': requestId } }
  );
}
