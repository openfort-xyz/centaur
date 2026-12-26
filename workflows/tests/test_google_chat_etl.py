from __future__ import annotations

import asyncio
import contextlib
import datetime as dt
import importlib
import json
import os
import sys
import time
import types
from pathlib import Path
from unittest import SkipTest


def _install_api_stubs() -> None:
    runtime_control = types.ModuleType("api.runtime_control")
    runtime_control.canonical_json = lambda value: json.dumps(value, sort_keys=True)

    metrics = types.ModuleType("api.metrics")
    metrics.increment_metric = lambda *_args, **_kwargs: None
    metrics.set_gauge = lambda *_args, **_kwargs: None
    metrics.observe_histogram = lambda *_args, **_kwargs: None

    workflow_engine = types.ModuleType("api.workflow_engine")
    workflow_engine.WorkflowContext = object

    sys.modules["api.runtime_control"] = runtime_control
    sys.modules["api.metrics"] = metrics
    sys.modules["api.workflow_engine"] = workflow_engine


_install_api_stubs()
chat_sync = importlib.import_module("workflows.google_chat.sync")
chat_metrics = importlib.import_module("workflows.google_chat.metrics")
chat_retention = importlib.import_module("workflows.google_chat.retention")
chat_client = importlib.import_module("workflows.google_chat.client")


# --------------------------------------------------------------------------- #
# Company-context documents: rendering and readers
# --------------------------------------------------------------------------- #
def _msg_row(sender_id, sender_name, text, created, attachments="", reactions=""):
    return {
        "space_display_name": "Engineering",
        "space_type": "SPACE",
        "sender_id": sender_id,
        "sender_name": sender_name,
        "text_content": text,
        "source_create_time": created,
        "attachments": attachments,
        "reactions": reactions,
    }


def test_thread_document_renders_thread():
    started = dt.datetime(2026, 6, 1, 9, 0, tzinfo=dt.UTC)
    messages = [
        _msg_row("users/1", "Alice", "Should we ship the paymaster change?", started),
        _msg_row(
            "users/2",
            "Bob",
            "Yes, after the canary passes.",
            dt.datetime(2026, 6, 1, 9, 2, tzinfo=dt.UTC),
            attachments="runbook.txt",
            reactions="✅",
        ),
    ]

    document = chat_sync._thread_document("S1", "T1", messages)

    assert document["title"] == "Should we ship the paymaster change?"
    assert document["occurred_at"] == started
    assert document["metadata"] == {
        "space_id": "S1",
        "space_name": "Engineering",
        "space_type": "SPACE",
        "thread_id": "T1",
        "message_count": 2,
        "participants": ["Alice", "Bob"],
    }
    assert "- Space: Engineering" in document["body"]
    assert "Yes, after the canary passes." in document["body"]
    assert "Attachments: runbook.txt" in document["body"]
    assert "Reactions: ✅" in document["body"]


def test_thread_document_falls_back_to_sender_id_and_space_title():
    created = dt.datetime(2026, 6, 2, 8, 0, tzinfo=dt.UTC)
    document = chat_sync._thread_document("S1", "T9", [_msg_row("users/9", "", "", created)])

    assert document["title"] == "Chat thread in Engineering"
    assert "### users/9 - 2026-06-02 08:00:00 UTC" in document["body"]


def test_thread_document_body_fits_the_custom_documents_limit():
    created = dt.datetime(2026, 6, 2, 8, 0, tzinfo=dt.UTC)
    huge = "é" * chat_sync.MAX_DOCUMENT_BODY_BYTES
    document = chat_sync._thread_document("S1", "T1", [_msg_row("users/1", "A", huge, created)])
    assert len(document["body"].encode()) <= chat_sync.MAX_DOCUMENT_BODY_BYTES


def test_space_reader_matches_iron_control_principal_slug():
    # Expected values follow crates/centaur-iron-control/src/util.rs slugify.
    assert chat_sync._space_reader("AAAAb3_x-Y") == "principal:gchat-space-aaaab3-x-y"
    assert chat_sync._space_reader("--Edge  Proxy--") == "principal:gchat-space-edge-proxy"
    assert chat_sync._space_reader("__") == "principal:gchat-space-x"


def test_thread_external_ids_are_scoped_by_dm_owner():
    assert chat_sync._thread_external_id("", "S1", "T1") == "spaces/S1/threads/T1"
    assert (
        chat_sync._thread_external_id("alice@example.com", "DM1", "T1")
        == "alice@example.com/spaces/DM1/threads/T1"
    )


def test_thread_external_ids_parse_back():
    for owner in ("", "alice@example.com"):
        external_id = chat_sync._thread_external_id(owner, "S1", "T1")
        assert chat_sync._parse_thread_external_id(external_id) == (owner, "S1", "T1")


def test_schedules_do_not_depend_on_deployment_env():
    assert chat_sync.SCHEDULE["enabled"] is True
    assert chat_retention.SCHEDULE["enabled"] is True


# --------------------------------------------------------------------------- #
# Sync: message extraction + per-space paging/watermark
# --------------------------------------------------------------------------- #
def test_message_text_prefers_text_then_formatted():
    assert chat_sync._message_text({"text": " hi "}) == "hi"
    assert chat_sync._message_text({"formattedText": "*bold*"}) == "*bold*"
    assert chat_sync._message_text({}) == ""


def test_message_text_falls_back_to_card_content_for_app_messages():
    message = {"text": "", "cardsV2": [{"card": {"header": {"title": "Deploy failed"}}}]}
    assert chat_sync._message_text(message) == "Deploy failed"
    # Real text still wins over card content.
    assert chat_sync._message_text({**message, "text": "plain"}) == "plain"


def test_python_card_text_matches_shared_fixture():
    fixture = Path(__file__).resolve().parents[2] / "fixtures/google_chat_card_text.json"
    for case in json.loads(fixture.read_text()):
        assert chat_sync._message_text(case["message"]) == case["text"], case["name"]


def test_message_text_uses_official_fallback_and_gif_fields():
    assert chat_sync._message_text({"fallbackText": "Card summary"}) == "Card summary"
    assert chat_sync._message_text({"attachedGifs": [{"uri": "https://example.test/a.gif"}]}) == (
        "https://example.test/a.gif"
    )


def test_resource_id_strips_prefix():
    assert chat_sync._resource_id("spaces/S1/messages/m1") == "m1"
    assert chat_sync._resource_id("") == ""


def test_space_type_prefers_current_schema_and_maps_deprecated_values():
    assert chat_sync._space_type({"spaceType": "SPACE", "type": "DM"}) == "SPACE"
    assert chat_sync._space_type({"type": "ROOM"}) == "SPACE"
    assert chat_sync._space_type({"type": "DM"}) == "DIRECT_MESSAGE"


class _FakeTransport:
    """Stands in for the httplib2 transport so no network/credentials are needed."""

    def __init__(self):
        self.urls = []

    def request(self, url, method="GET"):
        self.urls.append(url)
        return types.SimpleNamespace(status=200), b"{}"


def test_client_transport_uses_shared_helper_with_bounded_timeout(monkeypatch):
    """The real transport must build: a helper signature drift raised TypeError
    for every app-auth Chat request (2026-10-06) while stubbed tests passed."""
    import httplib2

    monkeypatch.setenv("HTTPS_PROXY", "http://proxy.invalid:8080")
    transport = chat_client.GoogleChatReadonlyClient(None)._transport()

    assert isinstance(transport, httplib2.Http)
    assert transport.timeout == chat_client.CHAT_HTTP_TIMEOUT_SECONDS
    assert transport.proxy_info.proxy_host == "proxy.invalid"


def test_client_builds_space_scoped_urls():
    client = chat_client.GoogleChatReadonlyClient(None)
    client._http = transport = _FakeTransport()

    client.list_messages("spaces/S1", page_size=2, filter='createTime > "t"')
    client.list_members("spaces/S1", page_size=2)

    messages_url, members_url = transport.urls
    assert messages_url.startswith("https://chat.googleapis.com/v1/spaces/S1/messages?")
    assert members_url.startswith("https://chat.googleapis.com/v1/spaces/S1/members?")
    assert "orderBy=createTime+ASC" in messages_url


def test_client_requests_deleted_messages_when_enabled():
    client = chat_client.GoogleChatReadonlyClient(None)
    client._http = transport = _FakeTransport()
    client.list_messages("spaces/DM1", show_deleted=True)
    assert "showDeleted=true" in transport.urls[0]


def test_client_retries_transient_reads_and_honors_retry_after(monkeypatch):
    class Response(dict):
        def __init__(self, status, **headers):
            super().__init__(headers)
            self.status = status

    class Transport:
        def __init__(self):
            self.responses = [
                (Response(429, **{"retry-after": "0"}), b"rate limited"),
                (Response(503), b"unavailable"),
                (Response(200), b'{"spaces":[]}'),
            ]

        def request(self, _url, method="GET"):
            assert method == "GET"
            return self.responses.pop(0)

    sleeps = []
    monkeypatch.setattr(chat_client.time, "sleep", sleeps.append)
    monkeypatch.setattr(chat_client.random, "random", lambda: 0)
    client = chat_client.GoogleChatReadonlyClient(None)
    client._http = Transport()
    assert client.list_spaces() == {"spaces": []}
    assert sleeps == [0.0, 0.0]


def test_client_429_backoff_starts_after_a_full_quota_window(monkeypatch):
    class Response(dict):
        status = 429

    monkeypatch.setattr(chat_client.random, "random", lambda: 0.0)
    assert chat_client._retry_delay_seconds(Response(), 0) == 1.0
    assert chat_client._retry_delay_seconds(Response(), 1) == 2.0


def test_delegated_client_uses_context_broker_without_google_credentials():
    class Ctx:
        def __init__(self):
            self.requests = []

        async def google_chat_dwd_read(self, subject, operation, **kwargs):
            self.requests.append((subject, operation, kwargs))
            return {"messages": []}

    ctx = Ctx()
    client = chat_client.GoogleChatDelegatedClient(ctx, "alice@example.com")
    result = asyncio.run(
        client.list_messages(
            "spaces/S1",
            page_size=50,
            page_token="next",
            filter='createTime > "2026-08-01T00:00:00Z"',
            show_deleted=True,
        )
    )
    reaction_result = asyncio.run(
        client.list_reactions("spaces/S1/messages/M1", page_size=100)
    )
    assert result == {"messages": []}
    assert reaction_result == {"messages": []}
    assert ctx.requests == [
        (
            "alice@example.com",
            "list_messages",
            {
                "resource_name": "spaces/S1",
                "page_size": 50,
                "page_token": "next",
                "filter": 'createTime > "2026-08-01T00:00:00Z"',
                "show_deleted": True,
            },
        ),
        (
            "alice@example.com",
            "list_reactions",
            {
                "resource_name": "spaces/S1/messages/M1",
                "page_size": 100,
                "page_token": None,
                "filter": None,
                "show_deleted": False,
            },
        ),
    ]


def test_readonly_reactions_use_fixed_broker_identity():
    class Ctx:
        def __init__(self):
            self.requests = []

        async def google_chat_dwd_read(self, subject, operation, **kwargs):
            self.requests.append((subject, operation, kwargs))
            return {"reactions": []}

    ctx = Ctx()
    result = asyncio.run(
        chat_client.GoogleChatReadonlyClient(ctx).list_reactions(
            "spaces/S1/messages/M1", page_size=100, page_token="next"
        )
    )

    assert result == {"reactions": []}
    assert ctx.requests == [
        (
            "",
            "list_reactions",
            {
                "resource_name": "spaces/S1/messages/M1",
                "page_size": 100,
                "page_token": "next",
            },
        )
    ]


class FlakyBroker:
    def __init__(self, *errors):
        self.errors = list(errors)
        self.calls = 0

    async def google_chat_dwd_read(self, subject, operation, **kwargs):
        self.calls += 1
        if self.errors:
            raise RuntimeError(self.errors.pop(0))
        return {"reactions": []}


def _record_sleeps(monkeypatch):
    sleeps = []

    async def sleep(delay):
        sleeps.append(delay)

    monkeypatch.setattr(asyncio, "sleep", sleep)
    return sleeps


def test_broker_reads_retry_transient_failures(monkeypatch):
    sleeps = _record_sleeps(monkeypatch)
    ctx = FlakyBroker(
        "Google Chat DWD broker request failed",
        "Google Chat DWD broker request failed with status 502 Bad Gateway",
    )

    result = asyncio.run(
        chat_client.GoogleChatReadonlyClient(ctx).list_reactions("spaces/S1/messages/M1")
    )

    assert result == {"reactions": []}
    assert ctx.calls == 3
    assert len(sleeps) == 2


def test_broker_rejections_are_not_retried(monkeypatch):
    _record_sleeps(monkeypatch)
    ctx = FlakyBroker("Google Chat DWD broker request failed with status 403 Forbidden")
    client = chat_client.GoogleChatReadonlyClient(ctx)

    try:
        asyncio.run(client.list_reactions("spaces/S1/messages/M1"))
    except RuntimeError:
        pass
    else:
        raise AssertionError("a 403 from the broker must fail the read")
    assert ctx.calls == 1


def test_exhausted_broker_retries_report_the_broker_reason(monkeypatch):
    _record_sleeps(monkeypatch)
    ctx = FlakyBroker(*["Google Chat DWD broker request failed"] * 3)
    client = chat_client.GoogleChatDelegatedClient(ctx, "alice@example.com")

    try:
        asyncio.run(client.list_messages("spaces/S1"))
    except RuntimeError as error:
        failure = error
    else:
        raise AssertionError("the read must fail once retries run out")

    assert ctx.calls == 3
    assert chat_sync._safe_error(failure) == (
        "Google Chat API request failed (Google Chat DWD broker request failed)"
    )


def test_incremental_filter_matches_the_broker_contract():
    timestamp = dt.datetime(2026, 8, 1, 0, 0, 0, 123456, tzinfo=dt.UTC)
    assert f'createTime > "{chat_sync._rfc3339(timestamp)}"' == (
        'createTime > "2026-08-01T00:00:00.123456Z"'
    )


class FakeChatClient:
    def __init__(self, pages):
        self._pages = pages
        self.calls = []

    def list_members(self, space_name, *, page_size, page_token=None):
        return {"memberships": []}

    def list_reactions(self, message_name, *, page_size, page_token=None):
        return {"reactions": []}

    def list_messages(
        self,
        space_name,
        *,
        page_size,
        page_token=None,
        filter=None,
        show_deleted=False,
    ):
        self.calls.append(
            {
                "page_token": page_token,
                "filter": filter,
                "show_deleted": show_deleted,
            }
        )
        index = 0 if page_token is None else int(page_token)
        return self._pages[index]


class FakeSyncPool:
    def __init__(self):
        self.executed = []
        self.checkpoint_watermark = None
        self.continuation_token = None

    async def fetchrow(self, query, *args):
        # _load_checkpoint -> no existing checkpoint (cold start)
        return None

    async def fetch(self, query, *args):
        return []

    async def fetchval(self, query, *args):
        self.executed.append((query, args))
        return None

    async def execute(self, query, *args):
        self.executed.append((query, args))
        if "google_chat_sync_checkpoints" in query and "watermark_time" in query:
            self.checkpoint_watermark = args[2]
            self.continuation_token = args[4]
        return "INSERT 0 1"


def _chat_message(message_id, **fields):
    return {
        "name": f"spaces/S1/messages/{message_id}",
        "text": f"message {message_id}",
        "sender": {"name": "users/1", "type": "HUMAN"},
        "createTime": "2026-06-01T10:00:00Z",
        **fields,
    }


def _run_sync(pool, client, counts, max_pages=0, explicit_since=None):
    return asyncio.run(
        chat_sync._sync_space(
            pool,
            client=client,
            space={"name": "spaces/S1", "displayName": "Eng", "type": "SPACE"},
            run_id="run_1",
            page_size=100,
            overlap_seconds=60,
            max_pages=max_pages,
            explicit_since=explicit_since,
            counts=counts,
            log=lambda *_args, **_fields: None,
        )
    )


def test_sync_space_pages_skips_empty_and_advances_watermark():
    t0 = dt.datetime(2026, 6, 1, 10, 0, tzinfo=dt.UTC)
    t1 = dt.datetime(2026, 6, 1, 10, 1, tzinfo=dt.UTC)
    t2 = dt.datetime(2026, 6, 1, 10, 2, tzinfo=dt.UTC)

    pages = [
        {
            "messages": [
                _chat_message("m1", createTime=t0.isoformat()),
                _chat_message("m2", text="   ", createTime=t1.isoformat()),
            ],
            "nextPageToken": "1",
        },
        {"messages": [_chat_message("m3", createTime=t2.isoformat())]},
    ]
    client = FakeChatClient(pages)
    pool = FakeSyncPool()
    counts = {"messages_seen": 0, "messages_upserted": 0}

    watermark = _run_sync(pool, client, counts)

    assert counts["messages_seen"] == 3
    assert counts["messages_upserted"] == 2  # empty m2 skipped
    assert watermark == t2  # newest createTime processed
    assert pool.checkpoint_watermark == t2
    assert len(client.calls) == 2
    assert client.calls[0]["filter"] is None


def test_sync_space_emits_only_positive_counter_increments(monkeypatch):
    increments = []

    def record(name, count, **_labels):
        increments.append((name, count))

    monkeypatch.setattr(chat_metrics, "increment_metric", record)
    client = FakeChatClient(
        [{"messages": [], "nextPageToken": "1"}, {"messages": [_chat_message("m1")]}]
    )
    counts = {"messages_seen": 0, "messages_upserted": 0}

    _run_sync(FakeSyncPool(), client, counts)

    assert counts["messages_upserted"] == 1
    assert ("google_chat_etl_items_processed_total", 1) in increments
    assert [entry for entry in increments if entry[1] <= 0] == []


def test_scheduled_sync_rescans_old_messages_so_edits_converge():
    class CheckpointPool(FakeSyncPool):
        async def fetchrow(self, query, *args):
            return {"watermark_time": dt.datetime(2026, 6, 1, 12, 0, tzinfo=dt.UTC)}

    client = FakeChatClient([{"messages": []}])
    pool = CheckpointPool()
    counts = {"messages_seen": 0, "messages_upserted": 0}

    _run_sync(pool, client, counts)

    assert client.calls[0]["filter"] is None


def test_shared_space_tombstone_removes_retained_content_during_sync():
    client = FakeChatClient(
        [
            {
                "messages": [
                    {
                        "name": "spaces/S1/messages/M1",
                        "deleteTime": "2026-08-14T10:00:00Z",
                    }
                ]
            }
        ]
    )
    pool = FakeSyncPool()
    counts = {"messages_seen": 0, "messages_upserted": 0}

    _run_sync(pool, client, counts)

    deletes = [(query, args) for query, args in pool.executed if "DELETE FROM" in query]
    assert client.calls[0]["show_deleted"] is True
    assert counts["messages_seen"] == 1
    assert counts["messages_upserted"] == 0
    assert len(deletes) == 3
    assert all(args[:3] == ("", "S1", "M1") for _, args in deletes)


def test_sync_never_reads_messages_past_the_retention_cutoff(monkeypatch):
    monkeypatch.setenv("GOOGLE_CHAT_RETENTION_DAYS", "30")
    now = dt.datetime.now(dt.UTC)
    recent = now - dt.timedelta(days=2)

    def first_filter(explicit_since=None):
        client = FakeChatClient([{"messages": []}])
        counts = {"messages_seen": 0, "messages_upserted": 0}
        _run_sync(FakeSyncPool(), client, counts, explicit_since=explicit_since)
        text = client.calls[0]["filter"]
        return text and dt.datetime.fromisoformat(text.split('"')[1].replace("Z", "+00:00"))

    cutoff = now - dt.timedelta(days=30)
    assert abs(first_filter() - cutoff) < dt.timedelta(minutes=1)
    assert abs(first_filter(now - dt.timedelta(days=90)) - cutoff) < dt.timedelta(minutes=1)
    assert first_filter(recent) == recent - dt.timedelta(seconds=60)

    monkeypatch.setenv("GOOGLE_CHAT_RETENTION_ENABLED", "false")
    assert first_filter() is None


def test_sync_space_never_regresses_watermark_below_checkpoint():
    # An explicit `since` re-backfill truncated by max_pages must not pull the
    # checkpoint back into already-synced history.
    checkpoint_time = dt.datetime(2026, 6, 10, 12, 0, tzinfo=dt.UTC)
    old_created = dt.datetime(2026, 6, 1, 10, 0, tzinfo=dt.UTC)

    class CheckpointPool(FakeSyncPool):
        async def fetchrow(self, query, *args):
            return {"watermark_time": checkpoint_time}

    client = FakeChatClient(
        [
            {
                "messages": [_chat_message("m1", createTime=old_created.isoformat())],
                "nextPageToken": "1",
            }
        ]
    )
    pool = CheckpointPool()
    counts = {"messages_seen": 0, "messages_upserted": 0}

    watermark = _run_sync(pool, client, counts, max_pages=1, explicit_since=dt.datetime(2026, 5, 1, tzinfo=dt.UTC))

    assert counts["messages_upserted"] == 1
    assert watermark == checkpoint_time
    assert pool.checkpoint_watermark == checkpoint_time


def test_bounded_sync_persists_and_resumes_page_continuation():
    created = dt.datetime(2026, 6, 1, 10, 0, tzinfo=dt.UTC)

    pages = [
        {"messages": [_chat_message("m1")], "nextPageToken": "1"},
        {"messages": [_chat_message("m2")]},
    ]
    first_client = FakeChatClient(pages)
    first_pool = FakeSyncPool()
    counts = {"messages_seen": 0, "messages_upserted": 0}
    _run_sync(first_pool, first_client, counts, max_pages=1)
    assert first_pool.continuation_token == "1"

    class ResumePool(FakeSyncPool):
        async def fetchrow(self, query, *args):
            return {
                "watermark_time": created,
                "continuation_token": "1",
                "continuation_filter": "",
                "continuation_started_at": created,
            }

    second_client = FakeChatClient(pages)
    second_pool = ResumePool()
    _run_sync(second_pool, second_client, {"messages_seen": 0, "messages_upserted": 0}, max_pages=1)
    assert second_client.calls[0]["page_token"] == "1"
    assert second_client.calls[0]["filter"] is None
    assert second_pool.continuation_token == ""

    since_client = FakeChatClient(pages)
    _run_sync(
        ResumePool(),
        since_client,
        {"messages_seen": 0, "messages_upserted": 0},
        max_pages=1,
        explicit_since=created,
    )
    assert since_client.calls[0]["page_token"] is None
    assert since_client.calls[0]["filter"] == 'createTime > "2026-06-01T09:59:00Z"'


def test_rejected_continuation_token_is_dropped_so_the_next_run_starts_over(monkeypatch):
    class StalePool(FakeSyncPool):
        async def fetchrow(self, query, *args):
            return {
                "watermark_time": None,
                "continuation_token": "stale",
                "continuation_filter": "",
                "continuation_started_at": None,
            }

    class RejectingClient(FakeChatClient):
        def __init__(self, status):
            super().__init__([])
            self.status = status

        def list_messages(self, space_name, **kwargs):
            # The space id holds "429", which must not read as a rate limit.
            raise chat_client.GoogleChatApiError("GET spaces/x429 failed", self.status)

    outcomes = []
    monkeypatch.setattr(
        chat_sync, "record_api_outcome", lambda operation, outcome: outcomes.append(outcome)
    )
    for status, cleared in ((400, True), (503, False)):
        pool = StalePool()
        try:
            _run_sync(pool, RejectingClient(status), {"messages_seen": 0, "messages_upserted": 0})
        except chat_client.GoogleChatApiError:
            pass
        else:
            raise AssertionError("the failed read must fail the space")
        assert any("SET continuation_token = ''" in query for query, _ in pool.executed) is cleared
    assert outcomes == ["error", "error"]


def test_dm_membership_failure_does_not_block_owner_scoped_sync():
    class BrokenMembers(FakeChatClient):
        def list_members(self, space_name, *, page_size, page_token=None):
            raise RuntimeError("membership denied")

    logs = []
    names = asyncio.run(
        chat_sync._member_directory(
            BrokenMembers([]), "spaces/DM", lambda event, **fields: logs.append((event, fields))
        )
    )

    assert names == {}
    assert logs == [
        (
            "google_chat_sync_members_failed",
            {"space_id": "DM", "error": "Google Chat API request failed (RuntimeError)"},
        )
    ]


REACTION_SUMMARY = [{"emoji": {"unicode": "✅"}, "reactionCount": 1}]


def test_malformed_reactions_are_skipped_without_page_index_ids():
    class Reactions(FakeChatClient):
        def list_reactions(self, message_name, *, page_size, page_token=None):
            return {
                "reactions": [
                    {"user": {"name": "users/1"}, "emoji": {"unicode": "👍"}},
                    {
                        "name": "spaces/S1/messages/M1/reactions/R1",
                        "user": {"name": "users/2"},
                        "emoji": {"unicode": "✅"},
                    },
                ]
            }

    pool = FakeSyncPool()
    count = asyncio.run(
        chat_sync._replace_reactions(
            pool,
            client=Reactions([]),
            owner_email="",
            space_id="S1",
            message_id="M1",
            message={
                "name": "spaces/S1/messages/M1",
                "emojiReactionSummaries": REACTION_SUMMARY,
            },
            run_id="run_1",
        )
    )
    assert count == 1
    inserts = [args for sql, args in pool.executed if "INSERT INTO google_chat_sync_reactions" in sql]
    assert [args[3] for args in inserts] == ["R1"]


def _sync_one_page(client):
    pool = FakeSyncPool()
    counts = {"messages_seen": 0, "messages_upserted": 0}
    _run_sync(pool, client, counts)
    reaction_deletes = {
        args[2]: args[3]
        for sql, args in pool.executed
        if sql.startswith("DELETE FROM google_chat_sync_reactions")
    }
    return counts, reaction_deletes


def test_reactions_are_listed_only_for_messages_with_reaction_summaries():
    class RecordingReactions(FakeChatClient):
        def __init__(self, pages):
            super().__init__(pages)
            self.reaction_reads = []

        def list_reactions(self, message_name, *, page_size, page_token=None):
            self.reaction_reads.append(message_name)
            return {
                "reactions": [
                    {
                        "name": f"{message_name}/reactions/R1",
                        "user": {"name": "users/2"},
                        "emoji": {"unicode": "✅"},
                    }
                ]
            }

    client = RecordingReactions(
        [
            {
                "messages": [
                    _chat_message("plain"),
                    _chat_message("reacted", emojiReactionSummaries=REACTION_SUMMARY),
                ]
            }
        ]
    )
    counts, reaction_deletes = _sync_one_page(client)

    assert client.reaction_reads == ["spaces/S1/messages/reacted"]
    assert counts["reactions_processed"] == 1
    assert reaction_deletes == {"plain": [], "reacted": ["R1"]}


def test_dm_sync_allowlist_defaults_off_and_intersects_requested(monkeypatch):
    monkeypatch.delenv("GOOGLE_CHAT_DWD_DM_SYNC_ENABLED", raising=False)
    monkeypatch.setenv("GOOGLE_CHAT_DWD_DM_SUBJECTS", "alice@example.com")
    assert chat_sync._dm_subject_allowlist() == set()
    monkeypatch.setenv("GOOGLE_CHAT_DWD_DM_SYNC_ENABLED", "true")
    assert chat_sync._dm_subject_allowlist() == {"alice@example.com"}
    assert chat_sync._selected_dm_subjects(["alice@example.com", "mallory@example.com"]) == [
        "alice@example.com"
    ]
    monkeypatch.setenv("GOOGLE_CHAT_DWD_DM_SUBJECTS", "")
    assert chat_sync._selected_dm_subjects(["alice@example.com"]) == []


def test_failing_dwd_subject_redacts_token_from_logs_and_result(monkeypatch):
    sentinel = "Bearer sentinel-delegated-token"

    class AppClient:
        def list_spaces(self, *, page_size, page_token=None):
            return {"spaces": []}

    class DwdClient:
        def list_spaces(self, *, page_size, page_token=None):
            raise RuntimeError(f"upstream failed Authorization: {sentinel}")

    class Pool:
        async def execute(self, query, *args):
            return "UPDATE 1"

    class Ctx:
        run_id = "workflow-1"
        _pool = Pool()

        def __init__(self):
            self.logs = []

        def log(self, event, **fields):
            self.logs.append((event, fields))

    monkeypatch.setenv("GOOGLE_CHAT_ETL_ENABLED", "true")
    monkeypatch.setenv("GOOGLE_CHAT_DWD_DM_SYNC_ENABLED", "true")
    monkeypatch.setenv("GOOGLE_CHAT_DWD_DM_SUBJECTS", "alice@example.com")
    monkeypatch.setattr(chat_sync, "_client", lambda _ctx: AppClient())
    monkeypatch.setattr(chat_sync, "_delegated_client", lambda _ctx, _subject: DwdClient())
    ctx = Ctx()
    result = asyncio.run(chat_sync.handler(chat_sync.Input(), ctx))
    emitted = json.dumps({"result": result, "logs": ctx.logs})
    assert result["status"] == "failed"
    assert "sentinel-delegated-token" not in emitted
    assert "Google Chat API request failed" in emitted


def test_run_start_reaps_runs_abandoned_by_a_dead_host():
    class Pool:
        def __init__(self):
            self.queries = []

        async def execute(self, query, *args):
            self.queries.append(query)
            return "UPDATE 1"

    pool = Pool()
    asyncio.run(
        chat_sync._record_run_start(
            pool, run_id="r1", workflow_run_id="w1", metadata={}
        )
    )
    reap, insert = pool.queries
    assert reap.startswith("UPDATE google_chat_sync_runs SET status = 'failed'")
    assert "status = 'running'" in reap
    assert f"INTERVAL '{chat_sync.RUN_STALE_RUNNING_HOURS} hours'" in reap
    assert insert.startswith("INSERT INTO google_chat_sync_runs")
    # Reaping must not outlive a healthy run or it kills the run in flight.
    assert chat_sync.RUN_STALE_RUNNING_HOURS * 3600 < chat_sync.DEFAULT_SYNC_INTERVAL_SECONDS


def test_error_classification_uses_status_not_string_sniffing():
    api_error = chat_client.GoogleChatApiError

    # A space id that merely contains "403"/"429" must not be read as a status.
    misleading = api_error("Chat API GET .../spaces/x403y429 failed: 500 {}", 500)
    assert chat_sync._error_kind(misleading) == "api_error"
    assert chat_sync._safe_error(misleading) == "Google Chat API request failed (HTTP 500)"

    assert chat_sync._error_kind(api_error("boom", 429)) == "rate_limited"
    assert chat_sync._safe_error(api_error("boom", 429)) == "Google Chat API rate limited"
    assert chat_sync._error_kind(api_error("boom", 403)) == "permission_error"
    assert chat_sync._safe_error(api_error("boom", 403)) == "Google Chat API permission denied"

    # A broker failure reports Google's status in api-rs's fixed text.
    broker_error = chat_client.GoogleChatBrokerError
    denied = broker_error("Google Chat DWD broker request failed with status 403 Forbidden")
    assert chat_sync._error_kind(denied) == "permission_error"
    limited = broker_error("Google Chat DWD broker request failed with status 429 Too Many Requests")
    assert chat_sync._error_kind(limited) == "rate_limited"
    outage = broker_error("Google Chat DWD broker request failed with status 502 Bad Gateway")
    assert chat_sync._error_kind(outage) == "api_error"
    assert "502 Bad Gateway" in chat_sync._safe_error(outage)

    # Transport failures never carry a status; the type still names the cause.
    assert chat_sync._error_kind(TimeoutError("timed out")) == "api_error"
    assert chat_sync._safe_error(TimeoutError("timed out")) == (
        "Google Chat API request failed (TimeoutError)"
    )

    # Redaction still holds: no URL, status body or token reaches the message.
    leaky = api_error("Chat API GET https://chat/x?token=sentinel failed: 404 nope", 404)
    assert "sentinel" not in chat_sync._safe_error(leaky)
    assert "nope" not in chat_sync._safe_error(leaky)


# The custom documents table as crates/centaur-company-context migrations
# 0014-0018 leave it, minus the projection triggers. Those migrations need the
# vector extension, which the session test database does not have.
CUSTOM_DOCUMENTS_SQL = """
CREATE SCHEMA company_context_system;
CREATE TABLE company_context_system.custom_documents (
    source text NOT NULL,
    external_id text NOT NULL,
    title text NOT NULL DEFAULT '',
    body text NOT NULL,
    occurred_at timestamptz,
    readers text[] NOT NULL,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
    written_by text,
    PRIMARY KEY (source, external_id),
    CHECK (source ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
    CHECK (external_id <> '' AND octet_length(external_id) <= 512),
    CHECK (char_length(title) <= 1000),
    CHECK (btrim(body) <> '' AND octet_length(body) <= 1000000),
    CHECK (array_to_string(readers, ' ') ~ '^((public|(principal|role):[A-Za-z0-9._~-]+)( |$))*$')
);
"""


@contextlib.asynccontextmanager
async def _test_database(name):
    """A fresh database with the session migrations and custom documents table."""
    database_url = os.getenv("SESSION_SQLX_TEST_DATABASE_URL")
    if not database_url:
        raise SkipTest("SESSION_SQLX_TEST_DATABASE_URL is required for database coverage")
    import asyncpg

    admin = await asyncpg.connect(database_url)
    database = f"centaur_google_chat_{name}_{os.getpid()}_{time.time_ns()}"
    await admin.execute(f'CREATE DATABASE "{database}"')
    conn = None
    try:
        conn = await asyncpg.connect(database_url, database=database)
        migration_dir = Path(__file__).resolve().parents[2] / "crates/centaur-session-sqlx/migrations"
        for migration in sorted(migration_dir.glob("*.sql")):
            await conn.execute(migration.read_text())
        await conn.execute(CUSTOM_DOCUMENTS_SQL)
        yield conn
    finally:
        if conn is not None:
            await conn.close()
        await admin.execute(f'DROP DATABASE IF EXISTS "{database}" WITH (FORCE)')
        await admin.close()


class _Ctx:
    def __init__(self, run_id, pool):
        self.run_id = run_id
        self._pool = pool

        self.logs = []

    def log(self, event, **fields):
        self.logs.append((event, fields))


def _space_message(message_id, thread_id, text, **fields):
    return {
        "name": f"spaces/S1/messages/{message_id}",
        "text": text,
        "thread": {"name": f"spaces/S1/threads/{thread_id}"},
        "sender": {"name": "users/1", "displayName": "Alice", "type": "HUMAN"},
        "createTime": "2026-08-14T10:00:00Z",
        **fields,
    }


def test_space_threads_become_space_scoped_documents_and_tombstones_remove_them(
    monkeypatch,
):
    class AppClient:
        fails_on_next_page = False

        def __init__(self, messages):
            self.messages = messages
            self.space_error = None

        def get_space(self, space_name):
            if self.space_error:
                raise self.space_error
            return {"name": space_name, "displayName": "Engineering", "spaceType": "SPACE"}

        def list_members(self, space_name, *, page_size, page_token=None):
            return {"memberships": []}

        def list_messages(
            self, space_name, *, page_size, page_token=None, filter=None, show_deleted=False
        ):
            if page_token:
                raise RuntimeError("second page failed")
            if self.fails_on_next_page:
                return {"messages": self.messages, "nextPageToken": "2"}
            return {"messages": self.messages}

        def list_reactions(self, message_name, *, page_size, page_token=None):
            return {"reactions": []}

    async def run():
        async with _test_database("space") as conn:
            monkeypatch.setenv("GOOGLE_CHAT_ETL_ENABLED", "true")
            monkeypatch.delenv("GOOGLE_CHAT_DWD_DM_SYNC_ENABLED", raising=False)
            client = AppClient(
                [
                    _space_message("M1", "T1", "ship it?"),
                    _space_message("M2", "T1", "after canary"),
                    _space_message("M3", "T2", "unrelated"),
                ]
            )
            monkeypatch.setattr(chat_sync, "_client", lambda _ctx: client)
            for run_id in ("workflow-1", "workflow-2"):
                result = await chat_sync.handler(
                    chat_sync.Input(space_ids=["spaces/S1"]), _Ctx(run_id, conn)
                )
                # The second run cannot read the space; its stored name must stay.
                client.space_error = RuntimeError("space lookup failed")
                assert result["status"] == "completed"

            rows = await conn.fetch(
                "SELECT source, external_id, title, body, readers, metadata "
                "FROM company_context_system.custom_documents ORDER BY external_id"
            )
            assert [row["external_id"] for row in rows] == [
                "spaces/S1/threads/T1",
                "spaces/S1/threads/T2",
            ]
            thread = rows[0]
            assert thread["source"] == "google-chat"
            assert thread["readers"] == ["principal:gchat-space-s1"]
            assert thread["title"] == "ship it?"
            assert "after canary" in thread["body"]
            assert "- Space: Engineering" in thread["body"]
            assert json.loads(thread["metadata"])["message_count"] == 2

            client.messages = [
                _space_message("M1", "T1", "", deleteTime="2026-08-15T10:00:00Z"),
                _space_message("M2", "T1", "", deleteTime="2026-08-15T10:00:00Z"),
            ]
            # The deleted text must go even when the rest of the space fails to sync.
            client.fails_on_next_page = True
            result = await chat_sync.handler(
                chat_sync.Input(space_ids=["S1"]), _Ctx("workflow-3", conn)
            )
            assert result["status"] == "failed"
            assert await conn.fetchval(
                "SELECT array_agg(external_id) FROM company_context_system.custom_documents"
            ) == ["spaces/S1/threads/T2"]

    asyncio.run(run())


def test_run_reports_the_worst_space_and_logs_counts_per_space(monkeypatch):
    now = dt.datetime.now(dt.UTC)

    class AppClient(FakeChatClient):
        def get_space(self, space_name):
            return {"name": space_name}

        def list_messages(self, space_name, *, page_token=None, **_kwargs):
            # "A" is far behind and unfinished; "B", synced after it, is up to date.
            behind = space_name == "spaces/A"
            created = now - dt.timedelta(days=9 if behind else 0)
            message = {
                **_chat_message("M1", createTime=created.isoformat()),
                "name": f"{space_name}/messages/M1",
            }
            return {"messages": [message], **({"nextPageToken": "2"} if behind else {})}

    gauges = {}
    monkeypatch.setattr(chat_metrics, "set_gauge", gauges.__setitem__)
    monkeypatch.setattr(chat_sync, "_client", lambda _ctx: AppClient([]))
    monkeypatch.setenv("GOOGLE_CHAT_ETL_ENABLED", "true")
    monkeypatch.delenv("GOOGLE_CHAT_DWD_DM_SYNC_ENABLED", raising=False)

    async def run():
        async with _test_database("gauges") as conn:
            inp = chat_sync.Input(space_ids=["A", "B"], max_pages_per_run=1)
            await chat_sync.handler(inp, _Ctx("workflow-1", conn))
            await conn.execute(
                "UPDATE google_chat_sync_checkpoints "
                "SET continuation_started_at = NOW() - INTERVAL '5 days' WHERE space_id = 'A'"
            )
            ctx = _Ctx("workflow-2", conn)
            await chat_sync.handler(inp, ctx)
            return ctx.logs

    logs = asyncio.run(run())

    day = 24 * 60 * 60
    assert round(gauges["google_chat_etl_continuation_age_seconds"] / day) == 5
    assert round(gauges["google_chat_etl_watermark_lag_seconds"] / day) == 9
    seen = [
        fields["messages_seen"]
        for event, fields in logs
        if event == "google_chat_sync_space_completed"
    ]
    assert seen == [1, 1]


def test_dwd_dm_sync_persists_participants_attachments_reactions_idempotently(
    monkeypatch,
):

    class AppClient:
        def list_spaces(self, *, page_size, page_token=None):
            return {"spaces": []}

    class DwdClient:
        def list_spaces(self, *, page_size, page_token=None):
            return {
                "spaces": [
                    {
                        "name": "spaces/DM1",
                        "type": "DIRECT_MESSAGE",
                    }
                ]
            }

        def list_members(self, space_name, *, page_size, page_token=None):
            return {
                "memberships": [
                    {"member": {"name": "users/1", "displayName": "Alice"}},
                    {"member": {"name": "users/2", "displayName": "Bob"}},
                ]
            }

        def list_messages(
            self, space_name, *, page_size, page_token=None, filter=None, show_deleted=False
        ):
            assert show_deleted is True
            return {
                "messages": [
                    {
                        "name": "spaces/DM1/messages/M1",
                        "text": "see the runbook",
                        "sender": {"name": "users/1", "type": "HUMAN"},
                        "createTime": "2026-08-14T10:00:00Z",
                        "emojiReactionSummaries": REACTION_SUMMARY,
                        "attachment": [
                            {
                                "name": "spaces/DM1/messages/M1/attachments/A1",
                                "contentName": "runbook.txt",
                                "contentType": "text/plain",
                                "attachmentDataRef": {"resourceName": "attachments/A1"},
                            }
                        ],
                    }
                ]
            }

        def list_reactions(self, message_name, *, page_size, page_token=None):
            return {
                "reactions": [
                    {
                        "name": "spaces/DM1/messages/M1/reactions/R1",
                        "user": {"name": "users/2"},
                        "emoji": {"unicode": "✅"},
                    }
                ]
            }

    async def run():
        async with _test_database("dwd") as conn:
            # Alice's verified DM with the bot, and an unverified one that
            # api-rs would not label with her email.
            await conn.execute(
                "INSERT INTO sessions (thread_key, harness_type, status, metadata) VALUES "
                "('chat:spaces:BotDM_1:t1', 'codex', 'idle', "
                "'{\"googlechat_space_type\": \"DIRECT_MESSAGE\", "
                "\"googlechat_request_verified\": true, \"user_email\": \"Alice@Example.com\"}'), "
                "('chat:spaces:Spoof:t1', 'codex', 'idle', "
                "'{\"googlechat_space_type\": \"DIRECT_MESSAGE\", "
                "\"googlechat_request_verified\": false, \"user_email\": \"alice@example.com\"}')"
            )
            monkeypatch.setenv("GOOGLE_CHAT_ETL_ENABLED", "true")
            monkeypatch.setenv("GOOGLE_CHAT_DWD_DM_SYNC_ENABLED", "true")
            monkeypatch.setenv("GOOGLE_CHAT_DWD_DM_SUBJECTS", "alice@example.com")
            monkeypatch.setattr(chat_sync, "_client", lambda _ctx: AppClient())
            monkeypatch.setattr(
                chat_sync, "_delegated_client", lambda _ctx, _subject: DwdClient()
            )

            for run_id in ("workflow-1", "workflow-2"):
                result = await chat_sync.handler(
                    chat_sync.Input(dm_subjects=["alice@example.com"]),
                    _Ctx(run_id, conn),
                )
                assert result["status"] == "completed"
                assert result["files_processed"] == 1
                assert result["reactions_processed"] == 1

            space = await conn.fetchrow(
                "SELECT owner_email, participant_emails FROM google_chat_sync_spaces"
            )
            assert dict(space) == {
                "owner_email": "alice@example.com",
                "participant_emails": ["alice@example.com"],
            }
            assert await conn.fetchval("SELECT COUNT(*) FROM google_chat_sync_messages") == 1
            assert await conn.fetchval("SELECT COUNT(*) FROM google_chat_sync_attachments") == 1
            assert await conn.fetchval("SELECT COUNT(*) FROM google_chat_sync_reactions") == 1
            assert await conn.fetchval(
                "SELECT emoji_unicode FROM google_chat_sync_reactions"
            ) == "✅"
            document = await conn.fetchrow(
                "SELECT external_id, readers, body, metadata "
                "FROM company_context_system.custom_documents"
            )
            assert document["external_id"] == "alice@example.com/spaces/DM1/threads/M1"
            assert document["readers"] == ["principal:gchat-space-botdm-1"]
            assert "Attachments: runbook.txt" in document["body"]
            assert json.loads(document["metadata"])["owner_email"] == "alice@example.com"

    asyncio.run(run())


def test_retention_modes_cover_every_target_in_bounded_batches():
    class Pool:
        def __init__(self):
            self.queries = []

        async def fetchval(self, query, *args):
            self.queries.append(query)
            return 2

        async def fetch(self, query, *args):
            self.queries.append(query)
            return []

    for mode in ("count", "delete"):
        pool = Pool()
        counts = asyncio.run(
            chat_retention.prune_google_chat(
                pool, retention_days=30, mode=mode, batch_limit=10
            )
        )
        assert set(counts) == {
            "documents", "attachments", "reactions", "messages", "checkpoints", "spaces", "runs"
        }
        assert all("LIMIT $2" in query for query in pool.queries)


def test_retention_db_age_batch_cleanup_and_idempotency():
    async def run():
        async with _test_database("retention") as conn:
            await conn.execute(
                "INSERT INTO google_chat_sync_runs "
                "(run_id,status,started_at,finished_at) VALUES "
                "('old','completed',NOW()-INTERVAL '40 days',NOW()-INTERVAL '40 days'),"
                "('new','completed',NOW(),NOW())"
            )
            await conn.execute(
                "INSERT INTO google_chat_sync_spaces "
                "(owner_email,space_id,space_name,space_type,last_seen_at) VALUES "
                "('','OLD','spaces/OLD','SPACE',NOW()-INTERVAL '40 days'),"
                "('','NEW','spaces/NEW','SPACE',NOW())"
            )
            await conn.execute(
                "INSERT INTO google_chat_sync_messages "
                "(owner_email,space_id,message_id,message_name,text_content,source_create_time,updated_at) VALUES "
                "('','OLD','OLD','spaces/OLD/messages/OLD','old',NOW()-INTERVAL '40 days',NOW()-INTERVAL '40 days'),"
                "('','NEW','NEW','spaces/NEW/messages/NEW','new',NOW(),NOW())"
            )
            await conn.execute(
                "INSERT INTO google_chat_sync_attachments "
                "(owner_email,space_id,message_id,attachment_id,updated_at) VALUES "
                "('','OLD','OLD','OLD',NOW()-INTERVAL '40 days'),"
                "('','NEW','NEW','NEW',NOW())"
            )
            await conn.execute(
                "INSERT INTO google_chat_sync_reactions "
                "(owner_email,space_id,message_id,reaction_id,updated_at) VALUES "
                "('','OLD','OLD','OLD',NOW()-INTERVAL '40 days'),"
                "('','NEW','NEW','NEW',NOW())"
            )
            await conn.execute(
                "INSERT INTO google_chat_sync_checkpoints "
                "(owner_email,space_id,updated_at) VALUES "
                "('','OLD',NOW()-INTERVAL '40 days'),('','NEW',NOW())"
            )
            await conn.execute(
                "INSERT INTO company_context_system.custom_documents "
                "(source,external_id,body,occurred_at,readers) VALUES "
                "('google-chat','spaces/OLD/threads/OLD','old',NOW()-INTERVAL '40 days','{}'),"
                "('google-chat','spaces/NEW/threads/NEW','new',NOW(),'{}'),"
                "('memory','old','not chat',NOW()-INTERVAL '40 days','{}')"
            )
            counted = await chat_retention.prune_google_chat(
                conn, retention_days=30, mode="count", batch_limit=1
            )
            assert counted == {
                "documents": 1,
                "attachments": 1,
                "reactions": 1,
                "messages": 1,
                "checkpoints": 1,
                "spaces": 0,
                "runs": 1,
            }
            deleted = await chat_retention.prune_google_chat(
                conn, retention_days=30, mode="delete", batch_limit=1
            )
            assert all(value == 1 for value in deleted.values())
            repeated = await chat_retention.prune_google_chat(
                conn, retention_days=30, mode="delete", batch_limit=1
            )
            assert all(value == 0 for value in repeated.values())

            # An old thread with a recent reply keeps the reply, not the old text.
            await conn.execute(
                "INSERT INTO google_chat_sync_messages "
                "(owner_email,space_id,message_id,thread_id,text_content,source_create_time) VALUES "
                "('','NEW','ROOT','MIXED','expired question',NOW()-INTERVAL '40 days'),"
                "('','NEW','REPLY','MIXED','recent answer',NOW())"
            )
            await conn.execute(
                "INSERT INTO company_context_system.custom_documents "
                "(source,external_id,body,occurred_at,readers) VALUES "
                "('google-chat','spaces/NEW/threads/MIXED','expired question, recent answer',"
                "NOW()-INTERVAL '40 days','{}')"
            )
            await chat_retention.prune_google_chat(
                conn, retention_days=30, mode="delete", batch_limit=10
            )
            mixed = await conn.fetchrow(
                "DELETE FROM company_context_system.custom_documents "
                "WHERE external_id='spaces/NEW/threads/MIXED' RETURNING body, readers"
            )
            assert "recent answer" in mixed["body"]
            assert "expired question" not in mixed["body"]
            assert mixed["readers"] == ["principal:gchat-space-new"]
            await conn.execute("DELETE FROM google_chat_sync_messages WHERE thread_id='MIXED'")
            assert await conn.fetchval(
                "SELECT COUNT(*) FROM google_chat_sync_messages"
            ) == 1
            assert await conn.fetchval(
                "SELECT COUNT(*) FROM google_chat_sync_attachments"
            ) == 1
            assert await conn.fetchval(
                "SELECT COUNT(*) FROM google_chat_sync_reactions"
            ) == 1
            assert await conn.fetchval(
                "SELECT array_agg(source || ':' || external_id ORDER BY source) "
                "FROM company_context_system.custom_documents"
            ) == ["google-chat:spaces/NEW/threads/NEW", "memory:old"]

    asyncio.run(run())
