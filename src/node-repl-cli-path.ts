/**
 * ChatGPT writes its `node_repl` MCP server into the native `config.toml` at every launch and plugin change,
 * replacing the whole table. It copies its own `CODEX_CLI_PATH` into that table's `env`, and under the adapter
 * that value is the gateway's desktop wrapper. ChatGPT 26.1120 and later refuse to open a Local Work chat while
 * `node_repl` holds a CLI path as a literal ("Local Work cannot use a REPL CLI path set in env"), and the app
 * would write the literal back at its next launch. This rewrites only that write: the wrapper path leaves
 * `env`, and `node_repl` inherits the variable through `env_vars`, the form the app accepts. The wrapper runs
 * every command except `app-server` with the original CLI, so `node_repl` behaves the same either way.
 */

import { isOwnWrapperPath } from "./desktop-wrapper-path.js";

type ObjectValue = Record<string, unknown>;
const isRecord = (value: unknown): value is ObjectValue => typeof value === "object" && value !== null && !Array.isArray(value);

const cliPathKey = "CODEX_CLI_PATH";
const nodeReplKeyPath = "mcp_servers.node_repl";

function inheritInEdit(edit: unknown, stateDirectory: string): unknown {
  if (!isRecord(edit) || edit.keyPath !== nodeReplKeyPath || !isRecord(edit.value) || !isRecord(edit.value.env)) return edit;
  const { [cliPathKey]: cliPath, ...env } = edit.value.env;
  if (typeof cliPath !== "string" || !isOwnWrapperPath(cliPath, stateDirectory)) return edit;
  const listed = Array.isArray(edit.value.env_vars) ? edit.value.env_vars : [];
  const envVars = listed.includes(cliPathKey) ? listed : [...listed, cliPathKey];
  return { ...edit, value: { ...edit.value, env, env_vars: envVars } };
}

/** The configuration write with the gateway wrapper moved from `node_repl`'s `env` into its `env_vars`. */
export function inheritWrapperCliPath(method: string, params: ObjectValue, stateDirectory: string): ObjectValue {
  if (method === "config/value/write") return inheritInEdit(params, stateDirectory) as ObjectValue;
  if (!Array.isArray(params.edits)) return params;
  return { ...params, edits: params.edits.map(edit => inheritInEdit(edit, stateDirectory)) };
}
