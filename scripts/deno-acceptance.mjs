// Deno-runtime acceptance check for issue #15: prove `asterism` runs end to end
// under Deno. Run it with DENO, after a build:
//
//   bun run build && deno run -A scripts/deno-acceptance.mjs
//
// Why a separate script from node-acceptance.mjs: Deno cannot load the Node
// floor's SQLite binding at all — `better-sqlite3` is a legacy V8/nan native
// addon whose ABI Deno deliberately does not expose. So the Deno path uses the
// runtime's built-in `node:sqlite` driver instead (see core's db/index.js), and
// this script is what certifies that driver actually opens, writes, and reads a
// store under Deno — the one runtime the bun:test suite and node-acceptance can
// never cover. Like node-acceptance it uses no test runner, just plain assertions
// and a non-zero exit, so it runs under the very runtime it certifies. Two parts:
//   1. the shipped CLI bin under Deno: init / new / secrets (piped stdin) / read
//      views — exercising the node:sqlite driver and the runtime-neutral stdin.
//   2. the HTTP server under Deno: serve() binds via node:http, a canned run is
//      driven over a real socket (buffered + SSE), then a clean shutdown drains.
//   4. the install-wide operator CONSOLE under Deno: the cross-agent collaboration
//      endpoints over a real socket — the console's first runtime-parity coverage
//      (parts 1-3 exercise `serve`, which is a different surface).

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { once } from "node:events";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Import the built dist by path, same as node-acceptance: a module's own bare
// imports resolve relative to it, so server→core resolves via the workspace
// symlinks without this script needing a node_modules/@qmilab of its own. Under
// Deno this import path is also what makes openDatabase pick the node:sqlite
// driver — `better-sqlite3` is never required.
import { AsterismStore } from "../packages/core/dist/index.js";
import { concurrencyChecks } from "./concurrency-check.mjs";
import { serve } from "../packages/server/dist/index.js";
import { serveConsole } from "../packages/server/dist/console.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const BIN = join(ROOT, "packages", "cli", "dist", "bin.js");
const RUNTIME = `Deno ${Deno.version.deno}`;

let passed = 0;
function check(label, condition) {
  if (!condition) throw new Error(`FAIL: ${label}`);
  passed++;
  console.log(`  ok  ${label}`);
}

// The HTTP endpoint is default-deny: every request needs this bearer token, which
// the server is given via `serve({ authToken })` and each fetch presents.
const HTTP_TOKEN = "deno-acceptance-token";
function authed(extra = {}) {
  return { ...extra, authorization: `Bearer ${HTTP_TOKEN}` };
}

// Run the built CLI under THIS Deno, in `cwd`, optionally feeding piped stdin.
// `Deno.execPath()` is the deno binary; `run -A` runs the bin with full perms (a
// local-first CLI reads/writes the cwd and env). The bin's `node` shebang is
// ignored when invoked as a `deno run` argument.
function asterism(cwd, args, input, timeout) {
  return execFileSync(Deno.execPath(), ["run", "-A", BIN, ...args], {
    cwd,
    encoding: "utf8",
    ...(input !== undefined ? { input } : {}),
    ...(timeout !== undefined ? { timeout } : {}),
  });
}

async function part1CliUnderDeno() {
  console.log(`\n[1] CLI bin under ${RUNTIME} — node:sqlite + piped stdin`);
  const work = mkdtempSync(join(tmpdir(), "asterism-deno-"));
  try {
    asterism(work, ["init"]);
    asterism(work, ["new", "personal", "--role", "personal helper", "--trust", "autonomous"]);
    asterism(work, ["new", "work", "--trust", "propose"]);

    // Piped stdin is the runtime-neutral path that replaced `Bun.stdin.text()`.
    asterism(work, ["secrets", "add", "work", "GITHUB_TOKEN"], "ghp_deno_token");

    // `secrets add` asks for a missing value at a terminal. This session has none — its
    // stdin is a pipe — so an unattended install has to be REFUSED, and refused with the
    // message that names the three scripted ways rather than the one that reports a human
    // declining. That distinction is the whole check: it is what fails if the prompt is
    // ever wired into a session with no terminal. The timeout is a backstop for the worse
    // shape of the same regression, one that blocks instead of answering.
    let refusedUnattended = "";
    try {
      asterism(work, ["secrets", "add", "work", "NO_VALUE_ANYWHERE"], "", 20_000);
    } catch (err) {
      refusedUnattended = err.stderr?.toString() ?? "";
      if (err.code === "ETIMEDOUT") refusedUnattended = "BLOCKED waiting for input";
    }
    check(
      "a value-less `secrets add` with no terminal refuses instead of waiting",
      // The whole first clause, not just the key: BOTH refusals open with "No value for
      // <KEY>", and the one that names the three scripted ways is the only one that says
      // no terminal was ever consulted. Matching the shorter prefix passed even with the
      // prompt wired into this session.
      refusedUnattended.includes("No value for NO_VALUE_ANYWHERE. Pass it inline"),
    );

    // An option given an EMPTY value carries nothing, and the shipped binary refuses it
    // (#174) — checked here rather than only through `runCli`, because this is the one
    // place the built `bin.js` is typed at. Two of them, and the second is the one that
    // mattered: `--host ""` did not fall back to the loopback default, it bound `::`,
    // every interface.
    const refusedEmpty = (args) => {
      try {
        asterism(work, args, "", 20_000);
        return "";
      } catch (err) {
        if (err.code === "ETIMEDOUT") return "BLOCKED waiting for input";
        return err.stderr?.toString() ?? "";
      }
    };
    check(
      "`config set --provider \"\"` is refused, naming the option",
      refusedEmpty(["config", "set", "gpt-4o", "--provider", ""]).includes(
        "The --provider option needs a value.",
      ),
    );
    check(
      "…and nothing was written: no model is configured after it",
      asterism(work, ["config", "show"]).includes("Install default model: (none set)"),
    );
    check(
      "`serve --host \"\"` is refused rather than binding every interface",
      refusedEmpty(["serve", "personal", "--host", ""]).includes(
        "The --host option needs a value.",
      ),
    );

    const list = asterism(work, ["list"]);
    check("list shows both agents", list.includes("personal") && list.includes("work"));

    // Store-backed read views resolve (the DB opened and queried under Deno).
    const mem = asterism(work, ["memory", "inspect", "personal"]);
    check("memory inspect runs", typeof mem === "string");
    const events = asterism(work, ["events", "tail", "personal"]);
    check("events tail records agent.created", events.includes("agent.created"));

    // Capability ownership (#123) on the real runtime: an agent nobody narrowed holds
    // the whole shipped catalog — the migration claim, checked where the store is a
    // real file opened by this runtime's driver, not an in-memory fixture.
    const held = asterism(work, ["capabilities", "show", "personal"]);
    check(
      "an un-narrowed agent holds the whole catalog",
      held.includes("holds all 9 in the catalog  [not narrowed]"),
    );
    asterism(work, ["capabilities", "set", "personal", "fs.read", "fs.list"]);
    const narrowed = asterism(work, ["capabilities", "show", "personal"]);
    check(
      "narrowing persists and withholds the rest",
      narrowed.includes("[narrowed to 2]") && narrowed.includes("· fs.delete  (withheld)"),
    );
    asterism(work, ["capabilities", "unset", "personal"]);
    check(
      "unset restores the catalog",
      asterism(work, ["capabilities", "show", "personal"]).includes("[not narrowed]"),
    );

    // The first CREDENTIAL-BEARING capability class (#123 PR 2) on the real runtime.
    // Three claims that only a real install can carry: the binding grants exposure with
    // no separate declaration, the closed default set is unmoved by it, and the one verb
    // that could quietly undo it refuses to.
    asterism(work, ["secrets", "add", "personal", "API_TOKEN"], "tok_deno_endpoint");
    asterism(work, ["api", "add", "personal", "issues", "https://api.example.test/i?state=open", "--credential", "API_TOKEN"]);
    const bound = asterism(work, ["capabilities", "show", "personal"]);
    check(
      "binding an endpoint grants it, with no separate declaration",
      bound.includes("api.issues") && bound.includes("(sends API_TOKEN)"),
    );
    check(
      "binding does not move the host-catalog count",
      bound.includes("holds all 9 in the catalog  [not narrowed]"),
    );
    // The exposure has exactly one writer: the `capabilities` verbs cannot reach it, and
    // `remove` in particular must not report a revoke it did not perform.
    let refusedHandTyping = false;
    try {
      asterism(work, ["capabilities", "remove", "personal", "api.issues"]);
    } catch {
      refusedHandTyping = true;
    }
    check("a hand-typed api.* key is refused by `capabilities remove`", refusedHandTyping);
    check(
      "…and the binding survived that refusal",
      asterism(work, ["api", "list", "personal"]).includes("api.issues"),
    );
    // The FIFTH connection mode (#137) — the one Track-A mode that runs no model, so a
    // real runtime can exercise it end to end. Two locks, and the second is the point:
    // an open channel reaches nothing until a specific tool is named on it.
    asterism(work, ["api", "add", "personal", "issues", "https://api.example.test/i?state=open", "--credential", "API_TOKEN"]);
    asterism(work, ["connect", "work", "personal", "--mode", "delegated-tool"]);
    check(
      "an open delegated-tool channel reaches nothing until a tool is handed over",
      asterism(work, ["connections", "work"]).includes("nothing handed over yet"),
    );
    let refusedUngranted = false;
    try {
      asterism(work, ["call", "work", "personal", "issues"]);
    } catch {
      refusedUngranted = true;
    }
    check("a call over an empty channel is refused", refusedUngranted);
    let refusedUnbound = false;
    try {
      asterism(work, ["delegate", "work", "personal", "payroll"]);
    } catch {
      refusedUnbound = true;
    }
    check("a tool the callee does not hold cannot be handed over", refusedUnbound);
    asterism(work, ["delegate", "work", "personal", "issues"]);
    check(
      "the grant shows on the channel it was made on",
      asterism(work, ["connections", "work"]).includes("may call api.issues"),
    );
    // Re-pointing the binding withdraws the grant — the operator on the other side is told,
    // and the call stops being possible rather than going somewhere else.
    const rebound = asterism(work, ["api", "add", "personal", "issues", "https://api.example.test/other", "--credential", "API_TOKEN"]);
    check(
      "re-pointing a handed-over tool withdraws the grant, and says so",
      rebound.includes("can no longer ask"),
    );
    check(
      "…and the channel no longer reaches it",
      asterism(work, ["connections", "work"]).includes("nothing handed over yet"),
    );
    asterism(work, ["disconnect", "work", "personal", "--mode", "delegated-tool"]);

    asterism(work, ["api", "remove", "personal", "issues"]);
    check(
      "api remove withdraws it",
      asterism(work, ["api", "list", "personal"]).includes("no bound endpoints"),
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** A substrate stand-in: emits one activity event, then resolves canned output. */
function eventEmittingAdapter(output) {
  return {
    run() {
      async function* events() {
        yield { type: "tool_execution_start", payload: { tool: "fs.write" } };
        yield { type: "tool_execution_end", payload: { tool: "fs.write", isError: false } };
      }
      return { events: events(), output: Promise.resolve(output) };
    },
  };
}

async function part2ServerUnderDeno() {
  console.log(`\n[2] HTTP server under ${RUNTIME} — node:http bind + SSE`);
  const dir = mkdtempSync(join(tmpdir(), "asterism-deno-db-"));
  const store = AsterismStore.open(join(dir, "asterism.db")); // file-backed ⇒ real node:sqlite I/O
  const agent = store.createAgent({
    name: "personal",
    role: "personal helper",
    soulRef: "casual-helper",
    workspaceDir: join(dir, "personal"),
    trustLevel: "autonomous",
  });

  const running = await serve({
    store,
    agent,
    adapter: eventEmittingAdapter({ status: "done", text: "hello over deno http" }),
    authToken: HTTP_TOKEN,
    port: 0,
  });
  try {
    check("serve() resolved an OS-assigned port", running.port > 0);

    // Default-deny: an unauthenticated request is a 401 over the real socket.
    const noToken = await fetch(`${running.url}/agents/personal/runs`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "ping" }),
    });
    check("unauthenticated POST → 401", noToken.status === 401);

    // Buffered run.
    const ran = await fetch(`${running.url}/agents/personal/runs`, {
      method: "POST",
      headers: authed({ "content-type": "application/json" }),
      body: JSON.stringify({ input: "ping" }),
    });
    const ranBody = await ran.json();
    check("POST run → 201", ran.status === 201);
    check("run output round-tripped", ranBody.output === "hello over deno http");

    // Streamed run (SSE) — frames must arrive over the node:http bridge.
    const streamed = await fetch(`${running.url}/agents/personal/runs`, {
      method: "POST",
      headers: authed({ "content-type": "application/json", accept: "text/event-stream" }),
      body: JSON.stringify({ input: "ping again" }),
    });
    check("SSE response content-type", (streamed.headers.get("content-type") ?? "").includes("text/event-stream"));
    const frames = await streamed.text();
    check("SSE carried an activity frame", frames.includes("event: activity"));
    check("SSE carried a result frame", frames.includes("event: result"));

    // Read view over the socket.
    const events = await fetch(`${running.url}/agents/personal/events`, { headers: authed() });
    const evBody = await events.json();
    check("GET events → 200", events.status === 200);
    check("event log recorded run.started", evBody.events.some((e) => e.type === "run.started"));

    // Still one-agent-per-server at the network edge.
    const other = await fetch(`${running.url}/agents/work/runs`, { headers: authed() });
    check("wrong agent → 404", other.status === 404);
  } finally {
    await running.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function part3DrainUnderDeno() {
  console.log(`\n[3] Graceful shutdown under ${RUNTIME} — an in-flight SSE run drains, not torn down`);
  const dir = mkdtempSync(join(tmpdir(), "asterism-deno-drain-"));
  const store = AsterismStore.open(join(dir, "asterism.db"));
  const agent = store.createAgent({
    name: "personal",
    role: "personal helper",
    soulRef: "casual-helper",
    workspaceDir: join(dir, "personal"),
    trustLevel: "autonomous",
  });

  // A run that reaches the substrate, then blocks until released — so it is
  // provably mid-flight when shutdown begins.
  let runReached;
  const reached = new Promise((r) => {
    runReached = r;
  });
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const adapter = {
    run() {
      runReached();
      async function* events() {
        yield { type: "tool_execution_start", payload: { tool: "fs.write" } };
      }
      return { events: events(), output: gate.then(() => ({ status: "done", text: "drained on deno" })) };
    },
  };

  const running = await serve({ store, agent, adapter, authToken: HTTP_TOKEN, port: 0 });
  try {
    // A connection that is opened and never used, as a browser opens spares. Opened
    // before the run's own, so that by the time the run is reached the server is certain
    // to have accepted this one; one still waiting to be accepted would prove nothing.
    const silent = connect(running.port, "127.0.0.1");
    await once(silent, "connect"); // rejects if the connection is refused
    silent.on("error", () => {});

    const inflight = fetch(`${running.url}/agents/personal/runs`, {
      method: "POST",
      headers: authed({ "content-type": "application/json", accept: "text/event-stream" }),
      body: JSON.stringify({ input: "slow stream" }),
    });
    await reached; // the SSE producer is mid-run

    // Begin shutdown while the run is still executing, then let it finish.
    const stopped = running.stop();
    release();

    const body = await (await inflight).text();
    check("SSE run drained to its result frame on shutdown", body.includes("event: result") && body.includes("drained on deno"));
    // Resolves once the in-flight run drained, and then promptly: neither the client's
    // kept-open connection nor the silent one has anything left to wait for. The silent
    // one used to hold shutdown for as long as it stayed open.
    const late = new Promise((r) => setTimeout(r, 2000, "late").unref?.());
    check("shutdown does not wait on connections with nothing left to answer", (await Promise.race([stopped, late])) !== "late");

    // The run reached the store before it was torn down (no write-after-close).
    const events = store.events.tail(agent.id, {});
    check("drained run persisted run.started before store close", events.some((e) => e.type === "run.started"));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function part4ConsoleCollaborationUnderDeno() {
  console.log(`\n[4] Collaboration over the operator console under Deno — cross-agent, over a socket`);
  const dir = mkdtempSync(join(tmpdir(), "asterism-deno-collab-"));
  const store = AsterismStore.open(join(dir, "asterism.db")); // file-backed ⇒ real node:sqlite I/O
  const writer = store.createAgent({
    name: "writer",
    role: "drafts posts",
    soulRef: "casual-helper",
    workspaceDir: join(dir, "writer"),
    trustLevel: "autonomous",
  });
  const helper = store.createAgent({
    name: "helper",
    role: "researches sections",
    soulRef: "careful-consultant",
    workspaceDir: join(dir, "helper"),
    trustLevel: "autonomous",
  });
  store.recordMemory(helper.id, {
    memoryType: "convention",
    content: "Sections live in drafts/, one file per topic.",
    reviewState: "accepted",
    status: "active",
  });

  const running = await serveConsole({
    store,
    authToken: HTTP_TOKEN,
    port: 0,
    makeAdapter: () => ({
      adapter: {
        run() {
          async function* noEvents() {}
          return { events: noEvents(), output: Promise.resolve({ status: "done", text: "helper's answer" }) };
        },
      },
    }),
  });
  const call = async (method, path, body) =>
    fetch(`${running.url}${path}`, {
      method,
      headers: authed(body !== undefined ? { "content-type": "application/json" } : {}),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  try {
    const anon = await fetch(`${running.url}/agents/writer/connections`, { method: "GET" });
    check("unauthenticated cross-agent GET → 401", anon.status === 401);

    const unarmed = await call("POST", "/agents/writer/connections/helper/handoff", { task: "summarize" });
    check("handoff with no channel → 409", unarmed.status === 409);

    const granted = await call("POST", "/agents/writer/connections", { to: "helper", mode: "handoff" });
    check("connect over the console → 201", granted.status === 201);
    check("connect body names agents, not ids", (await granted.json()).connection.from === "writer");

    const handed = await call("POST", "/agents/writer/connections/helper/handoff", { task: "summarize" });
    const handoffBody = await handed.json();
    check("handoff over the console → 200 with the callee's output", handed.status === 200 && handoffBody.output === "helper's answer");
    check("handoff body carries a runId and no Run row", typeof handoffBody.runId === "string" && handoffBody.run === undefined);

    const unauthorizedPull = await call("POST", "/agents/writer/connections/helper/summary", {});
    check("a handoff channel does not authorize a read-summary pull → 409", unauthorizedPull.status === 409);

    await call("POST", "/agents/writer/connections", { to: "helper", mode: "read-summary" });
    const pulled = await call("POST", "/agents/writer/connections/helper/summary", {});
    const summaryBody = await pulled.json();
    check("read-summary pull → 200 with counts and screened items", pulled.status === 200 && summaryBody.eligible === 1 && summaryBody.items.length === 1);
    check("no memory id crosses in a summary", !JSON.stringify(summaryBody).includes('"id"'));

    const withdrawn = await call("DELETE", "/agents/writer/connections/helper?mode=handoff");
    check("disconnect over the console → 200 revoked", withdrawn.status === 200 && (await withdrawn.json()).connection.status === "revoked");
    const afterRevoke = await call("POST", "/agents/writer/connections/helper/handoff", { task: "again" });
    check("a withdrawn channel refuses the next handoff → 409", afterRevoke.status === 409);

    const types = store.events.tail(writer.id, {}).map((e) => e.type);
    check("the caller's log records connection.created + handoff.completed", types.includes("connection.created") && types.includes("handoff.completed"));
  } finally {
    await running.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

// The cross-process store concurrency contract (#119) on the node:sqlite driver
// — the runtime that actually ships it. bun test never opens this driver.
async function part5ConcurrencyUnderDeno() {
  console.log(`\n[5] store concurrency under ${RUNTIME} — two processes, one database`);
  await concurrencyChecks({
    check,
    spawnArgv: (worker, args) => [Deno.execPath(), ["run", "-A", worker, ...args]],
    coreDist: join(ROOT, "packages", "core", "dist", "index.js"),
  });
}

await part1CliUnderDeno();
await part2ServerUnderDeno();
await part3DrainUnderDeno();
await part4ConsoleCollaborationUnderDeno();
await part5ConcurrencyUnderDeno();
console.log(`\nPASS — ${passed} checks green on ${RUNTIME}.`);
