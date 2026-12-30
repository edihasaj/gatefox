import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AppServerRouter } from "../app-server-router.js";
import type { GatewayConfig } from "../config.js";
import { inheritWrapperCliPath } from "../node-repl-cli-path.js";

type ObjectValue = Record<string, unknown>;

const stateDirectory = "/Users/dev/.local/state/gateway";
const wrapper = `${stateDirectory}/desktop-wrapper-0123456789abcdef`;

/** The `node_repl` table ChatGPT writes at launch, trimmed to the keys this rewrite reads. */
const nodeRepl = (env: ObjectValue, envVars?: string[]): ObjectValue => ({
  keyPath: "mcp_servers.node_repl", mergeStrategy: "replace",
  value: { command: "/app/node_repl", args: [], env: { NODE_REPL_NODE_PATH: "/app/node", ...env }, ...(envVars ? { env_vars: envVars } : {}), startup_timeout_sec: 120 },
});

test("the gateway wrapper moves from node_repl's env into env_vars", () => {
  const params = { edits: [nodeRepl({ CODEX_CLI_PATH: wrapper }, ["CODEX_APP_RUNTIME_CLI_PATH"])], reloadUserConfig: true };
  assert.deepEqual(inheritWrapperCliPath("config/batchWrite", params, stateDirectory), {
    edits: [nodeRepl({}, ["CODEX_APP_RUNTIME_CLI_PATH", "CODEX_CLI_PATH"])], reloadUserConfig: true,
  });
  assert.deepEqual(inheritWrapperCliPath("config/value/write", nodeRepl({ CODEX_CLI_PATH: wrapper }), stateDirectory), nodeRepl({}, ["CODEX_CLI_PATH"]),
    "a table without env_vars gets one, and a value write is rewritten the same way");
  assert.deepEqual(inheritWrapperCliPath("config/batchWrite", { edits: [nodeRepl({ CODEX_CLI_PATH: wrapper }, ["CODEX_CLI_PATH"])] }, stateDirectory),
    { edits: [nodeRepl({}, ["CODEX_CLI_PATH"])] }, "an already listed variable is not listed twice");
});

test("a CLI path that is not the gateway wrapper is left as the caller wrote it", () => {
  for (const path of ["/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", `/elsewhere/desktop-wrapper-0123456789abcdef`, `${wrapper}-copy`]) {
    const params = { edits: [nodeRepl({ CODEX_CLI_PATH: path })] };
    assert.deepEqual(inheritWrapperCliPath("config/batchWrite", params, stateDirectory), params, path);
  }
  const otherServer = { edits: [{ ...nodeRepl({ CODEX_CLI_PATH: wrapper }), keyPath: "mcp_servers.other" }] };
  assert.deepEqual(inheritWrapperCliPath("config/batchWrite", otherServer, stateDirectory), otherServer, "only node_repl is rewritten");
  assert.deepEqual(inheritWrapperCliPath("config/batchWrite", { edits: "off" }, stateDirectory), { edits: "off" });
});

const folders: string[] = [];
after(async () => { await Promise.all(folders.map(folder => rm(folder, { recursive: true, force: true }))); });

test("the adapter forwards ChatGPT's node_repl write with the wrapper inherited", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-node-repl-"));
  folders.push(directory);
  const config: GatewayConfig = { version: 1, port: 3457, stateDirectory: directory, providers: [
    { id: "claude", type: "claude-subscription", label: "Claude", models: { "claude/model": "model" } },
  ] };
  const writes: ObjectValue[] = [];
  const router = new AppServerRouter(config, async (method, params) => {
    if (method === "model/list") return { data: [{ id: "native", model: "native", displayName: "Native", hidden: false }], nextCursor: null };
    if (method === "config/read") return { config: { model: "native", model_provider: "openai" }, origins: {}, layers: null };
    if (method === "config/batchWrite") writes.push(params);
    return { status: "ok" };
  });
  await router.initialize();
  const own = join(directory, "desktop-wrapper-0123456789abcdef");
  await router.request("config/batchWrite", { edits: [nodeRepl({ CODEX_CLI_PATH: own }, ["CODEX_APP_RUNTIME_CLI_PATH"])], reloadUserConfig: true });
  assert.deepEqual(writes, [{ edits: [nodeRepl({}, ["CODEX_APP_RUNTIME_CLI_PATH", "CODEX_CLI_PATH"])], reloadUserConfig: true }]);
});
