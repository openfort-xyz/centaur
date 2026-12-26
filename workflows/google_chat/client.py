from __future__ import annotations

import asyncio
import json
import os
import random
import re
import time
from email.utils import parsedate_to_datetime
from typing import Any
from urllib.parse import urlencode, urlsplit

CHAT_API_BASE = "https://chat.googleapis.com/v1"
# Bound every Chat call so a blocked egress rule fails fast instead of hanging
# the workflow indefinitely (httplib2 has no default timeout).
CHAT_HTTP_TIMEOUT_SECONDS = 60.0
MAX_GET_ATTEMPTS = 3
MAX_RETRY_DELAY_SECONDS = 30.0
# api-rs reports a broker timeout, connection error or 429/5xx with these
# texts (crates/centaur-workflows google_chat_dwd_read_with_config).
_TRANSIENT_BROKER_ERROR = re.compile(
    r"Google Chat DWD broker (?:request failed(?: with status (?:429|5\d\d)\b.*)?"
    r"|response failed)"
)

# App-authentication is minted by iron-proxy's gcp_auth transform. Opt-in private-DM sync uses WorkflowContext's
# subject-bound api-rs broker; the service-account key stays in googlechatbot.
#
# The grant must request these scopes (configured on the proxy, not here):
#   https://www.googleapis.com/auth/chat.bot
#   https://www.googleapis.com/auth/chat.app.messages.readonly
# chat.app.messages.readonly is what permits history reads, and REQUIRES a
# one-time Workspace-admin install of the app's Marketplace listing — the
# self-granted chat.bot scope alone is rejected with 403 for history.


def build_http() -> Any:
    """Build an httplib2 transport routed through iron-proxy.

    httplib2 ignores HTTPS_PROXY, so the proxy and CA bundle are wired
    explicitly; PySocks must be installed for httplib2 to honor the proxy.
    """
    import httplib2
    import socks

    proxy_url = os.environ.get("HTTPS_PROXY") or os.environ.get("https_proxy")
    proxy_info = None
    if proxy_url:
        parts = urlsplit(proxy_url)
        proxy_info = httplib2.ProxyInfo(
            proxy_type=socks.PROXY_TYPE_HTTP,
            proxy_host=parts.hostname,
            proxy_port=parts.port or 8080,
        )
    ca_certs = os.environ.get("SSL_CERT_FILE") or os.environ.get("REQUESTS_CA_BUNDLE")
    return httplib2.Http(proxy_info=proxy_info, ca_certs=ca_certs)


class GoogleChatApiError(RuntimeError):
    """A Chat API response that carries its HTTP status.

    The status travels on the exception because the caller redacts the message
    before it reaches logs or the DB: sniffing "403" out of the redacted string
    is both unreliable (a space id can contain it) and useless once redacted.
    """

    def __init__(self, message: str, status: int) -> None:
        super().__init__(message)
        self.status = status


class GoogleChatBrokerError(RuntimeError):
    """A Chat read through the api-rs DWD broker that failed.

    The message is api-rs's fixed reason text (no subject, URL or token), so
    the caller may show it to operators. `status` is the HTTP status that text
    reports, or None when the broker gave no answer.
    """

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        match = re.search(r" with status (\d{3})\b", reason)
        self.status = int(match[1]) if match else None


async def _broker_read(ctx: Any, subject: str, operation: str, **kwargs: Any) -> dict[str, Any]:
    for attempt in range(MAX_GET_ATTEMPTS):
        try:
            result = await ctx.google_chat_dwd_read(subject, operation, **kwargs)
        except RuntimeError as error:
            reason = str(error)
            if not _TRANSIENT_BROKER_ERROR.fullmatch(reason) or attempt == MAX_GET_ATTEMPTS - 1:
                raise GoogleChatBrokerError(reason) from error
            await asyncio.sleep(_retry_delay_seconds(None, attempt))
            continue
        return result if isinstance(result, dict) else {}
    raise RuntimeError("unreachable")


class GoogleChatReadonlyClient:
    """Read-only Google Chat REST client used by the ETL workflow.

    Uses raw REST (not the discovery client) because the bundled
    google-api-python-client static discovery does not always include Chat v1.
    """

    def __init__(self, ctx: Any) -> None:
        self._ctx = ctx
        self._http: Any = None

    def _transport(self) -> Any:
        if self._http is None:
            http = build_http()
            http.timeout = CHAT_HTTP_TIMEOUT_SECONDS
            self._http = http
        return self._http

    def _get(self, url: str) -> dict[str, Any]:
        for attempt in range(MAX_GET_ATTEMPTS):
            response, content = self._transport().request(url, method="GET")
            if response.status < 400:
                return json.loads(content) if content else {}
            if response.status not in {429, 500, 502, 503, 504} or attempt == MAX_GET_ATTEMPTS - 1:
                body = content.decode("utf-8", "replace") if content else ""
                raise GoogleChatApiError(
                    f"Chat API GET {url} failed: {response.status} {body}", response.status
                )
            time.sleep(_retry_delay_seconds(response, attempt))
        raise RuntimeError("unreachable")

    def list_spaces(
        self,
        *,
        page_size: int = 100,
        page_token: str | None = None,
    ) -> dict[str, Any]:
        """List spaces the Chat app is a member of."""
        params: dict[str, Any] = {"pageSize": page_size}
        if page_token:
            params["pageToken"] = page_token
        return self._get(f"{CHAT_API_BASE}/spaces?{urlencode(params)}")

    def get_space(self, space_name: str) -> dict[str, Any]:
        return self._get(f"{CHAT_API_BASE}/{space_name}")

    def list_messages(
        self,
        space_name: str,
        *,
        page_size: int = 100,
        page_token: str | None = None,
        filter: str | None = None,
        show_deleted: bool = False,
    ) -> dict[str, Any]:
        """List messages in a space, oldest-first. Pass filter='createTime >
        "<rfc3339>"' for incremental sync."""
        params: dict[str, Any] = {"pageSize": page_size, "orderBy": "createTime ASC"}
        if page_token:
            params["pageToken"] = page_token
        if filter:
            params["filter"] = filter
        if show_deleted:
            params["showDeleted"] = "true"
        return self._get(f"{CHAT_API_BASE}/{space_name}/messages?{urlencode(params)}")

    def list_members(
        self,
        space_name: str,
        *,
        page_size: int = 100,
        page_token: str | None = None,
    ) -> dict[str, Any]:
        """List memberships in a space (used to resolve human sender names)."""
        params: dict[str, Any] = {"pageSize": page_size}
        if page_token:
            params["pageToken"] = page_token
        return self._get(f"{CHAT_API_BASE}/{space_name}/members?{urlencode(params)}")

    async def list_reactions(
        self,
        message_name: str,
        *,
        page_size: int = 100,
        page_token: str | None = None,
    ) -> dict[str, Any]:
        return await _broker_read(
            self._ctx,
            "",
            "list_reactions",
            resource_name=message_name,
            page_size=page_size,
            page_token=page_token,
        )


class GoogleChatDelegatedClient:
    """DWD reader whose only transport is the trusted WorkflowContext RPC."""

    def __init__(self, ctx: Any, subject: str) -> None:
        self._ctx = ctx
        self._subject = subject

    async def _read(
        self,
        operation: str,
        resource_name: str = "",
        *,
        page_size: int,
        page_token: str | None = None,
        filter: str | None = None,
        show_deleted: bool = False,
    ) -> dict[str, Any]:
        return await _broker_read(
            self._ctx,
            self._subject,
            operation,
            resource_name=resource_name,
            page_size=page_size,
            page_token=page_token,
            filter=filter,
            show_deleted=show_deleted,
        )

    async def list_spaces(
        self, *, page_size: int = 100, page_token: str | None = None
    ) -> dict[str, Any]:
        return await self._read(
            "list_spaces", page_size=page_size, page_token=page_token
        )

    async def list_messages(
        self,
        space_name: str,
        *,
        page_size: int = 100,
        page_token: str | None = None,
        filter: str | None = None,
        show_deleted: bool = False,
    ) -> dict[str, Any]:
        return await self._read(
            "list_messages",
            space_name,
            page_size=page_size,
            page_token=page_token,
            filter=filter,
            show_deleted=show_deleted,
        )

    async def list_members(
        self,
        space_name: str,
        *,
        page_size: int = 100,
        page_token: str | None = None,
    ) -> dict[str, Any]:
        return await self._read(
            "list_members", space_name, page_size=page_size, page_token=page_token
        )

    async def list_reactions(
        self,
        message_name: str,
        *,
        page_size: int = 100,
        page_token: str | None = None,
    ) -> dict[str, Any]:
        return await self._read(
            "list_reactions", message_name, page_size=page_size, page_token=page_token
        )


def _retry_delay_seconds(response: Any, attempt: int) -> float:
    raw = getattr(response, "get", lambda *_args: None)("retry-after")
    if raw:
        try:
            delay = float(raw)
        except (TypeError, ValueError):
            try:
                delay = parsedate_to_datetime(str(raw)).timestamp() - time.time()
            except (TypeError, ValueError, OverflowError):
                delay = -1
        if delay >= 0:
            return min(delay, MAX_RETRY_DELAY_SECONDS)
    if getattr(response, "status", None) == 429:
        return min(MAX_RETRY_DELAY_SECONDS, 2**attempt + random.random())
    return random.random() * min(MAX_RETRY_DELAY_SECONDS, 0.25 * 2**attempt)
