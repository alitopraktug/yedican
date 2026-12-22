import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { createApiClient, UNREACHABLE } from "./api-client.ts";
import { ApiError } from "./client.ts";

async function serve(t: TestContext, answer: RequestListener): Promise<string> {
  const server = createServer(answer);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const fails = (code: string, message: RegExp) => (e: unknown) =>
  e instanceof ApiError && e.code === code && message.test(e.message);

test("sends the requests of the contract", async (t) => {
  const seen: string[] = [];
  const url = await serve(t, (request, response) => {
    let body = "";
    request.on("data", (part) => (body += part));
    request.on("end", () => {
      seen.push(`${request.method} ${request.url} ${body}`.trim());
      response.end("{}");
    });
  });
  const client = createApiClient(url);
  await client.listRuns(20, null);
  await client.listRuns(20, "a+b=");
  await client.getRun("../x");
  await client.getSteps("r");
  await client.getEvents("r", 7, 500);
  await client.cancelRun("r");
  await client.decide("s", { decision: "reject", decided_by: "Ali", reason: "ğ" });
  assert.deepEqual(seen, [
    "GET /runs?limit=20",
    "GET /runs?limit=20&cursor=a%2Bb%3D",
    "GET /runs/..%2Fx",
    "GET /runs/r/steps",
    "GET /runs/r/events?after=7&limit=500",
    "POST /runs/r/cancel {}",
    'POST /steps/s/approval {"decision":"reject","decided_by":"Ali","reason":"ğ"}',
  ]);
});

test("passes on what the API says about an error", async (t) => {
  const url = await serve(t, (_request, response) => {
    response.writeHead(409).end('{"error": {"code": "not_waiting", "message": "too late"}}');
  });
  await assert.rejects(createApiClient(url).getRun("r"), fails("not_waiting", /^too late$/));
});

test("explains an answer that is not from the API", async (t) => {
  const url = await serve(t, (request, response) => {
    response.writeHead(request.url === "/runs/ok" ? 200 : 502).end("<h1>Hello</h1>");
  });
  await assert.rejects(createApiClient(url).getRun("ok"), fails("unexpected", /status 200/));
  await assert.rejects(createApiClient(url).getRun("bad"), fails("unexpected", /status 502/));
});

test("a server that is gone, or hangs, is unreachable", async (t) => {
  const gone = await serve(t, () => {});
  await assert.rejects(createApiClient(gone, 50).getRun("r"), fails(UNREACHABLE, /No answer/)); // hangs at once
  const half = await serve(t, (_request, response) => void response.write('{"id":'));
  await assert.rejects(createApiClient(half, 50).getRun("r"), fails(UNREACHABLE, /No answer/)); // hangs in the answer
  await assert.rejects(createApiClient("http://127.0.0.1:1").getRun("r"), fails(UNREACHABLE, /No answer/));
});
