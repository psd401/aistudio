#!/usr/bin/env python3
"""Squash a built agent image to one layer, keeping its settings.

AgentCore fails to start an image with 54 or more layers ("Failed to mount
overlay: No such file or directory"). The OpenClaw 2026.12.17 base image has
47 on its own, so base plus our Dockerfile no longer fits.

Docker has no supported squash, so this exports the image's filesystem and
imports it as a single layer. `docker import` drops every image setting, so
each one is read from the built image and passed back. The result is then
compared with the original, and any difference fails the build.

build-and-push.sh runs this straight after `docker build`, so the boot and
canary checks that follow run against the image that gets pushed.

Usage: flatten_image.py <image:tag>
"""

from __future__ import annotations

import json
import subprocess
import sys
from typing import Any, Dict, List

# Settings this script knows how to carry across. A new non-empty setting in
# the base image fails the build instead of being dropped.
CARRIED_SETTINGS = (
    "Cmd",
    "Entrypoint",
    "Env",
    "ExposedPorts",
    "Healthcheck",
    "Labels",
    "Shell",
    "StopSignal",
    "User",
    "WorkingDir",
)


def _quote(value: str) -> str:
    """Quote for a Dockerfile instruction, where $ and \\ are special."""
    if "\n" in value:
        raise ValueError("image settings containing newlines are not supported")
    escaped = value.replace("\\", "\\\\").replace('"', '\\"').replace("$", "\\$")
    return f'"{escaped}"'


def _healthcheck(check: Dict[str, Any]) -> str:
    test = check.get("Test") or []
    if test == ["NONE"]:
        return "HEALTHCHECK NONE"
    if test[:1] == ["CMD-SHELL"] and len(test) == 2:
        command = test[1]
    elif test[:1] == ["CMD"]:
        command = json.dumps(test[1:])
    else:
        raise ValueError(f"unsupported healthcheck: {test!r}")
    options = "".join(
        f" --{flag}={check[key]}{unit}"
        for flag, key, unit in (
            ("interval", "Interval", "ns"),
            ("timeout", "Timeout", "ns"),
            ("start-period", "StartPeriod", "ns"),
            ("start-interval", "StartInterval", "ns"),
            ("retries", "Retries", ""),
        )
        if check.get(key)
    )
    return f"HEALTHCHECK{options} CMD {command}"


def settings(config: Dict[str, Any]) -> Dict[str, Any]:
    """The non-empty settings of an image, for carrying and comparing.

    ArgsEscaped only affects Windows images, and `docker import` can't set it.
    """
    return {
        key: value
        for key, value in config.items()
        if value and key != "ArgsEscaped"
    }


def import_changes(config: Dict[str, Any]) -> List[str]:
    """Dockerfile instructions that recreate `config` on an imported image."""
    present = settings(config)
    unknown = sorted(set(present) - set(CARRIED_SETTINGS))
    if unknown:
        raise ValueError(
            "image has settings this script cannot carry across: "
            + ", ".join(unknown)
        )
    changes = []
    for entry in present.get("Env", []):
        name, _, value = entry.partition("=")
        changes.append(f"ENV {name}={_quote(value)}")
    for name, value in present.get("Labels", {}).items():
        changes.append(f"LABEL {_quote(name)}={_quote(value)}")
    changes += [f"EXPOSE {port}" for port in present.get("ExposedPorts", {})]
    if "WorkingDir" in present:
        changes.append(f"WORKDIR {present['WorkingDir']}")
    if "User" in present:
        changes.append(f"USER {present['User']}")
    if "StopSignal" in present:
        changes.append(f"STOPSIGNAL {present['StopSignal']}")
    if "Shell" in present:
        changes.append(f"SHELL {json.dumps(present['Shell'])}")
    if "Healthcheck" in present:
        changes.append(_healthcheck(present["Healthcheck"]))
    # ENTRYPOINT before CMD: setting an entrypoint resets the command.
    if "Entrypoint" in present:
        changes.append(f"ENTRYPOINT {json.dumps(present['Entrypoint'])}")
    if "Cmd" in present:
        changes.append(f"CMD {json.dumps(present['Cmd'])}")
    return changes


def _inspect(image: str) -> Dict[str, Any]:
    output = subprocess.run(
        ["docker", "image", "inspect", image],
        check=True,
        capture_output=True,
        text=True,
    ).stdout
    return json.loads(output)[0]


def flatten(image: str) -> None:
    before = _inspect(image)
    platform = f"{before['Os']}/{before['Architecture']}"
    change_args = [
        argument
        for change in import_changes(before["Config"])
        for argument in ("--change", change)
    ]
    container = subprocess.run(
        ["docker", "create", "--platform", platform, image],
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    try:
        with subprocess.Popen(
            ["docker", "export", container], stdout=subprocess.PIPE
        ) as export:
            subprocess.run(
                ["docker", "import", "--platform", platform, *change_args]
                + ["-", image],
                check=True,
                stdin=export.stdout,
                stdout=subprocess.DEVNULL,
            )
        if export.returncode != 0:
            raise RuntimeError(f"docker export exited {export.returncode}")
    finally:
        subprocess.run(
            ["docker", "rm", "-f", container],
            check=False,
            stdout=subprocess.DEVNULL,
        )

    after = _inspect(image)
    expected, actual = settings(before["Config"]), settings(after["Config"])
    changed = sorted(
        key
        for key in expected.keys() | actual.keys()
        if expected.get(key) != actual.get(key)
    )
    if changed:
        raise RuntimeError(
            "flattened image lost or changed settings: " + ", ".join(changed)
        )
    print(
        f"Flattened {image}: {len(before['RootFS']['Layers'])} layers -> "
        f"{len(after['RootFS']['Layers'])}"
    )


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: flatten_image.py <image:tag>")
    try:
        flatten(sys.argv[1])
    except (ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        sys.exit(f"ERROR: could not flatten the image: {error}")
