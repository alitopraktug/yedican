"""Read-only queries that return rows in the shapes of docs/API.md."""

import base64
import json
from datetime import datetime
from decimal import Decimal
from typing import Any
from uuid import UUID

RUN = ("id, name, status, created_at, started_at, finished_at, worker_id, attempt, cost_used, cost_limit, last_seq,"
       " error")
STEP = ("id, run_id, index, kind, name, status, attempt, worker_id, started_at, finished_at, input, output, error,"
        " cost, idempotency_key, approval")
EVENT = "seq, run_id, step_id, type, at, data"

Row = dict[str, Any]


def to_json(value: Any) -> str:
    return json.dumps(value, default=_plain, allow_nan=False)


def _plain(value: Any) -> Any:
    if isinstance(value, Decimal):
        return float(value)
    if isinstance(value, datetime):
        return value.isoformat()
    if isinstance(value, UUID):
        return str(value)
    raise TypeError(f"cannot turn {type(value).__name__} into JSON")


def run(conn, run_id) -> Row | None:
    return conn.execute(f"SELECT {RUN} FROM runs WHERE id = %s", (run_id,)).fetchone()


def runs(conn, limit: int, cursor: str | None = None) -> Row:
    """Newest first. The cursor names the last run of a page, so new runs do not shift the next page."""
    after = _read_cursor(cursor) if cursor else None
    where = "WHERE (created_at, id) < (%s, %s)" if after else ""
    found = conn.execute(f"SELECT {RUN} FROM runs {where} ORDER BY created_at DESC, id DESC LIMIT %s",
                         (*(after or ()), limit + 1)).fetchall()
    items = found[:limit]
    return {"items": items, "next_cursor": _cursor(items[-1]) if len(found) > limit else None}


def _cursor(row: Row) -> str:
    return base64.urlsafe_b64encode(f"{row['created_at'].isoformat()} {row['id']}".encode()).decode()


def _read_cursor(cursor: str) -> tuple[datetime, UUID]:
    """Raises ValueError for anything we did not write ourselves."""
    at, run_id = base64.urlsafe_b64decode(cursor.encode("ascii")).decode().split(" ")
    return datetime.fromisoformat(at), UUID(run_id)


def steps(conn, run_id, first_index: int = 0) -> list[Row]:
    return conn.execute(f"SELECT {STEP} FROM steps WHERE run_id = %s AND index >= %s ORDER BY index",
                        (run_id, first_index)).fetchall()


def step(conn, step_id) -> Row | None:
    return conn.execute(f"SELECT {STEP} FROM steps WHERE id = %s", (step_id,)).fetchone()


def events(conn, run_id, after: int, limit: int) -> Row | None:
    # last_seq is read first: an event written in between is then returned, never announced and missing.
    found = conn.execute("SELECT last_seq FROM runs WHERE id = %s", (run_id,)).fetchone()
    if found is None:
        return None
    items = conn.execute(f"SELECT {EVENT} FROM events WHERE run_id = %s AND seq > %s ORDER BY seq LIMIT %s",
                         (run_id, after, limit)).fetchall()
    return {"items": items, "last_seq": max(found["last_seq"], items[-1]["seq"] if items else 0)}
