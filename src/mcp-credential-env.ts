import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const variable = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Names an engine's environment must never take from an MCP server's settings: gateway routing, identity and process basics. */
const reserved = new Set(["CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_HOME", "HOME", "PATH", "SHELL", "USER", "LOGNAME", "TMPDIR", "SSH_AUTH_SOCK"]);
const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/**
 * The environment variables an engine's MCP servers read credentials from: each enabled server's `bearer_token_env_var`
 * and the variable names in its `env_http_headers`. Only these names are ever looked up or passed on.
 */
export function mcpCredentialNames(settings: Record<string, unknown>): string[] {
  const names = new Set<string>();
  for (const server of Object.values(object(settings.mcp_servers)).map(object)) {
    if (server.enabled === false) continue;
    const candidates = [server.bearer_token_env_var, ...Object.values(object(server.env_http_headers))];
    for (const name of candidates) if (typeof name === "string" && variable.test(name) && !reserved.has(name) && !name.startsWith("GATEWAY_") && !name.startsWith("HARNESS_GATEWAY_")) names.add(name);
  }
  return [...names].sort();
}

/** Finds variables this process lacks in the user's session: launchd first, then a login shell, as a terminal would see them. */
export type SessionLookup = (names: string[]) => Promise<Record<string, string>>;

export const sessionLookup: SessionLookup = async names => {
  const found: Record<string, string> = {};
  for (const name of names) {
    const value = await exec("/bin/launchctl", ["getenv", name], { timeout: 2000 }).then(result => result.stdout.replace(/\n$/, ""), () => "");
    if (value) found[name] = value;
  }
  const missing = names.filter(name => !(name in found));
  if (!missing.length) return found;
  // The names are validated identifiers, so the script contains no caller text. A marker separates the values from
  // anything a profile prints. Values never reach a log.
  const marker = "__gatefox_mcp_env__";
  const script = `printf '%s\\0' ${JSON.stringify(marker)} ${missing.map(name => `"\${${name}-}"`).join(" ")}`;
  const shell = /^\/[A-Za-z0-9/_.-]+$/.test(process.env.SHELL || "") ? process.env.SHELL! : "/bin/zsh";
  try {
    const { stdout } = await exec(shell, ["-l", "-c", script], { timeout: 10_000, maxBuffer: 256 * 1024 });
    const parts = stdout.split("\0"); const start = parts.lastIndexOf(marker);
    if (start >= 0) missing.forEach((name, index) => { const value = parts[start + 1 + index]; if (value) found[name] = value; });
  } catch { /* A shell that fails leaves those variables unset, as before. */ }
  return found;
};

const cacheMs = 10 * 60_000;
let cached: { key: string; at: number; values: Record<string, string> } | undefined;

/**
 * The credential variables to add to an engine's environment. The GateFox service runs with launchd's minimal environment,
 * so a server registered with `bearer_token_env_var = "ZAPFEED_API_KEY"` used to connect without its key. Values already in
 * this process win; the rest come from the user's session, cached for ten minutes.
 */
export async function mcpCredentialEnvironment(settings: Record<string, unknown>, base: NodeJS.ProcessEnv = process.env, lookup: SessionLookup = sessionLookup, now = Date.now()): Promise<Record<string, string>> {
  const names = mcpCredentialNames(settings); const result: Record<string, string> = {};
  for (const name of names) if (base[name]) result[name] = base[name]!;
  const missing = names.filter(name => !(name in result));
  if (!missing.length) return result;
  const key = missing.join("\0");
  if (lookup === sessionLookup && cached?.key === key && now - cached.at < cacheMs) return { ...cached.values, ...result };
  const values = await lookup(missing).catch(() => ({} as Record<string, string>));
  const kept = Object.fromEntries(missing.filter(name => typeof values[name] === "string" && values[name]).map(name => [name, values[name]]));
  if (lookup === sessionLookup) cached = { key, at: now, values: kept };
  return { ...kept, ...result };
}
