import { spawn } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import type { GatewayConfig, ProviderConfig } from "../config.js";
import { accessToken, ChatGPTLoginRequired, readCredentials } from "../auth/chatgpt.js";
import { gatewayOwnedCredential } from "../app-management/mutations.js";
import { adoptClaudeFallbackCredentials, claudeKeychainService, runSecurity, type SecurityRunner } from "../providers/claude-keychain.js";
import { claudeEnvironment } from "../providers/claude-environment.js";
import { claudeAuthenticationFailure } from "../providers/claude-auth.js";
import { providerCommand } from "../provider-tool-runtime.js";
import { hasGrokLogin } from "../providers/grok-home.js";
import { hasGeminiLogin } from "../providers/gemini-home.js";
import { antigravityCommand, antigravityEnv, antigravityTokenFile, hasAntigravityLogin } from "../providers/antigravity-home.js";

/**
 * One account's sign-in, as far as a background check can tell without spending model quota on a healthy
 * account. `unknown` never notifies: a network outage, a locked Keychain or a sleeping Mac is not a lost login.
 */
export type AccountCheck = { state: "ok" | "login_needed" | "unknown"; reason: string };

export interface CheckOptions {
  /** The Mac has been awake for a whole interval, so a single-use refresh token may be spent. */
  awake: boolean;
  /** A real request reported a definite lost sign-in that has not been cleared since. */
  suspect: boolean;
  now?: number;
  security?: SecurityRunner;
  ping?: (provider: ProviderConfig) => Promise<AccountCheck>;
  pingGemini?: (provider: ProviderConfig) => Promise<AccountCheck>;
  refreshCodex?: (path: string) => Promise<unknown>;
}

/** Logins nobody used for this long are kept alive before their refresh token can age out. */
export const idleKeepAliveMs = 3 * 86_400_000;

export async function checkAccount(config: GatewayConfig, provider: ProviderConfig, options: CheckOptions): Promise<AccountCheck> {
  switch (provider.type) {
    case "codex-subscription": return checkCodex(config, provider, options);
    case "claude-subscription": return checkClaude(provider, options);
    case "grok-subscription": return await hasGrokLogin(provider.grokHome) ? ok("present") : lost("no_login");
    // An Antigravity account keeps its login in its own token file, not the Gemini CLI's credential file.
    case "gemini-subscription": return provider.geminiCli === "antigravity" ? checkAntigravity(provider, options)
      : await hasGeminiLogin(provider.geminiHome) ? ok("present") : lost("no_login");
    // Copilot and API keys have no background signal; only a real request can report them.
    default: return { state: "unknown", reason: "request_only" };
  }
}

const ok = (reason: string): AccountCheck => ({ state: "ok", reason });
const lost = (reason: string): AccountCheck => ({ state: "login_needed", reason });
const unknown = (reason: string): AccountCheck => ({ state: "unknown", reason });

async function checkCodex(config: GatewayConfig, provider: ProviderConfig, options: CheckOptions): Promise<AccountCheck> {
  if (!provider.credentialFile) return unknown("request_only");
  const credentials = await readCredentials(provider.credentialFile).catch(() => undefined);
  if (credentials === undefined) return unknown("unreadable");
  if (!credentials) return lost("no_login");
  if (!credentials.refresh_token) return lost("no_refresh_token");
  // A credential the native Codex app also rotates is never refreshed from here: two holders would spend it twice.
  if (!await gatewayOwnedCredential(config, provider)) return ok("external");
  const changed = await stat(provider.credentialFile).then(info => info.mtimeMs, () => 0);
  const idle = (options.now ?? Date.now()) - changed >= idleKeepAliveMs;
  if (!idle && !options.suspect) return ok("recent");
  if (!options.awake) return unknown("waiting_for_awake");
  try { await (options.refreshCodex ?? accessToken)(provider.credentialFile); return ok("refreshed"); }
  catch (error) { return error instanceof ChatGPTLoginRequired ? lost("refresh_rejected") : unknown("refresh_failed"); }
}

async function checkClaude(provider: ProviderConfig, options: CheckOptions): Promise<AccountCheck> {
  const adopted = await adoptClaudeFallbackCredentials(provider.authDirectory, { security: options.security });
  // Only macOS keeps the login in the Keychain; elsewhere the CLI's own file is the whole story.
  let expiresAt: number | undefined;
  if (process.platform === "darwin" && provider.authDirectory) {
    const service = claudeKeychainService(provider.authDirectory);
    const read = await (options.security ?? runSecurity)(["find-generic-password", "-a", userInfo().username, "-s", service, "-w"]);
    if (read.code === 44) return adopted === "keychain_unavailable" ? unknown("keychain_locked") : lost("no_login");
    if (read.code !== 0) return unknown("keychain_locked");
    try { const value = (JSON.parse(read.stdout) as { claudeAiOauth?: { expiresAt?: unknown } }).claudeAiOauth?.expiresAt; if (typeof value === "number") expiresAt = value; }
    catch { return unknown("unreadable"); }
  }
  // The CLI refreshes its access token (about eight hours) whenever it runs, so an expiry long past means nobody used it.
  const idle = expiresAt !== undefined && (options.now ?? Date.now()) - expiresAt >= idleKeepAliveMs;
  if (!idle && !options.suspect && adopted !== "adopted") return ok("recent");
  if (!options.awake) return unknown("waiting_for_awake");
  return (options.ping ?? pingClaude)(provider);
}

/** One tiny Haiku turn with no tools, settings or session: the CLI refreshes its own login on the way. */
export async function pingClaude(provider: ProviderConfig): Promise<AccountCheck> {
  const directory = await mkdtemp(join(tmpdir(), "gateway-account-watch-"));
  try {
    const command = await providerCommand("claude");
    const output = await new Promise<string>((resolve, reject) => {
      const child = spawn(command, ["--print", "Reply with OK.", "--model", "haiku", "--tools", "", "--setting-sources", "", "--strict-mcp-config",
        "--mcp-config", '{"mcpServers":{}}', "--no-session-persistence", "--output-format", "json", "--system-prompt", "Reply with OK."],
      { cwd: directory, env: claudeEnvironment(provider.authDirectory), stdio: ["ignore", "pipe", "ignore"] });
      let text = ""; child.stdout.setEncoding("utf8"); child.stdout.on("data", chunk => { if (text.length < 64 * 1024) text += chunk; });
      const timer = setTimeout(() => child.kill("SIGTERM"), 120_000);
      child.once("error", reject); child.once("close", () => { clearTimeout(timer); resolve(text); });
    });
    let result: Record<string, unknown>;
    try { result = JSON.parse(output) as Record<string, unknown>; } catch { return unknown("ping_unreadable"); }
    if (result.is_error !== true) return ok("ping");
    const failure = claudeAuthenticationFailure({ ...result, type: "result", error_code: result.error_code ?? (definiteLogin(result) ? "authentication_failed" : undefined) });
    const reason = failure?.upstream?.reason;
    return reason === "login_unavailable" || reason === "session_expired" || reason === "credential_revoked" ? lost(reason) : unknown("ping_failed");
  } catch { return unknown("ping_failed"); }
  finally { await rm(directory, { recursive: true, force: true }); }
}

const definiteLogin = (result: Record<string, unknown>) => typeof result.result === "string" && /not logged in|please run \/login|oauth|token/i.test(result.result);

/**
 * The Antigravity CLI renews its Google token whenever it talks to Google. An account whose token file nobody touched for
 * three days gets `agy models`, which renews and saves the token without spending model quota (checked 4 December 2026).
 */
async function checkAntigravity(provider: ProviderConfig, options: CheckOptions): Promise<AccountCheck> {
  if (!await hasAntigravityLogin(provider.geminiHome)) return lost("no_login");
  const changed = await stat(antigravityTokenFile(provider.geminiHome!)).then(info => info.mtimeMs, () => 0);
  const idle = (options.now ?? Date.now()) - changed >= idleKeepAliveMs;
  if (!idle && !options.suspect) return ok("recent");
  if (!options.awake) return unknown("waiting_for_awake");
  return (options.pingGemini ?? pingAntigravity)(provider);
}

export async function pingAntigravity(provider: ProviderConfig): Promise<AccountCheck> {
  try {
    const home = provider.geminiHome!; const command = await antigravityCommand();
    const { code, output } = await new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      const child = spawn(command, ["models"], { cwd: home, env: antigravityEnv(home), stdio: ["ignore", "pipe", "pipe"] });
      let text = ""; const add = (chunk: Buffer) => { if (text.length < 16 * 1024) text += chunk.toString("utf8"); };
      child.stdout.on("data", add); child.stderr.on("data", add);
      const timer = setTimeout(() => child.kill("SIGTERM"), 120_000);
      child.once("error", reject); child.once("close", status => { clearTimeout(timer); resolve({ code: status, output: text }); });
    });
    if (code === 0) return ok("ping");
    return /please sign in|not signed in|invalid_grant|token has been (expired|revoked)/i.test(output) ? lost("session_expired") : unknown("ping_failed");
  } catch { return unknown("ping_failed"); }
}
