/** @jest-environment node */

import type { NextRequest } from "next/server"

const verifyContextMock = jest.fn()
const listWorkspaceObjectsMock = jest.fn()
const createWorkspaceDownloadUrlMock = jest.fn()
const createWorkspaceUploadUrlMock = jest.fn()
const createPublicArtifactUploadMock = jest.fn()
const createPublicArtifactDownloadUrlMock = jest.fn()
const completeWorkspaceUploadMock = jest.fn()
const ensureWorkspaceCheckpointMock = jest.fn()
const commitWorkspaceCheckpointMock = jest.fn()
const finalizeWorkspaceCheckpointMock = jest.fn()
const deleteWorkspacePathMock = jest.fn()
const releaseWorkspaceUploadsMock = jest.fn()
const createDriveDeliveryUploadMock = jest.fn()
const createMediaScratchUploadUrlMock = jest.fn()
const createMediaScratchDownloadUrlMock = jest.fn()
const deleteMediaScratchMock = jest.fn()
const deliverStagedUploadToDriveMock = jest.fn()
const executeQueryMock = jest.fn()

jest.mock("@/lib/agent-workspace/invocation-context", () => ({
  verifyAgentInvocationContext: (...args: unknown[]) =>
    verifyContextMock(...args),
}))
jest.mock("@/lib/agent-workspace/storage-broker", () => ({
  WorkspaceStorageAdmissionError: class WorkspaceStorageAdmissionError extends Error {},
  WorkspaceStorageCompletionError: class WorkspaceStorageCompletionError extends Error {},
  // #1886. Mirrors the real class's shape: a fixed `code` and the KINDS that
  // matched, never the matched values.
  WorkspacePublicArtifactRefusedError: class WorkspacePublicArtifactRefusedError extends Error {
    readonly code = "personal_data_detected"
    constructor(readonly kinds: readonly string[]) {
      super(
        `Public link refused: the file contains ${kinds.join(", ")}. ` +
          "Deliver it privately instead.",
      )
      this.name = "WorkspacePublicArtifactRefusedError"
    }
  },
  listWorkspaceObjects: (...args: unknown[]) =>
    listWorkspaceObjectsMock(...args),
  createWorkspaceDownloadUrl: (...args: unknown[]) =>
    createWorkspaceDownloadUrlMock(...args),
  createWorkspaceUploadUrl: (...args: unknown[]) =>
    createWorkspaceUploadUrlMock(...args),
  createPublicArtifactUpload: (...args: unknown[]) =>
    createPublicArtifactUploadMock(...args),
  createPublicArtifactDownloadUrl: (...args: unknown[]) =>
    createPublicArtifactDownloadUrlMock(...args),
  // The real one: a pure string helper, kept real so the log-redaction tests
  // exercise the broker's own allowlist rather than a copy of it.
  publicArtifactExtension: (name: string) =>
    jest
      .requireActual<typeof import("@/lib/agent-workspace/storage-broker")>(
        "@/lib/agent-workspace/storage-broker",
      )
      .publicArtifactExtension(name),
  completeWorkspaceUpload: (...args: unknown[]) =>
    completeWorkspaceUploadMock(...args),
  ensureWorkspaceCheckpoint: (...args: unknown[]) =>
    ensureWorkspaceCheckpointMock(...args),
  commitWorkspaceCheckpoint: (...args: unknown[]) =>
    commitWorkspaceCheckpointMock(...args),
  finalizeWorkspaceCheckpoint: (...args: unknown[]) =>
    finalizeWorkspaceCheckpointMock(...args),
  deleteWorkspacePath: (...args: unknown[]) =>
    deleteWorkspacePathMock(...args),
  releaseWorkspaceUploads: (...args: unknown[]) =>
    releaseWorkspaceUploadsMock(...args),
  createMediaScratchUploadUrl: (...args: unknown[]) =>
    createMediaScratchUploadUrlMock(...args),
  createMediaScratchDownloadUrl: (...args: unknown[]) =>
    createMediaScratchDownloadUrlMock(...args),
  deleteMediaScratch: (...args: unknown[]) => deleteMediaScratchMock(...args),
  createDriveDeliveryUpload: (...args: unknown[]) =>
    createDriveDeliveryUploadMock(...args),
  deliverStagedUploadToDrive: (...args: unknown[]) =>
    deliverStagedUploadToDriveMock(...args),
}))
// The route counts a #1886 refusal in `agent_failures`. Mocked at the query
// layer so the assertion is on WHAT is written, with no database involved.
jest.mock("@/lib/db/drizzle-client", () => ({
  executeQuery: (...args: unknown[]) => executeQueryMock(...args),
}))
jest.mock("@/lib/db/schema", () => ({
  agentFailures: "agent_failures_table",
}))
const mockLogInfo = jest.fn()
const mockLogWarn = jest.fn()
const mockLogError = jest.fn()
jest.mock("@/lib/logger", () => ({
  createLogger: () => ({
    info: (...args: unknown[]) => mockLogInfo(...args),
    warn: (...args: unknown[]) => mockLogWarn(...args),
    error: (...args: unknown[]) => mockLogError(...args),
  }),
  generateRequestId: () => "storage-request-id",
  sanitizeForLogging: (value: unknown) => value,
}))

import { POST } from "@/app/api/agent/workspace-storage/route"
import {
  WorkspacePublicArtifactRefusedError,
  WorkspaceStorageCompletionError,
} from "@/lib/agent-workspace/storage-broker"

const CHECKPOINT_FINALIZATION_PROOF = "signed-checkpoint-finalization-proof"

function request(body: unknown): NextRequest {
  return {
    json: async () => body,
  } as unknown as NextRequest
}

beforeEach(() => {
  jest.clearAllMocks()
  executeQueryMock.mockResolvedValue([{ id: 1 }])
  verifyContextMock.mockResolvedValue({
    ownerEmail: "owner@example.com",
    actorEmail: "owner@example.com",
    mode: "owner",
    sessionId: "session-1",
    nonce: "nonce-1",
    expiresAt: 2_000_000_000,
    workspacePrefix: "workspaces/owner/",
  })
  listWorkspaceObjectsMock.mockResolvedValue({ keys: [] })
  createWorkspaceUploadUrlMock.mockResolvedValue({
    uploadUrl: "https://upload.example",
    reservationId: "11111111-2222-4333-8444-555555555555",
    requiredHeaders: {},
  })
  completeWorkspaceUploadMock.mockResolvedValue({
    key: "workspaces/owner/file.txt",
  })
  ensureWorkspaceCheckpointMock.mockResolvedValue({
    checkpointReady: true,
    workspaceGeneration: "1".repeat(64),
  })
  commitWorkspaceCheckpointMock.mockResolvedValue({
    checkpointCommitted: true,
    workspaceGeneration: "2".repeat(64),
  })
  finalizeWorkspaceCheckpointMock.mockResolvedValue({
    checkpointCommitted: true,
    workspaceGeneration: "2".repeat(64),
  })
  releaseWorkspaceUploadsMock.mockResolvedValue({ released: 2 })
  createDriveDeliveryUploadMock.mockResolvedValue({
    uploadUrl: "https://upload.example/drive",
    reservationId: "11111111-2222-4333-8444-555555555555",
    requiredHeaders: {},
  })
  deliverStagedUploadToDriveMock.mockResolvedValue({
    fileId: "drive-file-1",
    webViewLink: "https://drive.google.com/file/d/drive-file-1/view",
    fileName: "deck.pptx",
    sharedWith: "owner@example.com",
    ownedBy: "agnt_owner@example.com",
  })
  deleteWorkspacePathMock.mockResolvedValue({
    deleted: true,
    workspaceGeneration: "3".repeat(64),
  })
})

// eslint-disable-next-line max-lines-per-function
describe("POST /api/agent/workspace-storage", () => {
  it("requires a signed owner or scheduled context", async () => {
    verifyContextMock.mockResolvedValue(null)

    const response = await POST(request({ operation: "list" }))

    expect(response.status).toBe(403)
    expect(listWorkspaceObjectsMock).not.toHaveBeenCalled()
  })

  it("carries media scratch in the signed owner's prefix, with no workspace generation", async () => {
    const path = ".media-scratch/36bb0456-1c51-4fb8-97d1-4e87d02765ce.m4a"
    const checksumSha256 = "A".repeat(43) + "="
    createMediaScratchUploadUrlMock.mockResolvedValue({ uploadUrl: "u" })
    createMediaScratchDownloadUrlMock.mockResolvedValue({ downloadUrl: "d" })
    deleteMediaScratchMock.mockResolvedValue({ deleted: true })

    const responses = [
      await POST(
        request({ operation: "scratch-upload", path, contentLength: 4, checksumSha256 })
      ),
      await POST(request({ operation: "scratch-download", path })),
      await POST(request({ operation: "scratch-delete", path })),
    ]

    expect(responses.map(({ status }) => status)).toEqual([200, 200, 200])
    expect(createMediaScratchUploadUrlMock).toHaveBeenCalledWith({
      signedWorkspacePrefix: "workspaces/owner/",
      relativePath: path,
      contentLength: 4,
      checksumSha256,
    })
    expect(createMediaScratchDownloadUrlMock).toHaveBeenCalledWith("workspaces/owner/", path)
    expect(deleteMediaScratchMock).toHaveBeenCalledWith("workspaces/owner/", path)
  })

  it("lists only from the signed workspace prefix", async () => {
    const response = await POST(
      request({ operation: "list", continuationToken: "next-page" })
    )

    expect(response.status).toBe(200)
    expect(listWorkspaceObjectsMock).toHaveBeenCalledWith(
      "workspaces/owner/",
      "next-page"
    )
  })

  it("rejects undeclared fields before dispatch", async () => {
    const response = await POST(
      request({
        operation: "list",
        ownerEmail: "victim@example.com",
      })
    )

    expect(response.status).toBe(400)
    expect(listWorkspaceObjectsMock).not.toHaveBeenCalled()
  })

  it("requires every integrity field for uploads", async () => {
    const response = await POST(
      request({
        operation: "upload",
        path: "file.txt",
        contentLength: 12,
      })
    )

    expect(response.status).toBe(400)
    expect(createWorkspaceUploadUrlMock).not.toHaveBeenCalled()
  })

  it("accepts a zero-byte private upload as a real file", async () => {
    const response = await POST(
      request({
        operation: "upload",
        path: "empty.txt",
        contentLength: 0,
        idempotencyKey: "empty-file-upload",
        checksumSha256:
          "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
        workspaceGeneration: "1".repeat(64),
      }),
    )

    expect(response.status).toBe(200)
    expect(createWorkspaceUploadUrlMock).toHaveBeenCalledWith(
      expect.objectContaining({
        relativePath: "empty.txt",
        contentLength: 0,
      }),
    )
  })

  it("maps completion conflicts without exposing broker details", async () => {
    completeWorkspaceUploadMock.mockRejectedValue(
      new WorkspaceStorageCompletionError("already verifying")
    )

    const response = await POST(
      request({
        operation: "complete-upload",
        reservationId: "11111111-2222-4333-8444-555555555555",
      })
    )

    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({
      error: "Workspace storage operation failed",
    })
    expect(completeWorkspaceUploadMock).toHaveBeenCalledWith(
      "owner@example.com",
      "11111111-2222-4333-8444-555555555555",
      "workspaces/owner/",
      undefined,
    )
  })

  it("fails closed when a private upload omits its workspace generation", async () => {
    const response = await POST(
      request({
        operation: "upload",
        path: "state/openclaw.sqlite",
        contentLength: 12,
        idempotencyKey: "idempotency-key",
        checksumSha256: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      }),
    )

    expect(response.status).toBe(400)
    expect(createWorkspaceUploadUrlMock).not.toHaveBeenCalled()
  })

  it("binds checkpoint operations to the signed workspace prefix", async () => {
    const workspaceGeneration = "1".repeat(64)
    const checkpointSnapshot = {
      workspaceGeneration,
      entries: [
        {
          path: "memory/MEMORY.md",
          size: 4,
          eTag: '"memory"',
        },
      ],
    }
    ensureWorkspaceCheckpointMock.mockResolvedValueOnce({
      checkpointReady: true,
      workspaceGeneration,
      atomicCheckpointCommitVersion: 1,
      checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      checkpointSnapshot,
    })

    const ensured = await POST(request({ operation: "ensure-checkpoint" }))
    expect(ensured.status).toBe(200)
    expect(await ensured.json()).toEqual({
      checkpointReady: true,
      workspaceGeneration,
      atomicCheckpointCommitVersion: 1,
      checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      checkpointSnapshot,
    })
    expect(ensureWorkspaceCheckpointMock).toHaveBeenCalledWith(
      "workspaces/owner/",
      {
        invocationNonce: "nonce-1",
        expiresAt: 2_000_000_000,
      },
      undefined,
    )

    await POST(
      request({ operation: "ensure-checkpoint", workspaceGeneration }),
    )
    expect(ensureWorkspaceCheckpointMock).toHaveBeenLastCalledWith(
      "workspaces/owner/",
      expect.anything(),
      workspaceGeneration,
    )

    const committed = await POST(
      request({
        operation: "commit-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        workspaceGeneration: "2".repeat(64),
      }),
    )
    expect(committed.status).toBe(200)
    expect(commitWorkspaceCheckpointMock).toHaveBeenCalledWith(
      "workspaces/owner/",
      "1".repeat(64),
      "2".repeat(64),
    )
  })

  it("rejects an incomplete or malformed checkpoint commit", async () => {
    const missingBase = await POST(
      request({
        operation: "commit-checkpoint",
        workspaceGeneration: "2".repeat(64),
      }),
    )
    const malformedBase = await POST(
      request({
        operation: "commit-checkpoint",
        baseWorkspaceGeneration: "not-a-generation",
        workspaceGeneration: "2".repeat(64),
      }),
    )
    expect(missingBase.status).toBe(400)
    expect(malformedBase.status).toBe(400)
    expect(commitWorkspaceCheckpointMock).not.toHaveBeenCalled()
  })

  it("finalizes an ordered upload and deletion batch for the signed owner", async () => {
    const reservationIds = [
      "11111111-2222-4333-8444-555555555555",
      "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
    ]
    const deletedPaths = ["memory/old.md", "state/removed.sqlite"]

    const response = await POST(
      request({
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds,
        deletedPaths,
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      }),
    )

    expect(response.status).toBe(200)
    expect(finalizeWorkspaceCheckpointMock).toHaveBeenCalledWith(
      "owner@example.com",
      "workspaces/owner/",
      "1".repeat(64),
      reservationIds,
      deletedPaths,
      CHECKPOINT_FINALIZATION_PROOF,
      "nonce-1",
      2_000_000_000,
    )
  })

  it("accepts a deletion path at the canonical UTF-8 byte limit", async () => {
    const boundaryPath = [
      "a".repeat(255),
      "b".repeat(255),
      "c".repeat(254),
      "d",
    ].join("/")

    const response = await POST(
      request({
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [boundaryPath],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      }),
    )

    expect(Buffer.byteLength(boundaryPath, "utf8")).toBe(768)
    expect(response.status).toBe(200)
    expect(finalizeWorkspaceCheckpointMock).toHaveBeenCalled()
  })

  it.each([
    [
      "a missing array",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "a malformed base generation",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "not-a-generation",
        reservationIds: [],
        deletedPaths: [],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "a malformed reservation UUID",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: ["not-a-uuid"],
        deletedPaths: [],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "a non-array reservation list",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: "11111111-2222-4333-8444-555555555555",
        deletedPaths: [],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "duplicate reservation UUIDs",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [
          "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE",
        ],
        deletedPaths: [],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "an empty deletion path",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: ["   "],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "duplicate deletion paths",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: ["memory/old.md", "memory/old.md"],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "a non-string deletion path",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [42],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "a deletion path over the canonical UTF-8 byte limit",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [
          [
            "a".repeat(255),
            "b".repeat(255),
            "c".repeat(255),
            "dd",
          ].join("/"),
        ],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "a multibyte deletion path over the canonical UTF-8 byte limit",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [
          Array.from({ length: 4 }, () => "é".repeat(96)).join("/"),
        ],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
      },
    ],
    [
      "a missing finalization proof",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [],
      },
    ],
    [
      "an empty finalization proof",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [],
        checkpointFinalizationProof: "",
      },
    ],
    [
      "a non-string finalization proof",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [],
        checkpointFinalizationProof: 42,
      },
    ],
    [
      "an oversized finalization proof",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [],
        checkpointFinalizationProof: "x".repeat(4_097),
      },
    ],
    [
      "a multibyte finalization proof over the byte limit",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [],
        checkpointFinalizationProof: "💥".repeat(1_025),
      },
    ],
    [
      "an undeclared field",
      {
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        deletedPaths: [],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
        workspaceGeneration: "2".repeat(64),
      },
    ],
  ])("rejects finalize-checkpoint with %s", async (_label, body) => {
    const response = await POST(request(body))

    expect(response.status).toBe(400)
    expect(finalizeWorkspaceCheckpointMock).not.toHaveBeenCalled()
  })

  it("caps the total finalize-checkpoint batch cardinality", async () => {
    const response = await POST(
      request({
        operation: "finalize-checkpoint",
        baseWorkspaceGeneration: "1".repeat(64),
        reservationIds: [],
        checkpointFinalizationProof: CHECKPOINT_FINALIZATION_PROOF,
        deletedPaths: Array.from(
          { length: 250_001 },
          (_value, index) => `memory/deleted-${index}.md`,
        ),
      }),
    )

    expect(response.status).toBe(400)
    expect(finalizeWorkspaceCheckpointMock).not.toHaveBeenCalled()
  })

  it("releases an aborted batch's sibling reservations for the signed owner", async () => {
    const response = await POST(
      request({
        operation: "release-upload",
        reservationIds: [
          "11111111-2222-4333-8444-555555555555",
          "66666666-7777-4888-8999-aaaaaaaaaaaa",
        ],
      }),
    )

    expect(response.status).toBe(200)
    expect(releaseWorkspaceUploadsMock).toHaveBeenCalledWith(
      "owner@example.com",
      [
        "11111111-2222-4333-8444-555555555555",
        "66666666-7777-4888-8999-aaaaaaaaaaaa",
      ],
    )
  })

  it("rejects a release that carries anything but reservation ids", async () => {
    const response = await POST(
      request({
        operation: "release-upload",
        reservationIds: ["11111111-2222-4333-8444-555555555555"],
        path: "memory/notes.md",
      }),
    )

    expect(response.status).toBe(400)
    expect(releaseWorkspaceUploadsMock).not.toHaveBeenCalled()
  })

  it("rejects an empty, malformed, or duplicated release batch", async () => {
    for (const reservationIds of [
      [],
      ["not-a-uuid"],
      [
        "11111111-2222-4333-8444-555555555555",
        "11111111-2222-4333-8444-555555555555",
      ],
      Array.from({ length: 251 }, () => "11111111-2222-4333-8444-555555555555"),
    ]) {
      const response = await POST(
        request({ operation: "release-upload", reservationIds }),
      )
      expect(response.status).toBe(400)
    }
    expect(releaseWorkspaceUploadsMock).not.toHaveBeenCalled()
  })

  // Private Drive delivery (#1885). The route's job is to bind the owner from
  // the signed context (never from the payload) and to keep the broker's
  // machine-readable refusal code intact so the skill can branch on it.
  it("stages a Drive delivery against the signed owner", async () => {
    const response = await POST(
      request({
        operation: "drive-upload",
        path: "deck.pptx",
        contentType:
          "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        contentLength: 1024,
        idempotencyKey: "drive-delivery-idempotency",
        checksumSha256: "A".repeat(43) + "=",
      }),
    )

    expect(response.status).toBe(200)
    expect(createDriveDeliveryUploadMock).toHaveBeenCalledWith({
      ownerEmail: "owner@example.com",
      fileName: "deck.pptx",
      contentType:
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      contentLength: 1024,
      contextKey: "session-1:nonce-1",
      idempotencyKey: "drive-delivery-idempotency",
      checksumSha256: "A".repeat(43) + "=",
    })
  })

  it("rejects a Drive staging request missing its integrity fields", async () => {
    for (const body of [
      { operation: "drive-upload", path: "deck.pptx" },
      {
        operation: "drive-upload",
        path: "deck.pptx",
        contentType: "application/pdf",
        contentLength: 10,
      },
    ]) {
      const response = await POST(request(body))
      expect(response.status).toBe(400)
    }
    expect(createDriveDeliveryUploadMock).not.toHaveBeenCalled()
  })

  it("delivers a claimed reservation to the signed owner's Drive", async () => {
    const response = await POST(
      request({
        operation: "deliver-to-drive",
        reservationId: "11111111-2222-4333-8444-555555555555",
      }),
    )

    expect(response.status).toBe(200)
    await expect(response.json()).resolves.toMatchObject({
      fileId: "drive-file-1",
      sharedWith: "owner@example.com",
    })
    expect(deliverStagedUploadToDriveMock).toHaveBeenCalledWith(
      "owner@example.com",
      "11111111-2222-4333-8444-555555555555",
    )
  })

  it("surfaces a Drive refusal with its code and never a public fallback", async () => {
    const { DriveDeliveryError } = await import(
      "@/lib/agent-workspace/drive-delivery"
    )
    deliverStagedUploadToDriveMock.mockRejectedValue(
      new DriveDeliveryError(
        "share_failed",
        "Drive refused to share the file with owner@example.com. The file was not delivered — retry the delivery.",
      ),
    )

    const response = await POST(
      request({
        operation: "deliver-to-drive",
        reservationId: "11111111-2222-4333-8444-555555555555",
      }),
    )

    expect(response.status).toBe(409)
    const body = (await response.json()) as { error: string; code: string }
    expect(body.code).toBe("share_failed")
    expect(body.error).toContain("retry the delivery")
    expect(JSON.stringify(body)).not.toMatch(/public/i)
  })

  it("reports an unsupported Drive type as a 400 with its code", async () => {
    const { DriveDeliveryError } = await import(
      "@/lib/agent-workspace/drive-delivery"
    )
    createDriveDeliveryUploadMock.mockRejectedValue(
      new DriveDeliveryError("unsupported_type", "Cannot deliver .zip to Drive"),
    )

    const response = await POST(
      request({
        operation: "drive-upload",
        path: "archive.zip",
        contentType: "application/zip",
        contentLength: 10,
        idempotencyKey: "drive-delivery-idempotency",
        checksumSha256: "A".repeat(43) + "=",
      }),
    )

    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      code: "unsupported_type",
    })
  })

  it("reports an agent account that is still being created with its own code", async () => {
    const { DriveDeliveryError } = await import(
      "@/lib/agent-workspace/drive-delivery"
    )
    deliverStagedUploadToDriveMock.mockRejectedValue(
      new DriveDeliveryError("account_not_ready", "Setup can take 30 to 60 minutes."),
    )

    const response = await POST(
      request({
        operation: "deliver-to-drive",
        reservationId: "11111111-2222-4333-8444-555555555555",
      }),
    )

    expect(response.status).toBe(409)
    await expect(response.json()).resolves.toMatchObject({
      code: "account_not_ready",
      error: "Setup can take 30 to 60 minutes.",
    })
  })

  it("reports a Drive create failure as an upstream 502 with its code", async () => {
    const { DriveDeliveryError } = await import(
      "@/lib/agent-workspace/drive-delivery"
    )
    deliverStagedUploadToDriveMock.mockRejectedValue(
      new DriveDeliveryError(
        "create_failed",
        "Drive could not be reached to upload the file: timed out",
      ),
    )

    const response = await POST(
      request({
        operation: "deliver-to-drive",
        reservationId: "11111111-2222-4333-8444-555555555555",
      }),
    )

    expect(response.status).toBe(502)
    await expect(response.json()).resolves.toMatchObject({
      code: "create_failed",
    })
  })

  it("never logs a Drive delivery's file name, only its extension", async () => {
    const studentFile = "Jordan Smith IEP.pdf"
    const body = {
      operation: "drive-upload",
      path: studentFile,
      contentType: "application/pdf",
      contentLength: 10,
      idempotencyKey: "drive-delivery-idempotency",
      checksumSha256: "A".repeat(43) + "=",
    }
    mockLogInfo.mockClear()
    mockLogWarn.mockClear()
    await POST(request(body))
    createDriveDeliveryUploadMock.mockRejectedValueOnce(new Error("boom"))
    await POST(request(body))

    const logged = JSON.stringify([
      ...mockLogInfo.mock.calls,
      ...mockLogWarn.mock.calls,
    ])
    expect(mockLogInfo).toHaveBeenCalled()
    expect(mockLogWarn).toHaveBeenCalled()
    expect(logged).not.toContain("Jordan")
    expect(logged).toContain('"path":"*.pdf"')
  })

  it("never logs a name with no real extension, even inside a Drive refusal", async () => {
    const { DriveDeliveryError } = await import(
      "@/lib/agent-workspace/drive-delivery"
    )
    createDriveDeliveryUploadMock.mockRejectedValueOnce(
      new DriveDeliveryError(
        "unsupported_type",
        "Cannot deliver .garcia to Drive — deliverable types are .pdf",
      ),
    )
    mockLogWarn.mockClear()
    const response = await POST(
      request({
        operation: "drive-upload",
        path: "Maria.Garcia",
        contentType: "application/pdf",
        contentLength: 10,
        idempotencyKey: "drive-delivery-idempotency",
        checksumSha256: "A".repeat(43) + "=",
      }),
    )

    // The agent still gets the actionable message...
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toMatchObject({
      code: "unsupported_type",
      error: expect.stringContaining(".garcia"),
    })
    // ...but the log carries neither the name nor its last dot-segment.
    const logged = JSON.stringify(mockLogWarn.mock.calls)
    expect(mockLogWarn).toHaveBeenCalled()
    expect(logged.toLowerCase()).not.toContain("garcia")
    expect(logged.toLowerCase()).not.toContain("maria")
    expect(logged).toContain('"path":"*"')
    expect(logged).toContain('"error":"unsupported_type"')
  })

  it("generation-fences deletes inside the signed prefix", async () => {
    const response = await POST(
      request({
        operation: "delete",
        path: "memory/removed.md",
        workspaceGeneration: "2".repeat(64),
      }),
    )

    expect(response.status).toBe(200)
    expect(deleteWorkspacePathMock).toHaveBeenCalledWith(
      "workspaces/owner/",
      "memory/removed.md",
      "2".repeat(64),
    )
  })
})

describe("POST /api/agent/workspace-storage — public link refused (#1886)", () => {
  function refuse(kinds: readonly string[]) {
    completeWorkspaceUploadMock.mockRejectedValue(
      new WorkspacePublicArtifactRefusedError(kinds),
    )
    return POST(
      request({
        operation: "complete-upload",
        reservationId: "11111111-2222-4333-8444-555555555555",
      }),
    )
  }

  // 422, not 409: a 409 is the "lost completion race, retry" status the broker
  // uses elsewhere, and this refusal is the one rejection where a retry is
  // exactly the wrong move.
  it("answers 422 with the code, the kinds and the private-delivery guidance", async () => {
    const response = await refuse(["psd-student-id"])

    expect(response.status).toBe(422)
    const body = (await response.json()) as {
      error: string
      code: string
      kinds: string[]
    }
    expect(body.code).toBe("personal_data_detected")
    expect(body.kinds).toEqual(["psd-student-id"])
    expect(body.error).toContain("psd-student-id")
    expect(body.error).toContain("Do NOT retry")
    // Names BOTH private routes, so the agent does not have to remember them.
    expect(body.error).toContain("--to drive")
    expect(body.error).toContain("Atrium")
  })

  it("reports every kind that matched", async () => {
    const response = await refuse(["email", "us-phone"])
    await expect(response.json()).resolves.toMatchObject({
      code: "personal_data_detected",
      kinds: ["email", "us-phone"],
    })
  })

  it("counts the refusal in agent_failures as a router warning", async () => {
    await refuse(["ssn"])

    const insert = executeQueryMock.mock.calls.find(
      (call) => call[1] === "recordPublicArtifactPersonalDataRefusal",
    )
    expect(insert).toBeDefined()
    const values: Record<string, unknown>[] = []
    const db = {
      insert: () => ({
        values: (row: Record<string, unknown>) => {
          values.push(row)
          return row
        },
      }),
    }
    ;(insert![0] as (database: typeof db) => unknown)(db)
    expect(values[0]).toMatchObject({
      source: "router",
      severity: "warn",
      userId: "owner@example.com",
      sessionId: "session-1",
      errorClass: "PublicArtifactPersonalDataRefused",
    })
    expect(values[0]!.errorMessage).toContain("ssn")
  })

  it("still returns the refusal when the failure row cannot be written", async () => {
    // Best-effort reporting: losing the count must not turn a clean refusal
    // into a 502 the agent reads as "retry later".
    executeQueryMock.mockRejectedValue(new Error("database unavailable"))
    const response = await refuse(["ssn"])

    expect(response.status).toBe(422)
    await expect(response.json()).resolves.toMatchObject({
      code: "personal_data_detected",
    })
    expect(mockLogError).toHaveBeenCalled()
  })

  it("never logs a public artifact's name, only its extension", async () => {
    const studentFile = "Garcia_IEP_summary.pdf"
    const body = {
      operation: "publish",
      path: studentFile,
      contentType: "application/pdf",
      contentLength: 10,
      idempotencyKey: "publish-idempotency",
      checksumSha256: "A".repeat(43) + "=",
    }
    mockLogInfo.mockClear()
    mockLogWarn.mockClear()
    await POST(request(body))
    createPublicArtifactUploadMock.mockRejectedValueOnce(new Error("boom"))
    await POST(request(body))
    createPublicArtifactDownloadUrlMock.mockRejectedValueOnce(new Error("boom"))
    await POST(
      request({ operation: "download-public", path: "Maria.Garcia" }),
    )

    const logged = JSON.stringify([
      ...mockLogInfo.mock.calls,
      ...mockLogWarn.mock.calls,
    ])
    expect(mockLogWarn).toHaveBeenCalled()
    expect(logged.toLowerCase()).not.toContain("garcia")
    expect(logged).toContain('"path":"*.pdf"')
    // A last dot-segment that is not a publishable type is not logged either.
    expect(logged).toContain('"path":"*"')
  })

  it("logs the kinds and never the file name on a refusal", async () => {
    await refuse(["psd-student-id"])
    const logged = JSON.stringify(mockLogWarn.mock.calls)
    expect(logged).toContain("psd-student-id")
    expect(logged).not.toContain("2215242")
  })
})

describe("POST /api/agent/workspace-storage on a goal check", () => {
  it("syncs the private workspace but never publishes or delivers", async () => {
    verifyContextMock.mockResolvedValue({
      ownerEmail: "owner@example.com",
      actorEmail: "owner@example.com",
      mode: "goal",
      sessionId: "session-1",
      workspacePrefix: "owner",
      nonce: "nonce-1",
    })
    listWorkspaceObjectsMock.mockResolvedValue({ objects: [] })
    expect((await POST(request({ operation: "list" }))).status).toBe(200)
    for (const operation of [
      "publish",
      "download-public",
      "drive-upload",
      "deliver-to-drive",
      "scratch-upload",
    ]) {
      expect((await POST(request({ operation }))).status).toBe(403)
    }
  })
})
