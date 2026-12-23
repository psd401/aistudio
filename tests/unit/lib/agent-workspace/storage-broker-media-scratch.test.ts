/** @jest-environment node */

/**
 * Transport for psd-transcribe and psd-media. Signed with the REAL presigner:
 * whether the retention tag travels as a signed header or gets hoisted into the
 * query string is the presigner's decision, and a mock would hide it.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from "@jest/globals"
import { S3Client } from "@aws-sdk/client-s3"

jest.mock("@/lib/db/drizzle-client", () => ({
  executeQuery: jest.fn(),
  executeTransaction: jest.fn(),
  toPgRows: (value: unknown) => value,
  withUnretriedDatabaseSession: jest.fn(),
}))
jest.mock("@/lib/resource-admission", () => ({
  acquireResourceAdmission: jest.fn(),
  finishResourceAdmission: jest.fn(),
  releaseResourceAdmission: jest.fn(),
  isCapacityDenial: jest.fn(),
}))
jest.mock("@/lib/agent-workspace/mint-client", () => ({
  mintAgentWorkspaceTokenViaBoundary: jest.fn(),
}))

const PREFIX = "jsmith"
const SCRATCH = ".media-scratch/36bb0456-1c51-4fb8-97d1-4e87d02765ce.m4a"
const CHECKSUM = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
const ENV = {
  AWS_REGION: "us-east-1",
  AWS_ACCESS_KEY_ID: "test",
  AWS_SECRET_ACCESS_KEY: "test",
  AGENT_WORKSPACE_BUCKET: "psd-agents-test",
}
const savedEnv = { ...process.env }

let broker: typeof import("@/lib/agent-workspace/storage-broker")

beforeAll(async () => {
  broker = await import("@/lib/agent-workspace/storage-broker")
})
beforeEach(() => {
  Object.assign(process.env, ENV)
  broker.resetWorkspaceStorageClientForTests()
})
afterEach(() => {
  jest.restoreAllMocks()
  process.env = { ...savedEnv }
  broker.resetWorkspaceStorageClientForTests()
})

const upload = (relativePath: string) =>
  broker.createMediaScratchUploadUrl({
    signedWorkspacePrefix: PREFIX,
    relativePath,
    contentLength: 4,
    checksumSha256: CHECKSUM,
  })

describe("media scratch", () => {
  it("signs an upload into the owner's scratch folder with the retention tag as a header", async () => {
    const result = await upload(SCRATCH)
    const url = new URL(result.uploadUrl)

    expect(url.pathname).toBe(`/${PREFIX}/${SCRATCH}`)
    expect(url.searchParams.get("X-Amz-SignedHeaders")?.split(";")).toEqual(
      expect.arrayContaining([
        "content-length",
        "content-type",
        "x-amz-checksum-sha256",
        "x-amz-tagging",
      ]),
    )
    expect(url.searchParams.has("x-amz-tagging")).toBe(false)
    expect(result.requiredHeaders).toEqual({
      "Content-Length": "4",
      "Content-Type": "application/octet-stream",
      "x-amz-checksum-sha256": CHECKSUM,
      "x-amz-tagging": "Scope=media-scratch",
    })
  })

  it.each([
    "MEMORY.md",
    "work/recording.m4a",
    ".media-scratch/recording.m4a",
    `.media-scratch/../MEMORY.md`,
    `${SCRATCH}/x.m4a`,
    `x/${SCRATCH}`,
    `${SCRATCH}\n`,
  ])("refuses %j for upload, download and delete", async (relativePath) => {
    const send = jest.spyOn(S3Client.prototype, "send")

    await expect(upload(relativePath)).rejects.toThrow("Invalid media scratch path")
    await expect(
      broker.createMediaScratchDownloadUrl(PREFIX, relativePath),
    ).rejects.toThrow("Invalid media scratch path")
    await expect(
      broker.deleteMediaScratch(PREFIX, relativePath),
    ).rejects.toThrow("Invalid media scratch path")
    expect(send).not.toHaveBeenCalled()
  })

  it("deletes the exact version, so no copy of a recording stays behind", async () => {
    const send = jest
      .spyOn(S3Client.prototype, "send")
      .mockImplementation(async () => ({ VersionId: "v1" }))

    await expect(broker.deleteMediaScratch(PREFIX, SCRATCH)).resolves.toEqual({
      deleted: true,
    })
    expect(send.mock.calls[1]?.[0].input).toEqual({
      Bucket: ENV.AGENT_WORKSPACE_BUCKET,
      Key: `${PREFIX}/${SCRATCH}`,
      VersionId: "v1",
    })
  })
})
