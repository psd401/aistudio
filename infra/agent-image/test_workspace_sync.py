"""Tests for workspace_sync restore-traversal guard + periodic-push lifecycle
(REV-COR-358).

Run:
    uv run --python 3.12 --no-project python3 -m unittest infra/agent-image/test_workspace_sync.py

workspace_sync imports only stdlib at module load (boto3 is imported lazily
inside _s3()), so no dependency stubbing is required. Tests monkeypatch
WORKSPACE_DIR to a temp dir and replace _s3()/_bucket()/push_workspace so no
network or real filesystem outside the temp dir is touched.
"""

import os
import io
import json
import pathlib
import pwd
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, os.path.dirname(__file__))

import workspace_sync  # noqa: E402


class _FakeResponse(io.BytesIO):
    def __init__(self, body, content_length=None):
        super().__init__(body)
        self.headers = {}
        if content_length is not None:
            self.headers["Content-Length"] = str(content_length)

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc_value, traceback):
        self.close()


class PullTraversalTests(unittest.TestCase):
    def setUp(self):
        # Persistent temp dir (not a context manager) so on-disk assertions in
        # the test body run before cleanup. `.resolve()` normalizes the macOS
        # /var -> /private/var symlink so containment comparisons are stable.
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, ignore_errors=True)
        self.root = (Path(td) / "workspace")
        self.root.mkdir()
        self.root = self.root.resolve()
        if os.geteuid() == 0:
            node = pwd.getpwnam("node")
            os.chmod(Path(td), 0o755)
            os.chown(self.root, node.pw_uid, node.pw_gid)
        workspace_sync._uploaded_state.clear()
        self.addCleanup(workspace_sync._uploaded_state.clear)
        workspace_sync._force_exact_workspace_restores.clear()
        self.addCleanup(
            workspace_sync._force_exact_workspace_restores.clear
        )

    def _run_pull(self, keys, prefix="userA", entries=None, contents=None):
        downloaded = []
        response_bodies = {}

        def fake_broker(payload, **_kwargs):
            self.assertEqual(payload, {"operation": "list"})
            result = {"paths": keys}
            if entries is not None:
                result["entries"] = entries
            return result

        def fake_download_spec(relative):
            downloaded.append((relative, str(self.root / relative)))
            body = (
                contents.get(relative, b"x")
                if contents is not None
                else (
                    workspace_sync._OPENCLAW_MIGRATION_MARKER_BYTES
                    if relative == workspace_sync.OPENCLAW_MIGRATION_MARKER
                    else b"x"
                )
            )
            url = f"https://download.invalid/{relative}"
            response_bodies[url] = body
            return (
                url,
                len(body),
                {"Range": f"bytes=0-{len(body) - 1}"},
            )

        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root), \
                mock.patch.object(workspace_sync, "_broker_request", side_effect=fake_broker), \
                mock.patch.object(workspace_sync, "_download_spec", side_effect=fake_download_spec), \
                mock.patch.object(
                    workspace_sync.urllib.request,
                    "urlopen",
                    side_effect=lambda request, **_kwargs: _FakeResponse(
                        response_bodies[request.full_url]
                    ),
                ):
            count = workspace_sync.pull_workspace(prefix)
        escaped = [d for (_, d) in downloaded
                   if not Path(d).resolve().is_relative_to(self.root)]
        return count, downloaded, escaped

    def test_traversal_key_fails_the_entire_restore_before_writing(self):
        keys = [
            "../../home/node/.ssh/authorized_keys",  # classic zip-slip
            "../evil.txt",                            # single-level escape
            "notes/ok.md",                            # benign control
        ]
        with self.assertRaises(workspace_sync.WorkspaceRestoreIncomplete):
            self._run_pull(keys)
        self.assertFalse((self.root / "notes" / "ok.md").exists())

    def test_forced_restore_prunes_uncommitted_local_extras_and_restores_seed(self):
        # Dirty turn changed a required parent from a directory to a file.
        (self.root / "memory").write_bytes(b"blocking file")
        (self.root / "new-local.md").write_bytes(b"uncommitted")
        outside = self.root.parent / "outside"
        outside.mkdir()
        (outside / "sentinel").write_bytes(b"outside")
        (self.root / "state").symlink_to(outside, target_is_directory=True)
        (self.root / "leaf.md").symlink_to(outside / "sentinel")
        (self.root / "absent-link").symlink_to(outside / "sentinel")
        os.mkfifo(self.root / "absent-fifo")
        (self.root / "absent-empty-directory").mkdir()
        directory_leaf = self.root / "directory-leaf.md"
        directory_leaf.mkdir()
        (directory_leaf / "dirty-child").write_bytes(b"uncommitted")
        sidecar = (
            self.root
            / "agents"
            / "main"
            / "agent"
            / "openclaw.sqlite-wal"
        )
        sidecar.parent.mkdir(parents=True)
        sidecar.mkdir()
        (sidecar / "uncommitted-pages").write_bytes(b"WAL pages")
        reindex_lock = sidecar.parent / ".reindex-lock.sqlite"
        reindex_lock.symlink_to(outside / "sentinel")
        authored_wal = self.root / "notes-wal"
        authored_journal = self.root / "project-journal"
        authored_wal.write_bytes(b"authored")
        authored_journal.write_bytes(b"authored")
        (self.root / "IDENTITY.md").write_bytes(b"dirty identity")
        (self.root / "SOUL.md").write_bytes(b"image-owned soul")
        attachment = self.root / "attachments" / "input.pdf"
        attachment.parent.mkdir()
        attachment.write_bytes(b"router input")
        workspace_sync.invalidate_local_workspace("owner-exact")

        with mock.patch.object(
            workspace_sync,
            "_IMAGE_WORKSPACE_SEEDS",
            {"IDENTITY.md": b"image identity"},
        ):
            self._run_pull(
                [
                    "memory/committed.md",
                    "state/openclaw.sqlite",
                    "leaf.md",
                    "directory-leaf.md",
                    "notes-wal",
                    "project-journal",
                ],
                prefix="owner-exact",
                contents={
                    "memory/committed.md": b"committed",
                    "state/openclaw.sqlite": b"database",
                    "leaf.md": b"committed leaf",
                    "directory-leaf.md": b"committed directory leaf",
                    "notes-wal": b"authored",
                    "project-journal": b"authored",
                },
            )

        self.assertEqual(
            (self.root / "memory" / "committed.md").read_bytes(),
            b"committed",
        )
        self.assertFalse((self.root / "new-local.md").exists())
        self.assertFalse((self.root / "absent-link").exists())
        self.assertFalse((self.root / "absent-fifo").exists())
        self.assertFalse((self.root / "absent-empty-directory").exists())
        self.assertEqual(
            (self.root / "state" / "openclaw.sqlite").read_bytes(),
            b"database",
        )
        self.assertEqual((outside / "sentinel").read_bytes(), b"outside")
        self.assertFalse((self.root / "leaf.md").is_symlink())
        self.assertEqual(
            (self.root / "leaf.md").read_bytes(),
            b"committed leaf",
        )
        self.assertTrue((self.root / "directory-leaf.md").is_file())
        self.assertEqual(
            (self.root / "directory-leaf.md").read_bytes(),
            b"committed directory leaf",
        )
        self.assertFalse(sidecar.exists())
        self.assertFalse(reindex_lock.exists())
        self.assertEqual(authored_wal.read_bytes(), b"authored")
        self.assertEqual(authored_journal.read_bytes(), b"authored")
        self.assertEqual(
            (self.root / "IDENTITY.md").read_bytes(),
            b"image identity",
        )
        self.assertEqual(
            (self.root / "SOUL.md").read_bytes(),
            b"image-owned soul",
        )
        self.assertEqual(attachment.read_bytes(), b"router input")
        self.assertNotIn(
            "owner-exact",
            workspace_sync._force_exact_workspace_restores,
        )

    def test_no_write_outside_workspace_dir(self):
        # Even if download_file were reached, assert nothing lands outside root.
        keys = ["../../tmp/pwned"]
        with self.assertRaises(workspace_sync.WorkspaceRestoreIncomplete):
            self._run_pull(keys)
        self.assertFalse((self.root.parent / "tmp" / "pwned").exists())

    def test_forced_restore_removes_attachment_root_symlink_only(self):
        outside = self.root.parent / "outside-attachments"
        outside.mkdir()
        sentinel = outside / "sentinel"
        sentinel.write_bytes(b"outside")
        (self.root / "attachments").symlink_to(
            outside,
            target_is_directory=True,
        )
        workspace_sync.invalidate_local_workspace("owner-attachments")

        self._run_pull([], prefix="owner-attachments")

        self.assertFalse((self.root / "attachments").exists())
        self.assertEqual(sentinel.read_bytes(), b"outside")

    def test_benign_nested_key_downloads(self):
        keys = ["a/b/c.md"]
        count, downloaded, escaped = self._run_pull(keys)
        self.assertEqual(count, 1)
        self.assertTrue((self.root / "a" / "b" / "c.md").exists())

    def test_declared_empty_object_replaces_image_default_without_download(self):
        destination = self.root / "memory" / "cleared.md"
        destination.parent.mkdir()
        destination.write_bytes(b"image default")
        relative = "memory/cleared.md"

        count, downloaded, escaped = self._run_pull(
            [relative],
            entries=[{"path": relative, "size": 0, "lastModified": 123}],
        )

        self.assertEqual(count, 1)
        self.assertEqual(downloaded, [])
        self.assertEqual(escaped, [])
        self.assertEqual(destination.read_bytes(), b"")

    def test_first_migration_restores_every_legacy_transcript(self):
        keys = [
            "agents/main/sessions/s0001.jsonl",
            "agents/main/sessions/s0002.jsonl",
            "openclaw-workspace-state.json",
            "workspace-attestations/setup.attested",
            "memory/MEMORY.md",
        ]
        count, downloaded, _ = self._run_pull(keys)
        self.assertEqual(count, len(keys))
        self.assertEqual({path for path, _ in downloaded}, set(keys))

    def test_completed_migration_restores_sqlite_not_legacy_archive(self):
        keys = [
            workspace_sync.OPENCLAW_MIGRATION_MARKER,
            "state/openclaw.sqlite",
            "state/openclaw.sqlite-wal",
            "agents/main/agent/openclaw-agent.sqlite",
            "agents/main/agent/openclaw-agent.sqlite-shm",
            "agents/main/sessions/s0001.jsonl",
            (
                "agents/main/session-sqlite-import-archive/"
                "s0001.jsonl.imported-123"
            ),
            "openclaw-workspace-state.json",
            "workspace-attestations/setup.attested",
            "memory/MEMORY.md",
        ]
        count, downloaded, _ = self._run_pull(keys)
        restored = {path for path, _ in downloaded}
        self.assertEqual(count, 4)
        self.assertEqual(
            restored,
            {
                workspace_sync.OPENCLAW_MIGRATION_MARKER,
                "state/openclaw.sqlite",
                "agents/main/agent/openclaw-agent.sqlite",
                "memory/MEMORY.md",
            },
        )

    def test_first_upgrade_restores_the_old_sign_in_files(self):
        keys = [
            "identity/device-auth.json",
            "identity/device.json",
            "state/openclaw.sqlite",
        ]
        _, downloaded, _ = self._run_pull(keys)
        self.assertEqual({path for path, _ in downloaded}, set(keys))

    def test_saved_credential_store_replaces_the_old_sign_in_files(self):
        # OpenClaw keeps the old files on disk, so a warm container has them.
        identity = self.root / "identity"
        identity.mkdir()
        for name in ("device.json", "device-auth.json"):
            (identity / name).write_bytes(b"already imported")
        workspace_sync.invalidate_local_workspace("owner-sign-in")

        _, downloaded, _ = self._run_pull(
            [
                "client/credentials.sqlite",
                "identity/device-auth.json",
                "identity/device.json",
                "state/openclaw.sqlite",
            ],
            prefix="owner-sign-in",
        )

        self.assertEqual(
            {path for path, _ in downloaded},
            {"client/credentials.sqlite", "state/openclaw.sqlite"},
        )
        self.assertFalse((identity / "device.json").exists())
        self.assertFalse((identity / "device-auth.json").exists())

    def test_successful_pull_primes_unchanged_push_cache(self):
        count, _, _ = self._run_pull(
            ["memory/MEMORY.md"],
            prefix="owner-cache",
            contents={"memory/MEMORY.md": b"durable"},
        )
        self.assertEqual(count, 1)

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ), mock.patch.object(
            workspace_sync,
            "_upload_spec",
        ) as prepare:
            self.assertEqual(
                workspace_sync.push_workspace("owner-cache"),
                0,
            )

        prepare.assert_not_called()

    def test_file_changed_after_pull_still_uploads(self):
        self._run_pull(
            ["memory/MEMORY.md"],
            prefix="owner-changed",
            contents={"memory/MEMORY.md": b"before"},
        )
        restored = self.root / "memory" / "MEMORY.md"
        restored.write_bytes(b"after-change")

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ), mock.patch.object(
            workspace_sync,
            "_upload_spec",
            return_value=None,
        ) as prepare:
            self.assertEqual(
                workspace_sync.push_workspace("owner-changed"),
                1,
            )

        prepare.assert_called_once()

    def test_same_size_same_mtime_replacement_still_uploads(self):
        self._run_pull(
            ["memory/MEMORY.md"],
            prefix="owner-replaced",
            contents={"memory/MEMORY.md": b"before"},
        )
        restored = self.root / "memory" / "MEMORY.md"
        original = restored.stat()
        replacement = restored.with_name("replacement.tmp")
        replacement.write_bytes(b"after!")
        os.replace(replacement, restored)
        os.utime(
            restored,
            ns=(original.st_atime_ns, original.st_mtime_ns),
        )
        self.assertEqual(restored.stat().st_mtime_ns, original.st_mtime_ns)

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ), mock.patch.object(
            workspace_sync,
            "_upload_spec",
            return_value=None,
        ) as prepare:
            self.assertEqual(
                workspace_sync.push_workspace("owner-replaced"),
                1,
            )

        prepare.assert_called_once()

    def test_incomplete_pull_commits_no_upload_cache_entries(self):
        def fake_broker(payload, **_kwargs):
            self.assertEqual(payload, {"operation": "list"})
            return {"paths": ["memory/ok.md", "memory/fail.md"]}

        def fake_download_spec(relative):
            if relative == "memory/fail.md":
                raise RuntimeError("temporary download failure")
            return ("https://download.invalid/ok", 2, {})

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ), mock.patch.object(
            workspace_sync,
            "SYNC_WORKERS",
            1,
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            side_effect=fake_broker,
        ), mock.patch.object(
            workspace_sync,
            "_download_spec",
            side_effect=fake_download_spec,
        ), mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            return_value=_FakeResponse(b"ok"),
        ):
            with self.assertRaises(workspace_sync.WorkspaceRestoreIncomplete):
                workspace_sync.pull_workspace("owner-incomplete")

        self.assertFalse(
            any(
                key[0] == "owner-incomplete"
                for key in workspace_sync._uploaded_state
            )
        )

    def test_exact_restore_ignores_folders_deleted_while_it_runs(self):
        """OpenClaw may still be deleting its temporary folders."""
        real_open = os.open

        for committed in (set(), {"tmp/plugin/keep.txt"}):
            # Committed parents survive the prune, so the sidecar scan sees them.
            with self.subTest(committed=committed):
                # The prune opens names; the sidecar scan opens whole paths.
                opened_by = Path if committed else str
                (self.root / "tmp" / "plugin").mkdir(parents=True)
                (self.root / "stale.txt").write_text("remove me")

                def vanish(path, *args, **kwargs):
                    if (
                        isinstance(path, opened_by)
                        and Path(path).name == "plugin"
                    ):
                        # Not rmtree, which opens the folder through this mock.
                        (self.root / "tmp" / "plugin").rmdir()
                    return real_open(path, *args, **kwargs)

                with mock.patch.object(
                    workspace_sync, "WORKSPACE_DIR", self.root
                ), mock.patch.object(
                    workspace_sync,
                    "_prepare_committed_remote_parents",
                ), mock.patch.object(
                    workspace_sync.os, "open", side_effect=vanish
                ):
                    workspace_sync._discard_uncommitted_local_state(committed)

                self.assertFalse((self.root / "tmp" / "plugin").exists())
                self.assertFalse((self.root / "stale.txt").exists())

    def test_exact_restore_still_fails_without_a_workspace(self):
        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root / "missing"
        ), self.assertRaises(FileNotFoundError):
            list(workspace_sync._iter_workspace_sqlite_sidecars())

    def test_restored_sqlite_discards_boot_generation_sidecars(self):
        restored_source = self.root.parent / "restored.sqlite"
        connection = sqlite3.connect(restored_source)
        connection.execute("CREATE TABLE history (value TEXT NOT NULL)")
        connection.execute("INSERT INTO history VALUES ('preserved')")
        connection.commit()
        connection.close()
        restored_bytes = restored_source.read_bytes()

        destination = self.root / "state" / "openclaw.sqlite"
        destination.parent.mkdir()
        boot_connection = sqlite3.connect(destination)
        boot_connection.execute("PRAGMA journal_mode=WAL")
        boot_connection.execute("PRAGMA wal_autocheckpoint=0")
        boot_connection.execute("CREATE TABLE boot_state (value TEXT NOT NULL)")
        boot_connection.execute("INSERT INTO boot_state VALUES ('discard me')")
        boot_connection.commit()
        boot_wal = destination.with_name(f"{destination.name}-wal").read_bytes()
        boot_shm = destination.with_name(f"{destination.name}-shm").read_bytes()
        boot_connection.close()

        transient_paths = [
            destination.with_name(f"{destination.name}-wal"),
            destination.with_name(f"{destination.name}-shm"),
            destination.with_name(f"{destination.name}-journal"),
            destination.with_name(".reindex-lock.sqlite"),
            destination.with_name(".reindex-lock.sqlite-wal"),
            destination.with_name(".reindex-lock.sqlite-shm"),
            destination.with_name(".reindex-lock.sqlite-journal"),
            destination.with_name(
                f"{destination.name}.reindex-lock.sqlite"
            ),
            destination.with_name(
                f"{destination.name}.reindex-lock.sqlite-wal"
            ),
            destination.with_name(
                f"{destination.name}.reindex-lock.sqlite-shm"
            ),
            destination.with_name(
                f"{destination.name}.reindex-lock.sqlite-journal"
            ),
            destination.with_name(
                f"{destination.name}.memory-reindex-"
                "8c8ed445-b794-4d99-89f0-a309631f2977"
            ),
            destination.with_name(
                f"{destination.name}.memory-reindex-"
                "8c8ed445-b794-4d99-89f0-a309631f2977-wal"
            ),
            destination.with_name(
                f"{destination.name}.memory-reindex-"
                "8c8ed445-b794-4d99-89f0-a309631f2977-shm"
            ),
            destination.with_name(
                f"{destination.name}.memory-reindex-"
                "8c8ed445-b794-4d99-89f0-a309631f2977-journal"
            ),
        ]
        transient_paths[0].write_bytes(boot_wal)
        transient_paths[1].write_bytes(boot_shm)
        protected = self.root.parent / "protected-sidecar-target"
        protected.write_bytes(b"unchanged")
        transient_paths[2].symlink_to(protected)
        for transient in transient_paths[3:]:
            transient.write_bytes(b"boot-generation transient state")
        unrelated = destination.with_name(f"{destination.name}.backup")
        unrelated.write_bytes(b"keep")

        count, _, escaped = self._run_pull(
            ["state/openclaw.sqlite"],
            contents={"state/openclaw.sqlite": restored_bytes},
        )

        self.assertEqual(count, 1)
        self.assertEqual(escaped, [])
        self.assertTrue(all(not path.exists() for path in transient_paths))
        self.assertEqual(protected.read_bytes(), b"unchanged")
        self.assertEqual(unrelated.read_bytes(), b"keep")
        restored = sqlite3.connect(destination)
        self.assertEqual(
            restored.execute("SELECT value FROM history").fetchall(),
            [("preserved",)],
        )
        self.assertEqual(
            restored.execute("PRAGMA integrity_check").fetchone(),
            ("ok",),
        )
        restored.close()

    def test_invalid_marker_bytes_restore_legacy_archive(self):
        keys = [
            workspace_sync.OPENCLAW_MIGRATION_MARKER,
            "state/openclaw.sqlite",
            "agents/main/sessions/s0001.jsonl",
            "openclaw-workspace-state.json",
        ]

        count, downloaded, _ = self._run_pull(
            keys,
            contents={workspace_sync.OPENCLAW_MIGRATION_MARKER: b"invalid"},
        )

        self.assertEqual(count, len(keys))
        self.assertEqual({path for path, _ in downloaded}, set(keys))

    def test_restored_file_is_writable_by_model_uid(self):
        count, _, _ = self._run_pull(["memory/new.md"])
        self.assertEqual(count, 1)
        restored = self.root / "memory" / "new.md"
        if os.geteuid() == 0:
            node = pwd.getpwnam("node")
            os.chmod(self.root.parent, 0o755)

            def drop_to_node():
                os.setgid(node.pw_gid)
                os.setuid(node.pw_uid)

            result = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    "from pathlib import Path; "
                    f"Path({str(restored)!r}).open('a').write('node')",
                ],
                check=False,
                preexec_fn=drop_to_node,
            )
            self.assertEqual(result.returncode, 0)
        else:
            with restored.open("a") as output:
                output.write("node")

    def test_failed_object_download_marks_restore_incomplete(self):
        def fake_broker(payload, **_kwargs):
            self.assertEqual(payload, {"operation": "list"})
            return {"paths": ["memory/MEMORY.md"]}

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            side_effect=fake_broker,
        ), mock.patch.object(
            workspace_sync,
            "_download_spec",
            side_effect=RuntimeError("temporary download failure"),
        ):
            with self.assertRaisesRegex(
                workspace_sync.WorkspaceRestoreIncomplete,
                "1 object download",
            ):
                workspace_sync.pull_workspace("userA")

    def test_symlink_destination_cannot_change_protected_target(self):
        protected = self.root.parent / "protected-root-file"
        protected.write_text("unchanged")
        protected.chmod(0o600)
        original = protected.stat()
        (self.root / "escape.md").symlink_to(protected)

        count, downloaded, _ = self._run_pull(
            ["escape.md"],
            entries=[{"path": "escape.md", "size": 0, "lastModified": 123}],
        )

        self.assertEqual(count, 1)
        self.assertEqual(downloaded, [])
        self.assertFalse((self.root / "escape.md").is_symlink())
        self.assertEqual((self.root / "escape.md").read_bytes(), b"")
        self.assertEqual(protected.read_text(), "unchanged")
        after = protected.stat()
        self.assertEqual(after.st_uid, original.st_uid)
        self.assertEqual(after.st_gid, original.st_gid)
        self.assertEqual(after.st_mode & 0o777, 0o600)

    def test_push_refuses_symlink_to_authority_file(self):
        authority = self.root.parent / "request-proof-key"
        authority.write_text("do-not-upload")
        (self.root / "memory-link").symlink_to(authority)
        broker = mock.Mock()

        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root), \
                mock.patch.object(workspace_sync.os, "geteuid", return_value=1000), \
                mock.patch.object(workspace_sync, "_broker_request", broker):
            count = workspace_sync.push_workspace("userA")

        self.assertEqual(count, 0)
        broker.assert_not_called()
        self.assertEqual(authority.read_text(), "do-not-upload")

    def test_push_rejects_symlinked_workspace_root(self):
        outside = self.root.parent / "outside-workspace"
        outside.mkdir()
        (outside / "secret").write_text("do-not-upload")
        linked_workspace = self.root.parent / "linked-workspace"
        linked_workspace.symlink_to(outside, target_is_directory=True)
        broker = mock.Mock()

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", linked_workspace
        ), mock.patch.object(workspace_sync, "_broker_request", broker):
            with self.assertRaisesRegex(
                workspace_sync.WorkspacePushIncomplete,
                "could not open directory",
            ):
                workspace_sync.push_workspace("owner")

        broker.assert_not_called()

    def test_traversal_limit_fails_before_any_upload(self):
        for index in range(10):
            (self.root / f"unsafe-{index}").symlink_to("/dev/null")
        marker = self.root / workspace_sync.OPENCLAW_MIGRATION_MARKER
        marker.parent.mkdir()
        marker.write_bytes(workspace_sync._OPENCLAW_MIGRATION_MARKER_BYTES)
        broker = mock.Mock()

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "MAX_SYNC_ENTRIES", 3
        ), mock.patch.object(workspace_sync, "_broker_request", broker):
            with self.assertRaisesRegex(
                workspace_sync.WorkspacePushIncomplete,
                "entry-count limit",
            ):
                workspace_sync.push_workspace("owner")

        broker.assert_not_called()

    def test_expired_final_flush_deadline_stops_before_upload(self):
        (self.root / "memory.md").write_text("state")
        broker = mock.Mock()

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(workspace_sync, "_broker_request", broker):
            with self.assertRaisesRegex(TimeoutError, "deadline exceeded"):
                workspace_sync.push_workspace(
                    "owner",
                    deadline_monotonic=workspace_sync.time.monotonic() - 1,
                )

        broker.assert_not_called()


class WorkspaceGenerationFenceTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, ignore_errors=True)
        self.root = (Path(td) / "workspace").resolve()
        self.root.mkdir()
        workspace_sync._uploaded_state.clear()
        workspace_sync._remote_workspace_snapshots.clear()
        workspace_sync._committed_workspace_generations.clear()
        workspace_sync._atomic_checkpoint_finalization_capabilities.clear()
        workspace_sync._pending_workspace_generations.clear()
        workspace_sync._pending_workspace_completions.clear()
        workspace_sync._pending_atomic_workspace_finalizations.clear()
        workspace_sync._force_exact_workspace_restores.clear()
        self.addCleanup(workspace_sync._uploaded_state.clear)
        self.addCleanup(workspace_sync._remote_workspace_snapshots.clear)
        self.addCleanup(
            workspace_sync._committed_workspace_generations.clear
        )
        self.addCleanup(
            workspace_sync._atomic_checkpoint_finalization_capabilities.clear
        )
        self.addCleanup(workspace_sync._pending_workspace_generations.clear)
        self.addCleanup(workspace_sync._pending_workspace_completions.clear)
        self.addCleanup(
            workspace_sync._pending_atomic_workspace_finalizations.clear
        )
        self.addCleanup(
            workspace_sync._force_exact_workspace_restores.clear
        )

    def test_stale_warm_runtime_rehydrates_after_another_runtime_push(self):
        remote = {"eTag": '"generation-a"', "body": b"from-runtime-a"}
        downloads = []

        def broker(payload, **_kwargs):
            self.assertEqual(payload, {"operation": "list"})
            return {
                "paths": ["memory/MEMORY.md"],
                "entries": [{
                    "path": "memory/MEMORY.md",
                    "size": len(remote["body"]),
                    "lastModified": 1,
                    "eTag": remote["eTag"],
                }],
            }

        def download_spec(relative):
            downloads.append((relative, remote["eTag"]))
            return (
                "https://download.invalid/memory",
                len(remote["body"]),
                {"Range": f"bytes=0-{len(remote['body']) - 1}"},
            )

        def ensure(_prefix, _deadline=None, held_generation=None):
            generation = workspace_sync._generation_for_entries({
                "memory/MEMORY.md": (
                    len(remote["body"]),
                    remote["eTag"],
                ),
            })
            return workspace_sync._EnsuredWorkspaceCheckpoint(
                generation=generation,
                snapshot=None,
            )

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_ensure_workspace_checkpoint",
            side_effect=ensure,
        ), mock.patch.object(
            workspace_sync, "_broker_request", side_effect=broker
        ), mock.patch.object(
            workspace_sync, "_download_spec", side_effect=download_spec
        ), mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=lambda *_args, **_kwargs: _FakeResponse(
                remote["body"]
            ),
        ):
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 1)
            remote.update({
                "eTag": '"generation-b"',
                "body": b"newer-history-from-runtime-a",
            })
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 1)
            self.assertEqual(
                (self.root / "memory" / "MEMORY.md").read_bytes(),
                remote["body"],
            )
            retired_source = self.root / "exec-approvals.json"
            retired_source.write_bytes(b"stale host token")
            retired_claim = (
                self.root / "exec-approvals.json.doctor-importing"
            )
            retired_claim.mkdir()
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 0)
            self.assertFalse(retired_source.exists())
            self.assertFalse(retired_claim.exists())

        self.assertEqual(
            downloads,
            [
                ("memory/MEMORY.md", '"generation-a"'),
                ("memory/MEMORY.md", '"generation-b"'),
            ],
        )

    def test_stale_warm_runtime_prunes_a_remote_deletion_before_next_push(self):
        remote = {
            "memory/keep.md": (b"keep", '"keep-a"'),
            "memory/deleted.md": (b"delete-me", '"delete-a"'),
        }
        downloads = []

        def broker(payload, **_kwargs):
            self.assertEqual(payload, {"operation": "list"})
            paths = sorted(remote)
            return {
                "paths": paths,
                "entries": [
                    {
                        "path": relative,
                        "size": len(remote[relative][0]),
                        "lastModified": 1,
                        "eTag": remote[relative][1],
                    }
                    for relative in paths
                ],
            }

        def download_spec(relative):
            body, e_tag = remote[relative]
            downloads.append((relative, e_tag))
            return (
                f"https://download.invalid/{relative}",
                len(body),
                {"Range": f"bytes=0-{len(body) - 1}"},
            )

        def ensure(_prefix, _deadline=None, held_generation=None):
            generation = workspace_sync._generation_for_entries({
                relative: (len(body), e_tag)
                for relative, (body, e_tag) in remote.items()
            })
            return workspace_sync._EnsuredWorkspaceCheckpoint(
                generation=generation,
                snapshot=None,
            )

        def download(request, **_kwargs):
            relative = request.full_url.removeprefix(
                "https://download.invalid/"
            )
            return _FakeResponse(remote[relative][0])

        attachment = self.root / "attachments" / "input.pdf"
        attachment.parent.mkdir()
        attachment.write_bytes(b"router-owned")
        (self.root / "IDENTITY.md").write_bytes(b"stale model bytes")
        (self.root / "SOUL.md").write_bytes(b"image-owned soul")

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_IMAGE_WORKSPACE_SEEDS",
            {"IDENTITY.md": b"image identity"},
        ), mock.patch.object(
            workspace_sync,
            "_ensure_workspace_checkpoint",
            side_effect=ensure,
        ), mock.patch.object(
            workspace_sync, "_broker_request", side_effect=broker
        ), mock.patch.object(
            workspace_sync, "_download_spec", side_effect=download_spec
        ), mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=download,
        ):
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 2)
            self.assertTrue((self.root / "memory" / "deleted.md").exists())

            del remote["memory/deleted.md"]
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 1)
            self.assertFalse(
                (self.root / "memory" / "deleted.md").exists()
            )
            self.assertEqual(
                (self.root / "memory" / "keep.md").read_bytes(),
                b"keep",
            )
            self.assertEqual(attachment.read_bytes(), b"router-owned")
            self.assertEqual(
                (self.root / "IDENTITY.md").read_bytes(),
                b"image identity",
            )
            self.assertEqual(
                (self.root / "SOUL.md").read_bytes(),
                b"image-owned soul",
            )
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 0)

        self.assertEqual(
            downloads,
            [
                ("memory/deleted.md", '"delete-a"'),
                ("memory/keep.md", '"keep-a"'),
                ("memory/keep.md", '"keep-a"'),
            ],
        )
        self.assertNotIn(
            "owner",
            workspace_sync._force_exact_workspace_restores,
        )

    def test_cacheless_restart_prunes_stale_local_state_exactly(self):
        stale = self.root / "deleted-remotely.md"
        stale.write_bytes(b"must not be resurrected")
        attachment = self.root / "attachments" / "input.pdf"
        attachment.parent.mkdir()
        attachment.write_bytes(b"router-owned")
        (self.root / "IDENTITY.md").write_bytes(b"stale model bytes")
        (self.root / "SOUL.md").write_bytes(b"image-owned soul")
        retired_source = self.root / "exec-approvals.json"
        retired_source.write_bytes(b"stale runtime control")
        retired_claim = self.root / "exec-approvals.json.doctor-importing"
        retired_claim.write_bytes(b"interrupted migration")
        empty_generation = workspace_sync._generation_for_entries({})

        def broker(payload, **_kwargs):
            self.assertEqual(payload, {"operation": "list"})
            return {"paths": [], "entries": []}

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_IMAGE_WORKSPACE_SEEDS",
            {"IDENTITY.md": b"image identity"},
        ), mock.patch.object(
            workspace_sync,
            "_ensure_workspace_checkpoint",
            return_value=workspace_sync._EnsuredWorkspaceCheckpoint(
                generation=empty_generation,
                snapshot=None,
            ),
        ), mock.patch.object(
            workspace_sync, "_broker_request", side_effect=broker
        ), mock.patch.object(
            workspace_sync, "_download_spec"
        ) as download:
            self.assertNotIn(
                "owner",
                workspace_sync._remote_workspace_snapshots,
            )
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 0)

        download.assert_not_called()
        self.assertFalse(stale.exists())
        self.assertEqual(attachment.read_bytes(), b"router-owned")
        self.assertEqual(
            (self.root / "IDENTITY.md").read_bytes(),
            b"image identity",
        )
        self.assertEqual(
            (self.root / "SOUL.md").read_bytes(),
            b"image-owned soul",
        )
        self.assertFalse(retired_source.exists())
        self.assertFalse(retired_claim.exists())
        self.assertNotIn(
            "owner",
            workspace_sync._force_exact_workspace_restores,
        )

    def test_incomplete_metadata_cannot_cross_checkpoint_boundary(self):
        downloads = 0

        def broker(payload, **_kwargs):
            self.assertEqual(payload, {"operation": "list"})
            return {
                "paths": ["memory/MEMORY.md"],
                "entries": [{
                    "path": "memory/MEMORY.md",
                    "size": 3,
                    "lastModified": 1,
                }],
            }

        def download_spec(_relative):
            nonlocal downloads
            downloads += 1
            return (
                "https://download.invalid/memory",
                3,
                {"Range": "bytes=0-2"},
            )

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_ensure_workspace_checkpoint",
            return_value=workspace_sync._EnsuredWorkspaceCheckpoint(
                generation="1" * 64,
                snapshot=None,
            ),
        ), mock.patch.object(
            workspace_sync, "_broker_request", side_effect=broker
        ), mock.patch.object(
            workspace_sync, "_download_spec", side_effect=download_spec
        ), mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=lambda *_args, **_kwargs: _FakeResponse(b"old"),
        ):
            with self.assertRaises(
                workspace_sync.WorkspaceGenerationUnavailable
            ):
                workspace_sync.refresh_workspace("owner")

        self.assertEqual(downloads, 0)

    def test_refresh_consumes_inline_checkpoint_snapshot_without_list(self):
        relative = "memory/empty.md"
        e_tag = '"empty"'
        generation = workspace_sync._generation_for_entries({
            relative: (0, e_tag),
        })
        response = {
            "checkpointReady": True,
            "workspaceGeneration": generation,
            "checkpointSnapshot": {
                "workspaceGeneration": generation,
                "entries": [{
                    "path": relative,
                    "size": 0,
                    "eTag": e_tag,
                }],
            },
        }

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            return_value=response,
        ) as broker, mock.patch.object(
            workspace_sync,
            "_list_remote_workspace_snapshot",
        ) as list_snapshot:
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 1)

        broker.assert_called_once()
        self.assertEqual(
            broker.call_args.args[0],
            {"operation": "ensure-checkpoint"},
        )
        list_snapshot.assert_not_called()
        self.assertEqual((self.root / relative).read_bytes(), b"")
        self.assertEqual(
            workspace_sync._remote_workspace_snapshots["owner"].generation,
            generation,
        )
        self.assertEqual(
            workspace_sync._committed_workspace_generations["owner"],
            generation,
        )

    def test_refresh_falls_back_when_checkpoint_snapshot_is_absent(self):
        generation = workspace_sync._generation_for_entries({})
        response = {
            "checkpointReady": True,
            "workspaceGeneration": generation,
        }
        listed = workspace_sync._RemoteWorkspaceSnapshot(
            paths=(),
            sizes={},
            e_tags={},
            generation=generation,
        )

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            return_value=response,
        ), mock.patch.object(
            workspace_sync,
            "_list_remote_workspace_snapshot",
            return_value=listed,
        ) as list_snapshot:
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 0)

        list_snapshot.assert_called_once_with("owner")

    def test_refresh_sends_held_generation_and_trusts_an_unchanged_answer(self):
        held = workspace_sync._RemoteWorkspaceSnapshot(
            paths=(),
            sizes={},
            e_tags={},
            generation=workspace_sync._generation_for_entries({}),
        )
        workspace_sync._remote_workspace_snapshots["owner"] = held
        response = {
            "checkpointReady": True,
            "workspaceGeneration": held.generation,
            "atomicCheckpointCommitVersion": 1,
            "checkpointFinalizationProof": "opaque-proof",
        }

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "_broker_request", return_value=response
        ) as broker, mock.patch.object(
            workspace_sync, "_list_remote_workspace_snapshot"
        ) as list_snapshot, mock.patch.object(
            workspace_sync, "pull_workspace"
        ) as pull:
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 0)

        self.assertEqual(
            broker.call_args.args[0],
            {
                "operation": "ensure-checkpoint",
                "workspaceGeneration": held.generation,
            },
        )
        list_snapshot.assert_not_called()
        pull.assert_not_called()

    def test_refresh_records_atomic_finalization_capability_and_proof(self):
        generation = workspace_sync._generation_for_entries({})
        response = {
            "checkpointReady": True,
            "workspaceGeneration": generation,
            "atomicCheckpointCommitVersion": 1,
            "checkpointFinalizationProof": "opaque-proof",
            "checkpointSnapshot": {
                "workspaceGeneration": generation,
                "entries": [],
            },
        }

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            return_value=response,
        ):
            self.assertEqual(workspace_sync.refresh_workspace("owner"), 0)

        self.assertEqual(
            workspace_sync._atomic_checkpoint_finalization_capabilities[
                "owner"
            ],
            workspace_sync._AtomicCheckpointFinalizationCapability(
                version=1,
                proof="opaque-proof",
            ),
        )

    def test_malformed_atomic_finalization_capability_fails_closed(self):
        generation = workspace_sync._generation_for_entries({})
        malformed = [
            {"atomicCheckpointCommitVersion": 1},
            {"checkpointFinalizationProof": "proof"},
            {
                "atomicCheckpointCommitVersion": True,
                "checkpointFinalizationProof": "proof",
            },
            {
                "atomicCheckpointCommitVersion": 2,
                "checkpointFinalizationProof": "proof",
            },
            {
                "atomicCheckpointCommitVersion": 1,
                "checkpointFinalizationProof": "",
            },
            {
                "atomicCheckpointCommitVersion": 1,
                "checkpointFinalizationProof": "x" * 4_097,
            },
            {
                "atomicCheckpointCommitVersion": 1,
                "checkpointFinalizationProof": "\ud800",
            },
        ]

        for capability in malformed:
            with self.subTest(capability=capability), mock.patch.object(
                workspace_sync,
                "_broker_request",
                return_value={
                    "checkpointReady": True,
                    "workspaceGeneration": generation,
                    **capability,
                },
            ):
                with self.assertRaises(
                    workspace_sync.WorkspaceGenerationUnavailable
                ):
                    workspace_sync._ensure_workspace_checkpoint("owner")

    def test_present_malformed_checkpoint_snapshot_fails_closed(self):
        generation = workspace_sync._generation_for_entries({})
        valid_entry = {
            "path": "memory/MEMORY.md",
            "size": 3,
            "eTag": '"memory"',
        }
        malformed_snapshots = [
            None,
            {},
            {
                "workspaceGeneration": generation,
                "entries": "not-an-array",
            },
            {
                "workspaceGeneration": generation,
                "entries": [{**valid_entry, "size": False}],
            },
            {
                "workspaceGeneration": generation,
                "entries": [valid_entry, valid_entry],
            },
            {
                "workspaceGeneration": generation,
                "entries": [{**valid_entry, "extra": True}],
            },
            {
                "workspaceGeneration": generation,
                "entries": [{
                    "path": "attachments/input.pdf",
                    "size": 3,
                    "eTag": '"attachment"',
                }],
            },
        ]

        for snapshot in malformed_snapshots:
            with self.subTest(snapshot=snapshot), mock.patch.object(
                workspace_sync,
                "_broker_request",
                return_value={
                    "checkpointReady": True,
                    "workspaceGeneration": generation,
                    "checkpointSnapshot": snapshot,
                },
            ):
                with self.assertRaises(
                    workspace_sync.WorkspaceGenerationUnavailable
                ):
                    workspace_sync._ensure_workspace_checkpoint("owner")

    def test_checkpoint_snapshot_generation_mismatches_fail_closed(self):
        entry = {
            "path": "memory/MEMORY.md",
            "size": 3,
            "eTag": '"memory"',
        }
        top_generation = "a" * 64
        snapshots = [
            {
                "workspaceGeneration": "b" * 64,
                "entries": [],
            },
            {
                "workspaceGeneration": top_generation,
                "entries": [entry],
            },
        ]

        for snapshot in snapshots:
            with self.subTest(snapshot=snapshot), mock.patch.object(
                workspace_sync,
                "_broker_request",
                return_value={
                    "checkpointReady": True,
                    "workspaceGeneration": top_generation,
                    "checkpointSnapshot": snapshot,
                },
            ):
                with self.assertRaises(
                    workspace_sync.WorkspaceGenerationConflict
                ):
                    workspace_sync._ensure_workspace_checkpoint("owner")

    def test_generation_mismatch_aborts_before_any_upload(self):
        (self.root / "state.sqlite").write_bytes(b"local-history")
        workspace_sync._committed_workspace_generations["owner"] = "1" * 64
        changed = workspace_sync._RemoteWorkspaceSnapshot(
            paths=(),
            sizes={},
            e_tags={},
            generation="2" * 64,
        )

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_ensure_workspace_checkpoint",
        ) as ensure, mock.patch.object(
            workspace_sync,
            "_list_remote_workspace_snapshot",
            return_value=changed,
        ), mock.patch.object(
            workspace_sync, "_upload_spec"
        ) as prepare:
            with self.assertRaises(
                workspace_sync.WorkspaceGenerationConflict
            ):
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation="1" * 64,
                    require_generation=True,
                )

        ensure.assert_not_called()
        prepare.assert_not_called()

    def test_lost_completion_response_retries_the_same_reservation(self):
        local = self.root / "state.sqlite"
        local.write_bytes(b"local-history")
        metadata = local.stat()
        old_generation = "1" * 64
        advanced_generation = workspace_sync._generation_for_entries({
            "state.sqlite": (metadata.st_size, '"new"'),
        })
        workspace_sync._pending_workspace_generations["owner"] = (
            old_generation
        )
        workspace_sync._committed_workspace_generations["owner"] = (
            old_generation
        )
        workspace_sync._pending_workspace_completions["owner"] = (
            workspace_sync._PendingWorkspaceCompletion(
                reservation_id="36bb0456-1c51-4fb8-97d1-4e87d02765ce",
                relative="state.sqlite",
                content_length=metadata.st_size,
                modified_ns=metadata.st_mtime_ns,
                changed_ns=metadata.st_ctime_ns,
            )
        )
        committed = workspace_sync._RemoteWorkspaceSnapshot(
            paths=("state.sqlite",),
            sizes={"state.sqlite": metadata.st_size},
            e_tags={"state.sqlite": '"new"'},
            generation=advanced_generation,
        )

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_ensure_workspace_checkpoint",
        ) as ensure, mock.patch.object(
            workspace_sync,
            "_list_remote_workspace_snapshot",
            return_value=committed,
        ) as list_snapshot, mock.patch.object(
            workspace_sync,
            "_complete_upload_reservation",
            return_value=(advanced_generation, '"new"'),
        ) as complete, mock.patch.object(
            workspace_sync,
            "_commit_workspace_checkpoint",
            return_value=advanced_generation,
        ), mock.patch.object(
            workspace_sync, "_upload_spec"
        ) as prepare:
            self.assertEqual(
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=old_generation,
                    require_generation=True,
                ),
                0,
            )

        ensure.assert_not_called()
        list_snapshot.assert_called_once_with("owner", None)
        complete.assert_called_once_with(
            "36bb0456-1c51-4fb8-97d1-4e87d02765ce",
            old_generation,
            None,
        )
        prepare.assert_not_called()
        self.assertNotIn(
            "owner", workspace_sync._pending_workspace_completions
        )
        self.assertEqual(
            workspace_sync.workspace_generation("owner"),
            advanced_generation,
        )

    def test_file_to_directory_deletes_parent_before_child_promotion(self):
        child = self.root / "a" / "b"
        child.parent.mkdir()
        child.write_bytes(b"child")
        base_generation = workspace_sync._generation_for_entries({
            "a": (4, '"old"'),
        })
        deleted_generation = workspace_sync._generation_for_entries({})
        final_generation = workspace_sync._generation_for_entries({
            "a/b": (5, '"child"'),
        })
        workspace_sync._committed_workspace_generations["owner"] = (
            base_generation
        )
        before = workspace_sync._RemoteWorkspaceSnapshot(
            paths=("a",),
            sizes={"a": 4},
            e_tags={"a": '"old"'},
            generation=base_generation,
        )
        events = []
        reservation = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"
        prepared = (
            "https://upload.invalid/a-b",
            reservation,
            {
                "Content-Length": "5",
                "Content-Type": "application/octet-stream",
                "x-amz-checksum-sha256":
                    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            },
        )

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ), mock.patch.object(
            workspace_sync,
            "_ensure_workspace_checkpoint",
        ) as ensure, mock.patch.object(
            workspace_sync,
            "_list_remote_workspace_snapshot",
            return_value=before,
        ), mock.patch.object(
            workspace_sync,
            "_upload_spec",
            return_value=prepared,
        ), mock.patch.object(
            workspace_sync,
            "_stream_upload",
            side_effect=lambda *_args: events.append("stage"),
        ), mock.patch.object(
            workspace_sync,
            "_delete_workspace_path",
            side_effect=lambda *_args: (
                events.append("delete") or deleted_generation
            ),
        ) as delete, mock.patch.object(
            workspace_sync,
            "_complete_upload_reservation",
            side_effect=lambda *_args: (
                events.append("promote") or (final_generation, '"child"')
            ),
        ), mock.patch.object(
            workspace_sync,
            "_commit_workspace_checkpoint",
            side_effect=lambda *_args: events.append("commit")
            or final_generation,
        ):
            self.assertEqual(
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=base_generation,
                    require_generation=True,
                ),
                2,
            )

        ensure.assert_not_called()
        delete.assert_called_once_with("a", base_generation, None)
        self.assertLess(events.index("delete"), events.index("promote"))
        self.assertLess(events.index("promote"), events.index("commit"))

    def test_fresh_push_requires_checkpoint_and_expected_generation_match(self):
        (self.root / "state.sqlite").write_bytes(b"local-history")
        expected_generation = workspace_sync._generation_for_entries({})
        workspace_sync._committed_workspace_generations["owner"] = "1" * 64
        workspace_sync._remote_workspace_snapshots["owner"] = (
            workspace_sync._RemoteWorkspaceSnapshot(
                paths=(),
                sizes={},
                e_tags={},
                generation=expected_generation,
            )
        )

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_ensure_workspace_checkpoint",
        ) as ensure, mock.patch.object(
            workspace_sync,
            "_list_remote_workspace_snapshot",
        ) as list_snapshot, mock.patch.object(
            workspace_sync,
            "_upload_spec",
        ) as prepare:
            with self.assertRaises(
                workspace_sync.WorkspaceGenerationConflict
            ):
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=expected_generation,
                    require_generation=True,
                )

        ensure.assert_not_called()
        list_snapshot.assert_not_called()
        prepare.assert_not_called()

    def test_fresh_push_uses_verified_cache_without_preflight_scan(self):
        local = self.root / "state.sqlite"
        local.write_bytes(b"local-history")
        size = local.stat().st_size
        base_generation = workspace_sync._generation_for_entries({
            "state.sqlite": (3, '"old"'),
        })
        final_generation = workspace_sync._generation_for_entries({
            "state.sqlite": (size, '"new"'),
        })
        cached = workspace_sync._RemoteWorkspaceSnapshot(
            paths=("state.sqlite",),
            sizes={"state.sqlite": 3},
            e_tags={"state.sqlite": '"old"'},
            generation=base_generation,
        )
        workspace_sync._remote_workspace_snapshots["owner"] = cached
        workspace_sync._committed_workspace_generations["owner"] = (
            base_generation
        )
        prepared = (
            "https://upload.invalid/state",
            "36bb0456-1c51-4fb8-97d1-4e87d02765ce",
            {
                "Content-Length": str(size),
                "Content-Type": "application/octet-stream",
                "x-amz-checksum-sha256":
                    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            },
        )

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ), mock.patch.object(
            workspace_sync,
            "_ensure_workspace_checkpoint",
        ) as ensure, mock.patch.object(
            workspace_sync,
            "_list_remote_workspace_snapshot",
        ) as list_snapshot, mock.patch.object(
            workspace_sync,
            "_upload_spec",
            return_value=prepared,
        ), mock.patch.object(
            workspace_sync,
            "_stream_upload",
        ), mock.patch.object(
            workspace_sync,
            "_complete_upload_reservation",
            return_value=(final_generation, '"new"'),
        ), mock.patch.object(
            workspace_sync,
            "_commit_workspace_checkpoint",
            return_value=final_generation,
        ) as commit:
            self.assertEqual(
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=base_generation,
                    require_generation=True,
                ),
                1,
            )

        ensure.assert_not_called()
        list_snapshot.assert_not_called()
        commit.assert_called_once_with(
            "owner",
            base_generation,
            final_generation,
            None,
        )
        self.assertEqual(
            workspace_sync._remote_workspace_snapshots["owner"].generation,
            final_generation,
        )

    def test_atomic_push_finalizes_uploads_and_deletions_in_one_request(self):
        local = self.root / "state.sqlite"
        local.write_bytes(b"new-history")
        metadata = local.stat()
        reservation = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"
        base_entries = {
            "deleted.md": (4, '"deleted"'),
            "state.sqlite": (3, '"old"'),
        }
        base_generation = workspace_sync._generation_for_entries(
            base_entries
        )
        final_generation = workspace_sync._generation_for_entries({
            "state.sqlite": (metadata.st_size, '"new"'),
        })
        workspace_sync._remote_workspace_snapshots["owner"] = (
            workspace_sync._RemoteWorkspaceSnapshot(
                paths=tuple(sorted(base_entries)),
                sizes={
                    relative: value[0]
                    for relative, value in base_entries.items()
                },
                e_tags={
                    relative: value[1]
                    for relative, value in base_entries.items()
                },
                generation=base_generation,
            )
        )
        workspace_sync._committed_workspace_generations["owner"] = (
            base_generation
        )
        workspace_sync._atomic_checkpoint_finalization_capabilities[
            "owner"
        ] = workspace_sync._AtomicCheckpointFinalizationCapability(
            version=1,
            proof="opaque-proof",
        )
        prepared = workspace_sync._PreparedWorkspaceUpload(
            upload_url="https://upload.invalid/state",
            reservation_id=reservation,
            required_headers={
                "Content-Length": str(metadata.st_size),
                "Content-Type": "application/octet-stream",
                "x-amz-checksum-sha256":
                    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            },
        )
        response = {
            "checkpointCommitted": True,
            "workspaceGeneration": final_generation,
            "uploads": [{
                "reservationId": reservation,
                "key": "owner/state.sqlite",
                "eTag": '"new"',
            }],
            "deletions": [{"path": "deleted.md", "deleted": True}],
        }

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_upload_spec",
            return_value=prepared,
        ), mock.patch.object(
            workspace_sync, "_stream_upload"
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            return_value=response,
        ) as broker, mock.patch.object(
            workspace_sync, "_delete_workspace_path"
        ) as legacy_delete, mock.patch.object(
            workspace_sync, "_complete_upload_reservation"
        ) as legacy_complete, mock.patch.object(
            workspace_sync, "_commit_workspace_checkpoint"
        ) as legacy_commit:
            self.assertEqual(
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=base_generation,
                    require_generation=True,
                ),
                2,
            )

        self.assertEqual(
            broker.call_args.args[0],
            {
                "operation": "finalize-checkpoint",
                "baseWorkspaceGeneration": base_generation,
                "checkpointFinalizationProof": "opaque-proof",
                "reservationIds": [reservation],
                "deletedPaths": ["deleted.md"],
            },
        )
        legacy_delete.assert_not_called()
        legacy_complete.assert_not_called()
        legacy_commit.assert_not_called()
        self.assertEqual(
            workspace_sync.workspace_generation("owner"),
            final_generation,
        )
        self.assertEqual(
            workspace_sync._uploaded_state[("owner", "state.sqlite")],
            (
                metadata.st_size,
                metadata.st_mtime_ns,
                metadata.st_ctime_ns,
            ),
        )
        self.assertNotIn(
            "owner", workspace_sync._pending_atomic_workspace_finalizations
        )
        self.assertNotIn(
            "owner",
            workspace_sync._atomic_checkpoint_finalization_capabilities,
        )

    def test_atomic_push_commits_an_empty_batch_without_legacy_calls(self):
        generation = workspace_sync._generation_for_entries({})
        workspace_sync._remote_workspace_snapshots["owner"] = (
            workspace_sync._RemoteWorkspaceSnapshot(
                paths=(), sizes={}, e_tags={}, generation=generation
            )
        )
        workspace_sync._committed_workspace_generations["owner"] = generation
        workspace_sync._atomic_checkpoint_finalization_capabilities[
            "owner"
        ] = workspace_sync._AtomicCheckpointFinalizationCapability(
            version=1,
            proof="opaque-proof",
        )
        response = {
            "checkpointCommitted": True,
            "workspaceGeneration": generation,
            "uploads": [],
            "deletions": [],
        }

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "_broker_request", return_value=response
        ) as broker, mock.patch.object(
            workspace_sync, "_upload_spec"
        ) as upload, mock.patch.object(
            workspace_sync, "_commit_workspace_checkpoint"
        ) as legacy_commit:
            self.assertEqual(
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=generation,
                    require_generation=True,
                ),
                0,
            )

        self.assertEqual(
            broker.call_args.args[0],
            {
                "operation": "finalize-checkpoint",
                "baseWorkspaceGeneration": generation,
                "checkpointFinalizationProof": "opaque-proof",
                "reservationIds": [],
                "deletedPaths": [],
            },
        )
        upload.assert_not_called()
        legacy_commit.assert_not_called()

    def test_atomic_push_retries_exact_pending_batch_after_bad_generation(self):
        local = self.root / "state.sqlite"
        local.write_bytes(b"new-history")
        metadata = local.stat()
        reservation = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"
        base_generation = workspace_sync._generation_for_entries({})
        final_generation = workspace_sync._generation_for_entries({
            "state.sqlite": (metadata.st_size, '"new"'),
        })
        workspace_sync._remote_workspace_snapshots["owner"] = (
            workspace_sync._RemoteWorkspaceSnapshot(
                paths=(),
                sizes={},
                e_tags={},
                generation=base_generation,
            )
        )
        workspace_sync._committed_workspace_generations["owner"] = (
            base_generation
        )
        workspace_sync._atomic_checkpoint_finalization_capabilities[
            "owner"
        ] = workspace_sync._AtomicCheckpointFinalizationCapability(
            version=1,
            proof="opaque-proof",
        )
        prepared = workspace_sync._PreparedWorkspaceUpload(
            upload_url="https://upload.invalid/state",
            reservation_id=reservation,
            required_headers={},
        )

        def response(generation):
            return {
                "checkpointCommitted": True,
                "workspaceGeneration": generation,
                "uploads": [{
                    "reservationId": reservation,
                    "key": "owner/state.sqlite",
                    "eTag": '"new"',
                }],
                "deletions": [],
            }

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_upload_spec",
            return_value=prepared,
        ) as prepare, mock.patch.object(
            workspace_sync, "_stream_upload"
        ) as stream, mock.patch.object(
            workspace_sync,
            "_broker_request",
            side_effect=[response("f" * 64), response(final_generation)],
        ) as broker:
            with self.assertRaises(
                workspace_sync.WorkspaceGenerationConflict
            ):
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=base_generation,
                    require_generation=True,
                )
            self.assertIn(
                "owner",
                workspace_sync._pending_atomic_workspace_finalizations,
            )
            # A retry runs under a newly authenticated invocation. Its fresh
            # capability must not rewrite the exact old batch journal key.
            workspace_sync._atomic_checkpoint_finalization_capabilities[
                "owner"
            ] = workspace_sync._AtomicCheckpointFinalizationCapability(
                version=1,
                proof="new-invocation-proof",
            )
            self.assertEqual(
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=base_generation,
                    require_generation=True,
                ),
                0,
            )

        self.assertEqual(prepare.call_count, 1)
        self.assertEqual(stream.call_count, 1)
        self.assertEqual(broker.call_count, 2)
        self.assertEqual(
            broker.call_args_list[1].args[0][
                "checkpointFinalizationProof"
            ],
            "opaque-proof",
        )
        self.assertEqual(
            workspace_sync.workspace_generation("owner"),
            final_generation,
        )

    def test_atomic_apply_rejects_upload_key_for_another_workspace(self):
        reservation = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"
        pending = workspace_sync._PendingAtomicWorkspaceFinalization(
            base_generation=workspace_sync._generation_for_entries({}),
            proof="opaque-proof",
            uploads=(workspace_sync._PendingWorkspaceCompletion(
                reservation_id=reservation,
                relative="state.sqlite",
                content_length=3,
                modified_ns=1,
                changed_ns=2,
            ),),
            unchanged_uploads=(),
            deleted_paths=(),
            base_entries=(),
        )
        finalized = workspace_sync._FinalizedWorkspaceCheckpoint(
            generation=workspace_sync._generation_for_entries({
                "state.sqlite": (3, '"new"'),
            }),
            uploads=((reservation, "other-owner/state.sqlite", '"new"'),),
            deletions=(),
        )

        with self.assertRaises(workspace_sync.WorkspacePushIncomplete):
            workspace_sync._apply_atomic_workspace_finalization(
                "owner",
                pending,
                finalized,
            )

        self.assertNotIn(("owner", "state.sqlite"), workspace_sync._uploaded_state)
        self.assertNotIn("owner", workspace_sync._remote_workspace_snapshots)

    def test_atomic_finalize_response_is_exactly_validated(self):
        reservation = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"
        valid = {
            "checkpointCommitted": True,
            "workspaceGeneration": "a" * 64,
            "uploads": [{
                "reservationId": reservation,
                "key": "owner/state.sqlite",
                "eTag": '"new"',
            }],
            "deletions": [{"path": "deleted.md", "deleted": True}],
        }
        malformed = [
            {**valid, "extra": True},
            {**valid, "checkpointCommitted": False},
            {**valid, "workspaceGeneration": "A" * 64},
            {**valid, "uploads": []},
            {
                **valid,
                "uploads": [{**valid["uploads"][0], "extra": True}],
            },
            {
                **valid,
                "uploads": [{
                    **valid["uploads"][0],
                    "reservationId":
                        "46bb0456-1c51-4fb8-97d1-4e87d02765ce",
                }],
            },
            {**valid, "deletions": []},
            {
                **valid,
                "deletions": [{"path": "other.md", "deleted": True}],
            },
            {
                **valid,
                "deletions": [{"path": "deleted.md", "deleted": 1}],
            },
        ]

        for result in malformed:
            with self.subTest(result=result), mock.patch.object(
                workspace_sync,
                "_broker_request",
                return_value=result,
            ):
                with self.assertRaises(
                    workspace_sync.WorkspacePushIncomplete
                ):
                    workspace_sync._finalize_workspace_checkpoint(
                        "0" * 64,
                        "opaque-proof",
                        (reservation,),
                        ("deleted.md",),
                    )

    def test_atomic_finalize_rejects_untransportable_proof_before_request(self):
        reservation = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"
        for proof in ("x" * 4_097, "\ud800"):
            with self.subTest(proof_length=len(proof)), mock.patch.object(
                workspace_sync,
                "_broker_request",
            ) as broker:
                with self.assertRaises(
                    workspace_sync.WorkspacePushIncomplete
                ):
                    workspace_sync._finalize_workspace_checkpoint(
                        "0" * 64,
                        proof,
                        (reservation,),
                        (),
                    )
            broker.assert_not_called()

    def test_atomic_finalize_request_matches_route_uuid_and_item_limits(self):
        invalid_reservations = (
            # UUID version nibble must be RFC 1-8.
            "36bb0456-1c51-0fb8-97d1-4e87d02765ce",
            # UUID variant nibble must be RFC 8, 9, a, or b.
            "36bb0456-1c51-4fb8-77d1-4e87d02765ce",
        )
        for reservation in invalid_reservations:
            with self.subTest(reservation=reservation), mock.patch.object(
                workspace_sync,
                "_broker_request",
            ) as broker:
                with self.assertRaises(
                    workspace_sync.WorkspacePushIncomplete
                ):
                    workspace_sync._finalize_workspace_checkpoint(
                        "0" * 64,
                        "opaque-proof",
                        (reservation,),
                        (),
                    )
            broker.assert_not_called()

        valid_reservation = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"
        with mock.patch.object(
            workspace_sync,
            "MAX_WORKSPACE_FINALIZATION_ITEMS",
            1,
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
        ) as broker:
            with self.assertRaises(workspace_sync.WorkspacePushIncomplete):
                workspace_sync._finalize_workspace_checkpoint(
                    "0" * 64,
                    "opaque-proof",
                    (valid_reservation,),
                    ("deleted.md",),
                )
        broker.assert_not_called()

    def test_atomic_finalize_falls_back_only_for_parse_time_old_route_400(self):
        local = self.root / "state.sqlite"
        local.write_bytes(b"new-history")
        metadata = local.stat()
        reservation = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"
        base_generation = workspace_sync._generation_for_entries({})
        final_generation = workspace_sync._generation_for_entries({
            "state.sqlite": (metadata.st_size, '"new"'),
        })
        workspace_sync._remote_workspace_snapshots["owner"] = (
            workspace_sync._RemoteWorkspaceSnapshot(
                paths=(), sizes={}, e_tags={}, generation=base_generation
            )
        )
        workspace_sync._committed_workspace_generations["owner"] = (
            base_generation
        )
        workspace_sync._atomic_checkpoint_finalization_capabilities[
            "owner"
        ] = workspace_sync._AtomicCheckpointFinalizationCapability(
            version=1,
            proof="opaque-proof",
        )
        prepared = workspace_sync._PreparedWorkspaceUpload(
            upload_url="https://upload.invalid/state",
            reservation_id=reservation,
            required_headers={},
        )
        old_route_rejection = workspace_sync._WorkspaceBrokerHttpError(
            400,
            '{"error":"Invalid storage request"}',
            {"error": "Invalid storage request"},
        )

        def commit(prefix, base, final, _deadline):
            self.assertEqual((prefix, base, final), (
                "owner", base_generation, final_generation
            ))
            workspace_sync._committed_workspace_generations[prefix] = final
            return final

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "_upload_spec", return_value=prepared
        ), mock.patch.object(
            workspace_sync, "_stream_upload"
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            side_effect=old_route_rejection,
        ), mock.patch.object(
            workspace_sync,
            "_complete_upload_reservation",
            return_value=(final_generation, '"new"'),
        ) as complete, mock.patch.object(
            workspace_sync,
            "_commit_workspace_checkpoint",
            side_effect=commit,
        ) as checkpoint:
            self.assertEqual(
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=base_generation,
                    require_generation=True,
                ),
                1,
            )

        complete.assert_called_once_with(reservation, base_generation, None)
        checkpoint.assert_called_once()
        self.assertNotIn(
            "owner",
            workspace_sync._atomic_checkpoint_finalization_capabilities,
        )
        self.assertEqual(
            workspace_sync.workspace_generation("owner"),
            final_generation,
        )

    def test_old_route_fallback_completes_migration_marker_last(self):
        database = self.root / "state" / "openclaw.sqlite"
        database.parent.mkdir(parents=True)
        database.write_bytes(b"database")
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root):
            workspace_sync.mark_openclaw_migration_complete()
        marker = self.root / workspace_sync.OPENCLAW_MIGRATION_MARKER
        base_generation = workspace_sync._generation_for_entries({})
        database_generation = workspace_sync._generation_for_entries({
            "state/openclaw.sqlite": (database.stat().st_size, '"database"'),
        })
        final_generation = workspace_sync._generation_for_entries({
            "state/openclaw.sqlite": (database.stat().st_size, '"database"'),
            workspace_sync.OPENCLAW_MIGRATION_MARKER: (
                marker.stat().st_size,
                '"marker"',
            ),
        })
        workspace_sync._remote_workspace_snapshots["owner"] = (
            workspace_sync._RemoteWorkspaceSnapshot(
                paths=(),
                sizes={},
                e_tags={},
                generation=base_generation,
            )
        )
        workspace_sync._committed_workspace_generations["owner"] = (
            base_generation
        )
        workspace_sync._atomic_checkpoint_finalization_capabilities[
            "owner"
        ] = workspace_sync._AtomicCheckpointFinalizationCapability(
            version=1,
            proof="opaque-proof",
        )
        reservations = {
            "state/openclaw.sqlite":
                "36bb0456-1c51-4fb8-97d1-4e87d02765ce",
            workspace_sync.OPENCLAW_MIGRATION_MARKER:
                "46bb0456-1c51-4fb8-97d1-4e87d02765ce",
        }
        staged_paths = []
        completion_order = []

        def prepare(relative, *_args):
            staged_paths.append(relative)
            return workspace_sync._PreparedWorkspaceUpload(
                upload_url=f"https://upload.invalid/{relative}",
                reservation_id=reservations[relative],
                required_headers={},
            )

        def complete(reservation, generation, _deadline):
            completion_order.append(reservation)
            if reservation == reservations["state/openclaw.sqlite"]:
                self.assertEqual(generation, base_generation)
                return database_generation, '"database"'
            self.assertEqual(generation, database_generation)
            return final_generation, '"marker"'

        def commit(prefix, base, final, _deadline):
            self.assertEqual(
                (prefix, base, final),
                ("owner", base_generation, final_generation),
            )
            workspace_sync._committed_workspace_generations[prefix] = final
            return final

        old_route_rejection = workspace_sync._WorkspaceBrokerHttpError(
            400,
            '{"error":"Invalid storage request"}',
            {"error": "Invalid storage request"},
        )
        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "_upload_spec", side_effect=prepare
        ), mock.patch.object(
            workspace_sync, "_stream_upload"
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            side_effect=old_route_rejection,
        ), mock.patch.object(
            workspace_sync,
            "_complete_upload_reservation",
            side_effect=complete,
        ), mock.patch.object(
            workspace_sync,
            "_commit_workspace_checkpoint",
            side_effect=commit,
        ):
            self.assertEqual(
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=base_generation,
                    require_generation=True,
                ),
                2,
            )

        self.assertEqual(
            staged_paths,
            [
                "state/openclaw.sqlite",
                workspace_sync.OPENCLAW_MIGRATION_MARKER,
            ],
        )
        self.assertEqual(
            completion_order,
            [
                reservations["state/openclaw.sqlite"],
                reservations[workspace_sync.OPENCLAW_MIGRATION_MARKER],
            ],
        )

    def test_atomic_finalize_does_not_fallback_for_ambiguous_400(self):
        pending = workspace_sync._PendingAtomicWorkspaceFinalization(
            base_generation="0" * 64,
            proof="opaque-proof",
            uploads=(),
            unchanged_uploads=(),
            deleted_paths=(),
            base_entries=(),
        )
        workspace_sync._pending_workspace_generations["owner"] = "0" * 64
        workspace_sync._pending_atomic_workspace_finalizations[
            "owner"
        ] = pending
        workspace_sync._committed_workspace_generations["owner"] = "0" * 64
        ambiguous = workspace_sync._WorkspaceBrokerHttpError(
            400,
            '{"error":"Workspace storage operation failed"}',
            {"error": "Workspace storage operation failed"},
        )

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            side_effect=ambiguous,
        ), mock.patch.object(
            workspace_sync, "_commit_workspace_checkpoint"
        ) as legacy_commit:
            with self.assertRaises(workspace_sync._WorkspaceBrokerHttpError):
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation="0" * 64,
                    require_generation=True,
                )

        legacy_commit.assert_not_called()
        self.assertIs(
            workspace_sync._pending_atomic_workspace_finalizations["owner"],
            pending,
        )

    def test_pending_atomic_retry_never_falls_back_after_prior_ambiguity(self):
        generation = workspace_sync._generation_for_entries({})
        workspace_sync._remote_workspace_snapshots["owner"] = (
            workspace_sync._RemoteWorkspaceSnapshot(
                paths=(), sizes={}, e_tags={}, generation=generation
            )
        )
        workspace_sync._committed_workspace_generations["owner"] = generation
        workspace_sync._atomic_checkpoint_finalization_capabilities[
            "owner"
        ] = workspace_sync._AtomicCheckpointFinalizationCapability(
            version=1,
            proof="opaque-proof",
        )
        broker_url = (
            "http://127.0.0.1:18791"
            "/agent-broker/api/agent/workspace-storage"
        )
        transient = workspace_sync.urllib.error.HTTPError(
            broker_url,
            502,
            "Bad Gateway",
            {},
            io.BytesIO(b"temporary"),
        )
        old_route_rejection = workspace_sync.urllib.error.HTTPError(
            broker_url,
            400,
            "Bad Request",
            {},
            io.BytesIO(b'{"error":"Invalid storage request"}'),
        )
        next_invocation_old_route_rejection = (
            workspace_sync.urllib.error.HTTPError(
                broker_url,
                400,
                "Bad Request",
                {},
                io.BytesIO(b'{"error":"Invalid storage request"}'),
            )
        )

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=[
                transient,
                old_route_rejection,
                next_invocation_old_route_rejection,
            ],
        ) as request, mock.patch.object(
            workspace_sync.time, "sleep"
        ) as sleep, mock.patch.object(
            workspace_sync,
            "_legacy_finalize_pending_atomic_workspace",
        ) as legacy_fallback:
            with self.assertRaises(
                workspace_sync._WorkspaceBrokerHttpError
            ) as raised:
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=generation,
                    require_generation=True,
                )
            pending = (
                workspace_sync._pending_atomic_workspace_finalizations[
                    "owner"
                ]
            )
            # The next invocation reaches an old task on its first attempt.
            # That 400 is locally parse-time-safe but cannot erase ambiguity
            # from the retained batch's earlier new-task attempt.
            with self.assertRaises(
                workspace_sync._WorkspaceBrokerHttpError
            ) as retried:
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=generation,
                    require_generation=True,
                )

        self.assertEqual(request.call_count, 3)
        sleep.assert_called_once_with(0.25)
        self.assertEqual(raised.exception.status, 400)
        self.assertEqual(raised.exception.prior_transient_attempts, 1)
        self.assertFalse(
            workspace_sync._is_side_effect_free_finalize_rejection(
                raised.exception
            )
        )
        self.assertEqual(retried.exception.status, 400)
        self.assertEqual(retried.exception.prior_transient_attempts, 0)
        self.assertTrue(
            workspace_sync._is_side_effect_free_finalize_rejection(
                retried.exception
            )
        )
        legacy_fallback.assert_not_called()
        self.assertIs(
            workspace_sync._pending_atomic_workspace_finalizations["owner"],
            pending,
        )


class BoundedTransferTests(unittest.TestCase):
    def setUp(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, ignore_errors=True)
        self.root = Path(td).resolve()

    def test_exact_download_succeeds_and_one_over_is_deleted(self):
        exact = self.root / "exact.bin"
        with mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            return_value=_FakeResponse(b"abcd", 4),
        ):
            workspace_sync._download_bounded(
                "https://download.invalid/x",
                exact,
                4,
                {"Range": "bytes=0-3"},
            )
        self.assertEqual(exact.read_bytes(), b"abcd")

        oversized = self.root / "oversized.bin"
        with mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            return_value=_FakeResponse(b"abcde"),
        ):
            with self.assertRaisesRegex(RuntimeError, "exceeded"):
                workspace_sync._download_bounded(
                    "https://download.invalid/x",
                    oversized,
                    4,
                    {"Range": "bytes=0-3"},
                )
        self.assertFalse(oversized.exists())

    def test_short_workspace_download_preserves_existing_destination(self):
        destination = self.root / "existing.bin"
        destination.write_bytes(b"existing")
        with mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            return_value=_FakeResponse(b"abc", 4),
        ), mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ):
            with self.assertRaisesRegex(RuntimeError, "ended before"):
                workspace_sync._download_workspace_file(
                    "https://download.invalid/x",
                    "existing.bin",
                    4,
                    {"Range": "bytes=0-3"},
                )
        self.assertEqual(destination.read_bytes(), b"existing")

    def test_workspace_download_retries_before_installing(self):
        destination = self.root / "restored.bin"
        transient = workspace_sync.urllib.error.HTTPError(
            "https://download.invalid/x",
            503,
            "Service Unavailable",
            {},
            io.BytesIO(b"temporary"),
        )
        with mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=[
                transient,
                _FakeResponse(b"restored", 8),
            ],
        ) as download, mock.patch.object(
            workspace_sync.time,
            "sleep",
        ) as sleep, mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ):
            workspace_sync._download_workspace_file(
                "https://download.invalid/x",
                "restored.bin",
                8,
                {"Range": "bytes=0-7"},
            )

        self.assertEqual(destination.read_bytes(), b"restored")
        self.assertEqual(download.call_count, 2)
        self.assertEqual(
            sleep.call_args_list.count(mock.call(0.25)),
            1,
        )

    def test_parallel_sibling_installs_share_missing_parents_safely(self):
        from concurrent.futures import ThreadPoolExecutor
        import threading

        sources = []
        for index in range(12):
            source = self.root / f"source-{index}"
            source.write_bytes(f"value-{index}".encode())
            sources.append(source)
        workspace = self.root / "workspace"
        workspace.mkdir()
        barrier = threading.Barrier(len(sources))

        def install(index):
            barrier.wait()
            workspace_sync._install_workspace_file(
                sources[index],
                f"shared/missing/child-{index}.txt",
            )

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            workspace,
        ):
            with ThreadPoolExecutor(max_workers=len(sources)) as pool:
                list(pool.map(install, range(len(sources))))

        for index in range(len(sources)):
            self.assertEqual(
                (
                    workspace
                    / "shared"
                    / "missing"
                    / f"child-{index}.txt"
                ).read_bytes(),
                f"value-{index}".encode(),
            )

    def test_pull_retries_exact_transient_broker_502(self):
        workspace = self.root / "workspace"
        workspace.mkdir()
        relative = "agents/main/sessions/session.jsonl"
        broker_url = (
            "http://127.0.0.1:18791"
            "/agent-broker/api/agent/workspace-storage"
        )
        transient = workspace_sync.urllib.error.HTTPError(
            broker_url,
            502,
            "Bad Gateway",
            {},
            io.BytesIO(b"<html><h1>502 Bad Gateway</h1></html>"),
        )
        list_response = _FakeResponse(
            json.dumps({"paths": [relative]}).encode("utf-8")
        )
        download_response = _FakeResponse(
            json.dumps({
                "downloadUrl": "https://download.invalid/session",
                "contentLength": 10,
                "requiredHeaders": {"Range": "bytes=0-9"},
            }).encode("utf-8")
        )
        object_response = _FakeResponse(b"history-ok", 10)

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            workspace,
        ), mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=[
                list_response,
                transient,
                download_response,
                object_response,
            ],
        ) as request, mock.patch.object(
            workspace_sync.time,
            "sleep",
        ) as sleep:
            self.assertEqual(workspace_sync.pull_workspace("owner"), 1)

        self.assertEqual((workspace / relative).read_bytes(), b"history-ok")
        self.assertEqual(request.call_count, 4)
        self.assertEqual(
            sleep.call_args_list.count(mock.call(0.25)),
            1,
        )

    def test_broker_does_not_retry_non_transient_rejection(self):
        forbidden = workspace_sync.urllib.error.HTTPError(
            "http://127.0.0.1:18791/agent-broker",
            403,
            "Forbidden",
            {},
            io.BytesIO(b"forbidden"),
        )
        with mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=forbidden,
        ) as request, mock.patch.object(
            workspace_sync.time,
            "sleep",
        ) as sleep:
            with self.assertRaisesRegex(
                RuntimeError,
                "workspace broker HTTP 403",
            ):
                workspace_sync._broker_request(
                    {"operation": "download", "path": "memory.md"},
                    retry_transient=True,
                )

        self.assertEqual(request.call_count, 1)
        sleep.assert_not_called()

    def test_checkpoint_uses_extended_single_inflight_timeout(self):
        generation = "a" * 64
        response = _FakeResponse(
            json.dumps({
                "checkpointReady": True,
                "workspaceGeneration": generation,
            }).encode("utf-8")
        )
        with mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            return_value=response,
        ) as request:
            checkpoint = workspace_sync._ensure_workspace_checkpoint("owner")
            self.assertEqual(checkpoint.generation, generation)
            self.assertIsNone(checkpoint.snapshot)
        self.assertEqual(
            request.call_args.kwargs["timeout"],
            workspace_sync.WORKSPACE_CHECKPOINT_BROKER_TIMEOUT_SECONDS,
        )

        with mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=TimeoutError("still running upstream"),
        ) as timed_out, mock.patch.object(
            workspace_sync.time,
            "sleep",
        ) as sleep:
            with self.assertRaisesRegex(
                RuntimeError,
                "workspace broker network error",
            ):
                workspace_sync._ensure_workspace_checkpoint("owner")
        self.assertEqual(timed_out.call_count, 1)
        sleep.assert_not_called()

    def test_generation_mutations_use_extended_deadline_bounded_timeout(self):
        generation = "a" * 64
        advanced = "b" * 64
        completion = _FakeResponse(
            json.dumps({
                "key": "owner/state/openclaw.sqlite",
                "eTag": '"new"',
                "workspaceGeneration": advanced,
            }).encode("utf-8")
        )
        with mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            return_value=completion,
        ) as request:
            self.assertEqual(
                workspace_sync._complete_upload_reservation(
                    "36bb0456-1c51-4fb8-97d1-4e87d02765ce",
                    generation,
                    None,
                ),
                (advanced, '"new"'),
            )
        self.assertEqual(
            request.call_args.kwargs["timeout"],
            workspace_sync.WORKSPACE_MUTATION_BROKER_TIMEOUT_SECONDS,
        )

        deletion = _FakeResponse(
            json.dumps({
                "deleted": True,
                "workspaceGeneration": advanced,
            }).encode("utf-8")
        )
        with mock.patch.object(
            workspace_sync.time,
            "monotonic",
            return_value=100.0,
        ), mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            return_value=deletion,
        ) as request:
            self.assertEqual(
                workspace_sync._delete_workspace_path(
                    "devices/pending.json",
                    generation,
                    107.0,
                ),
                advanced,
            )
        self.assertEqual(request.call_args.kwargs["timeout"], 7.0)

    def test_spent_deadline_does_not_launch_or_retry_broker_request(self):
        with mock.patch.object(
            workspace_sync.time,
            "monotonic",
            return_value=100.0,
        ), mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
        ) as request, mock.patch.object(
            workspace_sync.time,
            "sleep",
        ) as sleep:
            with self.assertRaisesRegex(
                TimeoutError,
                "workspace sync deadline exceeded",
            ):
                workspace_sync._delete_workspace_path(
                    "devices/pending.json",
                    "a" * 64,
                    100.0,
                )
        request.assert_not_called()
        sleep.assert_not_called()

    def test_broker_exhaustion_still_fails_closed(self):
        failures = [
            workspace_sync.urllib.error.HTTPError(
                "http://127.0.0.1:18791/agent-broker",
                502,
                "Bad Gateway",
                {},
                io.BytesIO(b"temporary"),
            )
            for _ in range(5)
        ]
        with mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=failures,
        ) as request, mock.patch.object(
            workspace_sync.time,
            "sleep",
        ) as sleep:
            with self.assertRaisesRegex(
                RuntimeError,
                "workspace broker HTTP 502",
            ):
                workspace_sync._broker_request(
                    {"operation": "download", "path": "memory.md"},
                    retry_transient=True,
                )

        self.assertEqual(request.call_count, 5)
        for delay in (0.25, 0.5, 1.0, 2.0):
            self.assertEqual(
                sleep.call_args_list.count(mock.call(delay)),
                1,
            )

    def test_push_never_follows_model_created_symlink(self):
        secret = self.root / "secret"
        secret.write_text("authority-token")
        workspace = self.root / "workspace"
        workspace.mkdir()
        (workspace / "leak").symlink_to(secret)
        broker = mock.Mock()
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", workspace), \
                mock.patch.object(workspace_sync, "_broker_request", broker):
            self.assertEqual(workspace_sync.push_workspace("owner"), 0)
        broker.assert_not_called()

    def test_cold_start_unchanged_response_avoids_upload_sink(self):
        workspace = self.root / "workspace"
        workspace.mkdir()
        (workspace / "note.txt").write_bytes(b"same")

        # Assert unchanged handling, without coupling this test to a literal
        # digest value from the implementation.
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", workspace), \
                mock.patch.object(workspace_sync, "_broker_request") as broker_mock, \
                mock.patch.object(workspace_sync, "_stream_upload") as sink:
            broker_mock.return_value = {
                "unchanged": True,
                "key": "owner/note.txt",
            }
            self.assertEqual(workspace_sync.push_workspace("owner"), 1)
        sink.assert_not_called()
        payload = broker_mock.call_args.args[0]
        self.assertEqual(payload["operation"], "upload")
        self.assertEqual(payload["contentLength"], 4)
        self.assertEqual(len(payload["checksumSha256"]), 44)

    def test_zero_byte_file_is_uploaded_not_treated_as_deleted(self):
        workspace = self.root / "workspace"
        workspace.mkdir()
        (workspace / "empty.txt").write_bytes(b"")
        prepared = (
            "https://upload.invalid/empty",
            "36bb0456-1c51-4fb8-97d1-4e87d02765ce",
            {
                "Content-Length": "0",
                "Content-Type": "application/octet-stream",
                "x-amz-checksum-sha256":
                    "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
            },
        )

        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            workspace,
        ), mock.patch.object(
            workspace_sync,
            "_upload_spec",
            return_value=prepared,
        ) as prepare, mock.patch.object(
            workspace_sync,
            "_stream_upload",
        ) as stream, mock.patch.object(
            workspace_sync,
            "_broker_request",
            return_value={"key": "owner/empty.txt"},
        ):
            self.assertEqual(workspace_sync.push_workspace("owner"), 1)

        self.assertEqual(prepare.call_args.args[1], 0)
        self.assertEqual(
            prepare.call_args.args[3],
            "47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU=",
        )
        self.assertEqual(stream.call_args.args[2], 0)

    def test_upload_cache_is_isolated_by_signed_workspace_prefix(self):
        workspace = self.root / "workspace"
        workspace.mkdir()
        note = workspace / "note.txt"
        note.write_bytes(b"same")
        metadata = note.stat()
        workspace_sync._uploaded_state.clear()
        workspace_sync._uploaded_state[("owner-a", "note.txt")] = (
            metadata.st_size,
            metadata.st_mtime_ns,
            metadata.st_ctime_ns,
        )
        self.addCleanup(workspace_sync._uploaded_state.clear)

        prepared = (
            "https://upload.invalid/note",
            "36bb0456-1c51-4fb8-97d1-4e87d02765ce",
            {
                "Content-Length": "4",
                "Content-Type": "application/octet-stream",
                "x-amz-checksum-sha256":
                    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            },
        )
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", workspace), \
                mock.patch.object(
                    workspace_sync, "_upload_spec", return_value=prepared
                ) as prepare, \
                mock.patch.object(workspace_sync, "_stream_upload") as sink, \
                mock.patch.object(
                    workspace_sync,
                    "_broker_request",
                    return_value={"key": "owner-b/note.txt"},
                ):
            self.assertEqual(workspace_sync.push_workspace("owner-b"), 1)
        prepare.assert_called_once()
        sink.assert_called_once()
        self.assertEqual(
            workspace_sync._uploaded_state[("owner-b", "note.txt")],
            (
                metadata.st_size,
                metadata.st_mtime_ns,
                metadata.st_ctime_ns,
            ),
        )

    def test_root_push_keeps_the_prefix_cache_in_the_long_lived_process(self):
        workspace = self.root / "workspace"
        workspace.mkdir()
        (workspace / "note.txt").write_bytes(b"same")
        workspace_sync._uploaded_state.clear()
        self.addCleanup(workspace_sync._uploaded_state.clear)
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", workspace), \
                mock.patch.object(workspace_sync.os, "geteuid", return_value=0), \
                mock.patch.object(
                    workspace_sync, "_upload_spec", return_value=None
                ) as prepare, \
                mock.patch.object(workspace_sync.subprocess, "run") as spawn:
            self.assertEqual(workspace_sync.push_workspace("owner"), 1)
            self.assertEqual(workspace_sync.push_workspace("owner"), 0)
        prepare.assert_called_once()
        spawn.assert_not_called()

    def test_only_root_can_attach_final_flush_authority(self):
        token_path = self.root / "workspace-flush-token"
        sync_path = self.root / "workspace-sync-token"
        token_path.write_text("a" * 43)
        sync_path.write_text("b" * 43)
        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_FLUSH_TOKEN_PATH",
            str(token_path),
        ), mock.patch.object(
            workspace_sync,
            "WORKSPACE_SYNC_TOKEN_PATH",
            str(sync_path),
        ), mock.patch.object(
            workspace_sync.os, "geteuid", return_value=0
        ):
            self.assertEqual(
                workspace_sync._workspace_flush_headers(),
                {
                    "X-Agent-Workspace-Sync": "b" * 43,
                    "X-Agent-Workspace-Flush": "a" * 43,
                },
            )
        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_FLUSH_TOKEN_PATH",
            str(token_path),
        ), mock.patch.object(
            workspace_sync,
            "WORKSPACE_SYNC_TOKEN_PATH",
            str(sync_path),
        ), mock.patch.object(
            workspace_sync.os, "geteuid", return_value=1000
        ):
            self.assertEqual(workspace_sync._workspace_flush_headers(), {})

    def test_upload_spec_rejects_untrusted_or_mismatched_headers(self):
        valid = {
            "uploadUrl": "https://upload.invalid/note",
            "reservationId": "36bb0456-1c51-4fb8-97d1-4e87d02765ce",
            "requiredHeaders": {
                "Content-Length": "4",
                "Content-Type": "application/octet-stream",
                "x-amz-checksum-sha256":
                    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
            },
        }
        with mock.patch.object(
            workspace_sync,
            "_broker_request",
            return_value=valid,
        ):
            self.assertEqual(
                workspace_sync._upload_spec(
                    "note.txt",
                    4,
                    "idempotency",
                    "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                ),
                (
                    valid["uploadUrl"],
                    valid["reservationId"],
                    valid["requiredHeaders"],
                ),
            )
        for override in (
            {
                **valid,
                "requiredHeaders": {
                    **valid["requiredHeaders"],
                    "X-Injected": "unsafe",
                },
            },
            {
                **valid,
                "requiredHeaders": {
                    **valid["requiredHeaders"],
                    "Content-Length": "5",
                },
            },
            {
                **valid,
                "requiredHeaders": {
                    **valid["requiredHeaders"],
                    "Content-Type": "text/html",
                },
            },
            {
                **valid,
                "requiredHeaders": {
                    **valid["requiredHeaders"],
                    "x-amz-checksum-sha256":
                        "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB=",
                },
            },
        ):
            with self.subTest(headers=override["requiredHeaders"]), \
                    mock.patch.object(
                        workspace_sync,
                        "_broker_request",
                        return_value=override,
                    ):
                with self.assertRaisesRegex(RuntimeError, "bounded upload"):
                    workspace_sync._upload_spec(
                        "note.txt",
                        4,
                        "idempotency",
                        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
                    )


class RestoreNeverClobbersTests(unittest.TestCase):
    """The 2026-07-27 data-loss regression.

    A restore that cannot faithfully reproduce S3 must NOT be followed by a
    push. The original failure chain was:

      restore raised (MAX_SYNC_FILES=1,000 vs a ~5,000-file workspace)
        -> container kept the image's default IDENTITY.md / MEMORY.md
        -> a later push uploaded those defaults over the real files in S3
        -> the agent lost its name and all memory

    A failed READ became a destructive WRITE.
    """

    def test_backstops_sit_above_real_workspaces(self):
        # Two live prefixes held ~5,000 objects when #1353 capped restore at
        # 1,000 and push traversal at 4,000. Any backstop below real usage is
        # a silent-truncation bug, not a safety feature.
        self.assertGreaterEqual(workspace_sync.MAX_SYNC_FILES, 100_000)
        self.assertGreaterEqual(workspace_sync.MAX_SYNC_ENTRIES, 100_000)

    def test_incomplete_restore_raises_a_typed_error(self):
        # The caller distinguishes "incomplete" from other failures so it can
        # suppress the push specifically.
        self.assertTrue(
            issubclass(workspace_sync.WorkspaceRestoreIncomplete, RuntimeError)
        )

    def test_wrapper_checkpoints_only_after_stop_and_successful_restore(self):
        # Asserted against the executable source: a push must be guarded by the
        # hydration flag and follow both gateway shutdown and SQLite checkpoint.
        with open(
            os.path.join(os.path.dirname(__file__), "agentcore_wrapper.py"),
            encoding="utf-8",
        ) as source:
            src = source.read()
        finalizer = src[
            src.index("async def _finalize_invocation_authority")
            :src.index("def _serialize_invocations")
        ]
        self.assertIn("and _workspace_prefix_hydrated", finalizer)
        self.assertLess(
            finalizer.index("adapter.shutdown"),
            finalizer.index("workspace_sync.prepare_sqlite_snapshot"),
        )
        self.assertLess(
            finalizer.index("workspace_sync.prepare_sqlite_snapshot"),
            finalizer.index("workspace_sync.push_workspace"),
        )


class RegenerableArtifactSkipTests(unittest.TestCase):
    """Dependency trees are not memory and must not be synced.

    A real workspace on 2026-07-27 held 4,989 objects, of which 3,886 (77.9%)
    were a pip virtualenv inside ONE skill. The cold-start restore took 161.7s
    before the agent could answer, while actual memory/ was 55 files.
    """

    def test_skips_regenerable_trees_at_any_depth(self):
        # These appear MID-path, which the prefix list cannot express.
        for rel in (
            "skills/hagelk-morning-brief/.tts-venv/lib/python3.11/site-packages/pip/x.py",
            "skills/foo/node_modules/left-pad/index.js",
            "skills/foo/.venv/bin/python",
            "skills/foo/venv/lib/thing.py",
            "skills/foo/__pycache__/mod.cpython-311.pyc",
            "workspace/.next/cache/blob",
        ):
            self.assertTrue(
                workspace_sync._should_skip_relative(rel),
                f"should skip regenerable path: {rel}",
            )

    def test_never_skips_memory_or_identity(self):
        # The whole point of the sync. A false positive here is data loss.
        for rel in (
            "IDENTITY.md",
            "MEMORY.md",
            "USER.md",
            "memory/2026-04-21.md",
            "memory/main.sqlite",
            "memory/.dreams/events.jsonl",
            "skills/user/my-skill/SKILL.md",
        ):
            self.assertFalse(
                workspace_sync._should_skip_relative(rel),
                f"must NOT skip user-owned path: {rel}",
            )

    def test_does_not_skip_lookalike_names(self):
        # Substring matching would wrongly catch these; segment matching does not.
        for rel in (
            "memory/venv-notes.md",
            "notes/site-packages-comparison.md",
            "memory/node_modules-explained.md",
        ):
            self.assertFalse(
                workspace_sync._should_skip_relative(rel),
                f"must NOT skip a file merely NAMED like a build dir: {rel}",
            )

    def test_visible_venv_suffix_does_not_swallow_authored_skills(self):
        # skills/user/ is the agent's OWN scratch space. A visible directory
        # that merely ends in "-venv" is an authored name, not a virtualenv,
        # and skipping it would drop the skill from both pull and push.
        for rel in (
            "skills/user/hagelk-python-venv/SKILL.md",
            "skills/user/build-a-venv/README.md",
            "memory/how-to-venv/notes.md",
        ):
            self.assertFalse(
                workspace_sync._should_skip_relative(rel),
                f"must NOT skip a visible authored dir ending in -venv: {rel}",
            )

    def test_hidden_venv_suffix_is_still_skipped(self):
        # The real-world form the skip exists for stays matched.
        for rel in (
            "skills/hagelk-morning-brief/.tts-venv/bin/python",
            "skills/foo/.build-venv/lib/thing.py",
        ):
            self.assertTrue(
                workspace_sync._should_skip_relative(rel),
                f"should skip hidden virtualenv: {rel}",
            )


class SQLitePersistenceTests(unittest.TestCase):
    """Migration keeps history and persistence never uploads live sidecars."""

    def setUp(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, ignore_errors=True)
        self.root = Path(td).resolve()
        self.root.mkdir(exist_ok=True)

    def test_transient_sqlite_files_are_skipped_in_both_directions(self):
        for relative in (
            "state/openclaw.sqlite-wal",
            "state/openclaw.sqlite-shm",
            "agents/main/agent/openclaw-agent.sqlite-journal",
            "agents/main/agent/.reindex-lock.sqlite",
            "agents/main/agent/openclaw-agent.sqlite.reindex-lock.sqlite",
            "agents/main/agent/openclaw-agent.sqlite.memory-reindex-"
            "8c8ed445-b794-4d99-89f0-a309631f2977",
            "agents/main/agent/openclaw-agent.sqlite.memory-reindex-"
            "8c8ed445-b794-4d99-89f0-a309631f2977-wal",
            "plugins.sync.lock",
            # OpenClaw 2026.12 copies each database before upgrading it. S3
            # keeps the old version for 30 days, so don't sync a second copy.
            "agents/main/agent/openclaw-agent.sqlite.pre-startup-migration-"
            "3a2ebbcc-696a-816c-8484-80ad21f63013.bak",
            "agents/main/agent/openclaw-media-persistence-recovery-BddMdS/"
            "database.sqlite",
        ):
            self.assertTrue(workspace_sync._should_skip_relative(relative))

    def test_marker_is_atomic_and_exact(self):
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root):
            self.assertFalse(workspace_sync.openclaw_migration_complete())
            workspace_sync.mark_openclaw_migration_complete()
            self.assertTrue(workspace_sync.openclaw_migration_complete())

    def test_marker_upload_commits_after_database_uploads(self):
        database = self.root / "state" / "openclaw.sqlite"
        database.parent.mkdir(parents=True)
        database.write_bytes(b"database")
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root):
            workspace_sync.mark_openclaw_migration_complete()

        prepared = []

        def prepare(relative, *_args):
            prepared.append(relative)
            return None

        workspace_sync._uploaded_state.clear()
        self.addCleanup(workspace_sync._uploaded_state.clear)
        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "_upload_spec", side_effect=prepare
        ):
            self.assertEqual(workspace_sync.push_workspace("owner"), 2)

        self.assertEqual(prepared[-1], workspace_sync.OPENCLAW_MIGRATION_MARKER)
        self.assertEqual(prepared[:-1], ["state/openclaw.sqlite"])

    def test_completed_migration_does_not_upload_generated_import_archive(self):
        database = self.root / "state" / "openclaw.sqlite"
        database.parent.mkdir(parents=True)
        database.write_bytes(b"database")
        archive = (
            self.root
            / "agents"
            / "main"
            / "session-sqlite-import-archive"
            / "legacy.jsonl.imported-123"
        )
        archive.parent.mkdir(parents=True)
        archive.write_bytes(b"redundant imported transcript")
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root):
            workspace_sync.mark_openclaw_migration_complete()

        prepared = []

        def prepare(relative, *_args):
            prepared.append(relative)
            return None

        workspace_sync._uploaded_state.clear()
        self.addCleanup(workspace_sync._uploaded_state.clear)
        with mock.patch.object(
            workspace_sync,
            "WORKSPACE_DIR",
            self.root,
        ), mock.patch.object(
            workspace_sync,
            "_upload_spec",
            side_effect=prepare,
        ):
            self.assertEqual(workspace_sync.push_workspace("owner"), 2)

        self.assertEqual(
            prepared,
            [
                "state/openclaw.sqlite",
                workspace_sync.OPENCLAW_MIGRATION_MARKER,
            ],
        )
        self.assertTrue(archive.exists())

    def test_marker_upload_is_withheld_when_database_upload_fails(self):
        database = self.root / "state" / "openclaw.sqlite"
        database.parent.mkdir(parents=True)
        database.write_bytes(b"database")
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root):
            workspace_sync.mark_openclaw_migration_complete()

        prepared = []

        def prepare(relative, *_args):
            prepared.append(relative)
            if relative == "state/openclaw.sqlite":
                raise RuntimeError("database upload failed")
            return None

        workspace_sync._uploaded_state.clear()
        self.addCleanup(workspace_sync._uploaded_state.clear)
        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "_upload_spec", side_effect=prepare
        ):
            with self.assertRaisesRegex(
                workspace_sync.WorkspacePushIncomplete,
                "1 file error",
            ):
                workspace_sync.push_workspace("owner")

        self.assertEqual(prepared, ["state/openclaw.sqlite"])
        self.assertNotIn(workspace_sync.OPENCLAW_MIGRATION_MARKER, prepared)

    def test_checkpoint_includes_wal_and_validates_database(self):
        database = self.root / "state" / "openclaw.sqlite"
        database.parent.mkdir(parents=True)
        connection = sqlite3.connect(database)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute("CREATE TABLE history (value TEXT NOT NULL)")
        connection.execute("INSERT INTO history VALUES ('preserved')")
        connection.commit()
        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root):
            self.assertEqual(workspace_sync.prepare_sqlite_snapshot(), 1)
        connection.close()
        restored = sqlite3.connect(database)
        self.assertEqual(
            restored.execute("SELECT value FROM history").fetchall(),
            [("preserved",)],
        )
        self.assertEqual(restored.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        restored.close()

    def test_checkpoint_covers_every_persisted_sqlite_database(self):
        relative_databases = (
            "state/openclaw.sqlite",
            "tasks/runs.sqlite",
            "flows/registry.sqlite",
            "agents/main/agent/openclaw-agent.sqlite",
            "agents/main/agent/codex-home/goals_1.sqlite",
            "memory/main.sqlite",
        )
        connections = []
        for relative in relative_databases:
            database = self.root / relative
            database.parent.mkdir(parents=True, exist_ok=True)
            connection = sqlite3.connect(database)
            connection.execute("PRAGMA journal_mode=WAL")
            connection.execute("PRAGMA wal_autocheckpoint=0")
            connection.execute("CREATE TABLE durable (value TEXT NOT NULL)")
            connection.execute(
                "INSERT INTO durable VALUES (?)",
                (relative,),
            )
            connection.commit()
            connections.append(connection)
        reindex_lock = (
            self.root / "agents" / "main" / "agent" / ".reindex-lock.sqlite"
        )
        reindex_lock.write_bytes(b"not a database")

        try:
            with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root):
                self.assertEqual(
                    workspace_sync.prepare_sqlite_snapshot(),
                    len(relative_databases),
                )
        finally:
            for connection in connections:
                connection.close()

        for relative in relative_databases:
            database = self.root / relative
            restored = sqlite3.connect(database)
            self.assertEqual(
                restored.execute("SELECT value FROM durable").fetchall(),
                [(relative,)],
            )
            self.assertEqual(
                restored.execute("PRAGMA integrity_check").fetchone(),
                ("ok",),
            )
            restored.close()

    def test_checkpoint_ignores_unmanaged_sqlite_named_file(self):
        attachment = self.root / "attachments" / "not-a-database.sqlite"
        attachment.parent.mkdir()
        attachment.write_bytes(b"user attachment, not SQLite")

        with mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root):
            self.assertEqual(workspace_sync.prepare_sqlite_snapshot(), 0)

        self.assertEqual(
            attachment.read_bytes(),
            b"user attachment, not SQLite",
        )

    def test_legacy_archive_is_never_deleted_remotely(self):
        remote = (
            "agents/main/sessions/legacy.jsonl",
            "agents/main/session-sqlite-import-archive/"
            "legacy.jsonl.imported-123",
            "openclaw-workspace-state.json",
            "workspace-attestations/setup.attested",
            "attachments/input.pdf",
            "SOUL.md",
            "memory/removed.md",
        )

        self.assertEqual(
            workspace_sync._remote_mutable_paths_to_delete(
                remote,
                set(),
                migration_complete=True,
            ),
            ["memory/removed.md"],
        )

    def test_imported_sign_in_files_are_never_deleted_remotely(self):
        self.assertEqual(
            workspace_sync._remote_mutable_paths_to_delete(
                (
                    "client/credentials.sqlite",
                    "identity/device-auth.json",
                    "identity/device.json",
                    "memory/removed.md",
                ),
                {"client/credentials.sqlite"},
                migration_complete=True,
            ),
            ["memory/removed.md"],
        )


class BrokerUploadCapTests(unittest.TestCase):
    """A file the broker will never accept is caught here, by name and size."""

    def setUp(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, ignore_errors=True)
        self.root = Path(td).resolve()
        workspace_sync._uploaded_state.clear()
        self.addCleanup(workspace_sync._uploaded_state.clear)

    def test_a_file_over_the_broker_cap_names_itself_and_its_size(self):
        oversized = self.root / "memory" / "huge.bin"
        oversized.parent.mkdir(parents=True)
        oversized.write_bytes(b"x")
        fake_size = workspace_sync.BROKER_PRIVATE_UPLOAD_MAX_BYTES + 1
        real_stat = os.stat

        def stat_with_inflated_size(fileno):
            result = real_stat(fileno)

            class _Inflated:
                st_size = fake_size
                st_mode = result.st_mode
                st_mtime_ns = result.st_mtime_ns
                st_ctime_ns = result.st_ctime_ns
                st_uid = result.st_uid
                st_gid = result.st_gid
                st_ino = result.st_ino
                st_dev = result.st_dev
                st_nlink = result.st_nlink

            return _Inflated()

        prepared = []

        def open_no_follow(relative):
            source, metadata = original_open(relative)
            if relative == "memory/huge.bin":
                return source, stat_with_inflated_size(source.fileno())
            return source, metadata

        original_open = workspace_sync._open_regular_no_follow
        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_open_regular_no_follow",
            side_effect=open_no_follow,
        ), mock.patch.object(
            workspace_sync, "_upload_spec", side_effect=lambda *a: prepared.append(a)
        ):
            with self.assertRaises(
                workspace_sync.WorkspacePushIncomplete
            ) as caught:
                workspace_sync.push_workspace("owner")

        message = str(caught.exception)
        self.assertIn("memory/huge.bin", message)
        self.assertIn(str(fake_size), message)
        self.assertIn("workspace upload limit", message)
        # Detected BEFORE the batch is built, so nothing was reserved.
        self.assertEqual(prepared, [])

    def test_the_client_cap_matches_the_broker_constant(self):
        broker = (
            pathlib.Path(__file__).resolve().parents[2]
            / "lib"
            / "agent-workspace"
            / "storage-broker.ts"
        )
        self.assertIn(
            "export const MAX_PRIVATE_UPLOAD_BYTES = 512 * 1024 * 1024",
            broker.read_text(encoding="utf-8"),
            "BROKER_PRIVATE_UPLOAD_MAX_BYTES drifted from the broker's cap",
        )
        self.assertEqual(
            workspace_sync.BROKER_PRIVATE_UPLOAD_MAX_BYTES,
            512 * 1024 * 1024,
        )


class DurableScratchDirectoryTests(unittest.TestCase):
    """work/ survives between turns, which /tmp never did (#1895).

    Thirteen skills told the agent to write its finished outputs under /tmp.
    /tmp is outside the workspace and each turn may land on a fresh container,
    so PDFs and signs "sitting unpublished in /tmp" were never delivered. The
    round-trip below is the property that fixes it; the size test is the
    bounded-growth concession that must NOT turn into a failed push.
    """

    def setUp(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, ignore_errors=True)
        self.root = (Path(td) / "workspace")
        self.root.mkdir()
        self.root = self.root.resolve()
        workspace_sync._uploaded_state.clear()
        self.addCleanup(workspace_sync._uploaded_state.clear)
        workspace_sync._force_exact_workspace_restores.clear()
        self.addCleanup(
            workspace_sync._force_exact_workspace_restores.clear
        )

    def _patch_workspace(self):
        return mock.patch.object(workspace_sync, "WORKSPACE_DIR", self.root)

    def _restore(self, keys, contents, last_modified=None):
        """Simulate turn 2: a fresh container restoring the same prefix."""
        bodies = {}
        listing = {"paths": keys}
        if last_modified is not None:
            listing["entries"] = [
                {
                    "path": key,
                    "size": len(contents[key]),
                    "lastModified": last_modified[key],
                    "eTag": f'"{key}"',
                }
                for key in keys
            ]

        def fake_download_spec(relative):
            body = contents[relative]
            url = f"https://download.invalid/{relative}"
            bodies[url] = body
            return url, len(body), {"Range": f"bytes=0-{len(body) - 1}"}

        with self._patch_workspace(), mock.patch.object(
            workspace_sync,
            "_broker_request",
            return_value=listing,
        ), mock.patch.object(
            workspace_sync, "_download_spec", side_effect=fake_download_spec
        ), mock.patch.object(
            workspace_sync.urllib.request,
            "urlopen",
            side_effect=lambda request, **_kwargs: _FakeResponse(
                bodies[request.full_url]
            ),
        ):
            return workspace_sync.pull_workspace("owner")

    def test_scratch_paths_are_checkpoint_managed_and_not_skipped(self):
        for rel in ("work", "work/draft.pdf", "work/imgs/panel.png"):
            self.assertTrue(
                workspace_sync._is_work_relative(rel),
                f"should be a scratch path: {rel}",
            )
            self.assertFalse(
                workspace_sync._should_skip_relative(rel),
                f"scratch must be synced, not skipped: {rel}",
            )
            self.assertTrue(
                workspace_sync._is_checkpoint_managed_relative(rel),
                f"scratch must be checkpoint-managed: {rel}",
            )
        # Lookalikes outside the directory are NOT scratch.
        for rel in ("workspace/notes.md", "memory/work.md", "worktree/x"):
            self.assertFalse(
                workspace_sync._is_work_relative(rel),
                f"not a scratch path: {rel}",
            )
        # Regenerable trees inside it are still excluded by policy.
        self.assertTrue(
            workspace_sync._should_skip_relative("work/site/node_modules/x.js")
        )

    def test_ensure_creates_the_directory_the_restore_cannot_return(self):
        with self._patch_workspace():
            workspace_sync.ensure_work_directory()
            # Idempotent: every turn calls it.
            workspace_sync.ensure_work_directory()
        created = self.root / "work"
        self.assertTrue(created.is_dir())
        self.assertEqual(created.stat().st_mode & 0o777, 0o700)

    def test_ensure_replaces_a_symlink_planted_at_the_scratch_name(self):
        # A model-created symlink here would redirect every skill's output
        # back out of the synced tree — the exact failure work/ exists to end.
        outside = self.root.parent / "outside"
        outside.mkdir()
        (self.root / "work").symlink_to(outside, target_is_directory=True)
        with self._patch_workspace():
            workspace_sync.ensure_work_directory()
        self.assertFalse((self.root / "work").is_symlink())
        self.assertTrue((self.root / "work").is_dir())
        self.assertTrue(outside.is_dir())

    def test_a_file_written_in_turn_one_is_restored_in_turn_two(self):
        # Turn 1: a skill writes its finished output into the scratch dir.
        (self.root / "work").mkdir()
        (self.root / "work" / "sign.pdf").write_bytes(b"%PDF-1.7 sign")
        uploaded = []

        def fake_upload_spec(relative, *_rest, **_kwargs):
            uploaded.append(relative)
            return (
                "https://upload.invalid/x",
                "36bb0456-1c51-4fb8-97d1-4e87d02765ce",
                {"Content-Length": "13"},
            )

        with self._patch_workspace(), mock.patch.object(
            workspace_sync, "_upload_spec", side_effect=fake_upload_spec
        ), mock.patch.object(
            workspace_sync, "_stream_upload"
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            return_value={"key": "owner/work/sign.pdf"},
        ):
            self.assertEqual(workspace_sync.push_workspace("owner"), 1)
        self.assertEqual(uploaded, ["work/sign.pdf"])

        # Turn 2: a fresh container restores the same prefix.
        shutil.rmtree(self.root / "work")
        restored = self._restore(
            ["work/sign.pdf"],
            {"work/sign.pdf": b"%PDF-1.7 sign"},
        )
        self.assertEqual(restored, 1)
        self.assertEqual(
            (self.root / "work" / "sign.pdf").read_bytes(),
            b"%PDF-1.7 sign",
        )

    def test_an_oversized_scratch_file_is_excluded_not_fatal(self):
        # The turn's memory writes must still commit. Failing the push over one
        # oversized render would lose them, which is strictly worse than not
        # persisting a file the user already received in this same turn.
        (self.root / "work").mkdir()
        (self.root / "work" / "render.mp4").write_bytes(b"x")
        (self.root / "memory").mkdir()
        (self.root / "memory" / "note.md").write_bytes(b"remembered")
        inflated = workspace_sync.MAX_WORK_FILE_SYNC_BYTES + 1
        original_open = workspace_sync._open_regular_no_follow

        def open_no_follow(relative):
            source, metadata = original_open(relative)
            if relative != "work/render.mp4":
                return source, metadata

            class _Inflated:
                st_size = inflated
                st_mode = metadata.st_mode
                st_mtime_ns = metadata.st_mtime_ns
                st_ctime_ns = metadata.st_ctime_ns
                st_uid = metadata.st_uid
                st_gid = metadata.st_gid

            return source, _Inflated()

        uploaded = []

        def fake_upload_spec(relative, *_rest, **_kwargs):
            uploaded.append(relative)
            return (
                "https://upload.invalid/x",
                "36bb0456-1c51-4fb8-97d1-4e87d02765ce",
                {"Content-Length": "10"},
            )

        with self.assertLogs(
            "workspace_sync", level="WARNING"
        ) as logs, self._patch_workspace(), mock.patch.object(
            workspace_sync,
            "_open_regular_no_follow",
            side_effect=open_no_follow,
        ), mock.patch.object(
            workspace_sync, "_upload_spec", side_effect=fake_upload_spec
        ), mock.patch.object(
            workspace_sync, "_stream_upload"
        ), mock.patch.object(
            workspace_sync,
            "_broker_request",
            return_value={"key": "owner/memory/note.md"},
        ):
            self.assertEqual(workspace_sync.push_workspace("owner"), 1)

        self.assertEqual(uploaded, ["memory/note.md"])
        warning = "\n".join(logs.output)
        self.assertIn("work/render.mp4", warning)
        self.assertIn(str(inflated), warning)
        self.assertIn("sync limit", warning)

    def test_the_scratch_ceiling_stays_under_the_broker_cap(self):
        # A value at or above the broker's cap would make this exclusion
        # unreachable and hand oversized scratch back to the fatal path.
        self.assertLess(
            workspace_sync.MAX_WORK_FILE_SYNC_BYTES,
            workspace_sync.BROKER_PRIVATE_UPLOAD_MAX_BYTES,
        )
        self.assertEqual(workspace_sync.WORK_DIR_RELATIVE, "work")

    def test_an_oversized_scratch_file_drops_its_stale_committed_copy(self):
        # Excluded from upload means absent from the checkpoint. Keeping an
        # earlier, smaller committed copy would restore a stale version on the
        # next cold boot with nothing to tell the model it is stale.
        (self.root / "work").mkdir()
        (self.root / "work" / "render.mp4").write_bytes(b"x")
        generation = workspace_sync._generation_for_entries({
            "work/render.mp4": (1, '"old"'),
        })
        workspace_sync._committed_workspace_generations["owner"] = generation
        before = workspace_sync._RemoteWorkspaceSnapshot(
            paths=("work/render.mp4",),
            sizes={"work/render.mp4": 1},
            e_tags={"work/render.mp4": '"old"'},
            generation=generation,
        )
        original_open = workspace_sync._open_regular_no_follow

        def open_no_follow(relative):
            source, metadata = original_open(relative)

            class _Inflated:
                st_size = workspace_sync.MAX_WORK_FILE_SYNC_BYTES + 1
                st_mode = metadata.st_mode
                st_mtime_ns = metadata.st_mtime_ns
                st_ctime_ns = metadata.st_ctime_ns
                st_uid = metadata.st_uid
                st_gid = metadata.st_gid

            return source, _Inflated()

        class _Stop(Exception):
            pass

        seen = []
        real = workspace_sync._remote_mutable_paths_to_delete

        def record_then_stop(*args):
            # Capture what the deletion pass would remove, then stop the push
            # before it reaches the broker.
            seen.append(real(*args))
            raise _Stop()

        spy_mock = mock.Mock(side_effect=record_then_stop)
        with self._patch_workspace(), mock.patch.object(
            workspace_sync,
            "_open_regular_no_follow",
            side_effect=open_no_follow,
        ), mock.patch.object(
            workspace_sync, "_ensure_workspace_checkpoint"
        ), mock.patch.object(
            workspace_sync,
            "_list_remote_workspace_snapshot",
            return_value=before,
        ), mock.patch.object(
            workspace_sync, "_remote_mutable_paths_to_delete", spy_mock
        ):
            with self.assertRaises(_Stop):
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=generation,
                    require_generation=True,
                )
        self.assertEqual(seen, [["work/render.mp4"]])

    def test_prune_keeps_the_newest_scratch_files_within_the_ceilings(self):
        work = self.root / "work"
        work.mkdir()
        for index in range(5):
            path = work / f"f{index}.pdf"
            path.write_bytes(b"x" * 10)
            # f0 is the oldest, f4 the newest.
            os.utime(path, ns=(index * 10**9, index * 10**9))
        (self.root / "memory").mkdir()
        (self.root / "memory" / "note.md").write_bytes(b"x" * 100)
        with self._patch_workspace(), mock.patch.object(
            workspace_sync, "MAX_WORK_DIR_SYNC_BYTES", 30
        ), mock.patch.object(
            workspace_sync, "MAX_WORK_DIR_SYNC_FILES", 500
        ), self.assertLogs("workspace_sync", level="WARNING"):
            self.assertEqual(workspace_sync._prune_work_directory(), 2)
        self.assertEqual(
            sorted(p.name for p in work.iterdir()),
            ["f2.pdf", "f3.pdf", "f4.pdf"],
        )
        # Outside work/ is never touched, whatever its size.
        self.assertTrue((self.root / "memory" / "note.md").exists())

        with self._patch_workspace(), mock.patch.object(
            workspace_sync, "MAX_WORK_DIR_SYNC_FILES", 1
        ), self.assertLogs("workspace_sync", level="WARNING"):
            self.assertEqual(workspace_sync._prune_work_directory(), 2)
        self.assertEqual([p.name for p in work.iterdir()], ["f4.pdf"])

    def test_prune_after_a_cold_boot_evicts_by_committed_age(self):
        # A restore stamps every file with its download time. Without the
        # committed LastModified, the prune would evict in download order —
        # possibly the newest file — and carry that deletion into S3.
        keys = ["work/newest.pdf", "work/oldest.pdf", "work/middle.pdf"]
        contents = {key: b"x" * 10 for key in keys}
        contents["memory/note.md"] = b"note"
        ages = {
            "work/oldest.pdf": 1_700_000_000,
            "work/middle.pdf": 1_700_000_100,
            "work/newest.pdf": 1_700_000_200,
            "memory/note.md": 1_700_000_000,
        }
        self._restore([*keys, "memory/note.md"], contents, ages)
        for key in keys:
            self.assertEqual(
                (self.root / key).stat().st_mtime_ns,
                ages[key] * 1_000_000_000,
            )
        # Only scratch files are re-dated.
        self.assertNotEqual(
            (self.root / "memory" / "note.md").stat().st_mtime_ns,
            ages["memory/note.md"] * 1_000_000_000,
        )
        with self._patch_workspace(), mock.patch.object(
            workspace_sync, "MAX_WORK_DIR_SYNC_FILES", 2
        ), self.assertLogs("workspace_sync", level="WARNING"):
            self.assertEqual(workspace_sync._prune_work_directory(), 1)
        self.assertEqual(
            sorted(p.name for p in (self.root / "work").iterdir()),
            ["middle.pdf", "newest.pdf"],
        )

    def test_prune_is_a_no_op_under_the_ceilings(self):
        (self.root / "work").mkdir()
        (self.root / "work" / "a.pdf").write_bytes(b"x")
        with self._patch_workspace():
            self.assertEqual(workspace_sync._prune_work_directory(), 0)
        self.assertTrue((self.root / "work" / "a.pdf").exists())

    def test_a_pruned_file_is_deleted_from_the_checkpoint_too(self):
        # push_workspace prunes BEFORE it walks the tree, so the deletion pass
        # sees the evicted file as locally absent and removes it remotely.
        work = self.root / "work"
        work.mkdir()
        for index, name in enumerate(("old.pdf", "new.pdf")):
            (work / name).write_bytes(b"x" * 10)
            os.utime(work / name, ns=(index * 10**9, index * 10**9))
        generation = workspace_sync._generation_for_entries({
            "work/old.pdf": (10, '"old"'),
        })
        workspace_sync._committed_workspace_generations["owner"] = generation
        before = workspace_sync._RemoteWorkspaceSnapshot(
            paths=("work/old.pdf",),
            sizes={"work/old.pdf": 10},
            e_tags={"work/old.pdf": '"old"'},
            generation=generation,
        )

        class _Stop(Exception):
            pass

        seen = []
        real = workspace_sync._remote_mutable_paths_to_delete

        def record_then_stop(*args):
            # Capture what the deletion pass would remove, then stop the push
            # before it reaches the broker.
            seen.append(real(*args))
            raise _Stop()

        spy_mock = mock.Mock(side_effect=record_then_stop)
        with self._patch_workspace(), mock.patch.object(
            workspace_sync, "MAX_WORK_DIR_SYNC_FILES", 1
        ), mock.patch.object(
            workspace_sync, "_ensure_workspace_checkpoint"
        ), mock.patch.object(
            workspace_sync,
            "_list_remote_workspace_snapshot",
            return_value=before,
        ), mock.patch.object(
            workspace_sync, "_remote_mutable_paths_to_delete", spy_mock
        ), self.assertLogs("workspace_sync", level="WARNING"):
            with self.assertRaises(_Stop):
                workspace_sync.push_workspace(
                    "owner",
                    expected_generation=generation,
                    require_generation=True,
                )
        self.assertFalse((work / "old.pdf").exists())
        self.assertEqual(seen, [["work/old.pdf"]])

    def test_ensure_repairs_the_mode_of_an_existing_directory(self):
        # A wrong-owner or wrong-mode work/ must not persist for every later
        # turn just because the directory already existed.
        (self.root / "work").mkdir(mode=0o755)
        os.chmod(self.root / "work", 0o755)
        with self._patch_workspace(), mock.patch.object(
            workspace_sync.os, "fchown"
        ) as fchown:
            workspace_sync.ensure_work_directory()
        fchown.assert_called_once()
        self.assertEqual(
            (self.root / "work").stat().st_mode & 0o777, 0o700
        )

    def test_ensure_tolerates_the_directory_appearing_mid_call(self):
        real_mkdir = os.mkdir

        def racing_mkdir(path, *args, **kwargs):
            real_mkdir(path, *args, **kwargs)
            raise FileExistsError(path)

        with self._patch_workspace(), mock.patch.object(
            workspace_sync.os, "mkdir", side_effect=racing_mkdir
        ):
            workspace_sync.ensure_work_directory()
        self.assertTrue((self.root / "work").is_dir())


class StagedReservationReleaseTests(unittest.TestCase):
    """An aborted batch gives its siblings' reservations back immediately."""

    def test_a_staging_failure_releases_the_reservations_that_succeeded(self):
        staged = [
            (("/p/a", "a", 1, 0, 0, "c"), workspace_sync._PreparedWorkspaceUpload(
                upload_url="https://example.invalid/a",
                reservation_id="11111111-1111-4111-8111-111111111111",
                required_headers={},
            )),
            (("/p/b", "b", 1, 0, 0, "c"), workspace_sync._PreparedWorkspaceUpload(
                upload_url=None,
                reservation_id=None,
                required_headers={},
                unchanged_e_tag='"unchanged"',
            )),
        ]
        calls = []
        with mock.patch.object(
            workspace_sync,
            "_broker_request",
            side_effect=lambda payload, *a, **k: calls.append(payload) or {},
        ):
            workspace_sync._release_staged_reservations(staged)

        self.assertEqual(
            calls,
            [
                {
                    "operation": "release-upload",
                    # The unchanged entry holds no reservation, so it is not sent.
                    "reservationIds": [
                        "11111111-1111-4111-8111-111111111111"
                    ],
                }
            ],
        )

    def test_a_release_failure_never_masks_the_real_push_error(self):
        staged = [
            (("/p/a", "a", 1, 0, 0, "c"), workspace_sync._PreparedWorkspaceUpload(
                upload_url="https://example.invalid/a",
                reservation_id="11111111-1111-4111-8111-111111111111",
                required_headers={},
            )),
        ]
        with mock.patch.object(
            workspace_sync,
            "_broker_request",
            side_effect=RuntimeError("broker down"),
        ):
            workspace_sync._release_staged_reservations(staged)


class StaleFinalizationProofRecoveryTests(unittest.TestCase):
    """A 409'd checkpoint re-mints its proof instead of losing the turn.

    Prod 2026-09-11 (bahrk): a warm microVM finalized with the previous
    invocation's cached proof, the broker refused the binding with a bare 409,
    and the push died leaving its reservations `reserved` — so the retry four
    minutes later collided with its own rows on
    `uq_workspace_upload_target_active` and surfaced as an opaque 502.
    """

    RESERVATION = "36bb0456-1c51-4fb8-97d1-4e87d02765ce"

    def setUp(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, ignore_errors=True)
        self.root = (Path(td) / "workspace").resolve()
        self.root.mkdir()
        for cache in (
            workspace_sync._uploaded_state,
            workspace_sync._remote_workspace_snapshots,
            workspace_sync._committed_workspace_generations,
            workspace_sync._atomic_checkpoint_finalization_capabilities,
            workspace_sync._pending_workspace_generations,
            workspace_sync._pending_workspace_completions,
            workspace_sync._pending_atomic_workspace_finalizations,
        ):
            cache.clear()
            self.addCleanup(cache.clear)
        workspace_sync._force_exact_workspace_restores.clear()
        self.addCleanup(workspace_sync._force_exact_workspace_restores.clear)

        self.local = self.root / "state.sqlite"
        self.local.write_bytes(b"new-history")
        self.metadata = self.local.stat()
        self.base_generation = workspace_sync._generation_for_entries({})
        self.final_generation = workspace_sync._generation_for_entries({
            "state.sqlite": (self.metadata.st_size, '"new"'),
        })
        workspace_sync._remote_workspace_snapshots["owner"] = (
            workspace_sync._RemoteWorkspaceSnapshot(
                paths=(),
                sizes={},
                e_tags={},
                generation=self.base_generation,
            )
        )
        workspace_sync._committed_workspace_generations["owner"] = (
            self.base_generation
        )
        workspace_sync._atomic_checkpoint_finalization_capabilities[
            "owner"
        ] = workspace_sync._AtomicCheckpointFinalizationCapability(
            version=1,
            proof="stale-proof",
        )
        self.prepared = workspace_sync._PreparedWorkspaceUpload(
            upload_url="https://upload.invalid/state",
            reservation_id=self.RESERVATION,
            required_headers={},
        )

    def _conflict(self):
        return workspace_sync._WorkspaceBrokerHttpError(
            409,
            '{"error":"Workspace storage operation failed"}',
            {"error": "Workspace storage operation failed"},
        )

    def _finalized(self):
        return {
            "checkpointCommitted": True,
            "workspaceGeneration": self.final_generation,
            "uploads": [{
                "reservationId": self.RESERVATION,
                "key": "owner/state.sqlite",
                "eTag": '"new"',
            }],
            "deletions": [],
        }

    def _push(self, broker_side_effect):
        calls = []

        def broker(payload, *args, **kwargs):
            calls.append(payload)
            outcome = broker_side_effect(payload)
            if isinstance(outcome, BaseException):
                raise outcome
            return outcome

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "_upload_spec", return_value=self.prepared
        ), mock.patch.object(
            workspace_sync, "_stream_upload"
        ), mock.patch.object(
            workspace_sync, "_broker_request", side_effect=broker
        ):
            try:
                return workspace_sync.push_workspace(
                    "owner",
                    expected_generation=self.base_generation,
                    require_generation=True,
                ), None, calls
            except Exception as exc:  # noqa: BLE001
                return None, exc, calls

    def test_a_stale_proof_is_reminted_and_the_push_completes(self):
        state = {"finalizes": 0}

        def broker(payload):
            operation = payload.get("operation")
            if operation == "ensure-checkpoint":
                return {
                    "checkpointReady": True,
                    "workspaceGeneration": self.base_generation,
                    "atomicCheckpointCommitVersion": 1,
                    "checkpointFinalizationProof": "fresh-proof",
                }
            if operation == "finalize-checkpoint":
                state["finalizes"] += 1
                if state["finalizes"] == 1:
                    return self._conflict()
                return self._finalized()
            return {}

        count, error, calls = self._push(broker)

        self.assertIsNone(error)
        self.assertEqual(count, 1)
        finalizes = [
            call for call in calls
            if call.get("operation") == "finalize-checkpoint"
        ]
        self.assertEqual(len(finalizes), 2)
        self.assertEqual(
            finalizes[0]["checkpointFinalizationProof"], "stale-proof"
        )
        # The retry carries the freshly minted capability, not the cached one.
        self.assertEqual(
            finalizes[1]["checkpointFinalizationProof"], "fresh-proof"
        )
        # Recovered pushes must not leave the reservations behind.
        self.assertNotIn(
            "release-upload",
            [call.get("operation") for call in calls],
        )
        self.assertEqual(
            workspace_sync.workspace_generation("owner"),
            self.final_generation,
        )

    def test_a_moved_generation_is_not_reproofed_and_frees_its_rows(self):
        """A 409 with a changed generation is a real conflict, not staleness."""
        moved = "a" * 64

        def broker(payload):
            operation = payload.get("operation")
            if operation == "ensure-checkpoint":
                return {
                    "checkpointReady": True,
                    "workspaceGeneration": moved,
                    "atomicCheckpointCommitVersion": 1,
                    "checkpointFinalizationProof": "fresh-proof",
                }
            if operation == "finalize-checkpoint":
                return self._conflict()
            return {}

        count, error, calls = self._push(broker)

        self.assertIsNone(count)
        self.assertIsInstance(error, workspace_sync._WorkspaceBrokerHttpError)
        finalizes = [
            call for call in calls
            if call.get("operation") == "finalize-checkpoint"
        ]
        # Exactly one attempt: the re-proof is refused before it is retried.
        self.assertEqual(len(finalizes), 1)
        self.assertIn(
            {
                "operation": "release-upload",
                "reservationIds": [self.RESERVATION],
            },
            calls,
        )

    def test_an_ambiguous_finalize_failure_keeps_its_rows_replayable(self):
        """A 502 may follow a partial commit, so the batch must stay resumable.

        `/workspace-storage` answers any unclassified error with 502, including
        one raised after the broker wrote its pending finalization journal and
        promoted an object or issued a delete. The broker resets those claims
        to `reserved` so the retained batch can replay idempotently; releasing
        them expires the rows, `claimUploadCompletion` can no longer claim
        them, and the push is lost instead of resumed.
        """
        def broker(payload):
            if payload.get("operation") == "finalize-checkpoint":
                return workspace_sync._WorkspaceBrokerHttpError(
                    502,
                    '{"error":"Workspace storage operation failed"}',
                    {"error": "Workspace storage operation failed"},
                )
            return {}

        count, error, calls = self._push(broker)

        self.assertIsNone(count)
        self.assertIsInstance(error, workspace_sync._WorkspaceBrokerHttpError)
        # A 502 is not a binding refusal, so no proof is re-minted.
        self.assertNotIn(
            "ensure-checkpoint",
            [call.get("operation") for call in calls],
        )
        self.assertNotIn(
            "release-upload",
            [call.get("operation") for call in calls],
        )
        # The batch is retained under its original proof for the resume path.
        pending = workspace_sync._pending_atomic_workspace_finalizations[
            "owner"
        ]
        self.assertEqual(
            [completion.reservation_id for completion in pending.uploads],
            [self.RESERVATION],
        )
        self.assertEqual(pending.base_generation, self.base_generation)

    def test_a_second_refusal_after_reproofing_keeps_its_rows(self):
        """One re-proof is the allowance; the retry is ambiguous like the rest."""
        def broker(payload):
            operation = payload.get("operation")
            if operation == "ensure-checkpoint":
                return {
                    "checkpointReady": True,
                    "workspaceGeneration": self.base_generation,
                    "atomicCheckpointCommitVersion": 1,
                    "checkpointFinalizationProof": "fresh-proof",
                }
            if operation == "finalize-checkpoint":
                return self._conflict()
            return {}

        count, error, calls = self._push(broker)

        self.assertIsNone(count)
        self.assertIsInstance(error, workspace_sync._WorkspaceBrokerHttpError)
        finalizes = [
            call for call in calls
            if call.get("operation") == "finalize-checkpoint"
        ]
        self.assertEqual(len(finalizes), 2)
        self.assertEqual(
            finalizes[1]["checkpointFinalizationProof"], "fresh-proof"
        )
        self.assertNotIn(
            "release-upload",
            [call.get("operation") for call in calls],
        )
        # The retained batch carries the re-minted proof, so a resume replays
        # the capability the broker last saw rather than the stale one.
        self.assertEqual(
            workspace_sync._pending_atomic_workspace_finalizations[
                "owner"
            ].proof,
            "fresh-proof",
        )

    def test_cleanup_does_not_inherit_the_exhausted_turn_deadline(self):
        """The 11:06 timeout spent its budget, so the release never ran."""
        deadline = workspace_sync._cleanup_deadline()
        self.assertGreater(
            deadline - time.monotonic(),
            workspace_sync.CLEANUP_BUDGET_SECONDS - 1,
        )


class TrajectoryPruneTests(unittest.TestCase):
    """Prune only closed sessions' runtime events, and only from that table."""

    def setUp(self):
        td = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, td, ignore_errors=True)
        self.root = Path(td).resolve()
        self.database = self.root / "agents" / "main" / "agent" / (
            workspace_sync.TRANSCRIPT_DB_FILENAME
        )
        self.database.parent.mkdir(parents=True)

    def _build(self, newest_ms):
        day_ms = 86_400_000
        connection = sqlite3.connect(self.database)
        connection.execute("PRAGMA journal_mode=WAL")
        connection.execute(
            "CREATE TABLE trajectory_runtime_events ("
            "  session_id TEXT NOT NULL,"
            "  seq INTEGER NOT NULL,"
            "  event_json TEXT NOT NULL,"
            "  created_at INTEGER NOT NULL)"
        )
        connection.execute(
            "CREATE TABLE transcript_events ("
            "  session_id TEXT NOT NULL,"
            "  event_json TEXT NOT NULL,"
            "  created_at INTEGER NOT NULL)"
        )
        rows = []
        # `stale` last touched 10 days ago; `live` touched at `newest_ms`.
        for seq in range(50):
            rows.append(("stale", seq, "x" * 2048, newest_ms - 10 * day_ms))
        for seq in range(5):
            rows.append(("live", seq, "y" * 2048, newest_ms))
        connection.executemany(
            "INSERT INTO trajectory_runtime_events VALUES (?, ?, ?, ?)", rows
        )
        connection.executemany(
            "INSERT INTO transcript_events VALUES (?, ?, ?)",
            [("stale", "durable", newest_ms - 10 * day_ms)],
        )
        connection.commit()
        connection.close()

    def test_closed_sessions_are_pruned_and_recent_ones_are_kept(self):
        newest = 1_757_000_000_000
        self._build(newest)
        deleted = workspace_sync._prune_trajectory_runtime_events(self.database)
        self.assertEqual(deleted, 50)
        connection = sqlite3.connect(self.database)
        self.addCleanup(connection.close)
        self.assertEqual(
            connection.execute(
                "SELECT DISTINCT session_id FROM trajectory_runtime_events"
            ).fetchall(),
            [("live",)],
        )
        # The durable table is untouched, including for the pruned session.
        self.assertEqual(
            connection.execute(
                "SELECT COUNT(*) FROM transcript_events"
            ).fetchone()[0],
            1,
        )
        self.assertEqual(
            str(
                connection.execute("PRAGMA journal_mode").fetchone()[0]
            ).lower(),
            "wal",
        )
        self.assertEqual(
            connection.execute("PRAGMA integrity_check").fetchall(),
            [("ok",)],
        )
        self.assertEqual(
            connection.execute("PRAGMA foreign_key_check").fetchall(), []
        )

    def test_a_missing_table_or_unknown_schema_prunes_nothing(self):
        connection = sqlite3.connect(self.database)
        connection.execute("CREATE TABLE unrelated (value TEXT)")
        connection.commit()
        connection.close()
        self.assertEqual(
            workspace_sync._prune_trajectory_runtime_events(self.database), 0
        )

        other = self.root / "agents" / "two" / "agent" / (
            workspace_sync.TRANSCRIPT_DB_FILENAME
        )
        other.parent.mkdir(parents=True)
        connection = sqlite3.connect(other)
        connection.execute(
            "CREATE TABLE trajectory_runtime_events (blob TEXT)"
        )
        connection.commit()
        connection.close()
        self.assertEqual(
            workspace_sync._prune_trajectory_runtime_events(other), 0
        )

    def test_a_small_database_is_left_alone_entirely(self):
        self._build(1_757_000_000_000)
        calls = []
        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync,
            "_prune_trajectory_runtime_events",
            side_effect=lambda *a, **k: calls.append(a) or 0,
        ):
            workspace_sync._prune_oversized_transcript_databases()
        self.assertEqual(calls, [])

    def test_an_oversized_database_is_pruned_by_the_finalization_sweep(self):
        self._build(1_757_000_000_000)
        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "TRAJECTORY_PRUNE_MIN_DB_BYTES", 1
        ):
            workspace_sync._prune_oversized_transcript_databases()
        connection = sqlite3.connect(self.database)
        self.addCleanup(connection.close)
        self.assertEqual(
            connection.execute(
                "SELECT DISTINCT session_id FROM trajectory_runtime_events"
            ).fetchall(),
            [("live",)],
        )

    def test_a_prune_failure_never_breaks_the_snapshot(self):
        self._build(1_757_000_000_000)
        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "TRAJECTORY_PRUNE_MIN_DB_BYTES", 1
        ), mock.patch.object(
            workspace_sync,
            "_prune_trajectory_runtime_events",
            side_effect=RuntimeError("locked"),
        ):
            workspace_sync._prune_oversized_transcript_databases()

    def test_a_skipped_vacuum_does_not_strand_the_file_forever(self):
        """The delete commits; a later run must still be able to reclaim.

        The regression this guards: VACUUM used to be gated on `deleted > 0`.
        The DELETE is already committed by the time VACUUM runs, so any run
        where VACUUM does not happen — it failed, or the budget ran out, or
        (here) the freelist was not yet worth rewriting the file for — left
        every LATER run finding 0 eligible rows, returning early, and never
        vacuuming again. The bloated file the function exists to shrink would
        survive forever.
        """
        newest = 1_757_000_000_000
        self._build(newest)

        # First run: rows are deleted, but the freelist gate declines to VACUUM.
        with mock.patch.object(
            workspace_sync, "TRAJECTORY_VACUUM_MIN_FREE_BYTES", 1 << 40
        ):
            deleted = workspace_sync._prune_trajectory_runtime_events(
                self.database
            )
        self.assertEqual(deleted, 50)
        stranded = self.database.stat().st_size

        # Second run deletes nothing — the rows are already gone — but the
        # freelist is now worth reclaiming, so it must still VACUUM and shrink.
        with mock.patch.object(
            workspace_sync, "TRAJECTORY_VACUUM_MIN_FREE_BYTES", 1
        ):
            again = workspace_sync._prune_trajectory_runtime_events(
                self.database
            )
        self.assertEqual(again, 0)
        self.assertLess(self.database.stat().st_size, stranded)

    def test_an_exhausted_deadline_stops_vacuum_without_losing_the_delete(self):
        newest = 1_757_000_000_000
        self._build(newest)
        # A deadline already in the past. _remaining_timeout raises TimeoutError
        # rather than letting an unbounded VACUUM spend budget the push still
        # needs — the prune is an optimization, the upload is the job.
        with mock.patch.object(
            workspace_sync, "TRAJECTORY_VACUUM_MIN_FREE_BYTES", 1
        ), self.assertRaises(TimeoutError):
            workspace_sync._prune_trajectory_runtime_events(
                self.database,
                deadline_monotonic=time.monotonic() - 1,
            )
        # The delete is durable regardless — it committed before the VACUUM —
        # and the caller swallows this exception, so the turn still pushes.
        connection = sqlite3.connect(self.database)
        self.addCleanup(connection.close)
        self.assertEqual(
            connection.execute(
                "SELECT DISTINCT session_id FROM trajectory_runtime_events"
            ).fetchall(),
            [("live",)],
        )

    def test_only_the_managed_agent_database_path_is_pruned(self):
        """A basename match would rewrite look-alike files elsewhere."""
        newest = 1_757_000_000_000
        self._build(newest)
        stray = self.root / "attachments" / workspace_sync.TRANSCRIPT_DB_FILENAME
        stray.parent.mkdir(parents=True)
        shutil.copyfile(self.database, stray)
        before = stray.stat().st_size

        opened = []
        real_prune = workspace_sync._prune_trajectory_runtime_events

        def record(database, *args, **kwargs):
            opened.append(Path(database).resolve())
            return real_prune(database, *args, **kwargs)

        with mock.patch.object(
            workspace_sync, "WORKSPACE_DIR", self.root
        ), mock.patch.object(
            workspace_sync, "TRAJECTORY_PRUNE_MIN_DB_BYTES", 1
        ), mock.patch.object(
            workspace_sync, "_prune_trajectory_runtime_events", record
        ):
            workspace_sync._prune_oversized_transcript_databases()

        self.assertEqual(opened, [self.database.resolve()])
        self.assertEqual(stray.stat().st_size, before)

    def test_a_seconds_epoch_column_is_handled_as_seconds(self):
        self.assertEqual(
            workspace_sync._trajectory_cutoff_value(1_757_000_000, 2),
            1_757_000_000 - 2 * 86_400,
        )
        self.assertEqual(
            workspace_sync._trajectory_cutoff_value(1_757_000_000_000, 2),
            1_757_000_000_000 - 2 * 86_400_000,
        )
        for unusable in (None, 0, -1, True, "2026-09-05", 12345):
            self.assertIsNone(
                workspace_sync._trajectory_cutoff_value(unusable, 2)
            )


if __name__ == "__main__":
    unittest.main()
