import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppServerRouter } from "../app-server-router.js";
import { DesktopCatalog } from "../desktop-catalog.js";
import { configureTelemetry } from "../telemetry.js";
import type { GatewayConfig } from "../config.js";

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): ObjectValue => value && typeof value === "object" && !Array.isArray(value) ? value as ObjectValue : {};

// ChatGPT 26.1120 (app.asar, webview fork helper): a side chat forks the parent with the parent's collaboration-mode
// model when it has one, and always with the whole configuration the renderer read through `config/read`. Through the
// adapter that read carries the gateway default model, so a native parent's side chat names a gateway alias only in
// `config.model`, next to the other configuration keys the renderer copied.
const sideChat = (config: ObjectValue): ObjectValue => ({ threadId: "parent", path: null, cwd: "/work", runtimeWorkspaceRoots: ["/work"],
  threadSource: "user", config, developerInstructions: "side chat", excludeTurns: true, ephemeral: true });
const copied = { model_reasoning_effort: "high", "features.request_permissions_tool": true };

async function fixture(parent: ObjectValue) {
  const root = await mkdtemp(join(tmpdir(), "gateway-side-chat-"));
  const state = join(root, "state"); const native = join(root, "native"); await mkdir(native, { recursive: true, mode: 0o700 });
  configureTelemetry(state, "test");
  const config: GatewayConfig = { version: 1, port: 1, stateDirectory: state, providers: [
    { id: "codex", type: "codex-subscription", label: "Codex 2", credentialFile: "unused", models: { "codex/model": "model" },
      modelMetadata: { "codex/model": { reasoningEfforts: ["low", "high"] } } },
  ] };
  const calls: Array<{ method: string; params: ObjectValue }> = [];
  const backend = async (method: string, params: ObjectValue): Promise<ObjectValue> => {
    calls.push({ method, params });
    if (method === "model/list") return { data: [{ id: "native", model: "native", displayName: "Native", hidden: false }], nextCursor: null };
    if (method === "thread/read") return { thread: { id: params.threadId, ...parent } };
    // The SDK runs the model the fork names, else the config's model, else the engine's configured default.
    if (method === "thread/fork") {
      const model = typeof params.model === "string" ? params.model : typeof object(params.config).model === "string" ? object(params.config).model : "native";
      return { thread: { id: "side", ephemeral: true }, model, modelProvider: params.modelProvider ?? "openai", serviceTier: null, reasoningEffort: "high" };
    }
    return {};
  };
  const catalog = new DesktopCatalog(config, [{ slug: "native", supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }] }], join(root, "desktop.json"));
  // No live discovery here: a request naming a gateway alias asks for a strict refresh, which the local catalog answers as the cached one.
  const source = { isNative: (model: string) => catalog.isNative(model), refresh: () => catalog.refresh(false) };
  const router = new AppServerRouter(config, backend, undefined, source as unknown as DesktopCatalog, native); await router.initialize();
  const sent = () => calls.filter(call => call.method === "thread/fork").at(-1)?.params;
  return { router, sent };
}

const switched = (error: unknown) => (error as { code?: number }).code === -32002 && /cannot change a loaded chat/.test(String((error as Error).message));

test("a native chat's side chat starts on the engine's default when only the copied configuration names a gateway model", async () => {
  const f = await fixture({ modelProvider: "openai", model: "native" });
  const result = await f.router.request("thread/fork", sideChat({ ...copied, model: "codex/model" }));
  assert.equal(result.model, "native", "the native configured default, as without the gateway");
  assert.deepEqual(f.sent(), sideChat(copied), "only the copied gateway default is dropped; nothing is added");
});

test("a gateway chat's side chat keeps the parent's gateway model when only the copied configuration names a native model", async () => {
  const f = await fixture({ modelProvider: "gatefox", model: "codex/model" });
  const result = await f.router.request("thread/fork", sideChat({ ...copied, model: "native" }));
  assert.equal(result.model, "codex/model");
  const sent = f.sent()!;
  assert.equal(sent.model, "codex/model");
  assert.equal(sent.modelProvider, "gatefox");
  assert.equal(Object.hasOwn(object(sent.config), "model"), false, "the native default does not reach the gateway engine");
  assert.equal(object(sent.config)["features.request_permissions_tool"], true, "the other copied keys pass through");
});

test("a fork that names the other kind of model itself is still refused", async () => {
  const native = await fixture({ modelProvider: "openai", model: "native" });
  await assert.rejects(native.router.request("thread/fork", { ...sideChat(copied), model: "codex/model" }), switched);
  const gateway = await fixture({ modelProvider: "gatefox", model: "codex/model" });
  await assert.rejects(gateway.router.request("thread/fork", { ...sideChat({ ...copied, model: "codex/model" }), model: "native" }), switched);
  assert.equal(gateway.sent(), undefined, "nothing reached the engine");
});

test("a copied default of the parent's own kind reaches the engine unchanged", async () => {
  const f = await fixture({ modelProvider: "openai", model: "native" });
  await f.router.request("thread/fork", sideChat({ ...copied, model: "native" }));
  assert.deepEqual(f.sent(), sideChat({ ...copied, model: "native" }));
});
