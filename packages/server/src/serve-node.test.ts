// The node:http binding (serve-node.ts) — exercised over a real socket. `serve()`
// dispatches to `Bun.serve` under Bun, so to cover the Node bridge we call
// `serveNode` directly; node:http runs under Bun too, so the same bridge code that
// serves Node installs is exercised here. The full path is additionally certified
// on a real Node runtime by `scripts/node-acceptance.mjs`.

import { once } from "node:events";
import { connect } from "node:net";
import { afterEach, beforeEach, expect, test } from "bun:test";

import { AsterismStore } from "@qmilab/asterism-core";
import type { Agent, RuntimeAdapter, RunOutput } from "@qmilab/asterism-core";

import { handleRequest } from "./index.ts";
import type { ServerDeps } from "./index.ts";
import { serveNode } from "./serve-node.ts";

let store: AsterismStore;
let personal: Agent;

beforeEach(() => {
  store = AsterismStore.open(":memory:");
  personal = store.createAgent({
    name: "personal",
    role: "personal helper",
    soulRef: "casual-helper",
    workspaceDir: "/tmp/personal",
    trustLevel: "autonomous",
  });
});

afterEach(() => {
  store.close();
});

/** A substrate stand-in that emits one tool lifecycle, then resolves canned output. */
function eventEmittingAdapter(output: RunOutput): RuntimeAdapter {
  return {
    run() {
      async function* events() {
        yield { type: "tool_execution_start" as const, payload: { tool: "fs.write" } };
        yield { type: "tool_execution_end" as const, payload: { tool: "fs.write", isError: false } };
      }
      return { events: events(), output: Promise.resolve(output) };
    },
  };
}

/** The bearer token this server expects; every request below carries it via `call`. */
const TOKEN = "node-http-test-token";

function bind(adapter: RuntimeAdapter) {
  const deps: ServerDeps = { store, agent: personal, adapter, authToken: TOKEN };
  return serveNode({ port: 0, hostname: "127.0.0.1" }, (req) => handleRequest(deps, req));
}

/** `fetch` with the server's bearer token attached — the endpoint is default-deny. */
function call(url: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${TOKEN}`);
  return fetch(url, { ...init, headers });
}

test("serveNode binds node:http: a buffered run round-trips over a real socket", async () => {
  const running = await bind(eventEmittingAdapter({ status: "done", text: "hello over node http" }));
  expect(running.port).toBeGreaterThan(0);
  try {
    const ran = await call(`${running.url}/agents/personal/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "ping" }),
    });
    expect(ran.status).toBe(201);
    expect(((await ran.json()) as { output: string }).output).toBe("hello over node http");

    const events = await call(`${running.url}/agents/personal/events`);
    expect(events.status).toBe(200);
    const ev = (await events.json()) as { events: { type: string }[] };
    expect(ev.events.some((e) => e.type === "run.started")).toBe(true);

    // One agent per server holds at the network edge, node:http or not.
    const other = await call(`${running.url}/agents/work/runs`);
    expect(other.status).toBe(404);
  } finally {
    await running.stop();
  }
});

test("serveNode streams SSE frames as the run unfolds", async () => {
  const running = await bind(eventEmittingAdapter({ status: "done", text: "streamed" }));
  try {
    const res = await call(`${running.url}/agents/personal/runs`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({ input: "ping" }),
    });
    expect(res.status).toBe(200);
    expect((res.headers.get("content-type") ?? "").includes("text/event-stream")).toBe(true);

    const body = await res.text();
    // The activity frame (tool lifecycle) and the terminal result frame both arrive.
    expect(body).toContain("event: activity");
    expect(body).toContain("event: result");
  } finally {
    await running.stop();
  }
});

test("serveNode drains an in-flight buffered run on stop() instead of aborting it", async () => {
  // A controllable substrate: it signals when the run reaches it, then blocks on a
  // gate so the request is provably in flight when we call stop().
  let runReached!: () => void;
  const reached = new Promise<void>((r) => {
    runReached = r;
  });
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const adapter: RuntimeAdapter = {
    run() {
      runReached();
      async function* noEvents() {}
      return { events: noEvents(), output: gate.then(() => ({ status: "done" as const, text: "drained cleanly" })) };
    },
  };

  const running = await bind(adapter);

  // Fire a buffered run but do not await it yet.
  const inflight = call(`${running.url}/agents/personal/runs`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input: "slow" }),
  });
  await reached; // the handler is now mid-run — the request is genuinely active

  // Begin shutdown while the run is still executing, then let it finish.
  const stopped = running.stop();
  release();

  // The request was drained, not aborted: it still returns its real result.
  const res = await inflight;
  expect(res.status).toBe(201);
  expect(((await res.json()) as { output: string }).output).toBe("drained cleanly");

  // And stop() only resolves once that in-flight run has drained.
  await stopped;
});

test("serveNode drains an in-flight SSE run on stop() instead of tearing it down", async () => {
  // The SSE body is produced by a still-running executeRun; shutdown must let it
  // settle (and emit its result frame) rather than destroying the socket while the
  // producer is mid-run, which would let stop() resolve and the store close under it.
  let runReached!: () => void;
  const reached = new Promise<void>((r) => {
    runReached = r;
  });
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const adapter: RuntimeAdapter = {
    run() {
      runReached();
      async function* events() {
        yield { type: "tool_execution_start" as const, payload: { tool: "fs.write" } };
      }
      return { events: events(), output: gate.then(() => ({ status: "done" as const, text: "sse drained" })) };
    },
  };

  const running = await bind(adapter);

  const inflight = call(`${running.url}/agents/personal/runs`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify({ input: "slow stream" }),
  });
  await reached; // the SSE producer is mid-run

  // Shut down while the stream's run is still executing, then let it finish.
  const stopped = running.stop();
  release();

  // The stream was drained to completion: it still delivers its terminal result.
  const res = await inflight;
  const body = await res.text();
  expect(body).toContain("event: result");
  expect(body).toContain("sse drained");

  // stop() resolves only after that in-flight SSE run drained.
  await stopped;
});

// The three below drive raw sockets, because what they pin is what shutdown does to a
// connection the client keeps open — and whether `fetch` keeps one open is up to the
// runtime. `serveNode` is given a handler directly, with each reply held back until the
// test releases it by path.

/** A server whose every reply waits until `reply(path, body)` is called for it. */
async function bindHeld() {
  const held = new Map<string, (body: string) => void>();
  const running = await serveNode({ port: 0, hostname: "127.0.0.1" }, (req) => {
    const { promise, resolve } = Promise.withResolvers<string>();
    held.set(new URL(req.url).pathname, resolve);
    return promise.then((body) => new Response(body));
  });
  return {
    running,
    reached: (path: string) => until(() => held.has(path)),
    reply: (path: string, body: string) => held.get(path)!(body),
  };
}

/** A client that never closes its own end, and counts what it is sent. */
async function rawClient(port: number) {
  const socket = connect(port, "127.0.0.1");
  const seen = { bytes: 0, tail: "", closed: false };
  socket.on("data", (chunk) => {
    seen.bytes += chunk.length;
    seen.tail = (seen.tail + chunk.toString("latin1")).slice(-2000);
  });
  socket.on("close", () => (seen.closed = true));
  await once(socket, "connect"); // rejects if the connection is refused
  socket.on("error", () => {});
  return { socket, seen, get: (path: string) => socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\n\r\n`) };
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached within 3s");
    await Bun.sleep(5);
  }
}

test("a connection is kept open for reuse until shutdown begins", async () => {
  const { running, reached, reply } = await bindHeld();
  const client = await rawClient(running.port);
  try {
    for (const path of ["/one", "/two"]) {
      client.get(path);
      await reached(path); // the second only arrives if the first answer left it open
      reply(path, `answer to ${path}`);
      await until(() => client.seen.tail.includes(`answer to ${path}`));
    }
    expect(client.seen.tail.toLowerCase()).not.toContain("connection: close");
  } finally {
    await running.stop();
  }
});

test("stop() does not wait for a client that keeps its connection open after its answer", async () => {
  const { running, reached, reply } = await bindHeld();
  const client = await rawClient(running.port);
  client.get("/a");
  await reached("/a"); // busy when shutdown begins, so closing idle connections then misses it

  const began = performance.now();
  const stopped = running.stop();
  reply("/a", "the answer");
  await stopped;

  // Left to itself, node holds the connection for its keep-alive timeout: 5s and up.
  expect(performance.now() - began).toBeLessThan(2000);
  await until(() => client.seen.closed);
  expect(client.seen.tail).toContain("the answer");
  // The client is told, so it does not send its next request into a closing connection.
  expect(client.seen.tail.toLowerCase()).toContain("connection: close");
});

test("stop() closes a connection whose reply was already streaming when shutdown began", async () => {
  // Its headers have gone out, promising to keep the connection open, so the server has
  // to close this one itself. A long run streamed over SSE is this case.
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => void (stream = controller) });
  const running = await serveNode({ port: 0, hostname: "127.0.0.1" }, async () => new Response(body));
  const client = await rawClient(running.port);
  client.get("/stream");
  stream.enqueue(new TextEncoder().encode("first part"));
  await until(() => client.seen.tail.includes("first part"));

  const began = performance.now();
  const stopped = running.stop();
  stream.enqueue(new TextEncoder().encode("last part"));
  stream.close();
  await stopped;

  expect(performance.now() - began).toBeLessThan(2000);
  await until(() => client.seen.closed);
  expect(client.seen.tail).toContain("last part");
  expect(client.seen.tail).toEndWith("0\r\n\r\n");
});

test("the last reply on a connection says so even when it was ready first", async () => {
  const { running, reached, reply } = await bindHeld();
  const client = await rawClient(running.port);
  client.get("/first");
  client.get("/second");
  await reached("/first");
  await reached("/second");

  // Replies go out in the order the requests came in, whichever is ready first.
  const stopped = running.stop();
  reply("/second", "second answer");
  await Bun.sleep(50);
  reply("/first", "first answer");
  await stopped;
  await until(() => client.seen.closed);

  const [first, second] = client.seen.tail.toLowerCase().split("second answer")[0]!.split("first answer");
  expect(first).not.toContain("connection: close");
  expect(second).toContain("connection: close");
});

/** A server whose one reply is streamed by the test, and which records what it started. */
async function bindStreamed() {
  const started: string[] = [];
  const encode = (text: string) => new TextEncoder().encode(text);
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (controller) => void (stream = controller) });
  const { promise: headersMayGo, resolve: sendHeaders } = Promise.withResolvers<void>();
  const running = await serveNode({ port: 0, hostname: "127.0.0.1" }, async (req) => {
    started.push(new URL(req.url).pathname);
    if (started.length > 1) return new Response("should not have been started");
    await headersMayGo;
    return new Response(body);
  });
  return {
    running,
    started,
    sendHeaders,
    send: (text: string) => stream.enqueue(encode(text)),
    finish: () => stream.close(),
  };
}

test("a request arriving after stop() starts nothing, and is told why", async () => {
  const { running, started, sendHeaders, send, finish } = await bindStreamed();
  const client = await rawClient(running.port);
  client.get("/stream");
  sendHeaders();
  send("first part");
  await until(() => client.seen.tail.includes("first part"));

  const stopped = running.stop();
  client.get("/late"); // over the connection that is still being answered
  await Bun.sleep(100);
  expect(started).toEqual(["/stream"]);

  send("last part");
  finish();
  await stopped;
  await until(() => client.seen.closed);
  expect(client.seen.tail).toContain("last part"); // the answer under way is unharmed
  expect(client.seen.tail).toContain("503");
  expect(client.seen.tail.toLowerCase()).toContain("connection: close");
});

test("a request arriving after the connection's last reply was announced starts nothing", async () => {
  const { running, started, sendHeaders, send, finish } = await bindStreamed();
  const client = await rawClient(running.port);
  client.get("/stream");
  await until(() => started.length === 1);

  // The headers go out after shutdown begins, so they say this reply is the last. The
  // connection closes behind it, and a run started now would be cut off part-way.
  const stopped = running.stop();
  sendHeaders();
  send("first part");
  await until(() => client.seen.tail.includes("first part"));
  expect(client.seen.tail.toLowerCase()).toContain("connection: close");
  client.get("/late");
  await Bun.sleep(100);
  expect(started).toEqual(["/stream"]);

  send("last part");
  finish();
  await stopped;
  await until(() => client.seen.closed);
  expect(client.seen.tail).toContain("last part");
});

test("stop() lets a slow client finish a large reply while others are closed", async () => {
  const size = 24 * 1024 * 1024; // far more than the socket buffers hold
  const { running, reached, reply } = await bindHeld();
  const quick = await rawClient(running.port);
  const slow = await rawClient(running.port);
  quick.get("/quick");
  slow.get("/slow");
  await reached("/quick");
  await reached("/slow");
  slow.socket.pause();

  const stopped = running.stop();
  reply("/slow", "x".repeat(size));
  await Bun.sleep(100); // the large reply is written, and stuck behind a client not reading it
  reply("/quick", "done");
  await until(() => quick.seen.closed);
  slow.socket.resume();

  await stopped;
  await until(() => slow.seen.closed);
  expect(slow.seen.bytes).toBeGreaterThan(size);
  // The byte count alone would let headers and framing stand in for a lost ending.
  expect(slow.seen.tail).toEndWith("x\r\n0\r\n\r\n");
});

test("stop() waits for a second request sent on a connection before the first was answered", async () => {
  const { running, reached, reply } = await bindHeld();
  const client = await rawClient(running.port);
  client.get("/first");
  client.get("/second");
  await reached("/first");
  await reached("/second"); // both are being worked on, over one connection

  let stopped = false;
  const stopping = running.stop().then(() => (stopped = true));
  reply("/first", "first answer");
  await until(() => client.seen.tail.includes("first answer"));
  await Bun.sleep(50);
  expect(stopped).toBe(false);
  // Not the connection's last answer, so it must not be announced as one.
  expect(client.seen.tail.toLowerCase()).not.toContain("connection: close");

  reply("/second", "second answer");
  await stopping;
  await until(() => client.seen.closed);
  expect(client.seen.tail).toContain("second answer");
  expect(client.seen.tail.toLowerCase()).toContain("connection: close");
});

test("serveNode answers a malformed body with a clean 400, not a crash", async () => {
  const running = await bind(eventEmittingAdapter({ status: "done", text: "x" }));
  try {
    const res = await call(`${running.url}/agents/personal/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    expect(res.status).toBe(400);
  } finally {
    await running.stop();
  }
});

test("serveNode rejects an unauthenticated request with 401 over a real socket", async () => {
  const running = await bind(eventEmittingAdapter({ status: "done", text: "x" }));
  try {
    // A bare fetch — no Authorization header — must not start a run, even on loopback.
    const res = await fetch(`${running.url}/agents/personal/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "ping" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe("Bearer");
    // Nothing ran: the request never reached the kernel.
    expect(store.runs.list(personal.id)).toHaveLength(0);
  } finally {
    await running.stop();
  }
});
