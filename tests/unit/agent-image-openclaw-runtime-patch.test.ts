/** @jest-environment node */

import { join } from "node:path"

import { validatedFs } from "@/lib/filesystem/validated-fs"

const { readFileSync } = validatedFs
const repoRoot = join(__dirname, "..", "..")
const imageDir = join(repoRoot, "infra", "agent-image")
const dockerfile = readFileSync(join(imageDir, "Dockerfile"), "utf8")
const buildScript = readFileSync(
  join(imageDir, "build-and-push.sh"),
  "utf8",
)
const runtimePatch = readFileSync(
  join(imageDir, "openclaw_runtime_patch.mjs"),
  "utf8"
)

// infra/agent-image/test_aborted_run_hint.py runs the patch script itself.
describe("pinned OpenClaw runtime patch", () => {
  it("ships and executes the patch before making /app immutable", () => {
    expect(dockerfile).toContain(
      "COPY *.py *.mjs workspace_policy.json /app/",
    )
    expect(buildScript).toContain(
      'cp "${CANONICAL_WORKSPACE_POLICY}" "${STAGED_WORKSPACE_POLICY}"',
    )
    expect(dockerfile).toContain(
      "RUN node /app/openclaw_runtime_patch.mjs /app/dist"
    )
    expect(dockerfile.indexOf("node /app/openclaw_runtime_patch.mjs")).toBeLessThan(
      dockerfile.indexOf("chmod -R a-w /app")
    )
  })

  it("is pinned to the host release the Dockerfile builds on", () => {
    const host = dockerfile.match(/^# {3}ghcr\.io\/openclaw\/openclaw:(\S+)$/m)
    expect(host).not.toBeNull()
    expect(runtimePatch).toContain(
      `const EXPECTED_OPENCLAW_VERSION = "${host?.[1]}"`
    )
  })
})

describe("agent image layer limit", () => {
  // AgentCore can't mount an image with 54 or more layers, and the base image
  // plus ours is over that until it is flattened.
  it("flattens the built image before probing and pushing it", () => {
    const build = buildScript.indexOf('docker build "${DOCKER_BUILD_ARGS[@]}"')
    const flatten = buildScript.indexOf(
      '"${SCRIPT_DIR}/flatten_image.py" "${ECR_URI}:${TAG}"',
    )
    const probe = buildScript.indexOf("docker run --rm")
    const push = buildScript.indexOf("docker push")
    expect(build).toBeGreaterThan(-1)
    expect(flatten).toBeGreaterThan(build)
    expect(probe).toBeGreaterThan(flatten)
    expect(push).toBeGreaterThan(flatten)
  })
})
