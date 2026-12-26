"""Workflow: sync Google Chat space history into Postgres and company context.

Enumerate spaces the Chat app is a member of, then page each space's message
history into raw ``google_chat_sync_*`` tables. Every thread a run touches is
rendered into one ``google-chat`` row of
``company_context_system.custom_documents``, readable only from the thread's
space (DM-sync threads: only from the owner's DM with the bot). Scheduled
runs rescan all unexpired history because Chat's list filter is based on
``createTime`` and cannot select old messages edited later. Explicit manual ``since`` runs read
from that time minus the overlap. A page budget persists continuation tokens so
large scans converge across several runs.

Reads shared spaces as the Chat app through iron-proxy. Optional DM reads cross
the WorkflowContext RPC to api-rs and then googlechatbot, which alone holds the
DWD service-account credential.
"""

from __future__ import annotations

import datetime as dt
import inspect
import os
import re
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Protocol

from api.runtime_control import canonical_json
from workflows.google_chat.metrics import (
    observe_run_duration,
    record_api_outcome,
    record_items,
    record_run,
    record_space_failure,
    set_continuation_age,
    set_failed_spaces,
    set_last_failure_time,
    set_watermark_lag,
)
from api.workflow_engine import WorkflowContext

WORKFLOW_NAME = "google_chat_sync"
DEFAULT_SYNC_INTERVAL_SECONDS = 4 * 60 * 60
DEFAULT_PAGE_SIZE = 100
DEFAULT_WATERMARK_OVERLAP_SECONDS = 60
# 0 = unlimited (page each space to completion every run, like the Drive ETL).
# Set GOOGLE_CHAT_MAX_PAGES_PER_RUN > 0 to bound a large first backfill so it
# converges across runs instead of in one long run.
DEFAULT_MAX_PAGES_PER_RUN = 0
# Google Chat space types: SPACE (named rooms), GROUP_CHAT, DIRECT_MESSAGE.
# Default to named rooms only; the app never syncs DMs, which come only from
# the opt-in DWD DM sync.
DEFAULT_INCLUDE_SPACE_TYPES = "SPACE"
# Reclaim runs orphaned in `running` by a dead workflow host after this long.
# Must exceed the longest plausible run (~1h, bounded by the queue claim lease)
# and stay under DEFAULT_SYNC_INTERVAL_SECONDS so the next run does the cleanup.
RUN_STALE_RUNNING_HOURS = 3
DOCUMENT_SOURCE = "google-chat"
# company_context_system.custom_documents rejects bodies above 1,000,000 bytes.
MAX_DOCUMENT_BODY_BYTES = 1_000_000
FALSE_ENV_VALUES = {"0", "false", "no", "off"}


def positive_int(value: int | str | None, default: int) -> int:
    try:
        parsed = int(value) if value is not None else default
    except (TypeError, ValueError):
        return default
    return parsed if parsed > 0 else default


def nonnegative_int(value: int | str | None) -> int:
    try:
        parsed = int(value) if value is not None else 0
    except (TypeError, ValueError):
        return 0
    return max(parsed, 0)


def env_flag_enabled(name: str, default: bool = True) -> bool:
    value = os.getenv(name)
    if value is None:
        return default
    return value.strip().lower() not in FALSE_ENV_VALUES


def configured_retention_days() -> int:
    """Days google_chat_retention keeps Chat data; 0 keeps it forever."""
    if not env_flag_enabled("GOOGLE_CHAT_RETENTION_ENABLED"):
        return 0
    return nonnegative_int(os.getenv("GOOGLE_CHAT_RETENTION_DAYS"))


def retention_cutoff(days: int) -> dt.datetime | None:
    """Create time before which Chat data has expired, or None if none expires."""
    return dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=days) if days else None


def _include_space_types() -> set[str]:
    raw = os.getenv("GOOGLE_CHAT_INCLUDE_SPACE_TYPES") or DEFAULT_INCLUDE_SPACE_TYPES
    return {part.strip().upper() for part in raw.split(",") if part.strip()}


# Discovery imports this module without deployment env, so the schedule is
# fixed; the handler reads GOOGLE_CHAT_ETL_ENABLED at run time and skips.
SCHEDULE = {
    "schedule_id": "google_chat_sync",
    "interval_seconds": DEFAULT_SYNC_INTERVAL_SECONDS,
    "enabled": True,
    "no_delivery": True,
}


@dataclass
class Input:
    """Runtime options for a manual Google Chat sync workflow run."""

    since: str | None = None
    limit: int = DEFAULT_PAGE_SIZE
    watermark_overlap_seconds: int = DEFAULT_WATERMARK_OVERLAP_SECONDS
    max_pages_per_run: int = DEFAULT_MAX_PAGES_PER_RUN
    space_ids: list[str] = field(default_factory=list)
    dm_subjects: list[str] = field(default_factory=list)
    metadata: dict[str, Any] = field(default_factory=dict)


class GoogleChatSyncClient(Protocol):
    """Small adapter protocol used by the Chat ETL workflow."""

    def list_spaces(
        self, *, page_size: int, page_token: str | None = None
    ) -> dict[str, Any]: ...

    def get_space(self, space_name: str) -> dict[str, Any]: ...

    def list_messages(
        self,
        space_name: str,
        *,
        page_size: int,
        page_token: str | None = None,
        filter: str | None = None,
        show_deleted: bool = False,
    ) -> dict[str, Any]: ...

    def list_members(
        self, space_name: str, *, page_size: int, page_token: str | None = None
    ) -> dict[str, Any]: ...

    def list_reactions(
        self,
        message_name: str,
        *,
        page_size: int,
        page_token: str | None = None,
    ) -> dict[str, Any]: ...


def _client(ctx: WorkflowContext) -> GoogleChatSyncClient:
    from workflows.google_chat.client import GoogleChatReadonlyClient

    return GoogleChatReadonlyClient(ctx)


def _delegated_client(ctx: WorkflowContext, subject: str) -> GoogleChatSyncClient:
    from workflows.google_chat.client import GoogleChatDelegatedClient

    return GoogleChatDelegatedClient(ctx, subject)


async def _call_client(method: Any, *args: Any, **kwargs: Any) -> dict[str, Any]:
    result = method(*args, **kwargs)
    if inspect.isawaitable(result):
        result = await result
    return result if isinstance(result, dict) else {}


def _dm_subject_allowlist() -> set[str]:
    if not env_flag_enabled("GOOGLE_CHAT_DWD_DM_SYNC_ENABLED", default=False):
        return set()
    return {
        value.strip().lower()
        for value in (os.getenv("GOOGLE_CHAT_DWD_DM_SUBJECTS") or "").split(",")
        if value.strip()
    }


def _selected_dm_subjects(requested: list[str]) -> list[str]:
    allowlisted = _dm_subject_allowlist()
    selected = {value.strip().lower() for value in requested if value.strip()}
    return sorted(allowlisted & selected if selected else allowlisted)


def _parse_datetime(value: str | None) -> dt.datetime | None:
    if not value:
        return None
    try:
        parsed = dt.datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=dt.timezone.utc)
    return parsed.astimezone(dt.timezone.utc)


def _rfc3339(value: dt.datetime) -> str:
    return value.astimezone(dt.timezone.utc).isoformat().replace("+00:00", "Z")


def _resource_id(resource_name: str) -> str:
    return resource_name.rsplit("/", 1)[-1] if resource_name else ""


def _space_type(space: dict[str, Any]) -> str:
    value = str(space.get("spaceType") or space.get("type") or "").upper()
    return {"ROOM": "SPACE", "DM": "DIRECT_MESSAGE"}.get(value, value)


def _workflow_run_id_to_sync_run_id(workflow_run_id: str) -> str:
    safe = "".join(char if char.isalnum() else "_" for char in workflow_run_id)
    return f"google_chat_sync_{safe}"


def _scope_ref(space_id: str, reason: str | None = None) -> dict[str, str]:
    result = {"space_id": space_id}
    if reason:
        result["reason"] = reason
    return result


def _error_status(error: Exception) -> int | None:
    """HTTP status a Chat client error carries, or None for a transport failure."""
    status = getattr(error, "status", None)
    return status if isinstance(status, int) else None


def _error_kind(error: Exception) -> str:
    """Metric reason for a Chat failure, from the HTTP status it carries, if any."""
    return {429: "rate_limited", 403: "permission_error"}.get(
        _error_status(error), "api_error"
    )


def _api_outcome(error: Exception) -> str:
    """Metric outcome of a failed Chat request."""
    return "rate_limited" if _error_kind(error) == "rate_limited" else "error"


def _safe_error(error: Exception) -> str:
    """Operator-facing failure text with no URL, token or response body in it."""
    kind = _error_kind(error)
    if kind == "rate_limited":
        return "Google Chat API rate limited"
    if kind == "permission_error":
        return "Google Chat API permission denied"
    from workflows.google_chat.client import GoogleChatBrokerError

    status = _error_status(error)
    # Without this the generic bucket is undiagnosable: every 4xx, 5xx and
    # timeout collapses into one string with nothing left to tell them apart.
    if isinstance(error, GoogleChatBrokerError):
        detail = str(error)
    elif status is not None:
        detail = f"HTTP {status}"
    else:
        detail = type(error).__name__
    return f"Google Chat API request failed ({detail})"


def _card_fallback_text(message: dict[str, Any]) -> str:
    """Plain-text stand-in for app messages whose content lives in cards.

    Chat apps (GitHub, alerting integrations, our own bots) often post with an
    empty top-level `text` and put everything in `cardsV2` (or deprecated
    `cards`) widgets — the Chat analogue of Slack's legacy attachment-only app
    messages. Collect documented rendered/default/accessibility strings so the
    message is captured instead of dropped.
    """
    parts: list[str] = []

    def _push(value: Any) -> None:
        if isinstance(value, str) and (value := value.strip()):
            parts.append(value)

    def _push_fields(value: Any, fields: tuple[str, ...]) -> None:
        if isinstance(value, dict):
            for field in fields:
                _push(value.get(field))

    def _collect_icon(value: Any) -> None:
        if isinstance(value, dict):
            _push(value.get("altText"))

    def _collect_text_paragraph(value: Any) -> None:
        if isinstance(value, dict):
            _push(value.get("text"))

    def _collect_on_click(value: Any) -> None:
        if not isinstance(value, dict):
            return
        menu = value.get("overflowMenu")
        if not isinstance(menu, dict) or not isinstance(menu.get("items"), list):
            return
        for item in menu["items"]:
            if isinstance(item, dict):
                _collect_icon(item.get("startIcon"))
                _push(item.get("text"))

    def _collect_button(value: Any) -> None:
        if not isinstance(value, dict):
            return
        _push(value.get("text"))
        _collect_icon(value.get("icon"))
        _push(value.get("altText"))
        _collect_on_click(value.get("onClick"))

    def _collect_buttons(value: Any) -> None:
        if isinstance(value, dict) and isinstance(value.get("buttons"), list):
            for button in value["buttons"]:
                _collect_button(button)

    def _collect_widgets(widgets: Any) -> None:
        if not isinstance(widgets, list):
            return
        for widget in widgets:
            if not isinstance(widget, dict):
                continue
            _collect_text_paragraph(widget.get("textParagraph"))
            image = widget.get("image")
            if isinstance(image, dict):
                _push(image.get("altText"))
                _collect_on_click(image.get("onClick"))

            decorated = widget.get("decoratedText")
            if isinstance(decorated, dict):
                _collect_icon(decorated.get("icon"))
                _collect_icon(decorated.get("startIcon"))
                _push(decorated.get("topLabel"))
                _collect_text_paragraph(decorated.get("topLabelText"))
                _push(decorated.get("text"))
                _collect_text_paragraph(decorated.get("contentText"))
                _push(decorated.get("bottomLabel"))
                _collect_text_paragraph(decorated.get("bottomLabelText"))
                _collect_button(decorated.get("button"))
                _collect_icon(decorated.get("endIcon"))
                _collect_on_click(decorated.get("onClick"))

            _collect_buttons(widget.get("buttonList"))

            text_input = widget.get("textInput")
            if isinstance(text_input, dict):
                _push_fields(
                    text_input, ("label", "value", "hintText", "placeholderText")
                )
                suggestions = text_input.get("initialSuggestions")
                if isinstance(suggestions, dict) and isinstance(
                    suggestions.get("items"), list
                ):
                    for item in suggestions["items"]:
                        if isinstance(item, dict):
                            _push(item.get("text"))

            selection = widget.get("selectionInput")
            if isinstance(selection, dict):
                _push_fields(selection, ("label", "hintText"))
                if isinstance(selection.get("items"), list):
                    for item in selection["items"]:
                        _push_fields(item, ("text", "bottomText"))

            _push_fields(widget.get("dateTimePicker"), ("label", "valueMsEpoch"))

            grid = widget.get("grid")
            if isinstance(grid, dict):
                _push(grid.get("title"))
                if isinstance(grid.get("items"), list):
                    for item in grid["items"]:
                        if not isinstance(item, dict):
                            continue
                        _push_fields(item, ("title", "subtitle"))
                        _collect_icon(item.get("image"))
                _collect_on_click(grid.get("onClick"))

            columns = widget.get("columns")
            if isinstance(columns, dict):
                for item in columns.get("columnItems") or []:
                    if isinstance(item, dict):
                        _collect_widgets(item.get("widgets"))

            carousel = widget.get("carousel")
            if isinstance(carousel, dict):
                for card in carousel.get("carouselCards") or []:
                    if isinstance(card, dict):
                        _collect_widgets(card.get("widgets"))
                        _collect_widgets(card.get("footerWidgets"))

            chip_list = widget.get("chipList")
            if isinstance(chip_list, dict):
                for chip in chip_list.get("chips") or []:
                    if not isinstance(chip, dict):
                        continue
                    _push(chip.get("label"))
                    _collect_icon(chip.get("icon"))
                    _push(chip.get("altText"))
                    _collect_on_click(chip.get("onClick"))

    def _collect_header(value: Any) -> None:
        if not isinstance(value, dict):
            return
        title = str(value.get("title") or "").strip()
        subtitle = str(value.get("subtitle") or "").strip()
        joined = " — ".join(piece for piece in (title, subtitle) if piece)
        if joined:
            parts.append(joined)
        _push(value.get("imageAltText"))

    def _collect_card(card: Any) -> None:
        if not isinstance(card, dict):
            return
        _collect_header(card.get("header"))
        _collect_header(card.get("peekCardHeader"))
        for action in card.get("cardActions") or []:
            if isinstance(action, dict):
                _push(action.get("actionLabel"))
        for section in card.get("sections") or []:
            if not isinstance(section, dict):
                continue
            _push(section.get("header"))
            collapse = section.get("collapseControl")
            if isinstance(collapse, dict):
                _collect_button(collapse.get("expandButton"))
                _collect_button(collapse.get("collapseButton"))
            _collect_widgets(section.get("widgets"))
        footer = card.get("fixedFooter")
        if isinstance(footer, dict):
            _collect_button(footer.get("primaryButton"))
            _collect_button(footer.get("secondaryButton"))

    def _collect_legacy_button(value: Any) -> None:
        if not isinstance(value, dict):
            return
        text_button = value.get("textButton")
        image_button = value.get("imageButton")
        if isinstance(text_button, dict):
            _push(text_button.get("text"))
        if isinstance(image_button, dict):
            _push(image_button.get("name"))

    def _collect_legacy_card(card: Any) -> None:
        if not isinstance(card, dict):
            return
        _collect_header(card.get("header"))
        for action in card.get("cardActions") or []:
            if isinstance(action, dict):
                _push(action.get("actionLabel"))
        for section in card.get("sections") or []:
            if not isinstance(section, dict):
                continue
            _push(section.get("header"))
            for widget in section.get("widgets") or []:
                if not isinstance(widget, dict):
                    continue
                _collect_text_paragraph(widget.get("textParagraph"))
                key_value = widget.get("keyValue")
                if isinstance(key_value, dict):
                    _push_fields(key_value, ("topLabel", "content", "bottomLabel"))
                    _collect_legacy_button(key_value.get("button"))
                for button in widget.get("buttons") or []:
                    _collect_legacy_button(button)

    for entry in message.get("cardsV2") or []:
        if not isinstance(entry, dict):
            continue
        _collect_card(entry.get("card"))
    for card in message.get("cards") or []:
        _collect_legacy_card(card)
    return "\n".join(parts)


def _message_text(message: dict[str, Any]) -> str:
    text = str(
        message.get("text")
        or message.get("formattedText")
        or message.get("fallbackText")
        or ""
    ).strip()
    if text:
        return text
    card_text = _card_fallback_text(message).strip()
    if card_text:
        return card_text
    return "\n".join(
        str(gif.get("uri") or "").strip()
        for gif in message.get("attachedGifs") or []
        if isinstance(gif, dict) and str(gif.get("uri") or "").strip()
    )


async def _member_directory(
    client: GoogleChatSyncClient, space_name: str, log: Callable[..., None]
) -> dict[str, str]:
    """Return canonical-user display names; Chat membership resources expose no email.

    A failed lookup only costs names, so it is logged and the sync goes on with
    the names read so far.
    """
    names: dict[str, str] = {}
    page_token: str | None = None
    try:
        while True:
            page = await _call_client(
                client.list_members,
                space_name, page_size=DEFAULT_PAGE_SIZE, page_token=page_token
            )
            for membership in page.get("memberships", []):
                member = membership.get("member") if isinstance(membership, dict) else None
                if not isinstance(member, dict):
                    continue
                name = str(member.get("name") or "")
                display = str(member.get("displayName") or "").strip()
                if name and display:
                    names[name] = display
            page_token = page.get("nextPageToken")
            if not page_token:
                break
    except Exception as exc:
        log(
            "google_chat_sync_members_failed",
            space_id=_resource_id(space_name),
            error=_safe_error(exc),
        )
    return names


async def _pinned_space(
    client: GoogleChatSyncClient, space_id: str, log: Callable[..., None]
) -> dict[str, Any]:
    """A pinned space's details; without them it still syncs, under its ID."""
    stub = {"name": f"spaces/{space_id}", "type": "SPACE"}
    try:
        space = await _call_client(client.get_space, stub["name"])
        record_api_outcome("get_space", "success")
    except Exception as exc:
        record_api_outcome("get_space", _api_outcome(exc))
        log("google_chat_sync_get_space_failed", space_id=space_id, error=_safe_error(exc))
        return stub
    return {**stub, **space}


async def _load_checkpoint(
    pool, space_id: str, owner_email: str
) -> dict[str, Any] | None:
    row = await pool.fetchrow(
        "SELECT watermark_time, continuation_token, "
        "continuation_filter, continuation_started_at "
        "FROM google_chat_sync_checkpoints WHERE owner_email = $1 AND space_id = $2",
        owner_email,
        space_id,
    )
    return dict(row) if row else None


async def _update_checkpoint_success(
    pool,
    *,
    space_id: str,
    owner_email: str,
    watermark_time: dt.datetime | None,
    run_id: str,
    continuation_token: str,
    continuation_filter: str,
    continuation_started_at: dt.datetime | None,
) -> None:
    await pool.execute(
        "INSERT INTO google_chat_sync_checkpoints ("
        "owner_email, space_id, watermark_time, last_run_id, last_success_at, last_error, "
        "continuation_token, continuation_filter, continuation_started_at, updated_at"
        ") VALUES ($1, $2, $3, $4, NOW(), '', $5, $6, $7, NOW()) "
        "ON CONFLICT (owner_email, space_id) DO UPDATE SET "
        "watermark_time = COALESCE(EXCLUDED.watermark_time, google_chat_sync_checkpoints.watermark_time), "
        "last_run_id = EXCLUDED.last_run_id, "
        "last_success_at = NOW(), "
        "last_error = '', "
        "continuation_token = EXCLUDED.continuation_token, "
        "continuation_filter = EXCLUDED.continuation_filter, "
        "continuation_started_at = EXCLUDED.continuation_started_at, "
        "updated_at = NOW()",
        owner_email,
        space_id,
        watermark_time,
        run_id,
        continuation_token,
        continuation_filter,
        continuation_started_at,
    )


async def _update_checkpoint_failure(
    pool, *, space_id: str, owner_email: str, run_id: str, error: str
) -> None:
    await pool.execute(
        "INSERT INTO google_chat_sync_checkpoints ("
        "owner_email, space_id, last_run_id, last_error, updated_at"
        ") VALUES ($1, $2, $3, $4, NOW()) "
        "ON CONFLICT (owner_email, space_id) DO UPDATE SET "
        "last_run_id = EXCLUDED.last_run_id, "
        "last_error = EXCLUDED.last_error, "
        "updated_at = NOW()",
        owner_email,
        space_id,
        run_id,
        error,
    )


async def _report_checkpoint_gauges(pool, run_id: str) -> None:
    """Report the run's oldest continuation and watermark.

    The gauges carry no space label, so each is set once, for the worst space.
    """
    row = await pool.fetchrow(
        "SELECT EXTRACT(EPOCH FROM NOW() - MIN(continuation_started_at)) AS continuation_age, "
        "EXTRACT(EPOCH FROM NOW() - MIN(watermark_time)) AS watermark_lag "
        "FROM google_chat_sync_checkpoints WHERE last_run_id = $1",
        run_id,
    )
    set_continuation_age(row["continuation_age"] or 0)
    if row["watermark_lag"] is not None:
        set_watermark_lag(row["watermark_lag"])


async def _clear_continuation(pool, *, space_id: str, owner_email: str) -> None:
    await pool.execute(
        "UPDATE google_chat_sync_checkpoints SET continuation_token = '', "
        "continuation_filter = '', continuation_started_at = NULL "
        "WHERE owner_email = $1 AND space_id = $2",
        owner_email,
        space_id,
    )


async def _reap_abandoned_runs(pool) -> None:
    """Close runs the workflow host died inside of, mirroring Slack backfill jobs.

    A run row is written before the first API call and updated at the end, so a
    host that dies mid-run strands it in `running` forever — no `except` is left
    to run. Nothing else touches this table, so the next run reclaims them.
    """
    await pool.execute(
        "UPDATE google_chat_sync_runs SET "
        "status = 'failed', finished_at = NOW(), "
        "error_text = 'run abandoned: workflow host exited before finishing' "
        "WHERE status = 'running' AND started_at < "
        f"NOW() - INTERVAL '{RUN_STALE_RUNNING_HOURS} hours'"
    )


async def _record_run_start(
    pool,
    *,
    run_id: str,
    workflow_run_id: str,
    metadata: dict[str, Any],
) -> None:
    await _reap_abandoned_runs(pool)
    await pool.execute(
        "INSERT INTO google_chat_sync_runs ("
        "run_id, workflow_run_id, mode, status, metadata"
        ") VALUES ($1, $2, 'incremental', 'running', $3::jsonb) "
        "ON CONFLICT (run_id) DO UPDATE SET "
        "workflow_run_id = EXCLUDED.workflow_run_id, "
        "status = 'running', "
        "scopes_synced = '[]'::jsonb, "
        "scopes_failed = '[]'::jsonb, "
        "spaces_seen = 0, "
        "spaces_synced = 0, "
        "messages_seen = 0, "
        "messages_upserted = 0, "
        "finished_at = NULL, "
        "error_text = '', "
        "metadata = EXCLUDED.metadata",
        run_id,
        workflow_run_id,
        canonical_json(metadata),
    )


async def _record_run_finish(
    pool,
    *,
    run_id: str,
    status: str,
    scopes_synced: list[dict[str, str]],
    scopes_failed: list[dict[str, str]],
    counts: dict[str, int],
    error_text: str,
) -> None:
    await pool.execute(
        "UPDATE google_chat_sync_runs SET "
        "status = $2, scopes_synced = $3::jsonb, scopes_failed = $4::jsonb, "
        "spaces_seen = $5, spaces_synced = $6, messages_seen = $7, "
        "messages_upserted = $8, finished_at = NOW(), error_text = $9 "
        "WHERE run_id = $1",
        run_id,
        status,
        canonical_json(scopes_synced),
        canonical_json(scopes_failed),
        counts["spaces_seen"],
        counts["spaces_synced"],
        counts["messages_seen"],
        counts["messages_upserted"],
        error_text,
    )


async def _upsert_space(
    pool,
    *,
    space: dict[str, Any],
    run_id: str,
    owner_email: str,
    participant_emails: list[str],
) -> None:
    space_id = _resource_id(str(space.get("name") or ""))
    await pool.execute(
        "INSERT INTO google_chat_sync_spaces ("
        "owner_email, space_id, space_name, display_name, space_type, participant_emails, "
        "raw_payload, source_run_id, last_seen_at, updated_at"
        ") VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, NOW(), NOW()) "
        "ON CONFLICT (owner_email, space_id) DO UPDATE SET "
        "space_name = EXCLUDED.space_name, "
        "display_name = COALESCE(NULLIF(EXCLUDED.display_name, ''), "
        "google_chat_sync_spaces.display_name), "
        "space_type = EXCLUDED.space_type, "
        "participant_emails = EXCLUDED.participant_emails, "
        "raw_payload = EXCLUDED.raw_payload, "
        "source_run_id = EXCLUDED.source_run_id, "
        "last_seen_at = NOW(), "
        "updated_at = NOW()",
        owner_email,
        space_id,
        str(space.get("name") or ""),
        str(space.get("displayName") or ""),
        _space_type(space),
        participant_emails,
        canonical_json(space),
        run_id,
    )


async def _upsert_message(
    pool,
    *,
    space_id: str,
    message: dict[str, Any],
    member_names: dict[str, str],
    run_id: str,
    owner_email: str = "",
) -> str:
    """Upsert one message; return its thread id, or "" when it was skipped."""
    message_name = str(message.get("name") or "")
    message_id = _resource_id(message_name)
    if not message_id:
        return ""
    text = _message_text(message)
    if not text and not message.get("attachment"):
        return ""

    thread = message.get("thread") if isinstance(message.get("thread"), dict) else {}
    thread_id = _resource_id(str(thread.get("name") or "")) or message_id
    sender = message.get("sender") if isinstance(message.get("sender"), dict) else {}
    sender_id = str(sender.get("name") or "")
    sender_name = str(sender.get("displayName") or member_names.get(sender_id) or "")
    sender_type = str(sender.get("type") or "")
    create_time = _parse_datetime(str(message.get("createTime") or ""))
    last_update_time = _parse_datetime(
        str(message.get("lastUpdateTime") or message.get("createTime") or "")
    )

    await pool.execute(
        "INSERT INTO google_chat_sync_messages ("
        "owner_email, space_id, message_id, message_name, thread_id, sender_id, sender_name, "
        "sender_type, text_content, source_create_time, "
        "source_last_update_time, raw_payload, source_run_id, last_seen_at, updated_at"
        ") VALUES ("
        "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, NOW(), NOW()"
        ") ON CONFLICT (owner_email, space_id, message_id) DO UPDATE SET "
        "message_name = EXCLUDED.message_name, "
        "thread_id = EXCLUDED.thread_id, "
        "sender_id = EXCLUDED.sender_id, "
        "sender_name = COALESCE(NULLIF(EXCLUDED.sender_name, ''), "
        "google_chat_sync_messages.sender_name), "
        "sender_type = EXCLUDED.sender_type, "
        "text_content = EXCLUDED.text_content, "
        "source_create_time = EXCLUDED.source_create_time, "
        "source_last_update_time = EXCLUDED.source_last_update_time, "
        "raw_payload = EXCLUDED.raw_payload, "
        "source_run_id = EXCLUDED.source_run_id, "
        "last_seen_at = NOW(), "
        "updated_at = CASE WHEN google_chat_sync_messages.raw_payload "
        "IS DISTINCT FROM EXCLUDED.raw_payload "
        "THEN NOW() ELSE google_chat_sync_messages.updated_at END",
        owner_email,
        space_id,
        message_id,
        message_name,
        thread_id,
        sender_id,
        sender_name,
        sender_type,
        text,
        create_time,
        last_update_time,
        canonical_json(message),
        run_id,
    )
    return thread_id


async def _replace_attachments(
    pool,
    *,
    owner_email: str,
    space_id: str,
    message_id: str,
    message: dict[str, Any],
    run_id: str,
) -> int:
    attachment_ids: list[str] = []
    for index, attachment in enumerate(message.get("attachment") or []):
        if not isinstance(attachment, dict):
            continue
        data_ref = attachment.get("attachmentDataRef")
        drive_ref = attachment.get("driveDataRef")
        data_ref = data_ref if isinstance(data_ref, dict) else {}
        drive_ref = drive_ref if isinstance(drive_ref, dict) else {}
        attachment_name = str(attachment.get("name") or data_ref.get("resourceName") or "")
        attachment_id = (
            _resource_id(attachment_name)
            or str(drive_ref.get("driveFileId") or "")
            or f"attachment-{index}"
        )
        attachment_ids.append(attachment_id)
        await pool.execute(
            "INSERT INTO google_chat_sync_attachments ("
            "owner_email, space_id, message_id, attachment_id, attachment_name, "
            "content_name, content_type, download_uri, raw_payload, source_run_id, "
            "last_seen_at, updated_at"
            ") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,NOW(),NOW()) "
            "ON CONFLICT (owner_email, space_id, message_id, attachment_id) DO UPDATE SET "
            "attachment_name=EXCLUDED.attachment_name, content_name=EXCLUDED.content_name, "
            "content_type=EXCLUDED.content_type, download_uri=EXCLUDED.download_uri, "
            "raw_payload=EXCLUDED.raw_payload, "
            "source_run_id=EXCLUDED.source_run_id, last_seen_at=NOW(), updated_at=NOW()",
            owner_email,
            space_id,
            message_id,
            attachment_id,
            attachment_name,
            str(attachment.get("contentName") or ""),
            str(attachment.get("contentType") or ""),
            str(attachment.get("downloadUri") or ""),
            canonical_json(attachment),
            run_id,
        )
    await pool.execute(
        "DELETE FROM google_chat_sync_attachments WHERE owner_email=$1 AND space_id=$2 "
        "AND message_id=$3 AND NOT (attachment_id = ANY($4::text[]))",
        owner_email,
        space_id,
        message_id,
        attachment_ids,
    )
    return len(attachment_ids)


async def _replace_reactions(
    pool,
    *,
    client: GoogleChatSyncClient,
    owner_email: str,
    space_id: str,
    message_id: str,
    message: dict[str, Any],
    run_id: str,
) -> int:
    reaction_ids: list[str] = []
    page_token: str | None = None
    # messages.list carries emojiReactionSummaries only when a message has
    # reactions, so skip the per-message RPC and let the DELETE below clear
    # rows whose reactions were all removed.
    while message.get("emojiReactionSummaries"):
        page = await _call_client(
            client.list_reactions,
            str(message.get("name") or ""),
            page_size=DEFAULT_PAGE_SIZE,
            page_token=page_token,
        )
        for reaction in page.get("reactions") or []:
            if not isinstance(reaction, dict):
                continue
            reaction_name = str(reaction.get("name") or "")
            user = reaction.get("user") if isinstance(reaction.get("user"), dict) else {}
            emoji = reaction.get("emoji") if isinstance(reaction.get("emoji"), dict) else {}
            custom = emoji.get("customEmoji") if isinstance(emoji.get("customEmoji"), dict) else {}
            reaction_id = _resource_id(reaction_name)
            if not reaction_id:
                continue
            reaction_ids.append(reaction_id)
            await pool.execute(
                "INSERT INTO google_chat_sync_reactions ("
                "owner_email,space_id,message_id,reaction_id,user_id,emoji_unicode,"
                "custom_emoji_uid,raw_payload,source_run_id,last_seen_at,updated_at"
                ") VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,NOW(),NOW()) "
                "ON CONFLICT (owner_email,space_id,message_id,reaction_id) DO UPDATE SET "
                "user_id=EXCLUDED.user_id,emoji_unicode=EXCLUDED.emoji_unicode,"
                "custom_emoji_uid=EXCLUDED.custom_emoji_uid,raw_payload=EXCLUDED.raw_payload,"
                "source_run_id=EXCLUDED.source_run_id,last_seen_at=NOW(),updated_at=NOW()",
                owner_email,
                space_id,
                message_id,
                reaction_id,
                str(user.get("name") or ""),
                str(emoji.get("unicode") or ""),
                str(custom.get("uid") or ""),
                canonical_json(reaction),
                run_id,
            )
        page_token = page.get("nextPageToken")
        if not page_token:
            break
    await pool.execute(
        "DELETE FROM google_chat_sync_reactions WHERE owner_email=$1 AND space_id=$2 "
        "AND message_id=$3 AND NOT (reaction_id = ANY($4::text[]))",
        owner_email,
        space_id,
        message_id,
        reaction_ids,
    )
    return len(reaction_ids)


async def _delete_message(
    pool, *, owner_email: str, space_id: str, message_id: str
) -> str | None:
    """Remove retained content when a showDeleted tombstone arrives.

    The document of a thread left without messages goes in the same statement:
    a later tombstone finds no row, so nothing would name its thread again.
    Returns the deleted message's thread id, or None if it was not stored.
    """
    for table in ("google_chat_sync_attachments", "google_chat_sync_reactions"):
        await pool.execute(
            f"DELETE FROM {table} WHERE owner_email=$1 AND space_id=$2 AND message_id=$3",
            owner_email,
            space_id,
            message_id,
        )
    return await pool.fetchval(
        "WITH deleted AS (DELETE FROM google_chat_sync_messages "
        "WHERE owner_email=$1 AND space_id=$2 AND message_id=$3 RETURNING thread_id), "
        "emptied AS (DELETE FROM company_context_system.custom_documents d USING deleted "
        "WHERE d.source=$4 AND d.external_id=$5 || deleted.thread_id "
        "AND NOT EXISTS (SELECT 1 FROM google_chat_sync_messages m WHERE m.owner_email=$1 "
        "AND m.space_id=$2 AND m.thread_id=deleted.thread_id AND m.message_id<>$3)) "
        "SELECT thread_id FROM deleted",
        owner_email,
        space_id,
        message_id,
        DOCUMENT_SOURCE,
        _thread_external_id(owner_email, space_id, ""),
    )


def _slugify(value: str) -> str:
    """The principal slug rule of crates/centaur-iron-control/src/util.rs."""
    return re.sub(r"[^a-z0-9]+", "-", value.lower()).strip("-") or "x"


def _space_reader(space_id: str) -> str:
    """The reader matching a Chat space session's principal foreign id."""
    return f"principal:gchat-space-{_slugify(space_id)}"


async def _document_readers(pool, space_id: str, owner_email: str) -> list[str]:
    """Who may read this space's thread documents.

    Shared-space threads: sessions in that space. DM-sync threads: the owner's
    DM sessions with the bot, i.e. the spaces whose verified requester email
    api-rs labels on the owner's ``gchat_dm`` principal. An owner who never
    messaged the bot gets no readers, so the document is hidden.
    """
    if not owner_email:
        return [_space_reader(space_id)]
    rows = await pool.fetch(
        "SELECT DISTINCT split_part(thread_key, ':', 3) AS space_id FROM sessions "
        "WHERE thread_key LIKE 'chat:spaces:%' "
        "AND upper(metadata->>'googlechat_space_type') = 'DIRECT_MESSAGE' "
        "AND metadata->>'googlechat_request_verified' = 'true' "
        "AND lower(btrim(metadata->>'user_email')) = $1 "
        "ORDER BY 1",
        owner_email.lower(),
    )
    return [_space_reader(str(row["space_id"])) for row in rows if row["space_id"]]


def _thread_external_id(owner_email: str, space_id: str, thread_id: str) -> str:
    name = f"spaces/{space_id}/threads/{thread_id}"
    return f"{owner_email}/{name}" if owner_email else name


def _parse_thread_external_id(external_id: str) -> tuple[str, str, str]:
    """Owner email, space id and thread id of a `_thread_external_id`."""
    space, _, thread_id = external_id.rpartition("/threads/")
    owner, _, space_id = space.rpartition("spaces/")
    return owner.rstrip("/"), space_id, thread_id


def _format_time(value: dt.datetime | None) -> str:
    if not value:
        return "unknown time"
    return value.astimezone(dt.timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")


def _chat_speaker(row: Any) -> str:
    return str(row["sender_name"] or "").strip() or str(row["sender_id"] or "").strip() or "Unknown"


def _thread_document(space_id: str, thread_id: str, messages: list[Any]) -> dict[str, Any]:
    """Render one Chat thread as a custom document's title, body, and metadata."""
    first = messages[0]
    space_name = str(first["space_display_name"] or space_id)
    first_text = re.sub(r"\s+", " ", str(first["text_content"] or "")).strip()
    title = first_text[:80] or f"Chat thread in {space_name}"
    participants = sorted({_chat_speaker(row) for row in messages if row["sender_id"]})
    lines = [
        f"# {title}",
        "",
        "- Source: Google Chat",
        f"- Space: {space_name}",
        f"- Started: {_format_time(first['source_create_time'])}",
        f"- Participants: {', '.join(participants)}",
        f"- Messages: {len(messages)}",
        "",
        "---",
        "",
    ]
    for row in messages:
        lines.extend(
            [
                f"### {_chat_speaker(row)} - {_format_time(row['source_create_time'])}",
                "",
                str(row["text_content"] or "").strip(),
                *([f"Attachments: {row['attachments']}"] if row["attachments"] else []),
                *([f"Reactions: {row['reactions']}"] if row["reactions"] else []),
                "",
            ]
        )
    # ponytail: truncates a thread past the table's byte limit instead of
    # splitting it; split into several documents if such threads show up.
    body = "\n".join(lines).strip().encode()[:MAX_DOCUMENT_BODY_BYTES].decode(errors="ignore")
    return {
        "title": title,
        "body": body,
        "occurred_at": first["source_create_time"],
        "metadata": {
            "space_id": space_id,
            "space_name": space_name,
            "space_type": str(first["space_type"] or ""),
            "thread_id": thread_id,
            "message_count": len(messages),
            "participants": participants,
        },
    }


async def _project_thread(
    pool,
    *,
    owner_email: str,
    space_id: str,
    thread_id: str,
    readers: list[str],
    cutoff: dt.datetime | None,
) -> None:
    """Upsert the document of the thread's unexpired messages, or delete it if none."""
    external_id = _thread_external_id(owner_email, space_id, thread_id)
    messages = await pool.fetch(
        "SELECT s.display_name AS space_display_name, s.space_type, m.sender_id, "
        "m.sender_name, m.text_content, m.source_create_time, "
        "COALESCE((SELECT string_agg(a.content_name, ', ' ORDER BY a.attachment_id) "
        "FROM google_chat_sync_attachments a WHERE a.owner_email=m.owner_email "
        "AND a.space_id=m.space_id AND a.message_id=m.message_id AND a.content_name <> ''), "
        "'') AS attachments, "
        "COALESCE((SELECT string_agg(COALESCE(NULLIF(r.emoji_unicode, ''), r.custom_emoji_uid), "
        "', ' ORDER BY r.reaction_id) FROM google_chat_sync_reactions r "
        "WHERE r.owner_email=m.owner_email AND r.space_id=m.space_id "
        "AND r.message_id=m.message_id), '') AS reactions "
        "FROM google_chat_sync_messages m LEFT JOIN google_chat_sync_spaces s "
        "ON s.owner_email=m.owner_email AND s.space_id=m.space_id "
        "WHERE m.owner_email=$1 AND m.space_id=$2 AND m.thread_id=$3 "
        "AND ($4::timestamptz IS NULL OR COALESCE(m.source_create_time, m.updated_at) >= $4) "
        "ORDER BY m.source_create_time NULLS LAST, m.message_id",
        owner_email,
        space_id,
        thread_id,
        cutoff,
    )
    if not messages:
        await pool.execute(
            "DELETE FROM company_context_system.custom_documents "
            "WHERE source=$1 AND external_id=$2",
            DOCUMENT_SOURCE,
            external_id,
        )
        return
    document = _thread_document(space_id, thread_id, list(messages))
    if owner_email:
        document["metadata"]["owner_email"] = owner_email
    await pool.execute(
        "INSERT INTO company_context_system.custom_documents "
        "(source, external_id, title, body, occurred_at, readers, metadata) "
        "VALUES ($1, $2, $3, $4, $5, $6::text[], $7::jsonb) "
        "ON CONFLICT (source, external_id) DO UPDATE SET "
        "title=EXCLUDED.title, body=EXCLUDED.body, occurred_at=EXCLUDED.occurred_at, "
        "readers=EXCLUDED.readers, metadata=EXCLUDED.metadata "
        "WHERE (custom_documents.title, custom_documents.body, custom_documents.occurred_at, "
        "custom_documents.readers, custom_documents.metadata) IS DISTINCT FROM "
        "(EXCLUDED.title, EXCLUDED.body, EXCLUDED.occurred_at, EXCLUDED.readers, "
        "EXCLUDED.metadata)",
        DOCUMENT_SOURCE,
        external_id,
        document["title"],
        document["body"],
        document["occurred_at"],
        readers,
        canonical_json(document["metadata"]),
    )


async def refresh_document(pool, external_id: str, cutoff: dt.datetime | None) -> None:
    """Rebuild one thread document from the messages that are still stored."""
    owner_email, space_id, thread_id = _parse_thread_external_id(external_id)
    await _project_thread(
        pool,
        owner_email=owner_email,
        space_id=space_id,
        thread_id=thread_id,
        readers=await _document_readers(pool, space_id, owner_email),
        cutoff=cutoff,
    )


async def _sync_space(
    pool,
    *,
    client: GoogleChatSyncClient,
    space: dict[str, Any],
    run_id: str,
    page_size: int,
    overlap_seconds: int,
    max_pages: int,
    explicit_since: dt.datetime | None,
    counts: dict[str, int],
    log: Callable[..., None],
    owner_email: str = "",
) -> dt.datetime | None:
    """Page one space's messages into the sync tables; return its new watermark."""
    space_id = _resource_id(str(space.get("name") or ""))
    space_name = str(space.get("name") or f"spaces/{space_id}")
    member_names = await _member_directory(client, space_name, log)
    await _upsert_space(
        pool,
        space=space,
        run_id=run_id,
        owner_email=owner_email,
        # Google exposes the verified delegated owner email, but not other
        # members' emails. Canonical member names remain in message sender IDs.
        participant_emails=[owner_email] if owner_email else [],
    )

    checkpoint = await _load_checkpoint(pool, space_id, owner_email)
    checkpoint_watermark: dt.datetime | None = None
    if checkpoint and checkpoint.get("watermark_time"):
        checkpoint_watermark = checkpoint["watermark_time"].astimezone(dt.timezone.utc)
    # A manual `since` starts its own scan, whatever an earlier run left unfinished.
    continuation = {} if explicit_since else checkpoint or {}
    stored_token = str(continuation.get("continuation_token") or "")
    stored_filter = str(continuation.get("continuation_filter") or "")
    continuation_started_at = continuation.get("continuation_started_at")
    # Scheduled runs rescan history so old edits converge; createTime cannot
    # select messages edited after their creation. Explicit `since` remains a
    # bounded manual-backfill option. Expired messages are never read, or the
    # sync would restore what retention deleted.
    cutoff = retention_cutoff(configured_retention_days())
    start = cutoff
    if explicit_since:
        since = explicit_since - dt.timedelta(seconds=overlap_seconds)
        start = max(since, cutoff) if cutoff else since
    msg_filter = f'createTime > "{_rfc3339(start)}"' if start else ""
    if stored_token:
        msg_filter = stored_filter

    successful_watermark: dt.datetime | None = None
    page_token: str | None = stored_token or None
    pages = 0
    touched_threads: set[str] = set()
    while True:
        try:
            page = await _call_client(
                client.list_messages,
                space_name,
                page_size=page_size,
                page_token=page_token,
                filter=msg_filter or None,
                show_deleted=True,
            )
            record_api_outcome("list_messages", "success")
        except Exception as exc:
            record_api_outcome("list_messages", _api_outcome(exc))
            if stored_token and page_token == stored_token and _error_status(exc) == 400:
                # Google no longer takes this token; the next run starts a fresh scan.
                await _clear_continuation(pool, space_id=space_id, owner_email=owner_email)
            raise
        messages = [m for m in page.get("messages", []) if isinstance(m, dict)]
        counts["messages_seen"] += len(messages)
        record_items("message", len(messages))
        for message in messages:
            message_id = _resource_id(str(message.get("name") or ""))
            if message_id and (message.get("deleteTime") or message.get("deletionMetadata")):
                deleted_thread = await _delete_message(
                    pool,
                    owner_email=owner_email,
                    space_id=space_id,
                    message_id=message_id,
                )
                if deleted_thread:
                    touched_threads.add(deleted_thread)
                continue
            thread_id = await _upsert_message(
                pool,
                space_id=space_id,
                message=message,
                member_names=member_names,
                run_id=run_id,
                owner_email=owner_email,
            )
            if thread_id:
                touched_threads.add(thread_id)
                counts["messages_upserted"] += 1
                attachment_count = await _replace_attachments(
                    pool,
                    owner_email=owner_email,
                    space_id=space_id,
                    message_id=message_id,
                    message=message,
                    run_id=run_id,
                )
                reaction_count = await _replace_reactions(
                    pool,
                    client=client,
                    owner_email=owner_email,
                    space_id=space_id,
                    message_id=message_id,
                    message=message,
                    run_id=run_id,
                )
                counts["files_processed"] = counts.get("files_processed", 0) + attachment_count
                counts["reactions_processed"] = (
                    counts.get("reactions_processed", 0) + reaction_count
                )
                record_items("file", attachment_count)
                record_items("reaction", reaction_count)
            created = _parse_datetime(str(message.get("createTime") or ""))
            if created and (
                successful_watermark is None or created > successful_watermark
            ):
                successful_watermark = created
        pages += 1
        page_token = page.get("nextPageToken")
        if not page_token:
            break
        if max_pages and pages >= max_pages:
            break

    if touched_threads:
        readers = await _document_readers(pool, space_id, owner_email)
        for thread_id in sorted(touched_threads):
            await _project_thread(
                pool,
                owner_email=owner_email,
                space_id=space_id,
                thread_id=thread_id,
                readers=readers,
                cutoff=cutoff,
            )
        counts["threads_projected"] = counts.get("threads_projected", 0) + len(touched_threads)

    # Never let the stored watermark regress past the pre-run checkpoint: an
    # explicit `since` re-backfill truncated by max_pages would otherwise pull
    # the checkpoint back into already-synced history. COALESCE in the upsert
    # already handles the None case; this handles the "older but not None" case.
    if (
        successful_watermark is not None
        and checkpoint_watermark is not None
        and successful_watermark < checkpoint_watermark
    ):
        successful_watermark = checkpoint_watermark
    continuing = bool(page_token)
    if continuing and continuation_started_at is None:
        continuation_started_at = dt.datetime.now(dt.timezone.utc)
    await _update_checkpoint_success(
        pool,
        space_id=space_id,
        owner_email=owner_email,
        watermark_time=successful_watermark,
        run_id=run_id,
        continuation_token=str(page_token or ""),
        continuation_filter=msg_filter if continuing else "",
        continuation_started_at=continuation_started_at if continuing else None,
    )
    return successful_watermark


async def handler(inp: Input, ctx: WorkflowContext) -> dict[str, Any]:
    """Sync Google Chat space history and project its threads into company context."""
    started_at = time.monotonic()
    record_run("started")
    if not env_flag_enabled("GOOGLE_CHAT_ETL_ENABLED", default=False):
        ctx.log("google_chat_sync_skipped_disabled")
        record_run("skipped")
        observe_run_duration("skipped", time.monotonic() - started_at)
        return {"status": "skipped", "reason": "google_chat_etl_disabled"}

    page_size = positive_int(inp.limit, DEFAULT_PAGE_SIZE)
    overlap_seconds = max(int(inp.watermark_overlap_seconds), 0)
    max_pages = positive_int(
        inp.max_pages_per_run,
        positive_int(os.getenv("GOOGLE_CHAT_MAX_PAGES_PER_RUN"), DEFAULT_MAX_PAGES_PER_RUN),
    )
    explicit_since = _parse_datetime(inp.since)
    run_id = _workflow_run_id_to_sync_run_id(ctx.run_id)
    include_types = _include_space_types()
    # Pinned spaces come from the input, falling back to GOOGLE_CHAT_SPACE_IDS
    # (comma-separated) so scheduled runs — which pass no input — still cover the
    # known member spaces without relying on spaces.list. _resource_id lets either
    # a bare id or a full "spaces/<id>" resource name be configured.
    explicit_space_ids = {_resource_id(sid.strip()) for sid in inp.space_ids if sid.strip()}
    if not explicit_space_ids:
        explicit_space_ids = {
            _resource_id(sid.strip())
            for sid in (os.getenv("GOOGLE_CHAT_SPACE_IDS") or "").split(",")
            if sid.strip()
        }

    # Record the run before any Chat call so an enumeration failure (auth,
    # blocked egress) lands in the ledger instead of disappearing silently.
    await _record_run_start(
        ctx._pool,
        run_id=run_id,
        workflow_run_id=ctx.run_id,
        metadata={**inp.metadata, "page_size": page_size, "max_pages": max_pages},
    )

    client = _client(ctx)

    work: list[tuple[GoogleChatSyncClient, dict[str, Any], str]] = []

    # Pinned spaces: sync configured spaces directly without spaces.list. Chat
    # still requires the app to be a member of every space it reads.
    if explicit_space_ids:
        work = [
            (client, await _pinned_space(client, sid, ctx.log), "")
            for sid in sorted(explicit_space_ids)
        ]

    # Otherwise enumerate the member spaces the app can see (filtered to types).
    page_token: str | None = None
    try:
        if not explicit_space_ids:
            while True:
                page = await _call_client(
                    client.list_spaces,
                    page_size=DEFAULT_PAGE_SIZE, page_token=page_token
                )
                for space in page.get("spaces", []):
                    if not isinstance(space, dict):
                        continue
                    if not _resource_id(str(space.get("name") or "")):
                        continue
                    space_type = _space_type(space)
                    if include_types and space_type not in include_types:
                        continue
                    if space_type == "DIRECT_MESSAGE":
                        continue
                    work.append((client, space, ""))
                page_token = page.get("nextPageToken")
                if not page_token:
                    break
    except Exception as exc:
        error = _safe_error(exc)
        record_api_outcome("list_spaces", _api_outcome(exc))
        await _record_run_finish(
            ctx._pool,
            run_id=run_id,
            status="failed",
            scopes_synced=[],
            scopes_failed=[],
            counts={"spaces_seen": 0, "spaces_synced": 0, "messages_seen": 0, "messages_upserted": 0},
            error_text=f"list_spaces failed: {error}",
        )
        ctx.log("google_chat_sync_list_spaces_failed", error=error)
        record_run("failed")
        set_last_failure_time(dt.datetime.now(dt.timezone.utc).timestamp())
        observe_run_duration("failed", time.monotonic() - started_at)
        return {"status": "failed", "run_id": run_id, "error": error}

    if not explicit_space_ids:
        record_api_outcome("list_spaces", "success")

    dm_subjects = _selected_dm_subjects(inp.dm_subjects)
    enumeration_failures: list[dict[str, str]] = []
    for subject in dm_subjects:
        dm_client = _delegated_client(ctx, subject)
        page_token = None
        try:
            while True:
                page = await _call_client(
                    dm_client.list_spaces,
                    page_size=DEFAULT_PAGE_SIZE, page_token=page_token
                )
                for space in page.get("spaces", []):
                    if not isinstance(space, dict):
                        continue
                    space_type = _space_type(space)
                    if space_type == "DIRECT_MESSAGE" and _resource_id(
                        str(space.get("name") or "")
                    ):
                        work.append((dm_client, space, subject))
                page_token = page.get("nextPageToken")
                if not page_token:
                    break
            record_api_outcome("list_dm_spaces", "success")
        except Exception as exc:
            error = _safe_error(exc)
            record_api_outcome("list_dm_spaces", _api_outcome(exc))
            record_space_failure(_error_kind(exc))
            set_last_failure_time(dt.datetime.now(dt.timezone.utc).timestamp())
            enumeration_failures.append(_scope_ref("direct_messages", error))
            ctx.log("google_chat_sync_dm_subject_failed", owner_email=subject, error=error)

    counts = {
        "spaces_seen": len(work),
        "spaces_synced": 0,
        "messages_seen": 0,
        "messages_upserted": 0,
        "files_processed": 0,
        "reactions_processed": 0,
        "threads_projected": 0,
    }
    synced: list[dict[str, str]] = []
    failed: list[dict[str, str]] = enumeration_failures

    for space_client, space, owner_email in work:
        space_id = _resource_id(str(space.get("name") or ""))
        before = dict(counts)
        try:
            watermark = await _sync_space(
                ctx._pool,
                client=space_client,
                space=space,
                run_id=run_id,
                page_size=page_size,
                overlap_seconds=overlap_seconds,
                max_pages=max_pages,
                explicit_since=explicit_since,
                counts=counts,
                log=ctx.log,
                owner_email=owner_email,
            )
            counts["spaces_synced"] += 1
            synced.append(_scope_ref(space_id))
            ctx.log(
                "google_chat_sync_space_completed",
                space_id=space_id,
                messages_seen=counts["messages_seen"] - before["messages_seen"],
                messages_upserted=counts["messages_upserted"] - before["messages_upserted"],
                watermark=_rfc3339(watermark) if watermark else "",
            )
        except Exception as exc:
            error = _safe_error(exc)
            failed.append(_scope_ref(space_id, error))
            record_space_failure(_error_kind(exc))
            set_last_failure_time(dt.datetime.now(dt.timezone.utc).timestamp())
            await _update_checkpoint_failure(
                ctx._pool,
                space_id=space_id,
                owner_email=owner_email,
                run_id=run_id,
                error=error,
            )
            ctx.log("google_chat_sync_space_failed", space_id=space_id, error=error)

    if work:
        await _report_checkpoint_gauges(ctx._pool, run_id)

    status = "completed"
    error_text = ""
    if failed and synced:
        status = "partial_failed"
        error_text = f"{len(failed)} Chat space(s) failed"
    elif failed:
        status = "failed"
        error_text = f"{len(failed)} Chat space(s) failed"

    await _record_run_finish(
        ctx._pool,
        run_id=run_id,
        status=status,
        scopes_synced=synced,
        scopes_failed=failed,
        counts=counts,
        error_text=error_text,
    )
    record_run(status)
    set_failed_spaces(len(failed))
    if not failed:
        set_last_failure_time(0)
    observe_run_duration(status, time.monotonic() - started_at)

    return {
        "status": status,
        "run_id": run_id,
        "spaces_synced": len(synced),
        "spaces_failed": len(failed),
        **counts,
    }
