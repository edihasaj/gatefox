import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writePrivateJson, type GatewayConfig, type ProviderConfig } from "../config.js";
import { AccountWatch, accountAlertURL, definiteSignInFailure, gateFoxApp, readAccountRecords, renotifyMs, watchIntervalMs } from "../account-watch/watch.js";
import { checkAccount, idleKeepAliveMs, type AccountCheck } from "../account-watch/checks.js";
import { ChatGPTLoginRequired } from "../auth/chatgpt.js";

async function fixture(providers: GatewayConfig["providers"] = [{ id: "claude-2", label: "Claude 2", type: "claude-subscription", models: { "claude-2/haiku": "claude-haiku-5-5" } }]) {
  const directory = await mkdtemp(join(tmpdir(), "gateway-account-watch-"));
  const path = join(directory, "gateway.json");
  const config: GatewayConfig = { version: 1, port: 3457, stateDirectory: directory, providers };
  await writePrivateJson(path, config);
  return { directory, path, config, done: () => rm(directory, { recursive: true, force: true }) };
}

function harness(path: string, results: AccountCheck[]) {
  let clock = Date.parse("2026-12-04T12:00:00Z"); const notified: string[] = []; const seen: { awake: boolean; suspect: boolean }[] = [];
  const watch = new AccountWatch(path, {
    now: () => clock,
    check: async (_config, _provider, options) => { seen.push({ awake: options.awake, suspect: options.suspect }); return results.shift() ?? { state: "unknown", reason: "x" }; },
    notify: async (provider, reason) => { notified.push(`${provider.id}:${reason}`); },
  });
  return { watch, notified, seen, advance: (ms: number) => { clock += ms; } };
}

test("a lost sign-in notifies once, again after a day, and clears when it works again", async () => {
  const f = await fixture();
  try {
    const h = harness(f.path, [lost(), lost(), lost(), { state: "ok", reason: "ping" }, lost()]);
    await h.watch.tick();
    assert.deepEqual(h.notified, ["claude-2:session_expired"]);
    assert.equal((await readAccountRecords(f.config))["claude-2"].state, "login_needed");
    h.advance(watchIntervalMs); await h.watch.tick();
    assert.equal(h.notified.length, 1, "no repeat inside a day");
    h.advance(renotifyMs); await h.watch.tick();
    assert.equal(h.notified.length, 2, "a day later it reminds once");
    h.advance(watchIntervalMs); await h.watch.tick();
    assert.equal((await readAccountRecords(f.config))["claude-2"].state, "ok");
    h.advance(watchIntervalMs); await h.watch.tick();
    assert.equal(h.notified.length, 3, "losing it again is a new event");
  } finally { await f.done(); }
});

test("unknown results never notify or change the record", async () => {
  const f = await fixture();
  try {
    const h = harness(f.path, [{ state: "unknown", reason: "keychain_locked" }]);
    await h.watch.tick();
    assert.deepEqual(h.notified, []);
    assert.deepEqual(await readAccountRecords(f.config), {});
  } finally { await f.done(); }
});

test("only a pass that follows an on-time pass counts as awake", async () => {
  const f = await fixture();
  try {
    const h = harness(f.path, []);
    await h.watch.tick(); h.advance(watchIntervalMs); await h.watch.tick();
    h.advance(watchIntervalMs * 6); await h.watch.tick(); // the Mac slept in between
    assert.deepEqual(h.seen.map(item => item.awake), [false, true, false]);
  } finally { await f.done(); }
});

test("a real request flags the account at once and a later success clears it", async () => {
  const f = await fixture();
  try {
    const h = harness(f.path, []);
    h.watch.signal("claude-2", "login_needed"); h.watch.signal("claude-2", "login_needed"); h.watch.signal("claude-2", "ok");
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(h.notified, ["claude-2:request_rejected"]);
    assert.equal((await readAccountRecords(f.config))["claude-2"].state, "ok");
    h.watch.signal("claude-2", "login_needed"); await new Promise(resolve => setTimeout(resolve, 50));
    await h.watch.tick();
    assert.equal(h.seen.at(-1)?.suspect, true, "the next check verifies a flagged account even when it looks recent");
  } finally { await f.done(); }
});

test("only definite sign-in failures flag an account", () => {
  assert.equal(definiteSignInFailure({ code: "authentication" }), true);
  assert.equal(definiteSignInFailure({ code: "authentication", upstream: { reason: "session_expired" } }), true);
  assert.equal(definiteSignInFailure({ code: "authentication", upstream: { reason: "upstream_rejected" } }), false);
  assert.equal(definiteSignInFailure({ code: "authentication", upstream: { reason: "keychain_locked" } }), false);
  assert.equal(definiteSignInFailure({ code: "rate_limited" }), false);
});

test("the alert URL carries only the account ID, label and reason, and the app is found beside its Node", () => {
  assert.equal(accountAlertURL({ id: "claude-secondary", label: "Claude 2" }, "session_expired"),
    "gatefox://account-alert?provider=claude-secondary&label=Claude+2&reason=session_expired");
  assert.equal(gateFoxApp("/Users/x/Applications/GateFox.app/Contents/Resources/backend/runtime/bin/node", "darwin"), "/Users/x/Applications/GateFox.app");
  assert.equal(gateFoxApp("/usr/local/bin/node", "darwin"), undefined);
  assert.equal(gateFoxApp("/x/GateFox.app/Contents/Resources/backend/runtime/bin/node", "linux"), undefined);
});

test("Codex: a recent GateFox login is left alone; an idle one refreshes only when awake; a rejection means sign in", async () => {
  const f = await fixture();
  try {
    const file = join(f.directory, "credentials", "codex.json");
    await writePrivateJson(file, { access_token: "a", refresh_token: "r", id_token: "i", client_id: "c", scopes: ["openid"], expires_at: 1 });
    const provider = { id: "codex-2", type: "codex-subscription", credentialFile: file, models: {} } as ProviderConfig;
    const config = { ...f.config, providers: [provider] };
    let refreshes = 0;
    const check = (awake: boolean, refreshCodex: (path: string) => Promise<unknown> = async () => { refreshes++; }) =>
      checkAccount(config, provider, { awake, suspect: false, refreshCodex });
    assert.deepEqual(await check(true), { state: "ok", reason: "recent" });
    const old = (Date.now() - idleKeepAliveMs - 60_000) / 1000; await utimes(file, old, old);
    assert.deepEqual(await check(false), { state: "unknown", reason: "waiting_for_awake" });
    assert.equal(refreshes, 0, "a Mac that just woke never spends the single-use refresh token");
    assert.deepEqual(await check(true), { state: "ok", reason: "refreshed" });
    assert.equal(refreshes, 1);
    assert.deepEqual(await check(true, async () => { throw new ChatGPTLoginRequired("ChatGPT provider requires login"); }), { state: "login_needed", reason: "refresh_rejected" });
    assert.deepEqual(await check(true, async () => { throw new Error("offline"); }), { state: "unknown", reason: "refresh_failed" });
    assert.equal((await checkAccount(config, { ...provider, credentialFile: join(f.directory, "credentials", "missing.json") }, { awake: true, suspect: false })).state, "login_needed");
  } finally { await f.done(); }
});

test("Grok, Gemini, Copilot and API accounts", async () => {
  const f = await fixture();
  try {
    const grok = await checkAccount(f.config, { id: "g", type: "grok-subscription", grokHome: join(f.directory, "none"), models: {} } as ProviderConfig, { awake: true, suspect: false });
    assert.equal(grok.state, "login_needed");
    const api = await checkAccount(f.config, { id: "o", type: "responses-api", models: {} } as ProviderConfig, { awake: true, suspect: false });
    assert.deepEqual(api, { state: "unknown", reason: "request_only" });
  } finally { await f.done(); }
});

function lost(): AccountCheck { return { state: "login_needed", reason: "session_expired" }; }

test("Claude: recent logins are left alone, idle or flagged ones are pinged when awake, a missing entry means sign in", { skip: process.platform !== "darwin" }, async () => {
  const f = await fixture();
  try {
    const provider = { id: "claude-2", type: "claude-subscription", authDirectory: join(f.directory, "claude-2"), models: {} } as ProviderConfig;
    let entry: { code: number; stdout: string } = { code: 0, stdout: JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() + 3_600_000 } }) };
    const security = async () => entry; let pings = 0;
    const ping = async (): Promise<AccountCheck> => { pings++; return { state: "login_needed", reason: "session_expired" }; };
    const check = (awake: boolean, suspect = false) => checkAccount(f.config, provider, { awake, suspect, security, ping });
    assert.deepEqual(await check(true), { state: "ok", reason: "recent" });
    assert.deepEqual(await check(true, true), { state: "login_needed", reason: "session_expired" }, "a flagged account is verified");
    entry = { code: 0, stdout: JSON.stringify({ claudeAiOauth: { expiresAt: Date.now() - idleKeepAliveMs - 60_000 } }) };
    assert.deepEqual(await check(false), { state: "unknown", reason: "waiting_for_awake" });
    assert.equal((await check(true)).state, "login_needed");
    assert.equal(pings, 2);
    entry = { code: 44, stdout: "" };
    assert.deepEqual(await check(true), { state: "login_needed", reason: "no_login" });
    entry = { code: 36, stdout: "" };
    assert.deepEqual(await check(true), { state: "unknown", reason: "keychain_locked" });
  } finally { await f.done(); }
});

test("an unattended server never posts on its own screen; the watchdog push carries the alert", async () => {
  const f = await fixture();
  try {
    await writePrivateJson(f.path, { ...f.config, unattended: true });
    const h = harness(f.path, [lost()]);
    await h.watch.tick();
    assert.deepEqual(h.notified, [], "no local notification on a headless Mac");
    const record = (await readAccountRecords(f.config))["claude-2"];
    assert.equal(record.state, "login_needed");
    assert.ok(record.notifiedAt, "the push is the notification, so the daily repeat still applies");
  } finally { await f.done(); }
});

test("Gemini through Antigravity is checked by its own token file, not the Gemini CLI's", async () => {
  const f = await fixture();
  try {
    const { antigravityTokenFile } = await import("../providers/antigravity-home.js");
    const home = join(f.directory, "gemini-home");
    const provider = { id: "gemini", type: "gemini-subscription", geminiCli: "antigravity", geminiHome: home, models: {} } as ProviderConfig;
    assert.deepEqual(await checkAccount(f.config, provider, { awake: true, suspect: false }), { state: "login_needed", reason: "no_login" });
    await writePrivateJson(antigravityTokenFile(home), { token: { access_token: "a", refresh_token: "r", token_type: "Bearer", expiry: "2026-12-05T00:00:00Z" } });
    assert.deepEqual(await checkAccount(f.config, provider, { awake: true, suspect: false }), { state: "ok", reason: "recent" });
    // The same file means nothing to a Gemini CLI account.
    assert.equal((await checkAccount(f.config, { ...provider, geminiCli: undefined }, { awake: true, suspect: false })).state, "login_needed");
  } finally { await f.done(); }
});

test("Antigravity Gemini: a recent login is left alone, an idle or flagged one gets the free models call when awake", async () => {
  const f = await fixture();
  try {
    const { antigravityTokenFile } = await import("../providers/antigravity-home.js");
    const home = join(f.directory, "gemini-home"); const file = antigravityTokenFile(home);
    await writePrivateJson(file, { token: { access_token: "a", refresh_token: "r", token_type: "Bearer", expiry: "2026-12-05T00:00:00Z" } });
    const provider = { id: "gemini", type: "gemini-subscription", geminiCli: "antigravity", geminiHome: home, models: {} } as ProviderConfig;
    let pings = 0; const pingGemini = async (): Promise<AccountCheck> => { pings++; return { state: "ok", reason: "ping" }; };
    const check = (awake: boolean, suspect = false) => checkAccount(f.config, provider, { awake, suspect, pingGemini });
    assert.deepEqual(await check(true), { state: "ok", reason: "recent" });
    assert.deepEqual(await check(true, true), { state: "ok", reason: "ping" }, "a flagged account is verified");
    const old = (Date.now() - idleKeepAliveMs - 60_000) / 1000; await utimes(file, old, old);
    assert.deepEqual(await check(false), { state: "unknown", reason: "waiting_for_awake" });
    assert.deepEqual(await check(true), { state: "ok", reason: "ping" });
    assert.equal(pings, 2);
  } finally { await f.done(); }
});
