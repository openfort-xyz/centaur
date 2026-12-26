"""Prune Centaur-derived Google Chat ETL rows; never mutates Google Chat."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any

from api.workflow_engine import WorkflowContext
from workflows.google_chat.metrics import record_retention
from workflows.google_chat.sync import (
    DOCUMENT_SOURCE,
    configured_retention_days,
    env_flag_enabled,
    nonnegative_int,
    positive_int,
    refresh_document,
    retention_cutoff,
)

WORKFLOW_NAME = "google_chat_retention"
DEFAULT_INTERVAL_MINUTES = 60
DEFAULT_BATCH_LIMIT = 1_000


def _configured_batch_limit() -> int:
    return positive_int(
        os.getenv("GOOGLE_CHAT_RETENTION_BATCH_LIMIT"), DEFAULT_BATCH_LIMIT
    )


# Discovery imports this module without deployment env, so the schedule is
# fixed; the handler reads the retention settings at run time.
SCHEDULE = {
    "schedule_id": WORKFLOW_NAME,
    "interval_seconds": DEFAULT_INTERVAL_MINUTES * 60,
    "enabled": True,
    "no_delivery": True,
}


@dataclass
class Input:
    retention_days: int | None = None
    mode: str = "delete"
    batch_limit: int | None = None
    metadata: dict[str, Any] = field(default_factory=dict)


_TARGETS = (
    (
        "documents",
        "company_context_system.custom_documents",
        f"source = '{DOCUMENT_SOURCE}' AND occurred_at < NOW() - make_interval(days => $1)",
    ),
    (
        "attachments",
        "google_chat_sync_attachments",
        "updated_at < NOW() - make_interval(days => $1)",
    ),
    (
        "reactions",
        "google_chat_sync_reactions",
        "updated_at < NOW() - make_interval(days => $1)",
    ),
    (
        "messages",
        "google_chat_sync_messages",
        "COALESCE(source_create_time, updated_at) < NOW() - make_interval(days => $1)",
    ),
    (
        "checkpoints",
        "google_chat_sync_checkpoints",
        "continuation_token = '' AND updated_at < NOW() - make_interval(days => $1)",
    ),
    (
        "spaces",
        "google_chat_sync_spaces s",
        "s.last_seen_at < NOW() - make_interval(days => $1) "
        "AND NOT EXISTS (SELECT 1 FROM google_chat_sync_messages m "
        "WHERE m.owner_email=s.owner_email AND m.space_id=s.space_id) "
        "AND NOT EXISTS (SELECT 1 FROM google_chat_sync_checkpoints c "
        "WHERE c.owner_email=s.owner_email AND c.space_id=s.space_id)",
    ),
    (
        "runs",
        "google_chat_sync_runs",
        "status <> 'running' AND COALESCE(finished_at, started_at) "
        "< NOW() - make_interval(days => $1)",
    ),
)


async def _prune_documents(
    pool, table: str, predicate: str, retention_days: int, batch_limit: int
) -> int:
    """Rebuild expired documents from the thread's unexpired messages.

    A thread with a recent reply keeps a document without the expired text; a
    thread with nothing left loses its document.
    """
    rows = await pool.fetch(
        f"SELECT external_id FROM {table} WHERE {predicate} LIMIT $2",
        retention_days,
        batch_limit,
    )
    for row in rows:
        await refresh_document(pool, row["external_id"], retention_cutoff(retention_days))
    return len(rows)


async def prune_google_chat(
    pool, *, retention_days: int, mode: str, batch_limit: int
) -> dict[str, int]:
    if mode not in {"count", "delete"}:
        raise ValueError("mode must be count or delete")
    if retention_days <= 0:
        return {name: 0 for name, _, _ in _TARGETS}
    counts: dict[str, int] = {}
    for name, table, predicate in _TARGETS:
        if mode == "delete" and name == "documents":
            value = await _prune_documents(
                pool, table, predicate, retention_days, batch_limit
            )
        elif mode == "delete":
            sql = (
                f"WITH candidates AS (SELECT ctid FROM {table} WHERE {predicate} LIMIT $2), "
                f"deleted AS (DELETE FROM {table.split()[0]} WHERE ctid IN "
                "(SELECT ctid FROM candidates) RETURNING 1) SELECT COUNT(*) FROM deleted"
            )
            value = await pool.fetchval(sql, retention_days, batch_limit)
        else:
            value = await pool.fetchval(
                f"SELECT COUNT(*) FROM (SELECT 1 FROM {table} WHERE {predicate} LIMIT $2) rows",
                retention_days,
                batch_limit,
            )
        counts[name] = int(value or 0)
        record_retention(mode, name, counts[name])
    return counts


async def handler(inp: Input, ctx: WorkflowContext) -> dict[str, Any]:
    if inp.retention_days is None and not env_flag_enabled(
        "GOOGLE_CHAT_RETENTION_ENABLED", default=True
    ):
        return {
            "ok": True,
            "status": "skipped",
            "reason": "google_chat_retention_disabled",
        }
    days = (
        nonnegative_int(inp.retention_days)
        if inp.retention_days is not None
        else configured_retention_days()
    )
    counts = await prune_google_chat(
        ctx._pool,
        retention_days=days,
        mode=inp.mode,
        batch_limit=(
            positive_int(inp.batch_limit, DEFAULT_BATCH_LIMIT)
            if inp.batch_limit is not None
            else _configured_batch_limit()
        ),
    )
    return {
        "ok": True,
        "mode": inp.mode,
        "retention_days": days,
        "counts": counts,
        "metadata": inp.metadata,
    }
