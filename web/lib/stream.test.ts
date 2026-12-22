import assert from "node:assert/strict";
import { test } from "node:test";
import type { SocketHandlers } from "./client.ts";
import { RunStream, type StreamStatus } from "./stream.ts";
import type { RunEvent } from "./types.ts";

function event(seq: number, type: RunEvent["type"] = "step_started"): RunEvent {
  return { seq, run_id: "r", step_id: null, type, at: "2026-01-01T00:00:00Z", data: {} } as RunEvent;
}

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

function setup(serverEvents: RunEvent[], pageSize = 500, checkMs = 60_000) {
  const server = { events: serverEvents, fail: 0, reads: 0, sockets: [] as { after: number; h: SocketHandlers }[] };
  const seen: number[] = [];
  const statuses: StreamStatus[] = [];
  const stream = new RunStream(
    {
      async getEvents(_id, after) {
        server.reads += 1;
        if (server.fail > 0) {
          server.fail -= 1;
          throw new Error("offline");
        }
        const items = server.events.filter((e) => e.seq > after).slice(0, pageSize);
        return { items, last_seq: server.events.length };
      },
      openStream(_id, after, h) {
        server.sockets.push({ after, h });
        h.onOpen();
        return () => {};
      },
    },
    "r",
    (events) => seen.push(...events.map((e) => e.seq)),
    (s) => statuses.push(s),
    () => 1,
    checkMs,
  );
  return { server, seen, statuses, stream };
}

test("reads a long history page by page, then listens from there", async () => {
  const { server, seen, stream } = setup([1, 2, 3, 4, 5].map((n) => event(n)), 2);
  await stream.start();
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
  assert.equal(server.sockets[0]!.after, 5);
  stream.stop();
});

test("ignores duplicates and fills a gap once, in order", async () => {
  const { server, seen, stream } = setup([event(1)]);
  await stream.start();
  const { h } = server.sockets[0]!;
  h.onEvent(event(1));
  server.events.push(event(2), event(3), event(4), event(5));
  h.onEvent(event(4)); // 2 and 3 are missing
  h.onEvent(event(5)); // arrives while the gap is being read
  await tick();
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
  assert.equal(server.reads, 2);
  stream.stop();
});

test("quick events in a row are not mistaken for a gap", async () => {
  const { server, seen, stream } = setup([event(1)]);
  await stream.start();
  for (const n of [2, 3, 4]) server.sockets[0]!.h.onEvent(event(n));
  assert.deepEqual(seen, [1, 2, 3, 4]);
  assert.equal(server.reads, 1);
  stream.stop();
});

test("reconnects after the last event it has and misses nothing", async () => {
  const { server, seen, statuses, stream } = setup([event(1), event(2)]);
  await stream.start();
  const old = server.sockets[0]!.h;
  server.events.push(event(3));
  server.fail = 2; // the server is unreachable for a while
  old.onClose();
  old.onEvent(event(3)); // a late message from the dead socket
  await tick(40);
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(server.sockets[1]!.after, 3);
  assert.deepEqual(statuses, ["connecting", "live", "reconnecting", "reconnecting", "reconnecting", "live"]);
  stream.stop();
});

test("stops for good when the run has finished", async () => {
  const { server, statuses, stream } = setup([event(1)]);
  await stream.start();
  server.sockets[0]!.h.onEvent(event(2, "run_finished"));
  server.sockets[0]!.h.onClose();
  await tick(20);
  assert.equal(server.sockets.length, 1);
  assert.equal(statuses.at(-1), "finished");
});

test("a stopped stream delivers nothing more", async () => {
  const { server, seen, stream } = setup([event(1)]);
  await stream.start();
  stream.stop();
  server.sockets[0]!.h.onEvent(event(2));
  server.sockets[0]!.h.onClose();
  await tick(20);
  assert.deepEqual(seen, [1]);
  assert.equal(server.sockets.length, 1);
});

test("notices a socket that died without a word", async () => {
  const { server, seen, statuses, stream } = setup([event(1)], 500, 10);
  await stream.start();
  server.events.push(event(2)); // the socket says nothing
  await tick(15);
  assert.deepEqual(seen, [1, 2]);
  server.fail = 1;
  await tick(30);
  assert.deepEqual(statuses.slice(0, 4), ["connecting", "live", "reconnecting", "live"]);
  assert.equal(server.sockets[1]!.after, 2);
  stream.stop();
  const { reads } = server;
  await tick(30);
  assert.equal(server.reads, reads);
});
