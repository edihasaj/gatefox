import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket, { WebSocketServer } from "ws";
import { AppServerExitedError, ClientDisconnectedError, EngineUnavailableError, RequestTimeoutError, clientDeparted, type Message } from "../app-server-connection.js";
import { operationalStartFailure } from "../shim-session.js";
import { SocketAppServerConnection } from "../socket-app-server-connection.js";
import { startErrorReports } from "../error-report.js";
import { rpcRejection } from "../rpc-rejection.js";
import { shortFolder } from "./short-folder.js";

type Report = { where: string; type: string; value: string };
type Peer = { socket: WebSocket; message: Message };

/** A GlitchTip stand-in that records every exception the connection reports. */
async function collector(): Promise<{ reports: Report[]; settle(): Promise<void>; close(): Promise<void> }> {
  const reports: Report[] = [];
  const server: Server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const event = JSON.parse(Buffer.concat(chunks).toString()) as { tags: { where: string }; exception: { values: Array<{ type: string; value: string }> } };
    reports.push({ where: event.tags.where, type: event.exception.values[0].type, value: event.exception.values[0].value });
    response.writeHead(200).end("{}");
  });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const state = await mkdtemp(join(tmpdir(), "gw-sock-report-"));
  await writeFile(join(state, "glitchtip.dsn"), `http://fixture@127.0.0.1:${(server.address() as { port: number }).port}/1`, { mode: 0o600 });
  process.env.GATEWAY_ERROR_REPORTS = "on";
  startErrorReports(state, "test");
  return {
    reports,
    // Reports post in the background; a quiet period is how an absent report is told from a late one.
    async settle() { await delay(600); },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(state, { recursive: true, force: true }); },
  };
}

async function engine(onRequest: (peer: Peer) => void) {
  const folder = await shortFolder("gw-wsr-");
  const path = join(folder.directory, "rpc.sock");
  const server = createServer(); const wss = new WebSocketServer({ server });
  const sockets: WebSocket[] = []; const received: Peer[] = [];
  wss.on("connection", socket => {
    sockets.push(socket);
    socket.on("message", data => { const peer = { socket, message: JSON.parse(data.toString()) as Message }; received.push(peer); onRequest(peer); });
  });
  server.listen(path); await once(server, "listening"); await chmod(path, 0o600);
  return { path, received, async close() {
    for (const socket of sockets) socket.terminate();
    await new Promise<void>(resolve => wss.close(() => resolve()));
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await folder.remove();
  } };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 2000; i++) { if (check()) return; await delay(5); }
  assert.fail("Expected socket activity did not arrive");
}

const ended = [/^Codex app-server socket closed$/, /^Codex app-server is closed$/];

for (const [name, drop] of [["abrupt", (peer: Peer) => peer.socket.terminate()], ["normal 1000", (peer: Peer) => peer.socket.close(1000)]] as const) {
  test(`a peer that ends the connection (${name}) rejects every in-flight request with the typed error and reports nothing`, { skip: process.platform === "win32", timeout: 30000 }, async () => {
    const sink = await collector();
    const f = await engine(peer => { if (peer.message.method === "drop") drop(peer); });
    const connection = new SocketAppServerConnection(f.path, async () => {});
    try {
      const settled = Array.from({ length: 6 }, (_, index) => connection.request(index === 5 ? "drop" : "hang", {}, 20000).then(() => undefined, (error: unknown) => error));
      const errors = await Promise.all(settled);
      for (const error of errors) {
        assert.ok(error instanceof AppServerExitedError, "a lost connection is the typed error the request report site skips");
        assert.ok(ended.some(pattern => pattern.test((error as Error).message)), (error as Error).message);
      }
      // A request after the close fails the same way and with the old text.
      await assert.rejects(connection.request("later", {}), (error: unknown) => error instanceof AppServerExitedError && (error as Error).message === "Codex app-server is closed");
      await connection.exited; await sink.settle();
      assert.deepEqual(sink.reports, [], "the engine's end is not an exception; it is recorded once as engine_exit by its owner");
    } finally { connection.stop(); await connection.exited; await f.close(); await sink.close(); }
  });
}

test("a stop the adapter started rejects with the typed error and reports nothing", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const sink = await collector();
  const f = await engine(() => {});
  const connection = new SocketAppServerConnection(f.path, async () => {});
  try {
    const pending = Array.from({ length: 4 }, () => connection.request("hang", {}, 20000).then(() => undefined, (error: unknown) => error));
    await until(() => f.received.length === 4);
    connection.stop();
    for (const error of await Promise.all(pending)) { assert.ok(error instanceof AppServerExitedError); assert.equal((error as Error).message, "Codex app-server is closed"); }
    await connection.exited; await sink.settle();
    assert.deepEqual(sink.reports, []);
  } finally { connection.stop(); await connection.exited; await f.close(); await sink.close(); }
});

test("an invalid frame from the engine reports one exception for the connection, not one per in-flight request", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const sink = await collector();
  const f = await engine(peer => { if (peer.message.method === "garble") peer.socket.send("{not json"); });
  const connection = new SocketAppServerConnection(f.path, async () => {});
  try {
    const pending = [...Array.from({ length: 5 }, () => connection.request("hang", {}, 20000)), connection.request("garble", {}, 20000)]
      .map(request => request.then(() => undefined, (error: unknown) => error));
    const errors = await Promise.all(pending);
    for (const error of errors) {
      assert.ok(error instanceof AppServerExitedError);
      assert.equal((error as Error).message, "Codex app-server returned invalid JSON");
    }
    await connection.exited; await sink.settle();
    assert.equal(sink.reports.length, 1, JSON.stringify(sink.reports));
    assert.equal(sink.reports[0].where, "engine_socket");
    assert.equal(sink.reports[0].value, "Codex app-server returned invalid JSON");
  } finally { connection.stop(); await connection.exited; await f.close(); await sink.close(); }
});

test("a send queue that overflows reports once for the connection and fails each send with the typed error", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const sink = await collector();
  const f = await engine(() => {});
  const connection = new SocketAppServerConnection(f.path, async () => {});
  try {
    // The connection is still opening, so these frames wait in the bounded queue.
    for (let index = 0; index < 256; index++) connection.send({ method: "note" });
    for (let attempt = 0; attempt < 3; attempt++) {
      assert.throws(() => connection.send({ method: "note" }), (error: unknown) => error instanceof AppServerExitedError && (error as Error).message === "Codex app-server socket send queue is full");
    }
    await sink.settle();
    assert.equal(sink.reports.length, 1, JSON.stringify(sink.reports));
    assert.deepEqual([sink.reports[0].where, sink.reports[0].value], ["engine_socket", "Codex app-server socket send queue is full"]);
  } finally { connection.stop(); await connection.exited; await f.close(); await sink.close(); }
});

test("the lost-connection texts keep their engine_closed classification", () => {
  for (const message of ["Codex app-server socket closed", "Codex app-server is closed", "Codex app-server socket is not open", "Codex app-server socket failed", "Codex app-server socket send failed"]) {
    assert.equal(rpcRejection("turn/start", new AppServerExitedError(message)), "engine_closed", message);
  }
  assert.equal(rpcRejection("turn/start", new Error("Codex app-server request timed out")), "engine_timeout");
});

// HARNESS-GATEWAY-S, -P and -14: a restarting engine whose socket is missing or refuses the connection was reported as
// "Codex app-server socket failed", once by the connection and again by the adapter start, because the socket error's
// code was discarded before the start's operational filter could see it.
test("an engine socket that is missing fails each request as an unavailable engine and reports nothing", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const sink = await collector();
  const folder = await shortFolder("gw-wsm-");
  const connection = new SocketAppServerConnection(join(folder.directory, "missing.sock"), async () => {});
  try {
    const error = await connection.request("initialize", {}, 20000).then(() => undefined, (failure: unknown) => failure);
    assert.ok(error instanceof EngineUnavailableError, String(error));
    assert.equal((error as EngineUnavailableError).errno, "ENOENT");
    assert.equal((error as Error).message, "Codex app-server socket failed", "clients see the same text");
    assert.equal(rpcRejection("turn/start", error), "engine_closed");
    assert.equal(operationalStartFailure(error), true, "an adapter start does not report it either");
    await connection.exited; await sink.settle();
    assert.deepEqual(sink.reports, []);
  } finally { connection.stop(); await connection.exited; await folder.remove(); await sink.close(); }
});

test("other socket errors stay reportable and are not mistaken for an unavailable engine", () => {
  assert.equal(EngineUnavailableError.fromSocketError(Object.assign(new Error("x"), { code: "ECONNREFUSED" }))?.errno, "ECONNREFUSED");
  assert.equal(EngineUnavailableError.fromSocketError(Object.assign(new Error("x"), { code: "EACCES" })), undefined);
  assert.equal(EngineUnavailableError.fromSocketError(new Error("Invalid WebSocket frame")), undefined);
  assert.equal(operationalStartFailure(new AppServerExitedError("Codex app-server socket failed")), false);
});

// HARNESS-GATEWAY-M and -N: forwarding an engine notification to a desktop client that had already closed its socket or
// pipe reported "Unix client disconnected" and "write EPIPE" as engine_message exceptions.
test("a client that left before a message reached it is not reported; any other forwarding failure is", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const sink = await collector();
  const failures = [new ClientDisconnectedError(), Object.assign(new Error("write EPIPE"), { code: "EPIPE" }), new Error("forwarding broke")];
  const f = await engine(peer => { if (peer.message.method === "notify") for (let index = 0; index < failures.length; index++) peer.socket.send(JSON.stringify({ method: "note", params: { index } })); });
  let handled = 0;
  const connection = new SocketAppServerConnection(f.path, async message => { handled++; throw failures[(message.params as { index: number }).index]; });
  try {
    connection.send({ method: "notify" });
    await until(() => handled === failures.length);
    await sink.settle();
    assert.deepEqual(sink.reports.map(report => [report.where, report.value]), [["engine_message", "forwarding broke"]]);
    assert.equal(clientDeparted(Object.assign(new Error("x"), { code: "ERR_STREAM_DESTROYED" })), true);
    assert.equal(clientDeparted(new Error("Unix client disconnected")), false, "only the typed error or a broken-pipe code counts");
  } finally { connection.stop(); await connection.exited; await f.close(); await sink.close(); }
});

// HARNESS-GATEWAY-6 and -18: one engine connection that stopped answering left every request on it waiting for the same
// limit, and each timeout was reported at the request site: 44 exceptions in one second from a single adapter.
test("requests that time out together on one connection report one exception and each fail with the same text", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const sink = await collector();
  const f = await engine(() => {});
  const connection = new SocketAppServerConnection(f.path, async () => {});
  try {
    const methods = ["thread/attachment/list", "thread/read", "thread/queue/list", "thread/attachment/list"];
    const failures = await Promise.all(methods.map(method => connection.request(method, {}, 150).then(() => undefined, (failure: unknown) => failure)));
    for (const failure of failures) {
      assert.ok(failure instanceof RequestTimeoutError, String(failure));
      assert.equal((failure as Error).message, "Codex app-server request timed out", "clients see the same text");
      assert.equal(rpcRejection("thread/read", failure), "engine_timeout");
      assert.equal(operationalStartFailure(failure), true, "an adapter start does not report it a second time");
    }
    await sink.settle();
    assert.equal(sink.reports.length, 1, JSON.stringify(sink.reports));
    assert.deepEqual([sink.reports[0].where, sink.reports[0].value], ["engine_timeout", "Codex app-server request timed out"]);
  } finally { connection.stop(); await connection.exited; await f.close(); await sink.close(); }
});

test("a request that is answered in time reports nothing, and a lost connection is still not a timeout", { skip: process.platform === "win32", timeout: 30000 }, async () => {
  const sink = await collector();
  const f = await engine(peer => peer.socket.send(JSON.stringify({ id: peer.message.id, result: {} })));
  const connection = new SocketAppServerConnection(f.path, async () => {});
  try {
    await connection.request("thread/read", {}, 5000);
    await sink.settle();
    assert.deepEqual(sink.reports, []);
    assert.equal(new AppServerExitedError("Codex app-server socket closed") instanceof RequestTimeoutError, false);
  } finally { connection.stop(); await connection.exited; await f.close(); await sink.close(); }
});
