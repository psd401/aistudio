/**
 * Deletes a person's old sessions with the agent in Google Chat (/cleanup).
 *
 * A session is a thread in the person's direct message with the app. Google has
 * no "delete session" call: a session goes away once its messages are gone. The
 * app may only delete its own messages, so this runs as the person, with a token
 * that is kept for this and nothing else (`chat_cleanup` in secrets-manager.ts).
 *
 * https://developers.google.com/workspace/chat/delete-messages
 */

import {
  getOAuthClient,
  refreshAccessToken,
} from "@/lib/agent/workspace-token"
import {
  getSecretJson,
  workspaceSecretId,
  type WorkspaceTokenData,
} from "@/lib/agent-workspace/secrets-manager"

const CHAT_API = "https://chat.googleapis.com/v1"
const PAGE_SIZE = 1000
/** 30,000 messages. In a longer direct message, the oldest are listed first. */
const MAX_PAGES = 30
const REQUEST_TIMEOUT_MS = 20_000
/** Google allows about one write a second in a space. */
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000]

const SPACE_RE = /^spaces\/[\w-]{1,128}$/
const THREAD_RE = /^spaces\/[\w-]{1,128}\/threads\/[\w-]{1,128}$/

export interface ChatSessionSummary {
  thread: string
  lastActive: string
  /** The start of the first message, for a session without a title. */
  firstText: string
}

export interface SessionDeletion {
  /** `in-use`: somebody wrote in it after the person chose it. */
  status: "deleted" | "in-use" | "partial"
  /** The app's own messages that are left. Only the app can delete these. */
  appMessages: string[]
}

interface ChatMessage {
  name: string
  text?: string
  createTime?: string
  thread?: { name?: string }
  sender?: { type?: string }
}

class ChatApiError extends Error {
  constructor(readonly status: number) {
    super(`Google Chat API returned ${status}`)
    this.name = "ChatApiError"
  }
}

export function isChatSpace(value: unknown): value is string {
  return typeof value === "string" && SPACE_RE.test(value)
}

export function isThreadIn(space: string, value: unknown): value is string {
  return (
    typeof value === "string" &&
    THREAD_RE.test(value) &&
    value.startsWith(`${space}/threads/`)
  )
}

/** Null when the person has not allowed /cleanup yet, or took it back. */
export async function chatCleanupAccessToken(
  ownerEmail: string
): Promise<string | null> {
  const stored = await getSecretJson<WorkspaceTokenData>(
    workspaceSecretId(ownerEmail, "chat_cleanup")
  )
  if (!stored?.refresh_token) return null
  const client = await getOAuthClient(
    process.env.ENVIRONMENT || "dev",
    process.env.AWS_REGION || "us-east-1"
  )
  try {
    return (await refreshAccessToken(stored.refresh_token, client)).access_token
  } catch (error) {
    if ((error as { code?: unknown }).code === "invalid_grant") return null
    throw error
  }
}

async function callChat(
  accessToken: string,
  method: "GET" | "DELETE",
  path: string
): Promise<Record<string, unknown>> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${CHAT_API}/${path}`, {
      method,
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (response.ok) {
      if (method === "DELETE") return {}
      return (await response.json()) as Record<string, unknown>
    }
    const delay = RETRY_DELAYS_MS[attempt]
    if (response.status !== 429 || delay === undefined) {
      throw new ChatApiError(response.status)
    }
    await new Promise((resolve) => setTimeout(resolve, delay))
  }
}

async function listMessages(
  accessToken: string,
  space: string,
  filter?: string
): Promise<{ messages: ChatMessage[]; complete: boolean }> {
  const messages: ChatMessage[] = []
  let pageToken = ""
  for (let page = 0; page < MAX_PAGES; page++) {
    const query = new URLSearchParams({
      pageSize: String(PAGE_SIZE),
      orderBy: "createTime ASC",
      fields:
        "nextPageToken,messages(name,text,createTime,thread/name,sender/type)",
      ...(filter ? { filter } : {}),
      ...(pageToken ? { pageToken } : {}),
    })
    const body = await callChat(accessToken, "GET", `${space}/messages?${query}`)
    if (Array.isArray(body.messages)) {
      messages.push(...(body.messages as ChatMessage[]))
    }
    pageToken = typeof body.nextPageToken === "string" ? body.nextPageToken : ""
    if (!pageToken) return { messages, complete: true }
  }
  return { messages, complete: false }
}

/** Every session with its last activity, the longest untouched first. */
export async function listChatSessions(
  accessToken: string,
  space: string
): Promise<ChatSessionSummary[]> {
  const sessions = new Map<string, ChatSessionSummary>()
  const { messages } = await listMessages(accessToken, space)
  for (const message of messages) {
    const thread = message.thread?.name
    if (!isThreadIn(space, thread) || !message.createTime) continue
    const known = sessions.get(thread)
    sessions.set(thread, {
      thread,
      lastActive: message.createTime,
      firstText: known?.firstText || (message.text ?? "").slice(0, 200).toWellFormed(),
    })
  }
  return [...sessions.values()].sort((left, right) =>
    left.lastActive < right.lastActive ? -1 : 1
  )
}

/** False when Google says this message can't be deleted as the person. */
async function deleteMessage(
  accessToken: string,
  name: string,
  withReplies: boolean
): Promise<boolean> {
  try {
    await callChat(
      accessToken,
      "DELETE",
      withReplies ? `${name}?force=true` : name
    )
    return true
  } catch (error) {
    if (!(error instanceof ChatApiError)) throw error
    if (error.status === 404) return true
    if (error.status === 400 || error.status === 403) return false
    throw error
  }
}

/**
 * Delete one session, unless somebody wrote in it after `unchangedSince`.
 *
 * Deleting the first message with its replies clears a session in one call when
 * the person started it. Whatever is left (a session the agent started) goes
 * one message at a time, replies first, because a message with replies can't be
 * deleted on its own. The app's own messages are returned, in that same order,
 * for the router.
 */
export async function deleteChatSession(
  accessToken: string,
  space: string,
  thread: string,
  unchangedSince: string
): Promise<SessionDeletion> {
  const filter = `thread.name = ${thread}`
  const inThread = async () => {
    const { messages, complete } = await listMessages(accessToken, space, filter)
    // Unread messages could be new ones, and deleting the first takes them all.
    if (!complete) throw new Error("The session is too long to check")
    return messages.filter((message) => message.thread?.name === thread)
  }
  const before = await inThread()
  const cutoff = Date.parse(unchangedSince)
  const usedSince = (messages: ChatMessage[]) =>
    messages.some((message) => Date.parse(message.createTime ?? "") > cutoff)
  if (usedSince(before)) return { status: "in-use", appMessages: [] }
  const [first] = before
  if (!first) return { status: "deleted", appMessages: [] }

  const cleared = await deleteMessage(accessToken, first.name, true)
  // Stop here if somebody wrote meanwhile. This can't bring back what the call
  // above removed, including a message that landed while it was running.
  const left = await inThread()
  if (usedSince(left)) {
    return { status: cleared ? "partial" : "in-use", appMessages: [] }
  }
  const appMessages: string[] = []
  let refused = false
  for (const message of left.reverse()) {
    if (message.sender?.type === "BOT") {
      appMessages.push(message.name)
    } else if (!(await deleteMessage(accessToken, message.name, true))) {
      refused = true
    }
  }
  return { status: refused ? "partial" : "deleted", appMessages }
}
