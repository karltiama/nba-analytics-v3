#!/usr/bin/env python3
"""Summarize a Terraform plan JSON file without printing sensitive values.

The parser reports resource addresses, actions, changed attribute names,
environment key names, non-sensitive package hashes, and boolean checks.
Any exception prints only the exception type. The input is never echoed.
"""

from __future__ import annotations

import json
import sys
from typing import Any

ALLOWED_HASH_KEYS = {"source_code_hash", "code_sha256"}
SENSITIVE_KEYS = {
    "SUPABASE_DB_URL",
    "BALLDONTLIE_API_KEY",
    "BALDONTLIE_API_KEY",
    "CRON_SECRET",
    "PAPER_SETTLE_CRON_SECRET",
}


def changed_keys(before: dict[str, Any], after: dict[str, Any]) -> list[str]:
    keys = sorted(set(before) | set(after))
    return [key for key in keys if before.get(key) != after.get(key)]


def environment_keys(before: dict[str, Any], after: dict[str, Any]) -> list[str]:
    def variables(value: dict[str, Any]) -> dict[str, Any]:
        environment = value.get("environment") or []
        if not environment:
            return {}
        return (environment[0] or {}).get("variables") or {}

    old = variables(before)
    new = variables(after)
    return sorted(key for key in set(old) | set(new) if old.get(key) != new.get(key))


def summarize(plan: dict[str, Any]) -> list[str]:
    lines: list[str] = []
    for change in plan.get("resource_changes") or []:
        address = str(change.get("address") or "unknown")
        body = change.get("change") or {}
        actions = [str(action) for action in body.get("actions") or [] if action != "no-op"]
        if not actions:
            continue
        before = body.get("before") or {}
        after = body.get("after") or {}
        if not isinstance(before, dict) or not isinstance(after, dict):
            raise TypeError("plan_change_shape")
        lines.append(f"address {address}")
        lines.append(f"actions {','.join(actions)}")
        names = [key for key in changed_keys(before, after) if key != "environment"]
        lines.append(f"attributes {','.join(names) if names else 'none'}")
        if "environment" in changed_keys(before, after) or before.get("environment") != after.get("environment"):
            keys = environment_keys(before, after)
            lines.append(f"environment_keys {','.join(keys) if keys else 'none'}")
            lines.append(f"sensitive_environment_changed {str(any(key in SENSITIVE_KEYS for key in keys)).lower()}")
        for key in ALLOWED_HASH_KEYS:
            if key in names:
                lines.append(f"hash_changed {key} true")
    lines.append("parsed true")
    return lines


def main() -> int:
    try:
        raw = sys.stdin.read()
        plan = json.loads(raw)
        if not isinstance(plan, dict):
            raise TypeError("plan_root")
        sys.stdout.write("\n".join(summarize(plan)) + "\n")
        return 0
    except Exception as error:
        sys.stdout.write(f"parser_failed {type(error).__name__}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
