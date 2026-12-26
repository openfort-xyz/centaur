from __future__ import annotations

from api.metrics import increment_metric, observe_histogram, set_gauge

_DURATION_BUCKETS = [1, 5, 10, 30, 60, 120, 300, 600, 1_200]


def _increment(metric: str, count: int, **labels: str) -> None:
    # api-rs rejects counter increments <= 0 and logs a warning for each one.
    if count > 0:
        increment_metric(metric, count, **labels)


def record_run(status: str) -> None:
    _increment("google_chat_etl_runs_total", 1, status=status)


def observe_run_duration(status: str, duration_s: float) -> None:
    observe_histogram(
        "google_chat_etl_run_duration_seconds",
        duration_s,
        _DURATION_BUCKETS,
        status=status,
    )


def record_api_outcome(operation: str, outcome: str) -> None:
    _increment(
        "google_chat_etl_api_requests_total", 1, operation=operation, outcome=outcome
    )


def record_items(item_type: str, count: int) -> None:
    _increment("google_chat_etl_items_processed_total", count, item_type=item_type)


def record_space_failure(reason: str) -> None:
    _increment("google_chat_etl_space_failures_total", 1, reason=reason)


def set_continuation_age(age_s: float) -> None:
    set_gauge("google_chat_etl_continuation_age_seconds", max(float(age_s), 0.0))


def set_watermark_lag(lag_s: float) -> None:
    set_gauge("google_chat_etl_watermark_lag_seconds", max(float(lag_s), 0.0))


def set_failed_spaces(count: int) -> None:
    set_gauge("google_chat_etl_failed_spaces", count)


def set_last_failure_time(timestamp_s: float) -> None:
    set_gauge("google_chat_etl_last_failure_timestamp_seconds", timestamp_s)


def record_retention(mode: str, item_type: str, count: int) -> None:
    _increment(
        "google_chat_retention_items_total", count, mode=mode, item_type=item_type
    )
