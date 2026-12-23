import {
  AgentCredentialBroker,
  AgentCredentialInputError,
} from "@/lib/agent-credentials/broker";
import { hasCapability } from "@/lib/ai/capability-utils";
import {
  type DeepResearchCitation,
  type DeepResearchInteractionStatus,
} from "@/lib/ai/gemini-deep-research-service";
import {
  releaseDeepResearch,
  reserveDeepResearch,
  type DeepResearchReservation,
} from "@/lib/ai/deep-research-budget";
import { executeQuery } from "@/lib/db/drizzle-client";
import { aiModels, deepResearchReservations, users } from "@/lib/db/schema";
import { createLogger, sanitizeForLogging } from "@/lib/logger";
import { and, eq, isNotNull, sql } from "drizzle-orm";

const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_OPERATION_BYTES = 2 * 1024 * 1024;
const MAX_TOKEN_RESPONSE_BYTES = 256 * 1024;
const MAX_MCP_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_MCP_SSE_EVENTS = 2_000;
const MAX_MCP_SSE_LINE_BYTES = 1024 * 1024;
const MAX_PLAUD_ACCESS_TOKEN_BYTES = 16 * 1024;
const MAX_MCP_SESSION_ID_BYTES = 1024;

type OperationResult =
  | { status: "ok"; result: unknown }
  | { status: "needs-auth"; reason: string; code?: string }
  | { status: "forbidden"; detail: string }
  | { status: "rate-limited" };

const log = createLogger({ module: "agent-owner-operation-broker" });

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasAsciiControl(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 31 || code === 127;
  });
}

function safeHttpsUrl(raw: string | undefined, fallback?: string): string {
  const value = raw || fallback;
  if (!value) throw new Error("Owner operation endpoint is not configured");
  const url = new URL(value);
  if (url.protocol !== "https:") {
    throw new Error("Owner operation endpoint must use HTTPS");
  }
  return url.toString();
}

function boundedRecord(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${name} must be an object`);
  if (Buffer.byteLength(JSON.stringify(value), "utf8") > MAX_OPERATION_BYTES) {
    throw new Error(`${name} is too large`);
  }
  return value;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  acceptedTypes: readonly string[],
): Promise<string> {
  const contentType = response.headers.get("content-type")?.toLowerCase() || "";
  if (
    acceptedTypes.length > 0 &&
    !acceptedTypes.some((type) => contentType.includes(type))
  ) {
    throw new Error(
      "Owner operation upstream returned an invalid content type",
    );
  }
  const rawLength = response.headers.get("content-length");
  if (rawLength) {
    const length = Number(rawLength);
    if (!Number.isSafeInteger(length) || length < 0 || length > maxBytes) {
      throw new Error("Owner operation upstream response is too large");
    }
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      total += result.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("Owner operation upstream response is too large");
      }
      chunks.push(result.value);
    }
  } finally {
    reader.releaseLock();
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(joined);
}

async function readBoundedJson(
  response: Response,
  maxBytes: number,
  acceptedTypes: readonly string[] = ["application/json", "+json"],
): Promise<unknown> {
  const text = await readBoundedText(response, maxBytes, acceptedTypes);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error("Owner operation upstream returned invalid JSON");
  }
}

async function ownerCredentialJson(
  broker: AgentCredentialBroker,
  ownerEmail: string,
  name: string,
  sessionId: string,
): Promise<Record<string, unknown> | null> {
  const credential = await broker.getUserOnly(ownerEmail, name, { sessionId });
  if (!credential) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(credential.value);
  } catch {
    throw new Error(`Owner ${name} credential is malformed`);
  }
  return boundedRecord(parsed, `Owner ${name} credential`);
}

function psdDataCredential(
  record: Record<string, unknown> | null,
): { refreshToken: string; clientId: string; region: string } | null {
  const refreshToken = record?.refresh_token;
  if (typeof refreshToken !== "string" || !refreshToken) return null;
  const clientId =
    typeof record?.client_id === "string"
      ? record.client_id
      : process.env.AUTH_COGNITO_CLIENT_ID;
  const region =
    typeof record?.region === "string"
      ? record.region
      : process.env.AUTH_COGNITO_REGION ||
        process.env.AWS_REGION ||
        "us-east-1";
  if (!clientId || !/^[a-z0-9-]+$/i.test(region)) {
    throw new Error("Cognito owner credential metadata is incomplete");
  }
  return { refreshToken, clientId, region };
}

async function psdDataOwnerToken(input: {
  ownerEmail: string;
  sessionId: string;
}): Promise<{ token: string } | { result: OperationResult }> {
  const record = await ownerCredentialJson(
    new AgentCredentialBroker(),
    input.ownerEmail,
    "cognito-refresh",
    input.sessionId,
  );
  const credential = psdDataCredential(record);
  if (!credential) {
    return {
      result: {
        status: "needs-auth",
        reason: "owner credential is unavailable",
      },
    };
  }
  const response = await fetch(
    `https://cognito-idp.${credential.region}.amazonaws.com/`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-amz-json-1.1",
        "X-Amz-Target": "AWSCognitoIdentityProviderService.InitiateAuth",
      },
      body: JSON.stringify({
        AuthFlow: "REFRESH_TOKEN_AUTH",
        ClientId: credential.clientId,
        AuthParameters: { REFRESH_TOKEN: credential.refreshToken },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  const payload = await readBoundedJson(response, MAX_TOKEN_RESPONSE_BYTES, [
    "application/json",
    "+json",
    "application/x-amz-json-1.1",
  ]);
  const authResult =
    isRecord(payload) && isRecord(payload.AuthenticationResult)
      ? payload.AuthenticationResult
      : null;
  if (!response.ok || typeof authResult?.IdToken !== "string") {
    return {
      result: {
        status: "needs-auth",
        reason: "owner credential was rejected",
      },
    };
  }
  return { token: authResult.IdToken };
}

async function psdDataOperationResult(
  response: Response,
): Promise<OperationResult> {
  if (response.status === 401) {
    return { status: "needs-auth", reason: "PSD data rejected owner token" };
  }
  if (response.status === 403) {
    const detail = await readBoundedText(response, 4096, [
      "application/json",
      "text/plain",
    ]);
    return { status: "forbidden", detail: detail.slice(0, 1024) };
  }
  if (response.status === 429) return { status: "rate-limited" };
  if (!response.ok) throw new Error(`PSD data MCP HTTP ${response.status}`);
  const payload = await readBoundedJson(response, MAX_MCP_RESPONSE_BYTES);
  if (!isRecord(payload)) throw new Error("PSD data MCP returned invalid JSON");
  return {
    status: "ok",
    result: payload.error === undefined ? (payload.result ?? null) : payload,
  };
}

export async function executePsdDataOperation(input: {
  ownerEmail: string;
  sessionId: string;
  method: unknown;
  params: unknown;
}): Promise<OperationResult> {
  if (input.method !== "tools/call" && input.method !== "tools/list") {
    throw new Error("Unsupported PSD data MCP method");
  }
  const params = boundedRecord(input.params ?? {}, "PSD data MCP params");
  const ownerToken = await psdDataOwnerToken(input);
  if ("result" in ownerToken) return ownerToken.result;

  const rpcResponse = await fetch(safeHttpsUrl(process.env.PSD_DATA_MCP_URL), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken.token}`,
      "X-Client-Model": "agentcore-owner-broker",
      "mcp-protocol-version": "2025-11-25",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: input.method,
      params,
    }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  return psdDataOperationResult(rpcResponse);
}

function parseMcpResponse(
  contentType: string,
  text: string,
  id: string,
  label: string,
): unknown {
  if (!contentType.includes("text/event-stream")) {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || parsed.id !== id) {
      throw new Error(`${label} MCP response did not match the request id`);
    }
    return parsed;
  }
  let eventCount = 0;
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    eventCount += 1;
    if (
      eventCount > MAX_MCP_SSE_EVENTS ||
      Buffer.byteLength(line, "utf8") > MAX_MCP_SSE_LINE_BYTES
    ) {
      throw new Error(`${label} MCP SSE response exceeds protocol limits`);
    }
    const value = line.slice(5).trim();
    if (!value || value === "[DONE]") continue;
    try {
      const parsed: unknown = JSON.parse(value);
      if (isRecord(parsed) && parsed.id === id) return parsed;
    } catch {
      // Ignore SSE keepalives.
    }
  }
  throw new Error(`${label} MCP response did not match the request id`);
}

function validatedMcpHeader(
  value: string,
  name: string,
  maxBytes: number,
  label: string,
): string {
  if (
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > maxBytes ||
    !/^[\x21-\x7E]+$/.test(value)
  ) {
    throw new Error(`${label} ${name} is invalid`);
  }
  return value;
}

/**
 * One upstream Streamable-HTTP MCP server, as the owner broker speaks to it.
 * `authorization` is the complete header value; callers validate the
 * credential part before building it so a stored value can never smuggle a
 * header line.
 */
interface StreamableMcpServer {
  label: string;
  url: string;
  authorization: string;
}

async function streamableMcpRequest(
  server: StreamableMcpServer,
  message: Record<string, unknown>,
  sessionId?: string,
  options: { allowEmpty?: boolean } = {},
): Promise<{ response: Response; payload: unknown }> {
  const safeSessionId = sessionId
    ? validatedMcpHeader(
        sessionId,
        "session id",
        MAX_MCP_SESSION_ID_BYTES,
        server.label,
      )
    : undefined;
  const response = await fetch(server.url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: server.authorization,
      "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
      ...(safeSessionId ? { "Mcp-Session-Id": safeSessionId } : {}),
    },
    body: JSON.stringify(message),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  // An error status carries no JSON-RPC payload worth parsing; the caller
  // maps the status itself.
  if (!response.ok) return { response, payload: null };
  const contentType = response.headers.get("content-type") || "";
  const text = await readBoundedText(
    response,
    MAX_MCP_RESPONSE_BYTES,
    options.allowEmpty && response.status === 202
      ? []
      : ["application/json", "+json", "text/event-stream"],
  );
  return {
    response,
    payload:
      options.allowEmpty && !text
        ? null
        : parseMcpResponse(
            contentType,
            text,
            String(message.id ?? ""),
            server.label,
          ),
  };
}

/**
 * initialize → notifications/initialized. Returns the server's session id
 * (undefined when it issues none), or the failed handshake response so the
 * caller maps 401/403/429 exactly as it would for the operation itself.
 */
async function initializeMcpSession(
  server: StreamableMcpServer,
): Promise<{ sessionId: string | undefined } | { failed: Response }> {
  const initialized = await streamableMcpRequest(server, {
    jsonrpc: "2.0",
    id: crypto.randomUUID(),
    method: "initialize",
    params: {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "aistudio-owner-broker", version: "1" },
    },
  });
  if (!initialized.response.ok) return { failed: initialized.response };
  const sessionId =
    initialized.response.headers.get("mcp-session-id") || undefined;
  const notification = await streamableMcpRequest(
    server,
    {
      jsonrpc: "2.0",
      method: "notifications/initialized",
      params: {},
    },
    sessionId,
    { allowEmpty: true },
  );
  if (!notification.response.ok) {
    throw new Error(
      `${server.label} initialized notification HTTP ${notification.response.status}`,
    );
  }
  return { sessionId };
}

/** Open a session and run one tools/list or tools/call against it. */
async function runStreamableMcpOperation(
  server: StreamableMcpServer,
  operation: {
    method: "tools/call" | "tools/list";
    toolName: string | undefined;
    toolArgs: Record<string, unknown>;
  },
): Promise<{ response: Response; payload: unknown }> {
  const initialized = await initializeMcpSession(server);
  if ("failed" in initialized) {
    return { response: initialized.failed, payload: null };
  }
  return streamableMcpRequest(
    server,
    {
      jsonrpc: "2.0",
      id: crypto.randomUUID(),
      method: operation.method,
      params:
        operation.method === "tools/call"
          ? { name: operation.toolName, arguments: operation.toolArgs }
          : {},
    },
    initialized.sessionId,
  );
}

function plaudServer(accessToken: string): StreamableMcpServer {
  const safeAccessToken = validatedMcpHeader(
    accessToken,
    "access token",
    MAX_PLAUD_ACCESS_TOKEN_BYTES,
    "Plaud",
  );
  return {
    label: "Plaud",
    url: safeHttpsUrl(process.env.PLAUD_MCP_URL, "https://mcp.plaud.ai/mcp"),
    authorization: `Bearer ${safeAccessToken}`,
  };
}

const PLAUD_ALLOWED_TOOLS = new Set([
  "get_current_user",
  "list_files",
  "get_file",
  "get_note",
  "get_transcript",
]);

function validatedPlaudOperation(input: {
  method: unknown;
  toolName: unknown;
  toolArgs: unknown;
}): {
  method: "tools/call" | "tools/list";
  toolName: string | undefined;
  toolArgs: Record<string, unknown>;
} {
  if (input.method !== "tools/call" && input.method !== "tools/list") {
    throw new Error("Unsupported Plaud MCP method");
  }
  if (
    input.method === "tools/call" &&
    (typeof input.toolName !== "string" ||
      !PLAUD_ALLOWED_TOOLS.has(input.toolName))
  ) {
    throw new Error("Unsupported Plaud tool");
  }
  return {
    method: input.method,
    toolName: typeof input.toolName === "string" ? input.toolName : undefined,
    toolArgs: boundedRecord(input.toolArgs ?? {}, "Plaud tool arguments"),
  };
}

async function plaudAccessToken(
  input: { ownerEmail: string; sessionId: string },
  broker: AgentCredentialBroker,
): Promise<{ token: string } | { result: OperationResult }> {
  const record = await ownerCredentialJson(
    broker,
    input.ownerEmail,
    "plaud",
    input.sessionId,
  );
  const refreshToken = record?.refresh_token;
  const clientId = record?.client_id;
  if (
    typeof refreshToken !== "string" ||
    !refreshToken ||
    typeof clientId !== "string" ||
    !clientId
  ) {
    return {
      result: {
        status: "needs-auth",
        reason: "owner credential is unavailable",
      },
    };
  }
  const response = await fetch(
    safeHttpsUrl(
      process.env.PLAUD_OAUTH_TOKEN_URL,
      "https://mcp.plaud.ai/token",
    ),
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: clientId,
      }).toString(),
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    },
  );
  const payload = await readBoundedJson(response, MAX_TOKEN_RESPONSE_BYTES);
  if (
    !response.ok ||
    !isRecord(payload) ||
    typeof payload.access_token !== "string"
  ) {
    return {
      result: {
        status: "needs-auth",
        reason: "owner credential was rejected",
      },
    };
  }
  if (
    typeof payload.refresh_token === "string" &&
    payload.refresh_token !== refreshToken
  ) {
    try {
      await broker.put(
        input.ownerEmail,
        "plaud",
        JSON.stringify({
          ...record,
          refresh_token: payload.refresh_token,
          obtained_at: new Date().toISOString(),
        }),
      );
    } catch (error) {
      log.warn(
        "Plaud refresh-token rotation persistence failed; current access continues",
        sanitizeForLogging({
          ...input,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }
  return { token: payload.access_token };
}

export async function executePlaudOperation(input: {
  ownerEmail: string;
  sessionId: string;
  method: unknown;
  toolName: unknown;
  toolArgs: unknown;
}): Promise<OperationResult> {
  const operationInput = validatedPlaudOperation(input);
  const broker = new AgentCredentialBroker();
  const access = await plaudAccessToken(input, broker);
  if ("result" in access) return access.result;
  const operation = await runStreamableMcpOperation(
    plaudServer(access.token),
    operationInput,
  );
  if (operation.response.status === 401) {
    return { status: "needs-auth", reason: "Plaud rejected owner token" };
  }
  if (operation.response.status === 429) return { status: "rate-limited" };
  if (!operation.response.ok) {
    throw new Error(`Plaud MCP HTTP ${operation.response.status}`);
  }
  const payload = operation.payload;
  if (!isRecord(payload)) throw new Error("Plaud MCP returned invalid data");
  return {
    status: "ok",
    result: payload.error ? payload : (payload.result ?? null),
  };
}

/**
 * PSD Public Records (PRR) hosted MCP — https://prr.psd401.net/mcp.
 *
 * PRR authenticates hosted MCP with a static per-user personal access token
 * (`Authorization: Token prr_pat_<prefix>_<secret>`), not OAuth. Each staff
 * member creates their own at https://prr.psd401.net/agent-access (90-day
 * maximum lifetime) and saves it through the one-time credential-entry link
 * into the owner-scoped slot `prr_pat`. PRR enforces roles and human-only
 * hand-offs server-side, so the allowlist below only bounds WHICH tools the
 * agent can name; it is not the authorization.
 *
 * All twelve tools are allowed in owner AND scheduled mode (a daily PRR check
 * is a schedule). The four write tools only create drafts or proposals that
 * a human approves in PRR's staff UI — none sends, changes request status, or
 * reaches a requester.
 */
export const PRR_ALLOWED_TOOLS: ReadonlySet<string> = new Set([
  "psd_prr_requests_list",
  "psd_prr_request_get",
  "psd_prr_overdue_requests_list",
  "psd_prr_collection_tasks_list",
  "psd_prr_record_systems_list",
  "psd_prr_exemptions_list",
  "psd_prr_audit_log_search",
  "psd_prr_capabilities_list",
  "psd_prr_acknowledgment_draft",
  "psd_prr_clarification_letter_draft",
  "psd_prr_collection_task_notes_propose",
  "psd_prr_exemption_citations_suggest",
]);

const PRR_CREDENTIAL_NAME = "prr_pat";
const PRR_TOKEN_PREFIX = "prr_pat_";
const MAX_PRR_TOKEN_BYTES = 1024;
const PRR_TOKEN_REJECTED: OperationResult = {
  status: "needs-auth",
  reason: "PRR rejected the personal access token (missing, expired, or revoked)",
  code: "prr_token_rejected",
};

function validatedPrrOperation(input: {
  method: unknown;
  toolName: unknown;
  toolArgs: unknown;
}): {
  method: "tools/call" | "tools/list";
  toolName: string | undefined;
  toolArgs: Record<string, unknown>;
} {
  if (input.method !== "tools/call" && input.method !== "tools/list") {
    throw new AgentCredentialInputError("Unsupported PRR MCP method");
  }
  if (
    input.method === "tools/call" &&
    (typeof input.toolName !== "string" ||
      !PRR_ALLOWED_TOOLS.has(input.toolName))
  ) {
    throw new AgentCredentialInputError("Unsupported PRR tool");
  }
  return {
    method: input.method,
    toolName: input.method === "tools/call" ? (input.toolName as string) : undefined,
    toolArgs: boundedRecord(input.toolArgs ?? {}, "PRR tool arguments"),
  };
}

/**
 * The stored token, shape-checked. A value that is not a header-safe
 * `prr_pat_…` string is reported as rejected (the user must issue a new one)
 * and is never sent anywhere.
 */
function prrToken(value: string): string | null {
  const token = value.trim();
  if (
    !token.startsWith(PRR_TOKEN_PREFIX) ||
    token.length === PRR_TOKEN_PREFIX.length ||
    Buffer.byteLength(token, "utf8") > MAX_PRR_TOKEN_BYTES ||
    !/^[\x21-\x7E]+$/.test(token)
  ) {
    return null;
  }
  return token;
}

async function prrForbidden(response: Response): Promise<OperationResult> {
  const detail = await readBoundedText(response, 4096, []).catch(() => "");
  return {
    status: "forbidden",
    detail: detail.slice(0, 1024) || "PRR denied this request for your role",
  };
}

export async function executePrrOperation(input: {
  ownerEmail: string;
  sessionId: string;
  method: unknown;
  toolName: unknown;
  toolArgs: unknown;
}): Promise<OperationResult> {
  const operationInput = validatedPrrOperation(input);
  const credential = await new AgentCredentialBroker().getUserOnly(
    input.ownerEmail,
    PRR_CREDENTIAL_NAME,
    { sessionId: input.sessionId },
  );
  if (!credential) {
    // A user who never saved a token is in a normal state; the skill turns
    // this into a one-time credential-entry link for `prr_pat`.
    return {
      status: "needs-auth",
      reason: "PRR personal access token is not stored",
      code: "prr_token_missing",
    };
  }
  const token = prrToken(credential.value);
  if (!token) return PRR_TOKEN_REJECTED;

  const operation = await runStreamableMcpOperation(
    {
      label: "PRR",
      url: safeHttpsUrl(process.env.PRR_MCP_URL, "https://prr.psd401.net/mcp"),
      authorization: `Token ${token}`,
    },
    operationInput,
  );
  const { response, payload } = operation;
  if (response.status === 401) return PRR_TOKEN_REJECTED;
  if (response.status === 403) return prrForbidden(response);
  if (response.status === 429) return { status: "rate-limited" };
  if (!response.ok) throw new Error(`PRR MCP HTTP ${response.status}`);
  if (!isRecord(payload)) throw new Error("PRR MCP returned invalid data");
  return {
    status: "ok",
    result: payload.error ? payload : (payload.result ?? null),
  };
}

interface OpenAiImageOperationInput {
  ownerEmail: string;
  sessionId: string;
  prompt: unknown;
  size: unknown;
  quality: unknown;
  background: unknown;
  /** One reference image. Sent by agent images built before several were allowed. */
  referenceDataUrl?: unknown;
  /** Up to MAX_REFERENCE_IMAGES reference images, in prompt order. */
  referenceDataUrls?: unknown;
}

interface ValidatedImageOperation {
  prompt: string;
  size: string;
  quality: string;
  background: string;
  references: string[];
}

/**
 * True when `value` is non-empty and holds only base64 characters. Looks for
 * one bad character instead of matching the whole string: an anchored
 * `^[…]+$` keeps a backtrack entry per character, and image data runs to tens
 * of megabytes. V8 reports running out of that stack as "Maximum call stack
 * size exceeded".
 */
function isBase64Text(value: string): boolean {
  return value.length > 0 && !/[^A-Za-z0-9+/=]/.test(value);
}

const REFERENCE_IMAGE_PREFIX = /^data:image\/(?:png|jpeg|webp|gif);base64,/;

const MAX_REFERENCE_IMAGES = 4;
/** All reference images together, as data URLs. */
const MAX_REFERENCE_CHARS = 12 * 1024 * 1024;

function isReferenceDataUrl(value: string): boolean {
  if (value.length > MAX_REFERENCE_CHARS) return false;
  const prefix = REFERENCE_IMAGE_PREFIX.exec(value)?.[0];
  return prefix !== undefined && isBase64Text(value.slice(prefix.length));
}

/** The validated reference images, or null when the input is not acceptable. */
function validatedReferences(input: OpenAiImageOperationInput): string[] | null {
  if (input.referenceDataUrls != null && !Array.isArray(input.referenceDataUrls)) return null;
  const raw = Array.isArray(input.referenceDataUrls)
    ? input.referenceDataUrls
    : typeof input.referenceDataUrl === "string"
      ? [input.referenceDataUrl]
      : [];
  if (raw.length > MAX_REFERENCE_IMAGES) return null;
  const references = raw.filter(
    (value): value is string =>
      typeof value === "string" && isReferenceDataUrl(value),
  );
  if (references.length !== raw.length) return null;
  const total = references.reduce((sum, value) => sum + value.length, 0);
  return total <= MAX_REFERENCE_CHARS ? references : null;
}

/**
 * OpenAI's rules for a custom size: both edges a multiple of 16, a ratio
 * between 1:3 and 3:1, and at least 655,360 pixels. The upper limit is ours:
 * past 2560x1440 the 2.5 models are experimental and slow enough to hit the
 * request timeout. Keep in step with isAllowedSize in psd-image-gen.
 */
export function isAllowedImageSize(size: string): boolean {
  if (size === "auto") return true;
  const match = /^(\d{3,4})x(\d{3,4})$/.exec(size);
  if (!match) return false;
  const width = Number(match[1]);
  const height = Number(match[2]);
  const pixels = width * height;
  return (
    width % 16 === 0 &&
    height % 16 === 0 &&
    Math.max(width, height) <= 3 * Math.min(width, height) &&
    pixels >= 655_360 &&
    pixels <= 2560 * 1440
  );
}

function validatedImageOperation(
  input: OpenAiImageOperationInput,
): ValidatedImageOperation {
  const qualities = new Set(["auto", "low", "medium", "high"]);
  const backgrounds = new Set(["auto", "opaque", "transparent"]);
  const references = validatedReferences(input);
  if (
    typeof input.prompt !== "string" ||
    input.prompt.length === 0 ||
    input.prompt.length > 4000 ||
    typeof input.size !== "string" ||
    !isAllowedImageSize(input.size) ||
    typeof input.quality !== "string" ||
    !qualities.has(input.quality) ||
    typeof input.background !== "string" ||
    !backgrounds.has(input.background) ||
    references === null
  ) {
    throw new Error("Invalid image operation");
  }
  return {
    prompt: input.prompt,
    size: input.size,
    quality: input.quality,
    background: input.background,
    references,
  };
}

// gpt-image-2 stopped being served to the district's OpenAI project on
// 2026-10-26 (403 `model_not_found`: "does not have access to model"), which
// failed every psd-image-gen call. gpt-image-2.5-flare is the model Nexus
// image generation already uses in prod.
export const AGENT_IMAGE_MODEL_ID = "gpt-image-2.5-flare";
// OpenAI recommends Sunburst for precise edits, which is what a logo or a photo
// passed as a reference needs. If the district's project can't use it, the
// request falls back to AGENT_IMAGE_MODEL_ID (see executeOpenAiImageOperation).
export const AGENT_IMAGE_EDIT_MODEL_ID = "gpt-image-2.6-sunburst";

function openAiImageRequestBody(
  input: ValidatedImageOperation,
  model: string,
): Record<string, unknown> {
  return {
    model,
    prompt: input.prompt,
    ...(input.size !== "auto" ? { size: input.size } : {}),
    ...(input.quality !== "auto" ? { quality: input.quality } : {}),
    ...(input.background !== "auto" ? { background: input.background } : {}),
    ...(input.references.length > 0
      ? { images: input.references.map((image_url) => ({ image_url })) }
      : {}),
  };
}

function imageBase64FromPayload(payload: unknown): string {
  const first =
    isRecord(payload) &&
    Array.isArray(payload.data) &&
    isRecord(payload.data[0])
      ? payload.data[0]
      : null;
  if (
    typeof first?.b64_json !== "string" ||
    first.b64_json.length > 28 * 1024 * 1024 ||
    !isBase64Text(first.b64_json)
  ) {
    throw new Error("Image provider returned invalid image data");
  }
  return first.b64_json;
}

/**
 * OpenAI's error `code` and `message` for the broker log, e.g.
 * ` (model_not_found: Project … does not have access to model …)`. Without it
 * a 400 moderation refusal, a 400 bad parameter and a 403 retired model all
 * logged as a bare status. Never throws; the caller still sees only the
 * generic 502.
 */
async function openAiErrorDetail(response: Response): Promise<string> {
  try {
    const payload = await readBoundedJson(response, 64 * 1024);
    const error = isRecord(payload) && isRecord(payload.error) ? payload.error : null;
    const code = typeof error?.code === "string" ? error.code : null;
    const message =
      typeof error?.message === "string" ? error.message.slice(0, 300) : null;
    const detail = [code, message].filter(Boolean).join(": ");
    return detail ? ` (${detail})` : "";
  } catch {
    return "";
  }
}

async function requestOpenAiImage(
  input: ValidatedImageOperation,
  model: string,
  apiKey: string,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(
    input.references.length > 0
      ? "https://api.openai.com/v1/images/edits"
      : "https://api.openai.com/v1/images/generations",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(openAiImageRequestBody(input, model)),
      redirect: "error",
      signal,
    },
  );
}

export async function executeOpenAiImageOperation(
  input: OpenAiImageOperationInput,
): Promise<{ imageBase64: string; model: string }> {
  const validated = validatedImageOperation(input);
  const broker = new AgentCredentialBroker();
  const credential = await broker.get(input.ownerEmail, "openai_api_key", {
    sharedOnly: true,
    sessionId: input.sessionId,
  });
  if (!credential || credential.scope !== "shared") {
    throw new Error("Image generation credential is not configured");
  }
  // Image generation is the slowest operation this broker fronts, and 120s
  // was not enough: gpt-image renders at higher quality/larger sizes ran
  // past it and aborted, surfacing to the caller as the generic 502
  // "Credential operation failed" — which reads like a missing credential
  // rather than a timeout.
  //
  // Three timeouts are stacked on this path and must stay ordered:
  //   this fetch (240s) < psd-image-gen generate.js (250s) < ALB idle (300s)
  // The innermost one has to fire first, or the caller sees an opaque
  // connection reset instead of a timeout it can report. Raise them
  // together, and keep the total under the ALB's 300s idle timeout. One signal
  // covers the fallback request too, so a second attempt can't exceed it.
  const signal = AbortSignal.timeout(240_000);
  let model =
    validated.references.length > 0
      ? AGENT_IMAGE_EDIT_MODEL_ID
      : AGENT_IMAGE_MODEL_ID;
  let response = await requestOpenAiImage(
    validated,
    model,
    credential.value,
    signal,
  );
  if (!response.ok) {
    let detail = await openAiErrorDetail(response);
    // OpenAI turns models on per project. The refusal is immediate and costs
    // nothing, so use the model known to work instead of failing the request.
    if (
      model !== AGENT_IMAGE_MODEL_ID &&
      (response.status === 403 || response.status === 404) &&
      detail.includes("model_not_found")
    ) {
      model = AGENT_IMAGE_MODEL_ID;
      response = await requestOpenAiImage(
        validated,
        model,
        credential.value,
        signal,
      );
      detail = response.ok ? "" : await openAiErrorDetail(response);
    }
    if (!response.ok) {
      throw new Error(`Image provider HTTP ${response.status}${detail}`);
    }
  }
  const payload = await readBoundedJson(response, 32 * 1024 * 1024);
  return { imageBase64: imageBase64FromPayload(payload), model };
}

// ---------------------------------------------------------------------------
// Gemini Deep Research
// ---------------------------------------------------------------------------

type DeepResearchDenialReason = Extract<
  DeepResearchReservation,
  { allowed: false }
>["reason"];

const DEEP_RESEARCH_DENIAL_MESSAGES: Record<
  DeepResearchDenialReason,
  string
> = {
  user_concurrency:
    "You already have a Deep Research run in progress. If this refusal includes activeInteractionId, that run is this same question: resume it with --check. Otherwise wait for your other run to finish.",
  deployment_concurrency:
    "Deep Research is at the deployment-wide concurrent-run limit. Try again after another run finishes.",
  user_budget:
    "Your hourly Deep Research budget is exhausted. Try again after the rolling one-hour window resets.",
  deployment_budget:
    "The deployment-wide hourly Deep Research budget is exhausted. Try again after the rolling one-hour window resets.",
};

const MAX_DEEP_RESEARCH_PROMPT_CHARS = 100_000;
const MAX_DEEP_RESEARCH_INTERACTION_ID_CHARS = 512;

export class DeepResearchOperationError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /**
     * On user_concurrency: the caller's own active run, so the agent resumes
     * it instead of retrying a start (which, once the 30-minute lease
     * expired, used to launch a second paid run).
     */
    readonly activeInteractionId: string | null = null,
  ) {
    super(message);
    this.name = "DeepResearchOperationError";
  }
}

export interface DeepResearchStartResult {
  interactionId: string;
  status: DeepResearchInteractionStatus;
}

export type DeepResearchStatusResult =
  | {
      interactionId: string;
      status: Exclude<
        DeepResearchInteractionStatus,
        "completed" | "failed" | "cancelled" | "incomplete"
      >;
      elapsedSec: number;
    }
  | {
      interactionId: string;
      status: "completed";
      elapsedSec: number;
      report: string;
      citations: DeepResearchCitation[];
    };

function validatedDeepResearchPrompt(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_DEEP_RESEARCH_PROMPT_CHARS
  ) {
    throw new AgentCredentialInputError(
      `Deep Research prompt must contain 1-${MAX_DEEP_RESEARCH_PROMPT_CHARS} characters`,
    );
  }
  return value.trim();
}

function validatedInteractionId(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_DEEP_RESEARCH_INTERACTION_ID_CHARS ||
    hasAsciiControl(value)
  ) {
    throw new AgentCredentialInputError("Invalid Deep Research interaction id");
  }
  return value;
}

/**
 * A populated Cognito subject is the repository's active-user marker. The
 * case-insensitive email join mirrors the owner lookup used by canAccessSkill.
 */
async function resolveActiveOwnerUserId(ownerEmail: string): Promise<number> {
  const [owner] = await executeQuery(
    (db) =>
      db
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            sql`lower(${users.email}) = lower(${ownerEmail})`,
            isNotNull(users.cognitoSub),
          ),
        )
        .limit(1),
    "resolveDeepResearchOwner",
  );
  if (!owner) {
    throw new DeepResearchOperationError(
      403,
      "forbidden",
      "The signed Deep Research owner is not an active user.",
    );
  }
  return owner.id;
}

async function resolveDeepResearchModelId(): Promise<string | null> {
  const models = await executeQuery(
    (db) =>
      db
        .select({
          modelId: aiModels.modelId,
          capabilities: aiModels.capabilities,
        })
        .from(aiModels)
        .where(and(eq(aiModels.active, true), eq(aiModels.provider, "google")))
        .orderBy(aiModels.id),
    "resolveDeepResearchModel",
  );
  const model = models.find((candidate) =>
    hasCapability(candidate.capabilities, "deepResearch"),
  );
  return model?.modelId ?? null;
}

async function resolveDeepResearchModelIdForLog(): Promise<string | null> {
  try {
    return await resolveDeepResearchModelId();
  } catch (error) {
    log.warn("Failed to resolve Deep Research model for terminal log", {
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

async function bindDeepResearchInteraction(input: {
  leaseId: string;
  userId: number;
  interactionId: string;
}): Promise<void> {
  const rows = await executeQuery(
    (db) =>
      db
        .update(deepResearchReservations)
        .set({ interactionId: input.interactionId })
        .where(
          and(
            eq(deepResearchReservations.id, input.leaseId),
            eq(deepResearchReservations.userId, input.userId),
            eq(deepResearchReservations.status, "active"),
          ),
        )
        .returning({ id: deepResearchReservations.id }),
    "bindDeepResearchInteraction",
  );
  if (!rows[0]) {
    throw new Error("Deep Research reservation could not be bound");
  }
}

async function releaseStartLease(
  leaseId: string,
  context: Record<string, unknown>,
): Promise<void> {
  try {
    await releaseDeepResearch(leaseId);
  } catch (releaseError) {
    log.error("Failed to release Deep Research start lease", {
      ...context,
      error:
        releaseError instanceof Error
          ? releaseError.message
          : String(releaseError),
    });
  }
}

type DeepResearchService = typeof import(
  "@/lib/ai/gemini-deep-research-service"
);

async function cleanupFailedDeepResearchStart(input: {
  service: DeepResearchService | null;
  leaseId: string;
  interactionId: string | null;
  context: Record<string, unknown>;
}): Promise<"released_after_start_error" | "preserved_after_cancel_error"> {
  if (input.service && input.interactionId) {
    try {
      await input.service.cancelDeepResearchInteraction(input.interactionId);
    } catch (cancelError) {
      log.error("Failed to cancel unbound Deep Research interaction", {
        ...input.context,
        error:
          cancelError instanceof Error
            ? cancelError.message
            : String(cancelError),
      });
      // Keep the lease active so an unconfirmed cancellation cannot create a
      // second concurrency slot. The existing lease expiry remains the final
      // recovery boundary if Google is unreachable.
      return "preserved_after_cancel_error";
    }
  }
  await releaseStartLease(input.leaseId, input.context);
  return "released_after_start_error";
}

/**
 * The caller's active run, but only when it was started with this exact
 * prompt: an agent whose turn was cut off re-runs the same command and
 * resumes, while a different question never receives another question's
 * report. Any lookup failure returns null, which leaves the plain refusal.
 */
async function resumableActiveRun(
  activeInteractionId: string | null,
  prompt: string,
): Promise<string | null> {
  if (!activeInteractionId) return null;
  try {
    const service = await import("@/lib/ai/gemini-deep-research-service");
    const activePrompt =
      await service.getDeepResearchInteractionPrompt(activeInteractionId);
    return activePrompt?.trim() === prompt ? activeInteractionId : null;
  } catch (error) {
    log.warn("Deep Research active-run prompt lookup failed", {
      activeInteractionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function executeDeepResearchStartOperation(input: {
  ownerEmail: string;
  prompt: unknown;
}): Promise<DeepResearchStartResult> {
  const startedAt = Date.now();
  const prompt = validatedDeepResearchPrompt(input.prompt);
  const userId = await resolveActiveOwnerUserId(input.ownerEmail);
  const reservation = await reserveDeepResearch(userId);
  if (!reservation.allowed) {
    const activeInteractionId =
      reservation.reason === "user_concurrency"
        ? await resumableActiveRun(reservation.activeInteractionId, prompt)
        : null;
    log.warn("Deep Research broker start denied", {
      caller: sanitizeForLogging(input.ownerEmail),
      interactionId: null,
      activeInteractionId,
      resolvedModel: null,
      reservationOutcome: reservation.reason,
      elapsedMs: Date.now() - startedAt,
    });
    throw new DeepResearchOperationError(
      429,
      reservation.reason,
      DEEP_RESEARCH_DENIAL_MESSAGES[reservation.reason],
      activeInteractionId,
    );
  }

  let interactionId: string | null = null;
  let modelId: string | null = null;
  let service: DeepResearchService | null = null;
  try {
    modelId = await resolveDeepResearchModelId();
    if (!modelId) {
      throw new DeepResearchOperationError(
        503,
        "upstream_error",
        "Deep Research is unavailable because no active Google deep-research model is configured.",
      );
    }
    service = await import("@/lib/ai/gemini-deep-research-service");
    const interaction = await service.createDeepResearchInteraction(
      prompt,
      modelId,
    );
    interactionId = interaction.interactionId;
    await bindDeepResearchInteraction({
      leaseId: reservation.leaseId,
      userId,
      interactionId,
    });
    log.info("Deep Research broker start completed", {
      caller: sanitizeForLogging(input.ownerEmail),
      interactionId,
      resolvedModel: modelId,
      reservationOutcome: "reserved",
      elapsedMs: Date.now() - startedAt,
    });
    return interaction;
  } catch (error) {
    const cleanupContext = {
      caller: sanitizeForLogging(input.ownerEmail),
      interactionId,
      resolvedModel: modelId,
      elapsedMs: Date.now() - startedAt,
    };
    const reservationOutcome = await cleanupFailedDeepResearchStart({
      service,
      leaseId: reservation.leaseId,
      interactionId,
      context: cleanupContext,
    });
    log.error("Deep Research broker start failed", {
      ...cleanupContext,
      reservationOutcome,
      error: error instanceof Error ? error.message : String(error),
    });
    if (error instanceof DeepResearchOperationError) throw error;
    const message = service
      ? service.mapInteractionError(error).message
      : error instanceof Error
        ? error.message
        : String(error);
    throw new DeepResearchOperationError(502, "upstream_error", message);
  }
}

async function ownedDeepResearchReservation(
  ownerEmail: string,
  interactionId: string,
): Promise<{
  leaseId: string;
  reservedAt: Date;
  userId: number;
}> {
  const userId = await resolveActiveOwnerUserId(ownerEmail);
  const [reservation] = await executeQuery(
    (db) =>
      db
        .select({
          leaseId: deepResearchReservations.id,
          userId: deepResearchReservations.userId,
          reservedAt: deepResearchReservations.reservedAt,
        })
        .from(deepResearchReservations)
        .where(eq(deepResearchReservations.interactionId, interactionId))
        .limit(1),
    "getDeepResearchInteractionReservation",
  );
  if (!reservation || reservation.userId !== userId) {
    throw new DeepResearchOperationError(
      404,
      "not_found",
      "Deep Research interaction not found.",
    );
  }
  return reservation;
}

export async function executeDeepResearchStatusOperation(input: {
  ownerEmail: string;
  interactionId: unknown;
}): Promise<DeepResearchStatusResult> {
  const interactionId = validatedInteractionId(input.interactionId);
  const reservation = await ownedDeepResearchReservation(
    input.ownerEmail,
    interactionId,
  );

  let service: DeepResearchService | null = null;
  let interaction;
  try {
    service = await import("@/lib/ai/gemini-deep-research-service");
    interaction = await service.getDeepResearchInteraction(interactionId);
  } catch (error) {
    const message = service
      ? service.mapInteractionError(error).message
      : error instanceof Error
        ? error.message
        : String(error);
    throw new DeepResearchOperationError(502, "upstream_error", message);
  }
  const elapsedMs = Math.max(
    0,
    Date.now() - reservation.reservedAt.getTime(),
  );

  if (
    interaction.status !== "completed" &&
    interaction.status !== "failed" &&
    interaction.status !== "cancelled" &&
    interaction.status !== "incomplete"
  ) {
    if (elapsedMs >= service.MAX_DEEP_RESEARCH_RUN_DURATION_MS) {
      try {
        await service.cancelDeepResearchInteraction(interactionId);
      } catch (error) {
        log.error("Failed to cancel overdue Deep Research interaction", {
          caller: sanitizeForLogging(input.ownerEmail),
          interactionId,
          resolvedModel: null,
          reservationOutcome: "preserved_after_cancel_error",
          elapsedMs,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new DeepResearchOperationError(
          502,
          "upstream_error",
          service.mapInteractionError(error).message,
        );
      }
      await releaseDeepResearch(reservation.leaseId);
      const modelId = await resolveDeepResearchModelIdForLog();
      log.warn("Deep Research broker deadline reached", {
        caller: sanitizeForLogging(input.ownerEmail),
        interactionId,
        resolvedModel: modelId,
        reservationOutcome: "released",
        elapsedMs,
        status: "cancelled",
      });
      throw new DeepResearchOperationError(
        504,
        "upstream_error",
        `Deep Research exceeded the ${Math.round(
          service.MAX_DEEP_RESEARCH_RUN_DURATION_MS / 60_000,
        )}-minute server time limit and was cancelled.`,
      );
    }
    return {
      interactionId,
      status: interaction.status,
      elapsedSec: Math.floor(elapsedMs / 1_000),
    };
  }

  await releaseDeepResearch(reservation.leaseId);
  const modelId = await resolveDeepResearchModelIdForLog();
  log.info("Deep Research broker terminal status", {
    caller: sanitizeForLogging(input.ownerEmail),
    interactionId,
    resolvedModel: modelId,
    reservationOutcome: "released",
    elapsedMs,
    status: interaction.status,
  });

  if (interaction.status !== "completed") {
    const mapped = service.mapInteractionError(
      new Error(`Deep Research ended with status: ${interaction.status}.`),
    );
    throw new DeepResearchOperationError(502, "upstream_error", mapped.message);
  }
  if (!interaction.report) {
    throw new DeepResearchOperationError(
      502,
      "upstream_error",
      "Deep Research completed without report content.",
    );
  }
  return {
    interactionId,
    status: interaction.status,
    elapsedSec: Math.floor(elapsedMs / 1_000),
    report: interaction.report,
    citations: interaction.citations ?? [],
  };
}

// ---------------------------------------------------------------------------
// Freshservice
// ---------------------------------------------------------------------------
//
// psd-freshservice used to read the owner's API key in plaintext via
// psd-credentials/get.js and call Freshservice from inside the model runtime.
// #1353 removed plaintext credential access — correctly — but the skill was
// never migrated, so it kept exec'ing a script that no longer exists. EVERY
// freshservice command has been dead since: the process fails before it even
// checks whether a key is provisioned, and the resulting error blames the
// user's credentials rather than the skill.
//
// The key now stays server-side, like every other operation in this module.

const FRESHSERVICE_DOMAIN = "psd401.freshservice.com"
const FRESHSERVICE_BASE_URL = `https://${FRESHSERVICE_DOMAIN}/api/v2`
const MAX_FRESHSERVICE_RESPONSE_BYTES = 4 * 1024 * 1024

/**
 * Exactly the Freshservice endpoints psd-freshservice uses, as
 * (method, path) pairs.
 *
 * This is the security boundary. The model composes the path, so without an
 * allowlist the "fetch a ticket" broker would be a general-purpose proxy that
 * signs arbitrary requests with the owner's API key — including admin
 * endpoints the skill never uses. Anchored patterns, numeric ids only, and a
 * restricted query charset (no "/", so a query string cannot smuggle extra
 * path segments).
 *
 * Adding a command means adding its route here — deliberately, so widening the
 * key's reach is a visible diff rather than a side effect.
 */
/**
 * Each route REBUILDS its pathname from literals plus the numeric ids it
 * captured, rather than passing the caller's string through.
 *
 * That distinction is the whole point. A predicate that merely *validates* the
 * input still hands the original attacker-controlled string to fetch(), which
 * is both a real hazard if a pattern is ever loosened and an SSRF finding no
 * static analyzer can discharge. Reconstructing means the final URL is
 * literals + Number(), so no caller-supplied character can reach the host.
 */
const FRESHSERVICE_ROUTES: ReadonlyArray<{
  method: "GET" | "POST" | "PUT"
  pattern: RegExp
  build: (id: number) => string
}> = [
  { method: "GET", pattern: /^\/tickets$/, build: () => "/tickets" },
  { method: "POST", pattern: /^\/tickets$/, build: () => "/tickets" },
  {
    method: "GET",
    pattern: /^\/tickets\/filter$/,
    build: () => "/tickets/filter",
  },
  { method: "GET", pattern: /^\/tickets\/(\d+)$/, build: (id) => `/tickets/${id}` },
  { method: "PUT", pattern: /^\/tickets\/(\d+)$/, build: (id) => `/tickets/${id}` },
  {
    method: "POST",
    pattern: /^\/tickets\/(\d+)\/notes$/,
    build: (id) => `/tickets/${id}/notes`,
  },
  {
    method: "GET",
    pattern: /^\/tickets\/(\d+)\/requested_items$/,
    build: (id) => `/tickets/${id}/requested_items`,
  },
  { method: "GET", pattern: /^\/agents$/, build: () => "/agents" },
  { method: "GET", pattern: /^\/agents\/(\d+)$/, build: (id) => `/agents/${id}` },
  {
    method: "GET",
    pattern: /^\/requesters\/(\d+)$/,
    build: (id) => `/requesters/${id}`,
  },
  { method: "GET", pattern: /^\/workspaces$/, build: () => "/workspaces" },
  {
    method: "GET",
    pattern: /^\/workspaces\/(\d+)$/,
    build: (id) => `/workspaces/${id}`,
  },
  { method: "GET", pattern: /^\/approvals$/, build: () => "/approvals" },
  // Service Catalog. A caller asked the agent to create a catalog item
  // ("Student Travel — Hotel Reservations", with custom required fields) on
  // 2026-08-31; the skill covered only tickets, notes and approvals, so the
  // agent searched, found nothing, and offered a plain ticket instead.
  //
  // Note the path asymmetry, which is Freshservice's and not a typo here:
  // reads live under `/service_catalog/...` while the create verb is the
  // top-level `/service_catalog_items`. Each is written out literally below.
  {
    method: "GET",
    pattern: /^\/service_catalog\/items$/,
    build: () => "/service_catalog/items",
  },
  {
    method: "GET",
    pattern: /^\/service_catalog\/items\/(\d+)$/,
    build: (id) => `/service_catalog/items/${id}`,
  },
  {
    method: "GET",
    pattern: /^\/service_catalog\/categories$/,
    build: () => "/service_catalog/categories",
  },
  {
    method: "POST",
    pattern: /^\/service_catalog_items$/,
    build: () => "/service_catalog_items",
  },
]

/** Query keys the skill actually sends, with the value charset each may use. */
const FRESHSERVICE_QUERY_KEYS = new Set([
  "per_page",
  "page",
  "include",
  "email",
  "approver_id",
  "status",
  "parent",
  "updated_since",
  "order_type",
  "workspace_id",
  "filter",
  "query",
  // Service-catalog browsing: narrow items to one category, or search by name.
  "category_id",
  "search_term",
])
const FRESHSERVICE_VALUE_CHARS = /^[A-Za-z0-9_.,:+@ -]*$/
const FRESHSERVICE_FILTER_QUERY_CHARS = /^[A-Za-z0-9_.,:+@()'<>"= -]*$/
const FRESHSERVICE_PRESET_FILTERS = new Set([
  "new_and_my_open",
  "watching",
  "spam",
  "deleted",
  "archived",
])

function isAllowedFreshserviceQueryValue(
  pathname: string,
  key: string,
  value: string
): boolean {
  if (key === "filter") {
    return pathname === "/tickets" && FRESHSERVICE_PRESET_FILTERS.has(value)
  }
  if (key === "query") {
    return (
      pathname === "/tickets/filter" &&
      FRESHSERVICE_FILTER_QUERY_CHARS.test(value)
    )
  }
  return FRESHSERVICE_VALUE_CHARS.test(value)
}

/**
 * Canonicalize one request, or return null if it is not allowlisted.
 *
 * Returns a NEWLY BUILT path string: literal segments, numeric ids passed
 * through Number(), and a query re-serialized from an allowlisted key set with
 * a key-specific value grammar that excludes "/", so a query can neither
 * smuggle path segments nor alter the fixed upstream host.
 *
 * Splitting the query off BEFORE matching also keeps every pattern a static
 * anchored literal. Folding an optional query group into each pattern is the
 * obvious approach and the wrong one: it produces dynamically-built nested
 * quantifiers over an attacker-controlled string — a ReDoS hazard, and a lint
 * error.
 */
function canonicalFreshservicePath(method: string, path: string): string | null {
  const queryStart = path.indexOf("?")
  const pathname = queryStart === -1 ? path : path.slice(0, queryStart)
  const rawQuery = queryStart === -1 ? "" : path.slice(queryStart + 1)

  const route = FRESHSERVICE_ROUTES.find(
    (candidate) => candidate.method === method && candidate.pattern.test(pathname)
  )
  if (!route) return null

  const captured = route.pattern.exec(pathname)?.[1]
  const id = captured === undefined ? 0 : Number(captured)
  if (!Number.isSafeInteger(id) || id < 0) return null
  const canonicalPath = route.build(id)

  if (rawQuery.length === 0) return canonicalPath

  const query = canonicalFreshserviceQuery(canonicalPath, rawQuery)
  if (query === null) return null
  return query.length > 0 ? `${canonicalPath}?${query}` : canonicalPath
}

/**
 * Re-serialize a query from an allowlisted key set, or null if anything in it
 * is unrecognized. Split out from the path canonicalizer to keep each half
 * under the complexity ceiling and independently readable.
 */
function canonicalFreshserviceQuery(
  canonicalPath: string,
  rawQuery: string
): string | null {
  const rebuilt = new URLSearchParams()
  for (const pair of rawQuery.split("&")) {
    if (pair.length === 0) continue
    const eq = pair.indexOf("=")
    if (eq === -1) return null
    const key = pair.slice(0, eq)
    if (!FRESHSERVICE_QUERY_KEYS.has(key)) return null
    let value: string
    try {
      value = decodeURIComponent(pair.slice(eq + 1))
    } catch {
      return null
    }
    if (!isAllowedFreshserviceQueryValue(canonicalPath, key, value)) return null
    rebuilt.append(key, value)
  }
  return rebuilt.toString()
}

/**
 * Proxy one allowlisted Freshservice call using the owner's stored API key.
 *
 * Returns the upstream status alongside the body instead of throwing on
 * non-2xx: the skill maps 429 to a "wait, don't retry" message and 404 to "no
 * such ticket", and collapsing those into a generic error was what made the
 * old client's failures unreadable.
 */
/**
 * Validate one Freshservice request, or throw.
 *
 * Split out from the executor so the request-shaping rules read as a single
 * unit — and so neither half trips the complexity ceiling.
 */
function validatedFreshserviceRequest(
  rawPath: unknown,
  rawMethod: unknown
): { path: string; method: "GET" | "POST" | "PUT" } {
  const method = rawMethod === undefined ? "GET" : rawMethod
  if (method !== "GET" && method !== "POST" && method !== "PUT") {
    throw new AgentCredentialInputError("Invalid Freshservice method")
  }
  if (
    typeof rawPath !== "string" ||
    !rawPath.startsWith("/") ||
    rawPath.length > 512 ||
    hasAsciiControl(rawPath)
  ) {
    throw new AgentCredentialInputError("Invalid Freshservice path")
  }
  const canonical = canonicalFreshservicePath(method, rawPath)
  if (canonical === null) {
    // Named explicitly: an unlisted endpoint is a skill change that needs a
    // route added, not a transient failure the agent should retry.
    throw new AgentCredentialInputError(
      `Freshservice route not allowed: ${method} ${rawPath}`
    )
  }
  // The REBUILT path, never rawPath — this is what keeps caller-supplied
  // characters out of the URL that gets fetched.
  return { path: canonical, method }
}

export async function executeFreshserviceOperation(input: {
  ownerEmail: string
  sessionId: string
  path: unknown
  method: unknown
  body: unknown
}): Promise<unknown> {
  const { path, method } = validatedFreshserviceRequest(input.path, input.method)

  const credential = await new AgentCredentialBroker().getUserOnly(
    input.ownerEmail,
    "freshservice_api_key",
    { sessionId: input.sessionId }
  )
  if (!credential) {
    // Distinct, machine-readable outcome — the skill turns this into the
    // "paste your key" prompt. It is NOT an error: a user who has never
    // registered a key is in a normal state.
    return { status: 0, ok: false, code: "credential_missing" }
  }

  const response = await fetch(`${FRESHSERVICE_BASE_URL}${path}`, {
    method,
    headers: {
      Authorization: `Basic ${Buffer.from(`${credential.value}:X`).toString(
        "base64"
      )}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    ...(method === "GET"
      ? {}
      : { body: JSON.stringify(boundedRecord(input.body ?? {}, "Freshservice body")) }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  })

  if (response.status === 429) {
    return {
      status: 429,
      ok: false,
      code: "rate_limited",
      retryAfter: response.headers.get("retry-after") ?? "unknown",
    }
  }

  // A body that is absent or unparseable is normal for some Freshservice
  // responses (204 on update). Keep the status — it is the useful half.
  const data = await readBoundedJson(
    response,
    MAX_FRESHSERVICE_RESPONSE_BYTES
  ).catch(() => null)
  // Derive success from the status rather than reading `response.ok`. The
  // status is the value the skill branches on anyway, and deriving it keeps
  // this correct against any fetch implementation that omits the convenience
  // property.
  const status = response.status
  return { status, ok: status >= 200 && status < 300, data }
}
