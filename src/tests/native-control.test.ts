import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { setTimeout as delay } from "node:timers/promises";
import { NativeControl, NativeControlTimeoutError } from "../native-control.js";
import { shortFolder } from "./short-folder.js";

test("native control forwards real status and reconnects after the relay restarts", { skip: process.platform === "win32", timeout: 10000 }, async () => {
  const folder = await shortFolder("gw-native-control-"); const home = folder.directory; await mkdir(join(home, "app-server-control"));
  const path = join(home, "app-server-control/app-server-control.sock");
  const events: Record<string, unknown>[] = []; let generation = 0;
  async function open() {
    const server = createServer(); const ws = new WebSocketServer({ server }); const current = ++generation;
    ws.on("connection", client => {
      client.send(JSON.stringify({ method: "remoteControl/status/changed", params: { status: "connected", environmentId: "original-machine", generation: current } }));
      client.on("message", data => {
        const request = JSON.parse(data.toString());
        client.send(JSON.stringify({ id: request.id, result: { status: "connected", environmentId: "original-machine", generation: current, echoed: request.params } }));
      });
    });
    server.listen(path); await once(server, "listening");
    return async () => { for (const client of ws.clients) client.terminate(); await new Promise<void>(resolve => ws.close(() => resolve())); await new Promise<void>(resolve => server.close(() => resolve())); };
  }
  let stop = await open(); const control = new NativeControl(home, async event => { events.push(event); });
  try {
    const first = await control.request("remoteControl/status/read", { opaque: "preserved" });
    assert.equal(first.environmentId, "original-machine"); assert.deepEqual(first.echoed, { opaque: "preserved" });
    await stop(); stop = await open();
    let next: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 30; attempt++) {
      await delay(100); try { next = await control.request("remoteControl/status/read", {}); if (next.generation === 2) break; } catch { /* waiting for the owned relay */ }
    }
    assert.equal(next?.generation, 2); assert.ok(events.some(event => (event.params as Record<string, unknown>).generation === 2));
  } finally { control.close(); await stop(); await folder.remove(); }
});

/**
 * A relay that accepts every socket and, on the connections `answers` allows, replies to requests; the others stay silent,
 * as a relay whose cloud call never returns does. It records how many sockets were opened and closed.
 */
async function wedgedRelay(home: string, answers: (connection: number) => boolean) {
  await mkdir(join(home, "app-server-control"));
  const server = createServer(); const ws = new WebSocketServer({ server }); let opened = 0; let closed = 0;
  ws.on("connection", client => {
    const connection = ++opened; client.on("close", () => { closed++; });
    client.on("message", data => { const request = JSON.parse(data.toString()); if (answers(connection)) client.send(JSON.stringify({ id: request.id, result: { connection } })); });
  });
  server.listen(join(home, "app-server-control/app-server-control.sock")); await once(server, "listening");
  return {
    counts: () => ({ opened, closed }),
    stop: async () => { for (const client of ws.clients) client.terminate(); await new Promise<void>(resolve => ws.close(() => resolve())); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

test("a relay that never answers fails the request with a typed error, is replaced, and the next request succeeds", { skip: process.platform === "win32", timeout: 15000 }, async () => {
  const folder = await shortFolder("gw-native-wedge-"); const reports: Error[] = [];
  const relay = await wedgedRelay(folder.directory, connection => connection > 1);
  const control = new NativeControl(folder.directory, async () => {}, { requestTimeoutMs: 150, report: error => reports.push(error) });
  try {
    const first = control.request("remoteControl/client/list", {}); const second = delay(50).then(() => control.request("remoteControl/client/list", {}));
    const outcomes = await Promise.allSettled([first, second]);
    assert.equal(outcomes[0].status, "rejected");
    const failure = (outcomes[0] as PromiseRejectedResult).reason;
    assert.ok(failure instanceof NativeControlTimeoutError); assert.equal(failure.message, "Native connected-machine control timed out");
    // A request waiting on the same connection is failed by the replacement, not left to time out on its own.
    assert.equal(outcomes[1].status, "rejected"); assert.match(String((outcomes[1] as PromiseRejectedResult).reason.message), /relay disconnected/);
    for (let i = 0; i < 50 && relay.counts().closed < 1; i++) await delay(20);
    assert.equal(relay.counts().closed, 1, "the wedged socket was terminated");
    let answer: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 60 && !answer; attempt++) { await delay(100); try { answer = await control.request("remoteControl/client/list", {}); } catch { /* reconnecting */ } }
    assert.equal(answer?.connection, 2, "a fresh connection answered"); assert.equal(relay.counts().opened, 2);
    assert.equal(reports.length, 1, "one report for the wedged connection"); assert.ok(reports[0] instanceof NativeControlTimeoutError);
  } finally { control.close(); await relay.stop(); await folder.remove(); }
});

test("each wedged connection reports its first timeout once", { skip: process.platform === "win32", timeout: 15000 }, async () => {
  const folder = await shortFolder("gw-native-wedge-"); const reports: Error[] = [];
  const relay = await wedgedRelay(folder.directory, () => false);
  const control = new NativeControl(folder.directory, async () => {}, { requestTimeoutMs: 100, report: error => reports.push(error) });
  try {
    // Requests sent together share one connection: the first timeout replaces it and reports once.
    const burst = await Promise.allSettled([1, 2, 3].map(() => control.request("remoteControl/client/list", {})));
    assert.ok(burst.every(outcome => outcome.status === "rejected")); assert.equal(reports.length, 1);
    // The replacement connection is a new incident and may report again.
    for (let attempt = 0; attempt < 60 && reports.length < 2; attempt++) { await delay(100); await control.request("remoteControl/client/list", {}).catch(() => undefined); }
    assert.equal(reports.length, 2); assert.equal(relay.counts().opened, 2);
  } finally { control.close(); await relay.stop(); await folder.remove(); }
});
