"""Which turns may share this container at the same time.

A container serves one person. Restoring their workspace, starting OpenClaw and
saving the workspace each cover the whole workspace, so they cannot run per
turn while other turns are using it. Turns are therefore grouped: the first one
in restores and starts OpenClaw, later ones join while it runs, and the last one
out stops OpenClaw and saves.

Only turns with the same `key` may share. A turn without a key (a consultation,
a scheduled run, a background job) runs alone, as every turn did before.
"""

from __future__ import annotations

import asyncio
import base64
import json
from typing import Callable, Optional


def sharing_key(payload: object, is_valid_token: Callable[[str], object]) -> Optional[str]:
    """What this turn must have in common with a turn it runs beside.

    None means that it has to run alone. The router signs the claims, and the
    web app checks the signature before it acts on them. They are read here only
    to keep apart turns that a caller should never have asked to share.
    """
    if not isinstance(payload, dict) or payload.get("shared") is not True:
        return None
    if payload.get("invoked_by_email") or payload.get("deadline_s") is not None:
        return None
    token = payload.get("invocation_context")
    if not isinstance(token, str) or not is_valid_token(token):
        return None
    encoded = token.split(".")[1]
    try:
        claims = json.loads(
            base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        )
    except ValueError:
        return None
    if not isinstance(claims, dict):
        return None
    owner = claims.get("ownerEmail")
    prefix = claims.get("workspacePrefix")
    if (
        claims.get("mode") != "owner"
        or not owner
        or claims.get("actorEmail") != owner
        or not prefix
        or prefix != payload.get("workspace_prefix")
    ):
        return None
    return json.dumps([owner, prefix])


class Seat:
    """One turn's place in the group."""

    def __init__(self, leads: bool) -> None:
        # The turn that restores the workspace and starts OpenClaw.
        self.leads = leads
        # Whether another turn ran at any point while this one did.
        self.overlapped = False


class TurnGroup:
    """Admits turns, and tells the last one out to save.

    It does not limit how many turns share. Only the router does that, with the
    workspace lock (`MAX_CHATS_SIDE_BY_SIDE` in shared-workspace.ts).
    """

    def __init__(self) -> None:
        self._changed = asyncio.Condition()
        self._seats: list[Seat] = []
        self._key: Optional[str] = None
        # Open: the workspace is restored, so a turn can join.
        self._open = False
        # Closing: the last turn is saving, so nobody can enter.
        self._closing = False

    async def enter(self, key: Optional[str]) -> Seat:
        async with self._changed:
            while True:
                if not self._seats and not self._closing:
                    seat = Seat(leads=True)
                    self._key = key
                    break
                if self._open and key is not None and key == self._key:
                    seat = Seat(leads=False)
                    break
                await self._changed.wait()
            self._seats.append(seat)
            if len(self._seats) > 1:
                for present in self._seats:
                    present.overlapped = True
            return seat

    async def open(self) -> None:
        """The workspace is ready: let turns with the same key join."""
        async with self._changed:
            self._open = True
            self._changed.notify_all()

    async def leave(self, seat: Seat) -> bool:
        """Give up a place. True means: save now, then call `closed`."""
        async with self._changed:
            self._seats.remove(seat)
            if self._seats:
                return False
            self._open = False
            self._closing = True
            return True

    async def closed(self) -> None:
        async with self._changed:
            self._closing = False
            self._key = None
            self._changed.notify_all()
