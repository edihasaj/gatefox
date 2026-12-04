import { spawn, type ChildProcess } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ProviderConfig } from "./config.js";
import { signIn, readCredentials } from "./auth/chatgpt.js";
import { accountEmail } from "./availability/quota.js";
import { claudeEnvironment } from "./providers/claude-environment.js";
import { adoptClaudeFallbackCredentials } from "./providers/claude-keychain.js";
import { antigravityLoginPiped } from "./providers/antigravity-home.js";
import { providerCommand } from "./provider-tool-runtime.js";

/**
 * Signing in an account on an unattended Mac from the Mac you are using. The server runs the provider's own
 * browser sign-in and reports the link and its loopback callback port; this Mac opens the link and forwards
 * that port over SSH, so the browser's redirect reaches the server's waiting sign-in. Nothing is pasted, and
 * no token ever crosses to this Mac: only the one-time authorization code travels, inside the tunnel.
 */
export type RemoteLoginEvent =
  | { event: "open"; url: string; port: number }
  /** A sign-in whose browser shows a code instead of returning to this Mac: the laptop sends the code back on stdin. */
  | { event: "paste"; url: string }
  | { event: "done"; email?: string }
  | { event: "error"; message: string };

const idPattern = /^[A-Za-z0-9._-]{1,128}$/;
const emailPattern = /^[^\s@'"\\$`]+@[^\s@'"\\$`]+\.[^\s@'"\\$`]+$/;
const hostPattern = /^[A-Za-z0-9._@:-]{1,255}$/;

/** The loopback port a sign-in link sends the browser back to, or undefined when it is not one. */
export function callbackPort(url: string): number | undefined {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return; }
  if (parsed.protocol !== "https:") return;
  const redirect = parsed.searchParams.get("redirect_uri");
  if (!redirect) return;
  try {
    const target = new URL(redirect);
    if (target.protocol !== "http:" || !["localhost", "127.0.0.1"].includes(target.hostname)) return;
    const port = Number(target.port);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : undefined;
  } catch { return; }
}

/** A Google sign-in link for Antigravity, and nothing else: the laptop opens only this. */
export function googleSignInLink(url: string): boolean {
  try { const parsed = new URL(url); return parsed.protocol === "https:" && parsed.hostname === "accounts.google.com" && parsed.pathname.startsWith("/o/oauth2/"); }
  catch { return false; }
}

/** Server half: run the account's sign-in and report each step as one JSON line. */
export async function serveRemoteLogin(provider: ProviderConfig, expectedEmail: string | undefined,
  emit: (event: RemoteLoginEvent) => void, signal?: AbortSignal, readCode?: () => Promise<string>): Promise<void> {
  if (expectedEmail !== undefined && !emailPattern.test(expectedEmail)) throw new Error("Requested account email is invalid");
  if (provider.type === "codex-subscription") {
    if (!provider.credentialFile) throw new Error(`${provider.id}: no GateFox credential to sign in`);
    // Without an explicit address the account already signed in here is the only one accepted.
    const expected = expectedEmail ?? (await readCredentials(provider.credentialFile).catch(() => null))?.email;
    await signIn(provider.credentialFile, provider.agentName || "GateFox", url => {
      const port = callbackPort(url); if (!port) throw new Error("Sign-in link has no loopback callback");
      emit({ event: "open", url, port });
    }, signal, expected || undefined);
    emit({ event: "done", email: await accountEmail(provider) }); return;
  }
  if (provider.type === "claude-subscription") { await claudeRemoteLogin(provider, expectedEmail, emit, signal); return; }
  if (provider.type === "gemini-subscription" && provider.geminiCli === "antigravity" && provider.geminiHome) {
    // Google sends the browser to a page that shows a code, so nothing can be tunnelled; the code comes back on stdin.
    if (!readCode) throw new Error(`${provider.id}: Gemini remote sign-in needs the code channel`);
    const email = await antigravityLoginPiped(provider.geminiHome, { signal, expectedEmail,
      onUrl: url => { if (!googleSignInLink(url)) throw new Error("Antigravity offered an unexpected sign-in link"); emit({ event: "paste", url }); },
      code: readCode });
    emit({ event: "done", email }); return;
  }
  throw new Error(`${provider.id}: remote sign-in supports Claude, Codex and Antigravity Gemini accounts; sign in to ${provider.type} on that Mac`);
}

async function claudeRemoteLogin(provider: ProviderConfig, expectedEmail: string | undefined, emit: (event: RemoteLoginEvent) => void, signal?: AbortSignal): Promise<void> {
  const expected = (expectedEmail ?? await accountEmail(provider))?.toLowerCase();
  const directory = await mkdtemp(join(tmpdir(), "gateway-remote-login-"));
  let child: ChildProcess | undefined;
  try {
    // The CLI hands its automatic, loopback-callback link to $BROWSER; this script only records it.
    const urlFile = join(directory, "url"); const browser = join(directory, "browser.sh");
    await writeFile(browser, `#!/bin/sh\nprintf '%s\\n' "$1" > '${urlFile}'\n`, { mode: 0o700 }); await chmod(browser, 0o700);
    const command = await providerCommand("claude");
    child = spawn(command, ["auth", "login", ...(expected ? ["--email", expected] : [])],
      { env: { ...claudeEnvironment(provider.authDirectory), BROWSER: browser }, stdio: ["pipe", "ignore", "ignore"] });
    const exited = new Promise<number | null>(resolve => child!.once("close", code => resolve(code)));
    const abort = () => child?.kill("SIGTERM"); signal?.addEventListener("abort", abort, { once: true });
    let url: string | undefined;
    for (let waited = 0; !url && waited < 60_000; waited += 250) {
      url = (await readFile(urlFile, "utf8").catch(() => "")).trim() || undefined;
      if (!url) { if (child.exitCode !== null) break; await new Promise(resolve => setTimeout(resolve, 250)); }
    }
    const port = url ? callbackPort(url) : undefined;
    if (!url || !port) { child.kill("SIGTERM"); throw new Error("Claude did not offer a browser sign-in link"); }
    emit({ event: "open", url, port });
    const timer = setTimeout(() => child?.kill("SIGTERM"), 15 * 60_000);
    const code = await exited; clearTimeout(timer); signal?.removeEventListener("abort", abort);
    if (code !== 0) throw new Error("Claude sign-in did not complete");
    const actual = (await accountEmail(provider))?.toLowerCase();
    if (expected && actual && actual !== expected) {
      // The browser may hold another account; that login is undone before anything uses it.
      await new Promise<void>(resolve => { const out = spawn(command, ["auth", "logout"], { env: claudeEnvironment(provider.authDirectory), stdio: "ignore" }); out.once("close", () => resolve()); out.once("error", () => resolve()); });
      throw new Error(`${provider.id}: signed in as ${actual}, not ${expected}; that login was signed out. Sign in again with ${expected}.`);
    }
    // Over SSH the Keychain is usually locked; the service moves the saved file in before it next runs Claude.
    await adoptClaudeFallbackCredentials(provider.authDirectory);
    emit({ event: "done", email: actual });
  } finally {
    if (child && child.exitCode === null) child.kill("SIGTERM");
    await rm(directory, { recursive: true, force: true });
  }
}

/** The command the laptop runs on the server; every value is validated, so nothing needs a shell escape. */
export function remoteLoginCommand(providerId: string, expectedEmail?: string): string {
  if (!idPattern.test(providerId)) throw new Error("Account ID is invalid");
  if (expectedEmail !== undefined && !emailPattern.test(expectedEmail)) throw new Error("Requested account email is invalid");
  return `PATH="$HOME/.local/bin:$PATH" gatefox login ${providerId} --remote${expectedEmail ? ` --account-email ${expectedEmail}` : ""}`;
}

export interface RemoteLoginDeps {
  spawn?: typeof spawn;
  openUrl?: (url: string) => Promise<void>;
  waitForPort?: (port: number) => Promise<boolean>;
  log?: (line: string) => void;
  /** Asks the person at this Mac for the code the browser shows. */
  askCode?: (prompt: string) => Promise<string>;
}

/** Laptop half: drive the server's sign-in, forward its callback port, and open the link here. */
export async function remoteLogin(host: string, providerId: string, expectedEmail: string | undefined, deps: RemoteLoginDeps = {}): Promise<string | undefined> {
  if (!hostPattern.test(host) || host.startsWith("-")) throw new Error("SSH host is invalid");
  const run = deps.spawn ?? spawn; const log = deps.log ?? (line => process.stderr.write(`${line}\n`));
  const ssh = ["-o", "BatchMode=yes", "-o", "RequestTTY=no", "-o", "RemoteCommand=none"];
  const remote = run("ssh", [...ssh, host, remoteLoginCommand(providerId, expectedEmail)], { stdio: ["pipe", "pipe", "pipe"] });
  let tunnel: ChildProcess | undefined; let result: RemoteLoginEvent | undefined; let stderr = "";
  remote.stderr?.setEncoding("utf8"); remote.stderr?.on("data", chunk => { if (stderr.length < 4096) stderr += chunk; });
  try {
    for await (const line of createInterface({ input: remote.stdout! })) {
      let event: RemoteLoginEvent;
      try { event = JSON.parse(line) as RemoteLoginEvent; } catch { continue; }
      if (event.event === "open") {
        if (callbackPort(event.url) !== event.port || tunnel) throw new Error("Server sent an unexpected sign-in link");
        tunnel = run("ssh", [...ssh, "-N", "-o", "ExitOnForwardFailure=yes", "-L", `${event.port}:localhost:${event.port}`, host], { stdio: "ignore" });
        if (!await (deps.waitForPort ?? waitForPort)(event.port)) throw new Error(`Could not forward port ${event.port} from ${host}; is it in use on this Mac?`);
        log(`Approve the sign-in in your browser. ${providerId} on ${host} finishes by itself.`);
        await (deps.openUrl ?? openUrl)(event.url);
      } else if (event.event === "paste") {
        if (!googleSignInLink(event.url) || tunnel) throw new Error("Server sent an unexpected sign-in link");
        log(`Sign in with Google in your browser, then paste the code the page shows. ${providerId} on ${host} saves it by itself.`);
        await (deps.openUrl ?? openUrl)(event.url);
        const code = (await (deps.askCode ?? askCode)("Code: ")).trim();
        if (!code || code.length > 4096 || /[\r\n]/.test(code)) throw new Error("The code is empty or not one line");
        remote.stdin?.write(`${code}\n`);
      } else { result = event; break; }
    }
  } finally { tunnel?.kill("SIGTERM"); if (remote.exitCode === null) remote.kill("SIGTERM"); }
  if (result?.event === "done") return result.email;
  throw new Error(result?.event === "error" ? result.message : `Remote sign-in on ${host} ended without finishing${stderr.trim() ? `: ${stderr.trim().split("\n").at(-1)}` : ""}`);
}

async function askCode(prompt: string): Promise<string> {
  const reader = createInterface({ input: process.stdin, output: process.stderr });
  try { return await new Promise<string>(resolve => reader.question(prompt, resolve)); } finally { reader.close(); }
}

async function waitForPort(port: number): Promise<boolean> {
  for (let tries = 0; tries < 40; tries++) {
    if (await new Promise<boolean>(resolve => { const socket = createConnection({ host: "127.0.0.1", port }); socket.once("connect", () => { socket.destroy(); resolve(true); }); socket.once("error", () => resolve(false)); })) return true;
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return false;
}

async function openUrl(url: string): Promise<void> {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  await new Promise<void>((resolve, reject) => { const child = spawn(opener, [url], { stdio: "ignore" }); child.once("error", reject); child.once("close", () => resolve()); });
}
