import test from "node:test";
import assert from "node:assert/strict";
import type { ExecutionHostClient } from "../execution-host-client.js";
import { SocketAppServerConnection } from "../socket-app-server-connection.js";
import { hostRunsInThisProcess } from "./in-process-host.js";
import { isolateExecutionRoots } from "./isolated-execution-roots.js";
import { alias, fixture } from "./shared-backend-fixture.js";

isolateExecutionRoots(); // The SDK rendezvous and host and native homes stay in this file's own folder.
hostRunsInThisProcess(); // This file's host runs inside the test process: see src/tests/in-process-host.ts.

// A reconnecting app asks about every chat in its sidebar at once, two requests per chat (thread/read and
// thread/attachment/list). Each unloaded chat needs a host lookup. The host answers 64 control requests at a time; the
// 65th used to close the adapter's whole control connection, so every lookup still waiting failed with "Codex app-server
// socket closed" (rpc_error engine_closed) and the sidebar took minutes to load.
test("a sidebar burst over many unloaded chats keeps the host control connection and answers every request", { timeout: 60000 }, async () => {
  const f = await fixture();
  try {
    // Three chats are loaded on the shared executor, so a second adapter finds them there; the rest are saved but unloaded.
    for (const id of ["loaded-0", "loaded-1", "loaded-2"]) await f.start(id);
    const saved = Array.from({ length: 100 }, (_, index) => `saved-${index}`);
    for (const id of saved) await f.save({ id, model: alias, modelProvider: "subscription_gateway" });
    const reconnected = await f.another();
    const ids = ["loaded-0", "loaded-1", "loaded-2", ...saved];
    const results = await Promise.allSettled(ids.flatMap(threadId => [
      reconnected.request("thread/read", { threadId, includeTurns: false }),
      reconnected.request("thread/attachment/list", { threadId }),
    ]));
    const failures = results.flatMap(result => result.status === "rejected" ? [String((result.reason as Error).message)] : []);
    assert.deepEqual([...new Set(failures)], [], "no request of the burst fails");
    const pool = (reconnected as unknown as { poolClient?: ExecutionHostClient }).poolClient;
    assert.ok(pool && !pool.closed, "the host kept this adapter's control connection");
  } finally { await f.clean(); }
});

// A read already sent when its gateway engine's connection closes used to fail with "Codex app-server is closed": the
// re-attach only ran for a request that found the engine closed before it was sent.
test("a chat read cut by its engine connection closing is asked again and answered after a re-attach", { timeout: 60000 }, async t => {
  const f = await fixture();
  const original = SocketAppServerConnection.prototype.request; let cut = 0; let writes = 0;
  // The peer goes away (the socket closes under the adapter), not an adapter-side stop.
  const drop = (connection: SocketAppServerConnection) => (connection as unknown as { socket: { terminate(): void } }).socket.terminate();
  SocketAppServerConnection.prototype.request = function (method, params, timeoutMs) {
    // The first read of the chat closes its engine connection while the read waits, as a host that retired the generation does.
    if (method === "thread/read" && (params as { threadId?: string }).threadId === "cut-read" && cut++ === 0) {
      const waiting = original.call(this, method, params, timeoutMs); drop(this); return waiting;
    }
    if (method === "turn/start" && (params as { threadId?: string }).threadId === "cut-read") writes++;
    return original.call(this, method, params, timeoutMs);
  };
  t.after(() => { SocketAppServerConnection.prototype.request = original; });
  try {
    await f.start("cut-read");
    const read = await f.backends.request("thread/read", { threadId: "cut-read", includeTurns: false });
    assert.equal((read.thread as { id?: string }).id, "cut-read");
    assert.equal(cut, 2, "the read was asked once more");
    // A request that can change the chat is never asked again: a cut turn/start keeps its error.
    SocketAppServerConnection.prototype.request = function (method, params, timeoutMs) {
      if (method === "turn/start") { writes++; const waiting = original.call(this, method, params, timeoutMs); drop(this); return waiting; }
      return original.call(this, method, params, timeoutMs);
    };
    await assert.rejects(f.backends.request("turn/start", { threadId: "cut-read", input: [] }), /Codex app-server socket closed/);
    assert.equal(writes, 1, "the cut turn/start was sent once");
  } finally { await f.clean(); }
});
