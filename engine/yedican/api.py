"""The HTTP and WebSocket interface described in docs/API.md.

Run it with:  python -m yedican.api

There is no login. The server therefore listens on this computer only, and refuses requests that a foreign web page
makes through the browser of someone on this computer.
"""

import argparse
import asyncio
import contextlib
import logging
import os
import time
from collections.abc import Iterator
from typing import Annotated, Any, Literal
from uuid import UUID

import psycopg
import uvicorn
from fastapi import APIRouter, Depends, FastAPI, Query, Request, Response, WebSocket
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from psycopg_pool import ConnectionPool
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import metrics, store, views
from .live import Live

log = logging.getLogger("yedican.api")

ORIGINS = ("http://localhost:3000", "http://127.0.0.1:3000")  # where the panel runs
HOSTS = ("localhost", "127.0.0.1")
MAX_BODY = 1_000_000


# --- requests ---

class Body(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)  # a misspelt field is an error, not ignored


Text = Annotated[str, Field(min_length=1, max_length=200, pattern=r"\S")]
LongText = Annotated[str, Field(min_length=1, max_length=2000, pattern=r"\S")]
Amount = Annotated[float, Field(ge=0, le=store.MAX_AMOUNT)]


class NewApproval(Body):
    risk: Literal["low", "medium", "high"]
    summary: LongText
    timeout_s: Annotated[float, Field(gt=0, le=store.MAX_APPROVAL_S)]


class NewStep(Body):
    kind: Literal["llm", "tool", "code"]
    name: Text
    input: Any = None
    cost: Amount = 0
    approval: NewApproval | None = None


class NewRun(Body):
    name: Text
    cost_limit: Amount | None = None
    steps: Annotated[list[NewStep], Field(min_length=1, max_length=store.MAX_STEPS)]


class Decision(Body):
    decision: Literal["approve", "reject"]
    decided_by: Text
    reason: LongText | None = None


# --- answers ---

def reply(value: Any, status: int = 200) -> Response:
    return Response(views.to_json(value), status, media_type="application/json")


def problem(status: int, code: str, message: str) -> Response:
    return reply({"error": {"code": code, "message": message}}, status)


class Problem(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def not_found(what: str) -> Problem:
    return Problem(404, "not_found", f"there is no {what} with this id")


def as_id(text: str, what: str) -> UUID:
    try:
        return UUID(text)
    except ValueError:
        raise not_found(what) from None


# --- endpoints ---

router = APIRouter()


def connection(request: Request) -> Iterator[psycopg.Connection]:
    with request.app.state.pool.connection() as conn:
        yield conn


Conn = Annotated[psycopg.Connection, Depends(connection)]


@router.post("/runs", status_code=201)
def create_run(body: NewRun, conn: Conn) -> Response:
    run_id = store.create_run(conn, body.name, [s.model_dump() for s in body.steps], body.cost_limit)
    return reply(views.run(conn, run_id), 201)


@router.get("/runs")
def list_runs(conn: Conn, limit: Annotated[int, Query(ge=1, le=200)] = 50, cursor: str | None = None) -> Response:
    try:
        return reply(views.runs(conn, limit, cursor))
    except ValueError:
        raise Problem(400, "bad_cursor", "use next_cursor from the previous page as it is") from None


@router.get("/runs/{run_id}")
def get_run(run_id: str, conn: Conn) -> Response:
    run = views.run(conn, as_id(run_id, "run"))
    if run is None:
        raise not_found("run")
    return reply(run)


@router.get("/runs/{run_id}/steps")
def get_steps(run_id: str, conn: Conn) -> Response:
    steps = views.steps(conn, as_id(run_id, "run"))
    if not steps:  # every run has at least one step
        raise not_found("run")
    return reply(steps)


@router.get("/runs/{run_id}/events")
def get_events(run_id: str, conn: Conn, after: Annotated[int, Query(ge=0, le=2**31 - 1)] = 0,
               limit: Annotated[int, Query(ge=1, le=1000)] = 500) -> Response:
    page = views.events(conn, as_id(run_id, "run"), after, limit)
    if page is None:
        raise not_found("run")
    return reply(page)


@router.post("/runs/{run_id}/cancel", status_code=202)
def cancel_run(run_id: str, conn: Conn) -> Response:
    key = as_id(run_id, "run")
    accepted = store.cancel_run(conn, key)
    run = views.run(conn, key)
    if run is None:
        raise not_found("run")
    if not accepted:
        raise Problem(409, "already_finished", f"the run has already {run['status']}"
                      if run["status"] != "cancelled" else "the run is already cancelled")
    return reply(run, 202)


@router.post("/steps/{step_id}/approval")
def decide(step_id: str, body: Decision, conn: Conn) -> Response:
    key = as_id(step_id, "step")
    if body.decision == "reject" and body.reason is None:
        raise Problem(422, "invalid_request", "reason: a rejection needs a reason")
    if views.step(conn, key) is None:
        raise not_found("step")
    if not store.resolve_approval(conn, key, body.decision, body.decided_by, body.reason):
        raise Problem(409, "not_waiting", "the step is not waiting for a decision, or the time ran out")
    return reply(views.step(conn, key))


@router.websocket("/runs/{run_id}/stream")
async def stream(socket: WebSocket, run_id: str, after: Annotated[int, Query(ge=0, le=2**31 - 1)] = 0) -> None:
    try:
        key = UUID(run_id)
    except ValueError:
        key = None
    await socket.app.state.live.serve(socket, key, after)


@router.get("/healthz", include_in_schema=False)
async def healthz() -> Response:
    """For Kubernetes: this process answers. It does not ask the database, because a restart would not repair that."""
    return reply({"ok": True})


# --- errors ---

def on_problem(_request: Request, e: Problem) -> Response:
    return problem(e.status, e.code, e.message)


def on_http_error(_request: Request, e: HTTPException) -> Response:
    codes = {404: "not_found", 405: "method_not_allowed", 413: "too_large"}
    answer = problem(e.status_code, codes.get(e.status_code, "bad_request"), str(e.detail))
    answer.headers.update(e.headers or {})
    return answer


def on_invalid(_request: Request, e: RequestValidationError) -> Response:
    first = e.errors()[0]
    if first["type"] == "json_invalid":
        return problem(400, "bad_json", "the body is not valid JSON")
    where = ".".join(str(part) for part in first["loc"][1:]) or str(first["loc"][0])
    return problem(422, "invalid_request", f"{where}: {first['msg']}")


def on_rejected_text(_request: Request, _e: Exception) -> Response:
    # Valid JSON that PostgreSQL cannot store.
    return problem(422, "invalid_request", "the text contains characters that cannot be stored")


def on_too_deep(_request: Request, _e: Exception) -> Response:
    return problem(400, "bad_json", "the JSON is nested too deeply or too large to store")


def on_database_down(_request: Request, e: Exception) -> Response:
    log.warning("database not available: %s", e)
    return problem(503, "unavailable", "the database is not available, try again")


def on_bug(_request: Request, _e: Exception) -> Response:
    return problem(500, "internal", "something went wrong on the server")  # the server logs the details


class Guard:
    """Refuses other web pages and oversized bodies, for HTTP and WebSocket alike.

    CORS only hides answers from a foreign page. The request itself would still be carried out, and WebSockets
    are not covered by CORS at all.
    """

    def __init__(self, app, origins: tuple[str, ...]):
        self.app, self.origins = app, {o.encode() for o in origins}

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket"):
            return await self.app(scope, receive, send)
        headers = dict(scope["headers"])
        origin = headers.get(b"origin")
        if origin is not None and origin not in self.origins:
            if scope["type"] == "websocket":
                await receive()
                return await send({"type": "websocket.close", "code": 1008})
            return await problem(403, "forbidden_origin", "this web page may not use the API")(scope, receive, send)
        seen = 0

        async def counted():
            nonlocal seen
            message = await receive()
            if message["type"] == "http.request":
                seen += len(message.get("body", b""))
                if seen > MAX_BODY:
                    raise HTTPException(413, f"the body may have {MAX_BODY} bytes")
            return message

        await self.app(scope, counted, send)


class Measured:
    """Tells Prometheus how long each request took."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        started, status = time.perf_counter(), 500

        async def seen(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, seen)
        finally:
            route = getattr(scope.get("route"), "path", "unknown")  # not the address: every id would be a new series
            method = scope["method"] if scope["method"] in ("GET", "POST") else "other"
            metrics.HTTP_SECONDS.labels(method, route, status).observe(time.perf_counter() - started)


def create_app(dsn: str, origins: tuple[str, ...] = ORIGINS, hosts: tuple[str, ...] = HOSTS) -> FastAPI:
    @contextlib.asynccontextmanager
    async def lifespan(app: FastAPI):
        pool = ConnectionPool(store.address(dsn), min_size=1, max_size=20, timeout=5, open=False,
                              configure=store.configure, kwargs={"autocommit": True},
                              check=ConnectionPool.check_connection)
        app.state.pool, app.state.live = pool, Live(pool)
        await asyncio.to_thread(pool.open)
        watching = asyncio.create_task(app.state.live.watch())
        runs = metrics.Runs(pool)
        metrics.REGISTRY.register(runs)
        yield
        metrics.REGISTRY.unregister(runs)
        watching.cancel()
        await asyncio.gather(watching, return_exceptions=True)
        await asyncio.to_thread(pool.close)

    app = FastAPI(title="YediCan", version="1", lifespan=lifespan)
    app.include_router(router)
    for error, handler in {
        Problem: on_problem, HTTPException: on_http_error, RequestValidationError: on_invalid,
        psycopg.DataError: on_rejected_text, UnicodeEncodeError: on_rejected_text, RecursionError: on_too_deep,
        psycopg.errors.StatementTooComplex: on_too_deep, psycopg.errors.ProgramLimitExceeded: on_too_deep,
        psycopg.OperationalError: on_database_down, Exception: on_bug,
    }.items():
        app.add_exception_handler(error, handler)
    # The last one added is the outermost.
    app.add_middleware(Guard, origins=origins)
    app.add_middleware(CORSMiddleware, allow_origins=list(origins), allow_methods=["GET", "POST"],
                       allow_headers=["content-type"])
    app.add_middleware(TrustedHostMiddleware, allowed_hosts=list(hosts))  # against DNS rebinding
    app.add_middleware(Measured)
    return app


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--port", type=int, default=8000)
    p.add_argument("--origin", action="append", help="address of a panel that may use the API, repeatable")
    p.add_argument("--allow-host", action="append", help="name under which the API may be called, repeatable")
    p.add_argument("--metrics", metavar="HOST:PORT", help="serve metrics for Prometheus here")
    a = p.parse_args()
    logging.basicConfig(level=logging.INFO)
    dsn = os.environ["DATABASE_URL"]
    if a.metrics:
        metrics.serve(a.metrics)
    store.prepare(dsn)
    app = create_app(dsn, tuple(a.origin or ORIGINS), tuple(a.allow_host or HOSTS))
    uvicorn.run(app, host=a.host, port=a.port, timeout_graceful_shutdown=5)


if __name__ == "__main__":
    main()
