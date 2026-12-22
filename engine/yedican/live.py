"""Sends the events of a run over a WebSocket as they are written.

One query per process, a few times a second, asks which watched runs have new events (docs/adr/0006-api.md says why
this is not LISTEN/NOTIFY). Each socket then reads its own events from the database, so nothing is queued in memory:
a slow reader only slows down itself.
"""

import asyncio
import logging
from collections import defaultdict
from collections.abc import Callable
from typing import Any
from uuid import UUID

import psycopg
from fastapi import WebSocket, WebSocketDisconnect
from psycopg_pool import ConnectionPool

from . import metrics, views

log = logging.getLogger("yedican.live")

POLL_S = 0.25
PAGE = 500
NOT_FOUND = 4404  # WebSocket close code for an unknown run


class Live:
    def __init__(self, pool: ConnectionPool):
        self.pool = pool
        self._watchers: dict[UUID, set[asyncio.Event]] = defaultdict(set)
        self._last_seq: dict[UUID, int] = {}

    async def _query(self, read: Callable[[psycopg.Connection], Any]) -> Any:
        def work():
            with self.pool.connection() as conn:
                return read(conn)

        # In a thread: psycopg's async mode does not work with uvicorn's event loop on Windows.
        return await asyncio.to_thread(work)

    async def watch(self) -> None:
        """Runs as long as the API does."""
        while True:
            await asyncio.sleep(POLL_S)
            if not self._watchers:
                continue
            ids = list(self._watchers)
            try:
                rows = await self._query(
                    lambda conn, ids=ids: conn.execute("SELECT id, last_seq FROM runs WHERE id = ANY(%s)",
                                                       (ids,)).fetchall())
            except psycopg.Error as e:
                log.warning("cannot look for new events, trying again: %s", e)
                continue
            for row in rows:
                if self._last_seq.get(row["id"]) != row["last_seq"] and row["id"] in self._watchers:
                    self._last_seq[row["id"]] = row["last_seq"]
                    for news in self._watchers[row["id"]]:
                        news.set()

    async def serve(self, socket: WebSocket, run_id: UUID | None, after: int) -> None:
        await socket.accept()
        if run_id is None:
            await socket.close(NOT_FOUND, "there is no run with this id")
            return
        news = asyncio.Event()
        self._watchers[run_id].add(news)
        sending = asyncio.create_task(self._send(socket, run_id, after, news))
        leaving = asyncio.create_task(_until_client_leaves(socket))
        try:
            with metrics.STREAMS.track_inprogress():
                await asyncio.wait({sending, leaving}, return_when=asyncio.FIRST_COMPLETED)
        finally:
            self._watchers[run_id].discard(news)
            if not self._watchers[run_id]:
                del self._watchers[run_id]
                self._last_seq.pop(run_id, None)
            sending.cancel()
            leaving.cancel()
            await asyncio.gather(sending, leaving, return_exceptions=True)

    async def _send(self, socket: WebSocket, run_id: UUID, after: int, news: asyncio.Event) -> None:
        def read(conn):
            # The run first: if it has finished here, the events read after it include the last one.
            return views.run(conn, run_id), views.events(conn, run_id, after, PAGE)

        try:
            while True:
                news.clear()  # before reading, so that a later event is never missed
                run, page = await self._query(read)
                if run is None:
                    await socket.close(NOT_FOUND, "there is no run with this id")
                    return
                for event in page["items"]:
                    await socket.send_text(views.to_json(event))
                    after = event["seq"]
                if page["items"]:
                    continue
                if run["finished_at"]:
                    await socket.close(1000, "the run has finished")
                    return
                await news.wait()
        except psycopg.Error as e:
            log.warning("a stream ended, the client has to reconnect: %s", e)
            await socket.close(1011, "the database is not available")
        except (WebSocketDisconnect, RuntimeError):
            pass  # the client left while we were sending


async def _until_client_leaves(socket: WebSocket) -> None:
    while (await socket.receive())["type"] != "websocket.disconnect":
        pass  # clients have nothing to say here
