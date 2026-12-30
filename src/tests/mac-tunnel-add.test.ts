import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addTunnelComponent } from "../mac-tunnel-add.js";
import { readServicePlan, servicePlanPath, type ServicePlan } from "../service-plan.js";
import { writePrivateJson } from "../config.js";

const args = ["-N", "-T", "-L", "127.0.0.1:4317:127.0.0.1:4317", "studio"];
async function setup(): Promise<{ state: string; plan: ServicePlan }> {
  const state = await mkdtemp(join(tmpdir(), "gateway-tunnel-add-"));
  const plan: ServicePlan = { version: 1, config: join(state, "config.json"), components: [{ id: "inference", kind: "inference", command: "/usr/bin/true", args: [], log: join(state, "inference.log") }] };
  await writePrivateJson(servicePlanPath(state), plan);
  return { state, plan };
}
const running = (_state: string) => async () => ({ pid: process.pid, planTunnelAdds: true, components: [{ id: "tunnel-mission", state: "running", pid: 42 }] });

test("a service that cannot start added tunnels is refused before the plan changes", async () => {
  const { state, plan } = await setup();
  for (const status of [undefined, { pid: process.pid }, { pid: 2 ** 22 + 12345, planTunnelAdds: true }, { pid: process.pid, planTunnelAdds: true, stopping: true }]) {
    await assert.rejects(addTunnelComponent(state, plan, "mission", args, { status: async () => status, waitMs: 0 }), /update GateFox on this Mac/);
  }
  assert.deepEqual(await readServicePlan(state), plan);
});

test("the tunnel is appended to the plan with a backup, and the running service's start is reported", async () => {
  const { state, plan } = await setup();
  const result = await addTunnelComponent(state, plan, "mission", args, { status: running(state), waitMs: 0 });
  assert.equal(result.added, true); assert.equal(result.state, "running");
  const written = await readServicePlan(state);
  assert.deepEqual(written?.components.map(component => component.id), ["inference", "tunnel-mission"]);
  assert.deepEqual(written?.components[1], { id: "tunnel-mission", kind: "tunnel", command: "/usr/bin/ssh", args, log: join(state, "tunnel-mission.log") });
  assert.equal((await readdir(join(state, "service-backups"))).filter(name => name.startsWith("tunnel-added-mission-")).length, 1);
  const again = await addTunnelComponent(state, written!, "mission", args, { status: running(state), waitMs: 0 });
  assert.equal(again.added, false); assert.equal(again.alreadyPresent, true);
  await assert.rejects(addTunnelComponent(state, written!, "mission", ["-N", "-L", "127.0.0.1:9:127.0.0.1:9", "studio"], { status: running(state), waitMs: 0 }), /another endpoint/);
});

test("a plan that changed since it was read is not overwritten", async () => {
  const { state, plan } = await setup();
  await writePrivateJson(servicePlanPath(state), { ...plan, sharedExecutors: false });
  await assert.rejects(addTunnelComponent(state, plan, "mission", args, { status: running(state), waitMs: 0 }), /plan changed/);
});
