---
type: "Reference"
title: "Voice Mode"
description: "Voice conversations in Nexus: the browser voice UI, the /api/nexus/voice WebSocket handler, the Gemini Live provider, transcript persistence, and the voice-server.js and server.ts custom-server processes with the ws-handler bundle build."
tags: [voice, websocket, gemini-live, nexus, custom-server]
openwiki_generated: true
verified:
  - by: openwiki/0.9.0
    at: 2026-12-28T08:17:09.449Z
sources:
  - id: openwiki-source-8037e2358a2c4f9b2c722a11
    resource: repo://AGENTS.md
  - id: openwiki-source-f87d2fe9d42c117c62cca795
    resource: repo://app/(protected)/admin/settings/_components/settings-form.tsx
  - id: openwiki-source-449da1313a47775ef70aea61
    resource: repo://app/(protected)/nexus/_components/voice-mode/gemini-live-voice-adapter.ts
  - id: openwiki-source-4e587beaecf20c9f582e3947
    resource: repo://app/(protected)/nexus/_components/voice-mode/use-voice-availability.ts
  - id: openwiki-source-3b2426f8e36041feb95f3102
    resource: repo://app/(protected)/nexus/_components/voice-mode/use-voice-session.ts
  - id: openwiki-source-64cdb39cb2e28b17ab2c9950
    resource: repo://app/(protected)/nexus/_components/voice-mode/voice-button.tsx
  - id: openwiki-source-6f6261d5af0cad512d8eaf64
    resource: repo://app/(protected)/nexus/page.tsx
  - id: openwiki-source-2d3272e8f2f58b61956e7dba
    resource: repo://app/api/nexus/voice/availability/route.ts
  - id: openwiki-source-bb1ebe868e35e9e500714501
    resource: repo://Dockerfile
  - id: openwiki-source-71c1e350770d00b883a737b5
    resource: repo://Dockerfile.dev
  - id: openwiki-source-e812d102af10bc9c3f207495
    resource: repo://Dockerfile.graviton
  - id: openwiki-source-2fda883e9b76745f69f487f7
    resource: repo://eslint.config.mjs
  - id: openwiki-source-91f15b5ba54df65745493f6a
    resource: repo://instrumentation.ts
  - id: openwiki-source-8b8273dc1fe159f4cb6f2550
    resource: repo://lib/capabilities/manifest.ts
  - id: openwiki-source-47e429c96150fb8b51d9a5c7
    resource: repo://lib/voice/__tests__/availability.test.ts
  - id: openwiki-source-a28f8b1b0378fcb75e050b48
    resource: repo://lib/voice/__tests__/gemini-live-provider.test.ts
  - id: openwiki-source-6b39d188f03a8ac90bbcd5b5
    resource: repo://lib/voice/__tests__/transcript-service.test.ts
  - id: openwiki-source-1c75b2817c0c23c1fca338bf
    resource: repo://lib/voice/__tests__/ws-handler.test.ts
  - id: openwiki-source-9925936590a66c7ff632036d
    resource: repo://lib/voice/availability.ts
  - id: openwiki-source-09f528e74820a700bfb838cf
    resource: repo://lib/voice/constants.ts
  - id: openwiki-source-8650c973579723811d7df26b
    resource: repo://lib/voice/gemini-live-provider.ts
  - id: openwiki-source-e9273cd96145cfbde0bed40e
    resource: repo://lib/voice/provider-factory.ts
  - id: openwiki-source-0d0dce4ec5c34857a22a3ed3
    resource: repo://lib/voice/transcript-service.ts
  - id: openwiki-source-3ef7932357a13aeefb2e92e9
    resource: repo://lib/voice/ws-handler.ts
  - id: openwiki-source-1d42cf5eaa38a60f3f82dc05
    resource: repo://next.config.mjs
  - id: openwiki-source-5b54a58d1b51cd490b0e7162
    resource: repo://package.json
  - id: openwiki-source-fb88df8cda42c126e2a78dbb
    resource: repo://scripts/build-voice-ws-handler.mjs
  - id: openwiki-source-af559fee7f56cc7abf2bba79
    resource: repo://server.ts
  - id: openwiki-source-2b05820a4efaccfd86d4383d
    resource: repo://tests/e2e/nexus-voice-config.spec.ts
  - id: openwiki-source-f787d26a9d5c89ef272ce0fe
    resource: repo://tests/e2e/voice-mode.spec.ts
  - id: openwiki-source-1cde5f6819eea308b60444de
    resource: repo://voice-server.js
generated: { by: "openwiki/0.9.0", at: "2026-12-28T08:17:09.449Z" }
---


# Voice Mode

Voice mode lets a signed-in user hold a spoken conversation with a Gemini Live model from the Nexus chat screen. The browser never talks to Gemini directly. It opens a WebSocket to the application server, and the server authorizes the session, builds the system instruction from the conversation, holds the Google credentials, and proxies audio in both directions. When the session ends, the final transcript is saved back into the conversation as ordinary Nexus messages.

This page covers four layers:

1. The browser voice UI under `app/(protected)/nexus/_components/voice-mode/`.
2. The WebSocket endpoint `/api/nexus/voice`, which is not a Next.js route handler. It is attached to the HTTP server by a custom server process.
3. The server-side voice module under `lib/voice/`.
4. The process boundary: `voice-server.js` is a CommonJS wrapper around the Next.js standalone server, and it is the one place where the logging rule is relaxed.

## Components

| Piece | Location | Role |
| --- | --- | --- |
| Voice button | `voice-mode/voice-button.tsx` | Composer action. Renders an enabled button when voice is available, or a disabled button whose tooltip shows the reason. |
| Availability hook | `voice-mode/use-voice-availability.ts` | Fetches `GET /api/nexus/voice/availability` once per mount. Any error is treated as unavailable. |
| Session hook | `voice-mode/use-voice-session.ts` | Creates a fresh adapter each time the user starts a session, binding the current `conversationId` into it, and opens the overlay. |
| Voice adapter | `voice-mode/gemini-live-voice-adapter.ts` | Owns the browser WebSocket, the two-phase handshake, microphone capture, audio playback, volume polling, wake lock, and reconnect. |
| Overlay | `voice-mode/voice-mode-overlay.tsx` | Full-screen session UI. |
| Custom server | `voice-server.js` (production), `server.ts` (development) | Attaches the WebSocket upgrade handler for `/api/nexus/voice` to the HTTP server. |
| Connection handler | `lib/voice/ws-handler.ts` | Authenticates, authorizes, builds the instruction, connects the provider, relays messages, and persists the transcript. |
| Availability utility | `lib/voice/availability.ts` | Single source of the authorization decision, used by both the HTTP route and the WebSocket handler. |
| Provider | `lib/voice/gemini-live-provider.ts`, `provider-factory.ts` | Wraps the `@google/genai` Live API. The factory only accepts `gemini-live`. |
| Instruction builder | `lib/voice/voice-instruction-builder.ts` | Builds the system instruction from recent conversation messages on the server. |
| Transcript service | `lib/voice/transcript-service.ts` | Converts the captured transcript into conversation messages, runs guardrails, and writes them in one transaction. |
| Shared constants | `lib/voice/constants.ts` | Payload limits, timeouts, ping interval, and context budgets. |

## Runtime topology

Production runs `node voice-server.js` as the container command. In the `Dockerfile` and `Dockerfile.graviton` runner stages, `voice-server.js` is copied to `/app` and set as `CMD`, next to the Next.js standalone output and the two pre-built WebSocket bundles. The builder stage creates those bundles in one `RUN` step with `node scripts/build-voice-ws-handler.mjs` and `node scripts/build-collab-ws-handler.mjs`, then asserts that both files exist. In development, `Dockerfile.dev` runs `bun run server.ts` instead (its `CMD`). The `dev:voice` package script (`package.json`) runs the same `server.ts` with a local `DATABASE_URL`, `DB_SSL=false`, and `IS_LOCAL_DEV=true`, so it uses the development path rather than `voice-server.js`. The `dev:local` script is the same command without the voice label.

The other two Next.js scripts do not serve voice. `dev` runs `next dev` and `start` runs `next start`; neither loads `server.ts` or `voice-server.js`, so neither attaches the `/api/nexus/voice` upgrade handler. Voice therefore works only when the app is started through `dev:voice` or `dev:local` (development) or through the container's `voice-server.js` command (production). The `build:voice-ws-handler` script is a thin wrapper that runs `scripts/build-voice-ws-handler.mjs` with `node`; the Dockerfiles call the script file directly.

The repository's `docker-compose.yml` contains no voice-specific settings, so port and environment wiring for voice comes from the Dockerfiles and the deploy configuration, not from compose.

### voice-server.js

`voice-server.js` is a CommonJS script. Its header describes it as a wrapper that adds WebSocket support to the Next.js standalone server. The mechanism is a monkey-patch rather than a custom Next.js server:

- It replaces `http.createServer` before requiring `./server.js`, the standalone entry. The first server created gets an `upgrade` listener and a `listening` listener.
- It creates two `ws` `WebSocketServer` instances in `noServer` mode. The voice one has a 64 KB `maxPayload`. The Atrium collaboration one (`/api/atrium-collab`) has a 16 MB limit and is outside this page's scope.
- On `upgrade`, a request for `/api/nexus/voice` is checked for origin and then handed to `handleUpgrade`. Other paths are not handled by this listener.
- Its `connection` handler calls `handleVoiceConnection` from the loaded bundle. If that call throws, the socket is closed with code 4500.

The transport is therefore a standard WebSocket upgrade over the same HTTP port as the app. Nothing in the voice path uses Server-Sent Events.

The voice handler is loaded from `./ws-handler-bundle.cjs`. That file is produced by `scripts/build-voice-ws-handler.mjs`, which is also exposed as the `build:voice-ws-handler` package script and is invoked directly by the Dockerfiles. The script uses esbuild to bundle `lib/voice/ws-handler.ts` into CommonJS. The script fails the build if the bundle has any runtime external import other than Node built-ins, `bufferutil`, and `utf-8-validate`. Because the bundle is self-contained, the `@/lib/logger` and other application imports used by `ws-handler.ts` are compiled into it.

Failure behavior is deliberately soft:

- If the bundle cannot be required, or does not export `handleVoiceConnection`, voice is disabled. The process logs an ERROR line at startup, and any voice upgrade receives `503 Service Unavailable`. HTTP keeps serving.
- A non-voice upgrade is not touched by this listener.

At startup, after the server begins listening, the wrapper connects to `127.0.0.1` on the same port and logs whether loopback is reachable. The comment in the file ties this to the Atrium agent bridge, which dials the same process over loopback. A failure logs an ERROR naming `HOSTNAME` and `entrypoint.sh` as the likely cause. The check is diagnostic and does not stop the process.

`voice-server.js` does not register its own SIGTERM handler. The comment states that the Next.js `instrumentation.ts` shutdown handler owns process exit and flushes collaboration state before closing the database pool.

### Origin checks

For the voice path, `voice-server.js` applies a cross-site WebSocket hijacking check:

- A request with no `Origin` header is accepted only when the remote address is loopback.
- Otherwise the origin must be in `ALLOWED_ORIGINS`, or match `NEXTAUTH_URL` or `APP_URL`. If none of those are configured, the origin must equal `http(s)://<host>`, using `x-forwarded-proto` to pick the scheme.
- A rejected origin receives `403 Forbidden` and the socket is destroyed.

The `server.ts` development server uses the same shape but returns true for every origin when `NODE_ENV` is not `production`. The `voice-server.js` comment calls out this difference explicitly, so the production path never bypasses the check.

### Development server

`server.ts` serves the same `/api/nexus/voice` path, uses the same `maxPayload` constant, and loads `@/lib/voice/ws-handler` lazily with a dynamic import. It defaults `HOSTNAME` to `0.0.0.0` and `PORT` to `3000`. Its origin check bypasses dev mode, as described above.

## Connection lifecycle

The sequence below is the path of one session, from upgrade to audio and back.

```mermaid
sequenceDiagram
    participant B as Browser
    participant VS as Voice Server
    participant WH as ws-handler
    participant AV as Availability
    participant GL as Live Provider
    participant G as Gemini Live
    B->>VS: WebSocket upgrade on /api/nexus/voice
    VS->>VS: origin check then handleUpgrade
    VS->>WH: handleVoiceConnection
    WH->>WH: decode Auth.js session cookie
    WH->>AV: getVoiceAvailability
    AV-->>WH: available with config
    WH-->>B: ready (auth complete)
    B->>WH: session_config with optional conversationId
    WH->>WH: build system instruction from conversation
    WH->>GL: connect with timeout
    GL->>G: live connect via Vertex client
    G-->>GL: session opened
    WH-->>B: ready (provider connected)
    B->>WH: audio frames base64 PCM
    WH->>GL: sendAudio
    GL->>G: realtime audio input
    G-->>GL: audio and transcription events
    GL-->>WH: provider events
    WH-->>B: audio transcript and state messages
```

The diagram shows the happy path. The table below lists the stages and what happens at each one.

| Stage | What happens | Failure outcome |
| --- | --- | --- |
| Upgrade | `voice-server.js` checks origin and upgrades the socket. | 403 for a bad origin, 503 if the handler is not loaded. |
| Authenticate | `authenticateWebSocket` reads the Auth.js session cookie and decodes it. | Close 4001 `Unauthorized`. |
| Authorize | `getVoiceAvailability` runs the four checks described below. | Close 4003 for permission reasons, 4500 for configuration or check errors. |
| First `ready` | Server confirms authentication and waits for `session_config`. | Not applicable. |
| `session_config` | Client sends optional `conversationId`. Server waits up to 5 seconds. | On timeout or socket close, the session continues without conversation context, or stops if the socket closed. |
| Instruction | Server builds the system instruction from the conversation, if one was sent and owned by the user. | Non-fatal. The session starts with the default instruction. |
| Provider connect | `GeminiLiveProvider.connect` opens the Live session under a 30-second abort timer. | The client gets `Failed to establish voice session` and close 4500. |
| Second `ready` | Message handler is registered first, then `ready` is sent. Audio can flow from here. | Not applicable. |
| Transcript context | Conversation ownership is resolved in the background, bounded by a 5-second timeout. | Non-fatal. Transcript is not saved. |
| Keepalive | A WebSocket ping is sent every 240 seconds while open. | Not applicable. |
| Cleanup | On close or error, the transcript is captured, the provider is disconnected, and the transcript is persisted if context exists. | Persistence errors are logged. |

### Authentication

`authenticateWebSocket` parses the `Cookie` header. It looks for `__Secure-authjs.session-token`, `authjs.session-token`, or `next-auth.session-token`, and it reassembles chunked cookies named `.0`, `.1`, and so on. The token is decrypted with `decode` from `@auth/core/jwt` using `AUTH_SECRET` or `NEXTAUTH_SECRET`. Plain signature verification would not work, because Auth.js session tokens are encrypted. The `sub` claim is the Cognito subject used for every later check.

### Authorization

`getVoiceAvailability(cognitoSub)` is the single authorization decision. It checks, in order:

1. The global voice setting is enabled. This is the administrator kill switch. Failure is a `permission` result.
2. The user has the `voice-mode` capability through `hasCapabilityAccess`. Failure is a `permission` result.
3. The configured provider and model are present and the provider is supported. Failure is a `config` result.
4. Google credentials are configured through `isGoogleConfigured`. Failure is a `config` result.

On success it returns the validated provider, model, language, and voice name. The WebSocket handler reuses that object instead of reading settings again, which avoids a window where settings change between the check and the connect.

The same utility backs `GET /api/nexus/voice/availability`, which returns only `available` and a client-safe `reason`. Internal reasons are logged but not returned.

Errors are closed to the user:

- Permission failures send the specific reason, such as `Voice mode is disabled by administrator`, and close with 4003 `Forbidden`.
- Config failures and availability-check exceptions send the generic `Voice mode is not currently available` and close with 4500.
- The client hook treats a non-OK response, a network failure, or a missing `available` value as unavailable.

Close codes the client understands:

| Code | Meaning | Client behavior |
| --- | --- | --- |
| 4001 | Unauthorized | Asks the user to sign in again. No reconnect. |
| 4003 | Forbidden | Reports that voice is not enabled for the account. No reconnect. |
| 4500 | Configuration, transient, or internal error | Treated as a connection loss. Reconnect applies after an established session. |

### Handshake and message protocol

The protocol is JSON text frames over one WebSocket.

Client to server:

- `session_config` with optional `conversationId`. It must be the first message after the first `ready`. A late `session_config` is ignored.
- `audio` with a base64 `data` string. Each call is PCM16 at 16 kHz, mono.
- `disconnect`, which ends the provider session.

Server to client:

- `ready`, sent twice: once after authentication, and once after the provider is connected.
- `audio` with base64 PCM output.
- `transcript` with a `role`, `text`, `isFinal`, and an ISO `timestamp`.
- `state` with `speaking` set to `user`, `assistant`, or `none`.
- `error` with a fixed message. Provider error text is not forwarded, because it can contain URLs, keys, or request identifiers.
- `session_ended` with `reason`.

The first `ready` is sent before the server waits for `session_config`. The server waits up to 5 seconds. The comment next to the constant says this is deliberate for mobile and degraded networks, and the timeout should not be lowered without testing on high-latency links. A timeout does not fail the session. It proceeds with default settings and no conversation context.

The client mirrors this in `connectWebSocket`. It sends `session_config` after receiving the first `ready` and resolves after the second. It also enforces a 30-second overall timeout and maps close codes to allowlisted messages, so raw server reasons never reach the UI.

### Message handling

After the second `ready`, the server handles each client frame as follows:

- Frames that fail JSON parsing or the type/shape check are logged and dropped.
- `audio` is dropped when the provider is not connected. It is also dropped when the base64 string is longer than `MAX_AUDIO_DATA_LENGTH`, which is about 64 KB decoded, or when the previous audio frame arrived less than 20 ms earlier.
- The provider's `sendAudio` enforces its own 64 KB buffer limit and drops oversize frames.
- The client skips frames when its own WebSocket `bufferedAmount` is above 64 KB, which is back-pressure rather than an error.

## Gemini Live provider

`GeminiLiveProvider` is the only implementation. `createVoiceProvider` accepts the identifier `gemini-live` case-insensitively and throws for anything else, and `isSupportedVoiceProvider` uses the same list for the availability check.

Connection setup:

- It builds a `GoogleGenAI` client from `getGoogleGenAIOptions(VERTEX_LIVE_LOCATION)`. In deployed environments that is the keyless Vertex AI path described in [Keyless Google Auth](../infrastructure/google-workload-identity.md). Live is not served from the global Vertex endpoint, so it uses its own location.
- The live config requests audio response modality, input and output audio transcription, context window compression with a sliding window, and server-side session resumption. Resumption tokens are handled by the SDK. Client-driven resumption is not implemented.
- The system instruction is truncated to 10,000 characters. The voice name is truncated to 100 characters. The language code must match a simple BCP 47 shape or it is skipped with a warning.
- Any error from `ai.live.connect` is logged in full internally and rethrown as the generic `Failed to connect to Gemini Live API`.

Event handling:

- Model audio parts are base64-decoded and emitted as `audio` events. The first audio chunk of a turn moves state to `assistant`.
- Input and output transcriptions become final `TranscriptEntry` values, appended to an in-memory list capped at 200 entries.
- `turnComplete` clears speaking state. `interrupted` sets it to `user`.
- An `onclose` that was not requested by `disconnect()` emits `session_ended` with reason `finished`. A requested disconnect emits `cancelled`.

If the abort signal fires during connect, the provider disconnects before returning, so no session outlives the timeout.

## Instruction building

The client never sends a system prompt. It sends only a conversation identifier. `buildInstructionFromConversation` fetches recent messages for that conversation, and only when the Cognito subject owns it. The limits are defined in `lib/voice/constants.ts`: at most 20 recent messages (`MAX_VOICE_CONTEXT_MESSAGES`) and at most 10,000 characters for the formatted instruction (`MAX_SESSION_INSTRUCTION_LENGTH`). The builder appends a short instruction to continue naturally and keep answers brief, since the output is spoken.

If the conversation is missing, not owned, or the database call fails, the instruction is `undefined` and the session starts with the default assistant instruction. This path is non-fatal.

## Transcript persistence

Persistence is a side effect of the session, not part of the live path.

1. When the `session_config` included a `conversationId`, the handler resolves the numeric user identifier from the Cognito subject in the background. The lookup is bounded by `TRANSCRIPT_CONTEXT_TIMEOUT_MS`, which is 5 seconds. The promise is stored on the session state so cleanup can await it.
2. On cleanup, the handler copies the provider's in-memory transcript before disconnecting, because disconnect clears it. The copy happens once per session; `sessionEnded` makes cleanup idempotent.
3. If context is still resolving, cleanup awaits the same promise. This is why an early disconnect does not silently drop the transcript.
4. `saveVoiceTranscript` then runs without blocking the close path. Its errors are logged and do not affect the user.

Inside `saveVoiceTranscript`:

- It verifies that the conversation exists and belongs to the user. A mismatch throws.
- It keeps only final entries, merges consecutive entries from the same speaker, and caps input at 500 entries.
- It runs each entry through the content safety service in batches of 20, under a 30-second total budget. On timeout or error, it saves without filtering and reports `guardrailsBypassed`. Flagged text is replaced with a fixed notice.
- It writes all messages and the conversation metadata in one transaction. Each message has `metadata.source = "voice"`, and a `modelUsed` value when the model is known.
- If the conversation still has the default title, it generates a title of at most 40 characters from the first user message.

Because the transcript is stored as normal Nexus messages, a voice session can be continued in text. The Nexus conversation is the system of record; the voice session itself keeps no separate store.

## Browser voice UI

`useVoiceSession` is the boundary between the Nexus page and the adapter. Two details matter for changing the flow:

- The adapter is created when the user presses the button, not when the conversation changes. The `conversationId` is captured at that moment. An initial adapter without context is also created when voice becomes available, only so the runtime has something registered. That adapter is never used for a session.
- The state update uses `flushSync` so the new adapter is in place before `controls.connect()` runs in the same click handler. The comment calls this out as a known React footgun, accepted because the runtime has no way to pass an adapter at connect time.

`VoiceButton` is disabled while a session is `starting` or `running`. `DisabledVoiceButton` appears when the availability hook reports unavailable with a reason, so the user sees why voice is not offered.

`gemini-live-voice-adapter.ts` implements `RealtimeVoiceAdapter` for `@assistant-ui/react`. A session does the following:

- Opens the WebSocket to `/api/nexus/voice` on the same host, using `wss:` when the page is HTTPS.
- Captures the microphone with echo cancellation, noise suppression, and automatic gain control. An `AudioWorklet` loaded from `/audio-worklet-processor.js` posts PCM frames, which are base64-encoded and sent as `audio` messages.
- Plays model audio through a second `AudioContext`. Samples are decoded as PCM16 at 24 kHz and scheduled back-to-back in a queue. Output and input volumes are polled every 50 ms through analysers.
- Acquires a screen wake lock when the API is available and releases it on cleanup.
- Maps microphone errors (`NotAllowedError`, `NotReadableError`, `NotFoundError`) to fixed user-facing messages, and never shows the raw error text.
- Mutes by disabling the audio track, which stops frames from being sent.

When the socket closes during an active session, the adapter retries up to three times with a delay that grows linearly from one second. Codes 4001 and 4003 end the session immediately. A known limitation is documented in the code: reconnect reuses the existing microphone stream, so if the device was disconnected or revoked during the session, the reconnected session receives silence. Re-acquiring the microphone would show another permission prompt.

## Standalone logging exception

The repository rule is that application code logs through `@/lib/logger` and never through `console.log` or `console.error`. `AGENTS.md` makes one exception: `voice-server.js` and other CommonJS standalone scripts that run outside the Next.js runtime cannot import `@/lib/logger`, so they use `console.*` with an `// eslint-disable-line no-console` comment.

In practice:

- `voice-server.js` uses `console.log`, `console.warn`, and `console.error` with `eslint-disable-line no-console` on each line. Its log lines carry the `[voice-server]` and `[atrium-collab]` prefixes, and the file comments say the handler-missing ERROR lines are meant to surface in CloudWatch alarms.
- `server.ts` is an ESM custom server, but it also uses `console.error` in its voice connection catch with `eslint-disable-next-line no-console` and a comment that it runs outside the Next.js runtime.
- `eslint.config.mjs` lists `voice-server.js` among the CommonJS files, so the linter parses it as CommonJS with Node globals.
- The voice code under `lib/voice/` and the Nexus hooks use `@/lib/logger` or `@/lib/client-logger` as usual. Because `ws-handler.ts` is bundled into `ws-handler-bundle.cjs`, its logger calls are compiled into that bundle. The exception applies to the wrapper file only, not to the handler.

Changing the logging rule for any other file would require the same justification: the file must run outside the Next.js module graph and cannot import the application logger.

Constants are duplicated for the same reason. `lib/voice/constants.ts` says that `voice-server.js` cannot import it, so the WebSocket path and the 64 KB payload limit are repeated in `voice-server.js` and `server.ts`, with comments asking maintainers to keep them in sync. The `maxPayload` comment in `voice-server.js` points at `WS_MAX_PAYLOAD` in `constants.ts` for this reason.

## Configuration

Administrators configure voice in the admin settings under the `voice` category:

| Setting | Purpose |
| --- | --- |
| `VOICE_ENABLED` | Global kill switch. New connections are blocked immediately. Active sessions are not terminated; the admin settings text notes that changes can take about 5.5 minutes to reach new connections because of caching. |
| `VOICE_PROVIDER` | Provider identifier. Must be `gemini-live` to pass the availability check. |
| `VOICE_MODEL` | Live model identifier. |
| `VOICE_LANGUAGE` | BCP 47 language code, for example `en-US`. |
| `VOICE_NAME` | Provider voice name. Empty means the model default. |

Per-role access is a separate control. The `voice-mode` tool is registered in the capability catalog, and a user needs that capability as well as the global switch.

Environment variables that affect voice:

| Variable | Effect |
| --- | --- |
| `VOICE_CONNECT_TIMEOUT_MS` | Provider connect timeout. Defaults to 30000. |
| `AUTH_SECRET` or `NEXTAUTH_SECRET` | Required to decode the session cookie. Without it, every voice connection is unauthorized. |
| `ALLOWED_ORIGINS`, `NEXTAUTH_URL`, `APP_URL` | Origins accepted for the WebSocket upgrade. |
| `HOSTNAME`, `PORT` | Bind address and port. `voice-server.js` depends on `HOSTNAME` being `0.0.0.0` or a loopback-inclusive address so the agent bridge can reach the same process. |
| Google Vertex variables | Credentials for the Live client, resolved by the shared Google provider seam. |

`next.config.mjs` sets `microphone=(self)` in the Permissions-Policy header, because the browser needs microphone access for voice. The comment there notes that this applies to all pages.

## Failure modes

- No cookie, bad token, or missing `sub`: close 4001, client asks the user to sign in again.
- Admin disabled voice, or the role lacks `voice-mode`: close 4003 with the permission reason shown to the user.
- Provider not configured or credentials missing: close 4500 with the generic unavailable message.
- Availability check throws: close 4500. The handler does not guess availability.
- Provider connect fails or times out: the client sees `Failed to establish voice session`, and the handler closes with 4500.
- Provider error during a session: the client sees `Voice provider error`. The session is not necessarily closed, depending on the provider event.
- Handler bundle missing at startup: voice upgrades return 503 and an ERROR line is logged. HTTP keeps working.
- Persistence failure: logged on the server. The live session is unaffected, but the transcript is lost.

## Tests

Focused coverage lives in `lib/voice/__tests__/`:

- `ws-handler.test.ts` covers authentication and authorization, close codes, and the setup failure path.
- `gemini-live-provider.test.ts` covers configuration sanitization, including voice name and system instruction truncation.
- `availability.test.ts` covers the four ordered checks.
- `transcript-service.test.ts` covers persistence and guardrail behavior.
- `provider-factory.test.ts`, `types.test.ts`, `voice-instruction-builder.test.ts`, and `voice-settings.test.ts` cover the smaller units.

The availability route has its own test under `app/api/nexus/voice/availability/__tests__/`. End-to-end coverage is in `tests/e2e/voice-mode.spec.ts`, which mocks the availability endpoint to check button visibility, and `tests/e2e/nexus-voice-config.spec.ts`, which checks the endpoint's authenticated and unauthenticated responses. Live-provider specs are gated behind external credentials.

## Related pages

- [App features overview](overview.md) lists voice among the Nexus features.
- [Streaming architecture](../architecture/streaming.md) covers the Server-Sent Events path. Its WebSocket note cites the same ALB idle-timeout constraint that voice keepalives respect.
- [Infrastructure overview](../infrastructure/overview.md) covers the container and deployment setup that runs `voice-server.js`.
- [Keyless Google Auth](../infrastructure/google-workload-identity.md) covers the Vertex AI credential path used by the Live client.
