"""Starts OpenClaw for the next turn as soon as a turn is saved.

A turn ends by stopping OpenClaw, so its databases can be saved. Starting it
again takes over ten seconds, which used to be the first thing the next message
waited for. This starts it in the background instead.

The next turn may use it only while the saved workspace has not changed. If
another container saved in between, `stop` ends it before anything is restored.
OpenClaw idles here without any turn's authority, the way it already does
between a container's start and its first turn.
"""

from __future__ import annotations

import logging
import threading
import time
from typing import Any, Callable, Optional

logger = logging.getLogger(__name__)


class GatewayStandby:
    """At most one background start. Its methods block, so call them off the loop.

    Only one turn restores or saves at a time (`TurnGroup`), so `begin`, `stop`
    and `wait` never run at the same time as each other.
    """

    def __init__(
        self,
        start: Callable[[], Any],
        shutdown: Callable[[], Any],
        enabled: bool,
    ) -> None:
        self._start = start
        self._shutdown = shutdown
        self._enabled = enabled
        self._thread: Optional[threading.Thread] = None
        self._failed = False

    @property
    def active(self) -> bool:
        """Whether OpenClaw is running, or on its way, for the next turn."""
        return self._thread is not None

    def begin(self) -> None:
        if not self._enabled or self._thread is not None:
            return
        self._failed = False
        self._thread = threading.Thread(
            target=self._run, name="gateway-standby", daemon=True
        )
        self._thread.start()

    def _run(self) -> None:
        started = time.monotonic()
        try:
            self._start()
            logger.info(
                "gateway standby ready: seconds=%.1f",
                time.monotonic() - started,
            )
        except Exception as exc:  # noqa: BLE001
            self._failed = True
            logger.warning("gateway standby did not start: %s", exc)

    def wait(self) -> None:
        """Let a start that is under way finish, for the turn that uses it."""
        thread, self._thread = self._thread, None
        if thread is None:
            return
        started = time.monotonic()
        thread.join()
        if self._failed:
            # It can still be running, but not ready. The turn starts a new one.
            self._shutdown()
            return
        logger.info(
            "gateway standby used: waited=%.1f", time.monotonic() - started
        )

    def stop(self) -> None:
        """Stop OpenClaw, whether it was started here or by a turn."""
        self._shutdown()
        thread, self._thread = self._thread, None
        if thread is not None:
            # It may have been about to start OpenClaw when the first stop ran.
            thread.join()
            self._shutdown()
