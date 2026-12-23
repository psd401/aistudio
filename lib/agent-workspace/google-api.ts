/**
 * Calls Google's Workspace APIs for commands the policy in command-executor.ts
 * has already accepted.
 *
 * The agent names an operation the way Google's API reference does, as
 * space-separated words (`gmail users messages list`), with `--params` for the
 * path and query and `--json` for the body. google-api-methods.json maps each
 * operation to its HTTP method and address. An operation that isn't in that
 * file can't be called, whatever the policy says.
 *
 * To add one, copy its method and URL from Google's API reference into that
 * file, and add writes to ALLOWED_WRITES in command-executor.ts.
 */

import methods from "./google-api-methods.json"

const METHODS = new Map(Object.entries(methods))
const REQUEST_TIMEOUT_MS = 30_000
const MAX_JSON_BYTES = 2 * 1024 * 1024
/** A download is held in the web server's memory on its way through. */
const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024
const DEFAULT_PAGE_LIMIT = 10
const MAX_PAGE_LIMIT = 50
const RETRY_DELAYS_MS = [500, 1500]
const RETRY_STATUSES = new Set([429, 500, 502, 503, 504])
const RATE_LIMIT_REASONS = new Set(["rateLimitExceeded", "userRateLimitExceeded"])

/**
 * Query parameters that change who is calling, how Google reads the request or
 * whether it carries file content. Compared in lower case.
 */
const REFUSED_PARAMETERS = new Set([
  "access_token",
  "callback",
  "key",
  "oauth_token",
  "quotauser",
  "upload_protocol",
  "uploadtype",
])

const DOWNLOAD_EXTENSIONS = new Map([
  ["application/pdf", "pdf"],
  ["application/rtf", "rtf"],
  ["application/vnd.openxmlformats-officedocument.presentationml.presentation", "pptx"],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
  ["application/zip", "zip"],
  ["audio/mpeg", "mp3"],
  ["image/gif", "gif"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/svg+xml", "svg"],
  ["image/webp", "webp"],
  ["text/csv", "csv"],
  ["text/html", "html"],
  ["text/markdown", "md"],
  ["text/plain", "txt"],
  ["text/tab-separated-values", "tsv"],
  ["video/mp4", "mp4"],
])

type JsonObject = Record<string, unknown>

export interface GoogleApiRequest {
  method: string
  url: URL
  body?: JsonObject
  /** Set when the caller asked for every page. */
  pageLimit?: number
}

export interface GoogleApiDownload {
  body: Buffer
  mimeType: string
  extension: string
}

export type GoogleApiResult =
  | { stdout: string; download?: undefined }
  | { stdout: string; download: GoogleApiDownload }

export class GoogleApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly reason: string
  ) {
    super(message)
    this.name = "GoogleApiError"
  }
}

const VALUE_FLAGS = new Set([
  "--params",
  "--json",
  "--format",
  "--page-limit",
  "--space",
  "--text",
  "--spreadsheet",
  "--range",
  "--values",
  "--json-values",
])
const HELPER_FLAGS = new Map([
  ["chat +send", new Set(["--space", "--text"])],
  [
    "sheets +append",
    new Set(["--params", "--json", "--spreadsheet", "--range", "--values", "--json-values"]),
  ],
])
const API_FLAGS = new Set(["--params", "--json", "--format", "--page-all", "--page-limit"])

interface ParsedCommand {
  operation: string
  flags: Map<string, string>
}

/**
 * Split a command into its operation and flags. Anything this doesn't
 * recognize is refused by name: the policy only reads `--params` and `--json`,
 * so a flag it didn't see must never change what is sent.
 */
function parseCommand(argv: readonly string[]): ParsedCommand {
  const firstFlag = argv.findIndex((token) => token.startsWith("-"))
  const end = firstFlag === -1 ? argv.length : firstFlag
  const operation = argv.slice(0, end).join(" ").toLowerCase()
  const allowed = HELPER_FLAGS.get(operation) ?? API_FLAGS
  const flags = new Map<string, string>()
  for (let index = end; index < argv.length; index += 1) {
    const flag = argv[index]
    if (!allowed.has(flag)) {
      throw new Error(
        `Workspace flag is not supported for ${operation}: ${flag.slice(0, 40)}. ` +
          `Use ${[...allowed].join(", ")}.`
      )
    }
    if (flags.has(flag)) throw new Error(`Workspace flag is repeated: ${flag}`)
    if (!VALUE_FLAGS.has(flag)) {
      flags.set(flag, "true")
      continue
    }
    index += 1
    if (index >= argv.length) throw new Error(`Workspace flag has no value: ${flag}`)
    flags.set(flag, argv[index])
  }
  return { operation, flags }
}

function jsonFlag(flags: Map<string, string>, flag: string): JsonObject | undefined {
  const raw = flags.get(flag)
  if (raw === undefined) return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new Error(
      `Workspace ${flag} is not valid JSON. Write it to a file and pass ${flag}-file <absolute-path>.`
    )
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Workspace ${flag} must be a JSON object`)
  }
  return value as JsonObject
}

/** The body, taken from the same place the policy reads it: inside `resource` or `requestBody` if either is there. */
function requestBody(flags: Map<string, string>): JsonObject | undefined {
  const payload = jsonFlag(flags, "--json")
  const body = payload?.resource ?? payload?.requestBody ?? payload
  if (body === undefined) return undefined
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error("Workspace --json must hold a JSON object")
  }
  // Google also accepts `add_label_ids` for `addLabelIds`. The policy only
  // looks for the documented spelling, so the other one is refused.
  const alias = Object.keys(body).find((key) => key.includes("_"))
  if (alias !== undefined) {
    throw new Error(`Workspace --json field must use Google's documented name: ${alias.slice(0, 40)}`)
  }
  return body as JsonObject
}

function appendRows(flags: Map<string, string>): unknown[][] {
  const json = flags.get("--json-values")
  if (json === undefined) return [(flags.get("--values") ?? "").split(",")]
  let rows: unknown
  try {
    rows = JSON.parse(json)
  } catch {
    rows = null
  }
  if (!Array.isArray(rows)) throw new Error("Workspace --json-values must be a JSON array of rows")
  return rows.every(Array.isArray) ? (rows as unknown[][]) : [rows]
}

interface ApiCall {
  operation: string
  params: JsonObject
  body?: JsonObject
}

/** Turn a helper into the API call it stands for. `gmail +draft` is expanded before this. */
function apiCall({ operation, flags }: ParsedCommand): ApiCall {
  if (operation === "chat +send") {
    const space = flags.get("--space")
    const text = flags.get("--text")
    if (!space || !text) throw new Error("Workspace chat +send needs --space and --text")
    return {
      operation: "chat spaces messages create",
      params: { parent: space.startsWith("spaces/") ? space : `spaces/${space}` },
      body: { text },
    }
  }
  const params = jsonFlag(flags, "--params") ?? {}
  if (operation !== "sheets +append") return { operation, params, body: requestBody(flags) }
  return {
    operation: "sheets spreadsheets values append",
    params: {
      range: flags.get("--range") ?? "A1",
      valueInputOption: "USER_ENTERED",
      ...(flags.has("--spreadsheet") ? { spreadsheetId: flags.get("--spreadsheet") } : {}),
      ...params,
    },
    body: requestBody(flags) ?? { values: appendRows(flags) },
  }
}

/** Remove a field by name, whatever its case, and return its value. */
function takeField(source: JsonObject | undefined, name: string): unknown {
  if (!source) return undefined
  const keys = Object.keys(source).filter((key) => key.toLowerCase() === name.toLowerCase())
  if (keys.length > 1) throw new Error(`Workspace parameter is repeated: ${name}`)
  if (keys.length === 0) return undefined
  const value = source[keys[0]]
  delete source[keys[0]]
  return value
}

/**
 * The value for `{name}` in the address. `{+name}` may hold slashes, such as
 * `spaces/AAA/messages/BBB`. No part may be `.` or `..`, which would point the
 * request at a different address from the one the policy approved.
 */
function pathValue(name: string, value: unknown): string {
  const allowsSlash = name.startsWith("+")
  const text = typeof value === "number" ? String(value) : value
  if (typeof text !== "string" || text === "") {
    throw new Error(`Workspace command needs "${name.replace("+", "")}" in --params`)
  }
  const parts = allowsSlash ? text.split("/") : [text]
  if (parts.some((part) => part === "" || part === "." || part === "..")) {
    throw new Error(`Workspace parameter is not valid: ${name.replace("+", "")}`)
  }
  return parts.map(encodeURIComponent).join("/")
}

function appendQuery(url: URL, params: JsonObject): void {
  for (const [name, value] of Object.entries(params)) {
    if (name.startsWith("$") || REFUSED_PARAMETERS.has(name.toLowerCase())) {
      throw new Error(`Workspace parameter is not allowed: ${name.slice(0, 40)}`)
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === null || item === undefined) continue
      if (typeof item === "object") {
        throw new TypeError(`Workspace parameter must be text, a number or a list: ${name}`)
      }
      url.searchParams.append(name, String(item))
    }
  }
}

function pageLimit(flags: Map<string, string>): number | undefined {
  if (!flags.has("--page-all")) return undefined
  const requested = Number(flags.get("--page-limit") ?? DEFAULT_PAGE_LIMIT)
  if (!Number.isInteger(requested) || requested < 1) {
    throw new Error("Workspace --page-limit must be a whole number above 0")
  }
  return Math.min(requested, MAX_PAGE_LIMIT)
}

/** The one HTTP request an accepted command stands for. */
export function buildGoogleApiRequest(argv: readonly string[]): GoogleApiRequest {
  const parsed = parseCommand(argv)
  const format = parsed.flags.get("--format")
  if (format !== undefined && format !== "json") {
    throw new Error("Workspace --format can only be json")
  }
  const call = apiCall(parsed)
  const entry = METHODS.get(call.operation)
  if (!entry) {
    throw new Error(
      `Workspace operation is not available: ${call.operation.slice(0, 128)}. ` +
        "Use the names in Google's API reference, such as `drive files get`. " +
        'To download a file, use `drive files get` with "alt":"media".'
    )
  }
  const [method, template] = entry.split(" ")
  const params = { ...call.params }
  const body = call.body ? { ...call.body } : undefined

  const address = template.replace(/\{(\+?\w+)\}/g, (_match, name: string) => {
    const field = name.replace("+", "")
    const fromParams = takeField(params, field)
    // The policy may have judged the id in the body, so two different ids
    // would mean approving one file and changing another.
    const fromBody = fromParams === undefined || field.endsWith("Id") ? takeField(body, field) : undefined
    if (fromParams !== undefined && fromBody !== undefined && fromParams !== fromBody) {
      throw new Error(`Workspace command has two different values for ${field}`)
    }
    const isMailbox = field === "userId" && template.includes("/gmail/")
    return pathValue(name, fromParams ?? fromBody ?? (isMailbox ? "me" : undefined))
  })
  const url = new URL(address)
  appendQuery(url, params)

  if (method === "GET" || method === "DELETE") {
    if (body && Object.keys(body).length > 0) {
      throw new Error(`Workspace ${call.operation} takes --params, not --json`)
    }
    return { method, url, pageLimit: pageLimit(parsed.flags) }
  }
  return { method, url, body: body ?? {} }
}

async function readLimited(response: Response, limit: number): Promise<Buffer> {
  const chunks: Uint8Array[] = []
  let size = 0
  const body = response.body as AsyncIterable<Uint8Array> | null
  // Leaving this loop early also stops the download.
  for await (const chunk of body ?? []) {
    size += chunk.byteLength
    if (size > limit) {
      throw new Error(
        limit === MAX_JSON_BYTES
          ? "Workspace answer is over 2 MB. Ask for less with \"fields\", a smaller range or a smaller page size."
          : `Workspace file is over the ${limit / 1024 / 1024} MB download limit`
      )
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

async function apiError(response: Response): Promise<GoogleApiError> {
  const text = (await readLimited(response, MAX_JSON_BYTES)).toString("utf8")
  let message = ""
  let reason = ""
  try {
    const { error } = JSON.parse(text) as {
      error?: { message?: string; status?: string; errors?: Array<{ reason?: string }> }
    }
    message = error?.message ?? ""
    reason = error?.errors?.[0]?.reason ?? error?.status ?? ""
  } catch {
    // Google's front end answers some failures with an HTML page.
  }
  const detail = [`HTTP ${response.status}`, reason].filter(Boolean).join(", ")
  return new GoogleApiError(
    `Workspace request failed: error[api]: ${(message || "Google gave no reason").slice(0, 500)} (${detail})`,
    response.status,
    reason
  )
}

function isRetryable(error: GoogleApiError): boolean {
  return RETRY_STATUSES.has(error.status) || RATE_LIMIT_REASONS.has(error.reason)
}

async function send(
  request: GoogleApiRequest,
  accessToken: string,
  signal: AbortSignal
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const response = await fetch(request.url, {
      method: request.method,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(request.body ? { "Content-Type": "application/json" } : {}),
      },
      ...(request.body ? { body: JSON.stringify(request.body) } : {}),
      redirect: "error",
      signal,
    })
    if (response.ok) return response
    const error = await apiError(response)
    // Only a read is safe to repeat: a write that failed may still have happened.
    const delay = request.method === "GET" ? RETRY_DELAYS_MS[attempt] : undefined
    if (delay === undefined || !isRetryable(error)) throw error
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
}

async function readResult(response: Response): Promise<GoogleApiResult> {
  const mimeType = (response.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase()
  if (response.status === 204) return { stdout: "{}" }
  if (mimeType === "application/json") {
    return { stdout: (await readLimited(response, MAX_JSON_BYTES)).toString("utf8") || "{}" }
  }
  const body = await readLimited(response, MAX_DOWNLOAD_BYTES)
  if (body.byteLength === 0) return { stdout: "{}" }
  const extension = DOWNLOAD_EXTENSIONS.get(mimeType) ?? "bin"
  return {
    stdout: JSON.stringify({
      status: "success",
      bytes: body.byteLength,
      mimeType: mimeType || "application/octet-stream",
      saved_file: `download.${extension}`,
    }),
    download: { body, mimeType, extension },
  }
}

/** Every page as one JSON object per line. */
async function readPages(
  request: GoogleApiRequest,
  limit: number,
  fetchPage: (request: GoogleApiRequest) => Promise<GoogleApiResult>
): Promise<GoogleApiResult> {
  const lines: string[] = []
  let size = 0
  const url = new URL(request.url)
  for (let page = 0; page < limit; page += 1) {
    const { stdout } = await fetchPage({ ...request, url })
    const parsed = JSON.parse(stdout) as { nextPageToken?: unknown }
    const line = JSON.stringify(parsed)
    size += line.length
    if (size > MAX_JSON_BYTES) {
      throw new Error("Workspace answer is over 2 MB. Use a smaller --page-limit, or \"fields\" to ask for less.")
    }
    lines.push(line)
    if (typeof parsed.nextPageToken !== "string" || parsed.nextPageToken === "") break
    url.searchParams.set("pageToken", parsed.nextPageToken)
  }
  return { stdout: lines.join("\n") }
}

/** Make the call. The token only ever goes to the Google address in the method table. */
export async function callGoogleApi(
  request: GoogleApiRequest,
  accessToken: string
): Promise<GoogleApiResult> {
  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const once = async (page: GoogleApiRequest) => readResult(await send(page, accessToken, signal))
  try {
    return request.pageLimit === undefined
      ? await once(request)
      : await readPages(request, request.pageLimit, once)
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Workspace ")) throw error
    throw new Error(
      signal.aborted
        ? "Workspace request failed: Google took longer than 30 seconds to answer"
        : "Workspace request failed: Google could not be reached",
      { cause: error }
    )
  }
}
