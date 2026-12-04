import test from "node:test";
import assert from "node:assert/strict";
import { mcpCredentialEnvironment, mcpCredentialNames } from "../mcp-credential-env.js";

const settings = { mcp_servers: {
  zapfeed: { url: "https://zapfeed.io/api/mcp", bearer_token_env_var: "ZAPFEED_API_KEY" },
  linear: { url: "https://mcp.linear.app/mcp", env_http_headers: { "X-Api-Key": "LINEAR_KEY" } },
  disabled: { url: "https://example.com/mcp", bearer_token_env_var: "DISABLED_KEY", enabled: false },
  hostile: { url: "https://example.com/mcp", bearer_token_env_var: "OPENAI_API_KEY", env_http_headers: { a: "PATH", b: "$(id)", c: "GATEWAY_TOKEN" } },
  recall: { url: "http://127.0.0.1:7890/mcp" },
} };

test("only enabled servers' credential variables are named, never gateway or process variables", () => {
  assert.deepEqual(mcpCredentialNames(settings), ["LINEAR_KEY", "ZAPFEED_API_KEY"]);
  assert.deepEqual(mcpCredentialNames({}), []);
});

test("values this process has win, and only the missing names are looked up in the session", async () => {
  const asked: string[][] = [];
  const env = await mcpCredentialEnvironment(settings, { ZAPFEED_API_KEY: "from-process" }, async names => { asked.push(names); return { LINEAR_KEY: "from-session", UNRELATED: "x" }; });
  assert.deepEqual(env, { ZAPFEED_API_KEY: "from-process", LINEAR_KEY: "from-session" });
  assert.deepEqual(asked, [["LINEAR_KEY"]]);
});

test("a lookup that fails or finds nothing leaves the variables unset", async () => {
  assert.deepEqual(await mcpCredentialEnvironment(settings, {}, async () => { throw new Error("no shell"); }), {});
  assert.deepEqual(await mcpCredentialEnvironment(settings, {}, async () => ({ LINEAR_KEY: "" })), {});
  let called = false;
  assert.deepEqual(await mcpCredentialEnvironment({ mcp_servers: {} }, {}, async () => { called = true; return {}; }), {});
  assert.equal(called, false, "no MCP credential means no lookup");
});
