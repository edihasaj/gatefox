import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineUnavailableError, RequestTimeoutError, requestTimedOut } from "../app-server-connection.js";
import { sharedStartFailure } from "../app-server-backends-create.js";
import { operationalStartFailure } from "../shim-session.js";
import { reportException, startErrorReports } from "../error-report.js";
import { rpcRejection } from "../rpc-rejection.js";

type Report = { where: string; type: string; value: string };

/**
 * The scrubbed reporter with its posts captured instead of sent: the reporter posts with `fetch`, so a stub records each
 * exception without a listener. Reports post in the background; `settle` waits out any that were started.
 */
async function collector(): Promise<{ reports: Report[]; settle(): Promise<void>; close(): Promise<void> }> {
  const reports: Report[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const event = JSON.parse(String(init?.body)) as { tags: { where: string }; exception: { values: Array<{ type: string; value: string }> } };
    reports.push({ where: event.tags.where, type: event.exception.values[0].type, value: event.exception.values[0].value });
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const state = await mkdtemp(join(tmpdir(), "gw-start-timeout-"));
  await writeFile(join(state, "glitchtip.dsn"), "http://fixture@127.0.0.1:9/1", { mode: 0o600 });
  process.env.GATEWAY_ERROR_REPORTS = "on";
  startErrorReports(state, "test");
  return {
    reports,
    // A post that was started is awaited; an absent report is told from a late one by giving it a turn of the loop.
    async settle() { await new Promise(resolve => setTimeout(resolve, 100)); await new Promise(resolve => setTimeout(resolve, 100)); },
    async close() { globalThis.fetch = original; await rm(state, { recursive: true, force: true }); },
  };
}

// The shared-executor start re-wrapped every failure into a plain Error, so a request timeout its engine connection had
// already reported came back as an unexpected start failure and reached the reporter a second time.
test("a shared-executor start that times out keeps the timeout typed, so it is reported once", { timeout: 30000 }, async () => {
  const sink = await collector();
  try {
    // What the connection hands the start when the host or engine stops answering: reported once, here as its own.
    const timeout = requestTimedOut({ reported: false }, "native/acquire", { transport: "socket" });
    const failure = sharedStartFailure(timeout) as RequestTimeoutError & { code?: number };
    assert.ok(failure instanceof RequestTimeoutError, String(failure));
    assert.equal(failure.message, "Codex app-server request timed out", "clients see the same text");
    assert.equal(failure.code, -32001, "and the same client error code");
    assert.equal(rpcRejection("native/acquire", failure), "engine_timeout", "and the same rejection class");
    assert.equal(operationalStartFailure(failure), true, "the start sees what its connection already reported");
    // This is the line an adapter start runs (src/shim-session.ts); the report it skips used to be the duplicate.
    if (!operationalStartFailure(failure)) reportException(failure, "adapter_start");
    assert.equal(operationalStartFailure(new Error(timeout.message)), false, "what the old re-wrap looked like to the start");
    await sink.settle();
    assert.deepEqual(sink.reports.map(report => [report.where, report.value]), [["engine_timeout", "Codex app-server request timed out"]], JSON.stringify(sink.reports));
  } finally { await sink.close(); }
});

test("the shared-executor start failure keeps the engine types and the text of everything else", { timeout: 30000 }, async () => {
  const sink = await collector();
  try {
    const unavailable = sharedStartFailure(new EngineUnavailableError("ENOENT", "Codex app-server socket failed")) as EngineUnavailableError & { code?: number };
    assert.ok(unavailable instanceof EngineUnavailableError, String(unavailable));
    assert.equal(unavailable.errno, "ENOENT"); assert.equal(unavailable.message, "Codex app-server socket failed");
    assert.equal(unavailable.code, -32001); assert.equal(operationalStartFailure(unavailable), true);

    const timedOut = sharedStartFailure(new RequestTimeoutError());
    assert.ok(timedOut instanceof RequestTimeoutError, String(timedOut));
    assert.equal(operationalStartFailure(timedOut), true);

    const unexpected = sharedStartFailure(new TypeError("Cannot read properties of undefined (reading 'models')")) as Error & { code?: number };
    assert.equal(unexpected instanceof RequestTimeoutError, false); assert.equal(unexpected instanceof EngineUnavailableError, false);
    assert.equal(unexpected.message, "Cannot read properties of undefined (reading 'models')", "an unexpected failure keeps its text");
    assert.equal(unexpected.code, -32001); assert.equal(operationalStartFailure(unexpected), false, "and stays reportable");

    const missing = sharedStartFailure("host went away") as Error & { code?: number };
    assert.equal(missing.message, "Shared native executor connection failed"); assert.equal(missing.code, -32001);
    // The mapping itself reports nothing, whatever it maps.
    await sink.settle();
    assert.deepEqual(sink.reports, [], JSON.stringify(sink.reports));
  } finally { await sink.close(); }
});
