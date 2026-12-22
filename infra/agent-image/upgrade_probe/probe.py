#!/usr/bin/env python3
"""Start the image's gateway on databases from the previous OpenClaw release.

The canary turn starts from an empty workspace, so it can't catch a gateway
that fails while upgrading a returning user's databases. build-and-push.sh runs
this in the built image, as root, through the adapter the agent uses.
"""

import os
import pwd
import sqlite3
import sys
from pathlib import Path

sys.path.insert(0, os.environ.get("PROBE_APP_DIR", "/app"))
import harness_adapter  # noqa: E402

FIXTURES = Path(__file__).resolve().parent
WORKSPACE = Path("/home/node/.openclaw")
DATABASES = {
    "state.sql": WORKSPACE / "state/openclaw.sqlite",
    "agent.sql": WORKSPACE / "agents/main/agent/openclaw-agent.sqlite",
}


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
        path.chmod(0o600)
        for owned in (path, *path.parents):
            if owned == WORKSPACE:
                break
            os.chown(owned, node.pw_uid, node.pw_gid)
        versions[path] = schema_version(path)
    return versions


def main() -> None:
    before = install_previous_databases()
    adapter = harness_adapter.OpenClawAdapter()
    try:
        adapter.configure({"gateway_port": 3100})
    finally:
        adapter.shutdown()
    for path, version in before.items():
        upgraded = schema_version(path)
        if upgraded <= version:
            raise RuntimeError(f"{path.name} is still on schema {upgraded}")
        print(f"{path.name}: schema {version} -> {upgraded}")
    with sqlite3.connect(DATABASES["agent.sql"]) as database:
        kept = database.execute(
            "SELECT count(*) FROM transcript_events "
            "WHERE event_json LIKE '%upgrade probe answer%'"
        ).fetchone()[0]
    if kept != 1:
        raise RuntimeError(f"the saved reply was found {kept} times, expected 1")
    print("Upgrade probe PASSED")


if __name__ == "__main__":
    main()
