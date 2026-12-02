import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeStartProbe } from "../providers/claude-start-probe.js";
import { configureTelemetry, flushTelemetry, readTelemetry } from "../telemetry.js";

async function stalled(run: (probe: ClaudeStartProbe) => void) {
  const state = await mkdtemp(join(tmpdir(), "gateway-start-probe-")); configureTelemetry(state, "test");
  const since = Date.now() - 1000; const probe = new ClaudeStartProbe(); run(probe);
  await flushTelemetry();
  return (await readTelemetry(state, since)).filter(event => event.event === "claude_start_stalled");
}

test("a start that printed nothing reports where it stalled, with stderr as labels only", async () => {
  const events = await stalled(probe => {
    probe.spawned(); probe.stderr("Error: connect ECONNRESET while refreshing oauth token sk-secret-value\n");
    probe.report("initialize_timeout", "waiting", false);
  });
  assert.equal(events.length, 1);
  const [event] = events as Array<Record<string, unknown>>;
  assert.deepEqual([event.reason, event.stage, event.toolServer, event.outputLines, event.stderrKinds], ["initialize_timeout", "no_output", "waiting", 0, "auth,network"]);
  assert.equal(typeof event.spawnMs, "number"); assert.equal(event.firstOutputMs, null);
  assert.ok(Number(event.stderrBytes) > 0);
  assert.doesNotMatch(JSON.stringify(event), /secret|ECONNRESET|oauth/, "no stderr text is recorded");
});

test("the stage follows the furthest point the start reached, and a finished start records nothing more", async () => {
  const [printed] = await stalled(probe => { probe.output(); probe.report("initialize_timeout", "waiting", false); }) as Array<Record<string, unknown>>;
  assert.deepEqual([printed.stage, printed.outputLines, printed.stderrKinds], ["output_before_tool_server", 1, "none"]);
  const [connected] = await stalled(probe => { probe.output(); probe.report("initialize_timeout", "connected", true); }) as Array<Record<string, unknown>>;
  assert.deepEqual([connected.stage, connected.exited], ["tool_server_connected", true]);
  const after = await stalled(probe => { probe.finish(); probe.stderr("lock held"); probe.output(); });
  assert.equal(after.length, 0);
});
