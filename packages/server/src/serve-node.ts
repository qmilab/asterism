// Node-floor HTTP binding for the endpoint (Node 22+).
//
// The Bun path binds with `Bun.serve` (see `serve` in index.ts); off Bun this
// binds with `node:http` instead. Both wrap the SAME runtime-neutral
// `handleRequest`, which is written against the web-standard `Request`/`Response`
// — so the only job here is to bridge a Node `IncomingMessage`/`ServerResponse`
// to and from those web types. No routing, trust, or run logic lives here.
//
// Loaded lazily by `serve()` (a dynamic import on the off-Bun branch), so the Bun
// path never pulls `node:http`.

import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { Readable } from "node:stream";
import type { RunningServer } from "./index.js";

// `duplex` is required when a Request carries a streamed body, but some
// `@types/node` 20.x releases omit it from `RequestInit`. Declare the field we set.
interface StreamRequestInit extends RequestInit {
  duplex?: "half";
}

/** Bridge a Node request into the web-standard `Request` that `handleRequest` expects. */
function toWebRequest(req: IncomingMessage, boundHost: string): Request {
  const method = req.method ?? "GET";
  // `handleRequest` does `new URL(req.url)`, so it needs an absolute URL. Prefer
  // the client's Host header; fall back to the interface we bound.
  const url = `http://${req.headers.host ?? boundHost}${req.url ?? "/"}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) for (const v of value) headers.append(key, v);
    else headers.set(key, value);
  }

  const init: StreamRequestInit = { method, headers };
  // GET/HEAD never carry a body; for the rest, stream the socket in so a large
  // body is not buffered into memory before the handler reads it.
  if (method !== "GET" && method !== "HEAD") {
    init.body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
    init.duplex = "half";
  }
  return new Request(url, init);
}

/**
 * Write a web-standard `Response` back over the Node `ServerResponse`, STREAMING
 * the body rather than buffering it. Streaming is load-bearing for SSE: each
 * `event:`/`data:` frame must flush to the client as the run produces it, not
 * after the run settles.
 */
function writeWebResponse(res: ServerResponse, web: Response): void {
  const headers: Record<string, string> = {};
  web.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(web.status, headers);

  if (web.body === null) {
    res.end();
    return;
  }

  const body = Readable.fromWeb(web.body as ReadableStream<Uint8Array>);
  // If the CLIENT hangs up (closes an SSE connection early), stop pulling from the
  // source stream. This is per-connection cleanup only; it does not affect shutdown.
  res.on("close", () => body.destroy());
  body.on("error", () => res.destroy());
  body.pipe(res);
}

/**
 * Bind the endpoint with `node:http` and start listening. Mirrors the Bun
 * `serve()` shape: resolves once listening, reporting the OS-assigned port (so
 * port 0 works) and a `stop()` that drains and shuts the socket down.
 */
export function serveNode(
  opts: { port: number; hostname: string },
  handler: (req: Request) => Promise<Response>,
): Promise<RunningServer> {
  // Every open connection, how many requests on it are still being answered, and the
  // reply to the newest of them.
  // Shutdown closes each one as its own count reaches zero, rather than asking the
  // server to close the idle ones: that misses a connection busy at that moment, and
  // node's idea of idle leaves out a connection that never sent a request (on Node 22
  // and 24) while including one whose reply is written but not yet delivered.
  const connections = new Map<Socket, { unanswered: number; newest?: ServerResponse }>();
  let stopping = false;

  const server = createServer((req, res) => {
    const socket = req.socket;
    const connection = connections.get(socket);
    if (connection) {
      connection.unanswered += 1;
      connection.newest = res;
    }
    // "close" follows a delivered response and an abandoned one alike.
    res.on("close", () => {
      if (!connection) return;
      connection.unanswered -= 1;
      // The count, not the event, decides: a client may have sent its next request
      // without waiting for this answer, and that one is still to be answered.
      if (stopping && connection.unanswered === 0) socket.destroySoon();
    });
    // Tell the client when this answer is the connection's last. One that reused it
    // would have its request cut off, unable to tell whether the run it asked for had
    // started; one that knows opens a new connection and is plainly refused. Replies
    // go out in the order the requests came in, so the last is the newest request's,
    // whichever is ready first.
    const announceClose = () => {
      if (stopping && connection?.newest === res) res.setHeader("connection", "close");
    };

    // Nothing starts once shutdown has begun. New connections are already refused, and
    // a request arriving on an open one is refused too: its run could outlast the
    // connection, and a client that kept sending them could put off stopping for good.
    // The client may see the connection close instead of this reply, if the one ahead
    // of it had already been announced as the last.
    if (stopping) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8", connection: "close" });
      res.end(JSON.stringify({ error: "The server is shutting down." }));
      return;
    }

    void (async () => {
      try {
        const answer = await handler(toWebRequest(req, opts.hostname));
        announceClose();
        writeWebResponse(res, answer);
      } catch {
        // `handleRequest` catches its own errors and answers with a Response, so a
        // throw here is a last-resort failure building the Request or writing the
        // head — answer with the same generic 500 the buffered path uses.
        if (!res.headersSent) {
          announceClose();
          res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        }
        res.end(JSON.stringify({ error: "Internal server error." }));
      }
    })();
  });

  server.on("connection", (socket: Socket) => {
    connections.set(socket, { unanswered: 0 });
    socket.on("close", () => connections.delete(socket));
  });

  return new Promise<RunningServer>((resolve, reject) => {
    server.on("error", reject);
    server.listen(opts.port, opts.hostname, () => {
      server.removeListener("error", reject);
      const boundPort = (server.address() as AddressInfo).port;
      resolve({
        port: boundPort,
        hostname: opts.hostname,
        url: `http://${opts.hostname}:${boundPort}`,
        // Graceful shutdown. `close()` stops accepting new connections and resolves
        // once every open one is gone. A connection with a request still being
        // answered stays until that answer is delivered, which covers BOTH buffered
        // runs and SSE runs: an SSE response's lifetime is bounded by its run
        // settling — the producer always ends with `controller.close()` — so it
        // drains like any other request rather than being force-closed while its
        // `executeRun` is still writing. The caller (the CLI) tears down the store
        // only after stop() resolves.
        //
        // Every other connection is closed here, or as soon as its last answer is
        // delivered: a client that keeps its connection open for reuse, or that
        // opened one and never sent anything, has nothing to wait for. (A genuinely
        // hung run blocks graceful stop, as it would a buffered one; the CLI's second
        // interrupt forces exit.)
        stop: () =>
          new Promise<void>((done) => {
            stopping = true;
            server.close(() => done());
            for (const [socket, { unanswered }] of connections) {
              if (unanswered === 0) socket.destroySoon();
            }
          }),
      });
    });
  });
}
