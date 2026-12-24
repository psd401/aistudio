#!/usr/bin/env python3
"""Start the image's gateway on a workspace from the previous OpenClaw release.

The canary turn starts from an empty workspace, so it can't catch a gateway
that fails while upgrading a returning user's databases, or while starting
again on that workspace after a new container restores it. build-and-push.sh
runs this in the built image, as root, through the start each turn uses.

The saved chat in agent.sql holds fields that only the previous release wrote.
The gateway refuses to open it until they are converted (legacy_chats.py).
"""

import asyncio
import os
import pwd
import shutil
import sqlite3
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, os.environ.get("PROBE_APP_DIR", "/app"))
import agentcore_wrapper  # noqa: E402
import harness_adapter  # noqa: E402
import workspace_sync  # noqa: E402

FIXTURES = Path(__file__).resolve().parent
WORKSPACE = Path("/home/node/.openclaw")
DATABASES = {
    "state.sql": WORKSPACE / "state/openclaw.sqlite",
    "agent.sql": WORKSPACE / "agents/main/agent/openclaw-agent.sqlite",
}
IDENTITY = WORKSPACE / "identity"
# The previous release's sign-in files, with a new key and a made-up token.
WRITE_SIGN_IN_FILES = """
const { createHash, generateKeyPairSync } = require("node:crypto");
const { writeFileSync } = require("node:fs");
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const rawKey = publicKey.export({ type: "spki", format: "der" }).subarray(-32);
const deviceId = createHash("sha256").update(rawKey).digest("hex");
const updatedAtMs = 1785000000000;
const files = {
  "device.json": {
    version: 1,
    deviceId,
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    createdAtMs: updatedAtMs,
  },
  "device-auth.json": {
    version: 1,
    deviceId,
    tokens: {
      operator: {
        token: "made-up",
        role: "operator",
        scopes: ["operator.read"],
        updatedAtMs,
      },
    },
  },
};
for (const [name, content] of Object.entries(files)) {
  writeFileSync(`${process.argv[1]}/${name}`, JSON.stringify(content));
}
"""


# Most people's databases have the memory search table. Python's SQLite can't
# create one, so this uses the extension OpenClaw ships.
ADD_SEARCH_TABLE = """
const { DatabaseSync } = require("node:sqlite");
const database = new DatabaseSync(process.argv[1], { allowExtension: true });
database.loadExtension(process.argv[2]);
database.exec(
  "CREATE VIRTUAL TABLE memory_index_chunks_vec " +
    "USING vec0(id TEXT PRIMARY KEY, embedding FLOAT[4])",
);
database.close();
"""
OPENCLAW_ROOT = Path(os.environ.get("PROBE_OPENCLAW_DIR", "/app/node_modules"))


def schema_version(path: Path) -> int:
    with sqlite3.connect(path) as database:
        return database.execute("PRAGMA user_version").fetchone()[0]


def install_previous_databases() -> dict[Path, int]:
    """Replace the image's databases with the fixtures, owned by node."""
    node = pwd.getpwnam("node")
    versions = {}
    for fixture, path in DATABASES.items():
        for suffix in ("", "-wal", "-shm"):
            Path(f"{path}{suffix}").unlink(missing_ok=True)
        path.parent.mkdir(parents=True, exist_ok=True)
        with sqlite3.connect(path) as database:
            database.executescript((FIXTURES / fixture).read_text())
        if fixture == "agent.sql":
            extension = next(OPENCLAW_ROOT.rglob("vec0.so"))
            subprocess.run(
                ["node", "-e", ADD_SEARCH_TABLE, str(path), str(extension)],
                check=True,
            )
        path.chmod(0o600)
        for owned in (path, *path.parents):
            if owned == WORKSPACE:
                break
            os.chown(owned, node.pw_uid, node.pw_gid)
        versions[path] = schema_version(path)
    return versions


def install_previous_sign_in() -> None:
    node = pwd.getpwnam("node")
    IDENTITY.mkdir(mode=0o700, exist_ok=True)
    subprocess.run(["node", "-e", WRITE_SIGN_IN_FILES, str(IDENTITY)], check=True)
    for path in (IDENTITY, *IDENTITY.iterdir()):
        os.chown(path, node.pw_uid, node.pw_gid)
        path.chmod(0o700 if path.is_dir() else 0o600)


def restore_in_new_container() -> None:
    """Give the saved files new inodes, leaving out what a restore leaves out."""
    saved = {
        path.relative_to(WORKSPACE).as_posix()
        for folder in ("client", "identity", "state")
        for path in (WORKSPACE / folder).iterdir()
        if path.is_file()
    }
    skipped = {path for path in saved if workspace_sync._should_skip_relative(path)}
    imported = workspace_sync._imported_sign_in_files(saved)
    if not imported:
        raise RuntimeError("the first start saved no credential store")
    for relative in saved:
        path = WORKSPACE / relative
        if relative in imported | skipped:
            path.unlink()
            continue
        metadata = path.stat()
        restored = path.with_name(f"{path.name}.restored")
        shutil.copy2(path, restored)
        os.chown(restored, metadata.st_uid, metadata.st_gid)
        restored.replace(path)


def start_gateway() -> None:
    try:
        asyncio.run(agentcore_wrapper._start_gateway())
    finally:
        agentcore_wrapper.adapter.shutdown()


def main() -> None:
    before = install_previous_databases()
    install_previous_sign_in()
    start_gateway()
    for path, version in before.items():
        upgraded = schema_version(path)
        if upgraded <= version:
            raise RuntimeError(f"{path.name} is still on schema {upgraded}")
        print(f"{path.name}: schema {version} -> {upgraded}")
    expected = harness_adapter.AGENT_SCHEMA_VERSION
    if schema_version(DATABASES["agent.sql"]) != expected:
        raise RuntimeError(f"set AGENT_SCHEMA_VERSION to match, not {expected}")
    with sqlite3.connect(DATABASES["agent.sql"]) as database:
        kept = database.execute(
            "SELECT count(*) FROM transcript_events "
            "WHERE event_json LIKE '%upgrade probe answer%'"
        ).fetchone()[0]
    if kept != 1:
        raise RuntimeError(f"the saved reply was found {kept} times, expected 1")
    restore_in_new_container()
    start_gateway()
    print("The upgraded workspace started again after a restore")
    print("Upgrade probe PASSED")


if __name__ == "__main__":
    main()
