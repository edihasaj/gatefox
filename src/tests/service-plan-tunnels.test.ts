import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { addedTunnels } from "../service-plan-tunnels.js";
import { ServiceSupervisor } from "../service-supervisor.js";
import { serviceStatusPath, servicePlanPath, type ServiceComponent, type ServicePlan } from "../service-plan.js";
import { writePrivateJson } from "../config.js";
import { fixtureComponent, killFixturesAfterTests } from "./supervisor-fixture.js";

killFixturesAfterTests();

const ssh = (id: string, port: number): ServiceComponent => ({ id, kind: "tunnel", command: "/usr/bin/ssh", args: ["-N", "-L", `127.0.0.1:${port}:127.0.0.1:${port}`, "studio"], log: `/tmp/${id}.log` });
const base: ServicePlan = { version: 1, config: "/tmp/gateway.json", components: [{ id: "inference", kind: "inference", command: "/usr/bin/true", args: [], log: "/tmp/inference.log" }] };

test("a plan that only appends tunnels returns exactly those tunnels", () => {
  const next = { ...base, components: [...base.components, ssh("tunnel-mission", 4317)] };
  assert.deepEqual(addedTunnels(base, next), [ssh("tunnel-mission", 4317)]);
});

test("any other plan change is left for the next service restart", () => {
  assert.equal(addedTunnels(base, base), undefined, "no change");
  assert.equal(addedTunnels(base, { ...base, components: [...base.components, { ...ssh("desktop", 1), kind: "desktop" }] }), undefined, "a new non-tunnel component");
  assert.equal(addedTunnels(base, { ...base, components: [{ ...base.components[0], args: ["--changed"] }, ssh("tunnel-a", 1)] }), undefined, "an existing component changed");
  assert.equal(addedTunnels(base, { ...base, sharedExecutors: true, components: [...base.components, ssh("tunnel-a", 1)] }), undefined, "a plan-wide setting changed");
  const two = { ...base, components: [...base.components, ssh("tunnel-a", 1)] };
  assert.equal(addedTunnels(two, base), undefined, "a removal");
});

async function until(predicate: () => Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 3000; attempt++) { if (await predicate()) return; await delay(20); }
  assert.fail("Service did not reach the expected state");
}

test("a running supervisor starts a tunnel added to its plan without touching the others, and adopts that plan", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-plan-tunnels-"));
  const first = fixtureComponent(directory, "tunnel-first", "tunnel", "setInterval(()=>{},1000)");
  const plan: ServicePlan = { version: 1, config: join(directory, "config.json"), components: [first] };
  await writePrivateJson(servicePlanPath(directory), plan);
  const supervisor = new ServiceSupervisor(plan, directory, 25);
  type Status = { planTunnelAdds?: boolean; components: Array<{ id: string; pid?: number; state: string }> };
  const read = async () => JSON.parse(await readFile(serviceStatusPath(directory), "utf8")) as Status;
  try {
    await supervisor.start();
    await until(async () => (await read()).components[0]?.state === "running");
    const before = (await read()).components[0].pid;
    assert.equal((await read()).planTunnelAdds, true, "status advertises in-place tunnel adds");
    assert.deepEqual(await supervisor.adoptPlanTunnels(), [], "an unchanged plan adds nothing");
    const added = fixtureComponent(directory, "tunnel-added", "tunnel", "setInterval(()=>{},1000)");
    await writePrivateJson(servicePlanPath(directory), { ...plan, components: [first, added] });
    assert.deepEqual(await supervisor.adoptPlanTunnels(), ["tunnel-added"]);
    await until(async () => (await read()).components.find(row => row.id === "tunnel-added")?.state === "running");
    assert.equal((await read()).components[0].pid, before, "the existing tunnel kept its process");
    assert.deepEqual(await supervisor.adoptPlanTunnels(), [], "the adopted plan is now the running plan");
    const desktop = fixtureComponent(directory, "desktop", "desktop", "");
    await writePrivateJson(servicePlanPath(directory), { ...plan, components: [first, added, desktop] });
    assert.deepEqual(await supervisor.adoptPlanTunnels(), [], "a new non-tunnel component waits for a restart");
  } finally { await supervisor.stop(); }
  assert.ok((await read()).components.every(row => row.state === "stopped"), "shutdown stops the added tunnel too");
});
