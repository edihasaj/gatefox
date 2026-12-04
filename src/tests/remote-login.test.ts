import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { callbackPort, googleSignInLink, remoteLogin, remoteLoginCommand, serveRemoteLogin, type RemoteLoginEvent } from "../remote-login.js";
import { accountFindings } from "../account-watch/health.js";
import type { ProviderConfig } from "../config.js";

const link = (redirect: string) => `https://claude.com/cai/oauth/authorize?code=true&redirect_uri=${encodeURIComponent(redirect)}&state=s`;

test("only an https link back to a loopback port is accepted", () => {
  assert.equal(callbackPort(link("http://localhost:63154/callback")), 63154);
  assert.equal(callbackPort(link("http://127.0.0.1:1455/auth/callback")), 1455);
  assert.equal(callbackPort(link("https://platform.claude.com/oauth/code/callback")), undefined);
  assert.equal(callbackPort(link("http://evil.example:8080/callback")), undefined);
  assert.equal(callbackPort(link("http://localhost:22/callback")), undefined);
  assert.equal(callbackPort("http://claude.com/?redirect_uri=http%3A%2F%2Flocalhost%3A5000%2F"), undefined);
});

test("the server command carries only validated values", () => {
  assert.equal(remoteLoginCommand("claude-primary", "edi.hasaj@applifyer.com"),
    'PATH="$HOME/.local/bin:$PATH" gatefox login claude-primary --remote --account-email edi.hasaj@applifyer.com');
  assert.throws(() => remoteLoginCommand("claude; rm -rf ~"));
  assert.throws(() => remoteLoginCommand("claude", "x@y.z; touch /tmp/p"));
  assert.throws(() => remoteLoginCommand("claude", "$(id)@y.z"));
});

/** A scripted `ssh`: the first call is the server sign-in, later calls are tunnels. */
function fakeSsh(lines: RemoteLoginEvent[]) {
  const calls: string[][] = []; const killed: string[] = [];
  const written: string[] = [];
  const spawn = ((command: string, args: string[]) => {
    calls.push([command, ...args]);
    const child = new EventEmitter() as EventEmitter & { stdin: PassThrough; stdout: PassThrough; stderr: PassThrough; exitCode: number | null; kill: () => void };
    child.stdin = new PassThrough(); child.stdin.on("data", chunk => written.push(String(chunk)));
    child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
    child.kill = () => { killed.push(args.includes("-N") ? "tunnel" : "remote"); };
    if (calls.length === 1) setImmediate(() => { for (const line of lines) child.stdout.write(JSON.stringify(line) + "\n"); child.stdout.end(); });
    return child;
  }) as never;
  return { spawn, calls, killed, written };
}

test("the laptop forwards the callback port, opens the link and reports the account", async () => {
  const url = link("http://localhost:63154/callback"); const opened: string[] = [];
  const ssh = fakeSsh([{ event: "open", url, port: 63154 }, { event: "done", email: "edi.hasaj@applifyer.com" }]);
  const email = await remoteLogin("macbook-server", "claude-primary", "edi.hasaj@applifyer.com",
    { spawn: ssh.spawn, openUrl: async target => { opened.push(target); }, waitForPort: async () => true, log: () => {} });
  assert.equal(email, "edi.hasaj@applifyer.com");
  assert.deepEqual(opened, [url]);
  assert.ok(ssh.calls[1].includes("63154:localhost:63154"), "tunnel forwards exactly the callback port");
  assert.ok(ssh.killed.includes("tunnel"), "the tunnel is closed afterwards");
});

test("a mismatched link, a failed sign-in and a bad host all stop without opening anything", async () => {
  const opened: string[] = [];
  const deps = (lines: RemoteLoginEvent[]) => ({ spawn: fakeSsh(lines).spawn, openUrl: async (target: string) => { opened.push(target); }, waitForPort: async () => true, log: () => {} });
  await assert.rejects(remoteLogin("macbook-server", "claude-primary", undefined, deps([{ event: "open", url: link("http://localhost:63154/c"), port: 1 }])), /unexpected sign-in link/);
  await assert.rejects(remoteLogin("macbook-server", "claude-primary", undefined, deps([{ event: "error", message: "signed in as x@y.z, not a@b.c" }])), /not a@b\.c/);
  await assert.rejects(remoteLogin("-oProxyCommand=x", "claude-primary", undefined, deps([])), /SSH host is invalid/);
  assert.deepEqual(opened, []);
});

/** A fake Claude CLI: `auth login` hands $BROWSER a loopback link, then signs in as $FAKE_CLAUDE_EMAIL. */
async function fakeClaude(directory: string) {
  const bin = join(directory, "bin"); await (await import("node:fs/promises")).mkdir(bin);
  await writeFile(join(bin, "claude"), `#!/bin/sh
if [ "$1 $2" = "auth login" ]; then
  "$BROWSER" "https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A61234%2Fcallback&state=s"
  printf '{"oauthAccount":{"emailAddress":"%s"}}' "$FAKE_CLAUDE_EMAIL" > "$CLAUDE_CONFIG_DIR/.claude.json"
  exit 0
fi
if [ "$1 $2" = "auth logout" ]; then echo out > "$CLAUDE_CONFIG_DIR/logged-out"; exit 0; fi
exit 1
`);
  await chmod(join(bin, "claude"), 0o755);
  return bin;
}

test("the server half reports the link, then accepts only the expected account", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-remote-login-test-"));
  const saved = { PATH: process.env.PATH, FAKE_CLAUDE_EMAIL: process.env.FAKE_CLAUDE_EMAIL };
  try {
    process.env.PATH = `${await fakeClaude(directory)}${delimiter}${process.env.PATH}`;
    const home = join(directory, "claude-primary"); await (await import("node:fs/promises")).mkdir(home);
    const provider = { id: "claude-primary", type: "claude-subscription", authDirectory: home, models: {} } as ProviderConfig;
    const events: RemoteLoginEvent[] = [];
    process.env.FAKE_CLAUDE_EMAIL = "edi.hasaj@applifyer.com";
    await serveRemoteLogin(provider, "edi.hasaj@applifyer.com", event => events.push(event));
    assert.deepEqual(events.map(event => event.event), ["open", "done"]);
    assert.equal((events[0] as { port: number }).port, 61234);
    assert.deepEqual(events[1], { event: "done", email: "edi.hasaj@applifyer.com" });
    // Without --account-email the account signed in before is the expected one, so a wrong browser account is undone.
    process.env.FAKE_CLAUDE_EMAIL = "edihasaj@gmail.com";
    await assert.rejects(serveRemoteLogin(provider, undefined, () => {}), /signed in as edihasaj@gmail.com, not edi.hasaj@applifyer.com/);
    assert.equal((await readFile(join(home, "logged-out"), "utf8")).trim(), "out");
  } finally {
    process.env.PATH = saved.PATH; if (saved.FAKE_CLAUDE_EMAIL === undefined) delete process.env.FAKE_CLAUDE_EMAIL; else process.env.FAKE_CLAUDE_EMAIL = saved.FAKE_CLAUDE_EMAIL;
    await rm(directory, { recursive: true, force: true });
  }
});

test("lost sign-ins become failing watchdog findings that name only the account", async () => {
  const files: Record<string, string> = { "/s/account-watch.json": JSON.stringify({ "claude-primary": { state: "login_needed" }, "codex-2": { state: "ok" }, "bad id/../x": { state: "login_needed" } }) };
  assert.deepEqual(await accountFindings("/s", async path => files[path] ?? ""), [
    { level: "fail", reason: "account claude-primary needs sign-in" }, { level: "fail", reason: "account unknown needs sign-in" }]);
  assert.deepEqual(await accountFindings("/none", async () => ""), []);
});

test("an unattended server without a push URL warns, because its alerts would reach nobody", async () => {
  const files: Record<string, string> = {};
  assert.deepEqual(await accountFindings("/s", async path => files[path] ?? "", true), [{ level: "warn", reason: "unattended host has no alert push url" }]);
  files["/s/alert-push-url"] = "https://kuma.example/api/push/x";
  assert.deepEqual(await accountFindings("/s", async path => files[path] ?? "", true), []);
  assert.deepEqual(await accountFindings("/s", async () => "", false), []);
});

const google = "https://accounts.google.com/o/oauth2/auth?client_id=x&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback&state=s";

test("only a Google OAuth link is opened for a pasted code", () => {
  assert.equal(googleSignInLink(google), true);
  assert.equal(googleSignInLink("https://accounts.google.com.evil.example/o/oauth2/auth"), false);
  assert.equal(googleSignInLink("http://accounts.google.com/o/oauth2/auth"), false);
  assert.equal(googleSignInLink("https://accounts.google.com/signin"), false);
});

test("Gemini over --host: the laptop opens the link, asks for the code here and sends it to the server without a tunnel", async () => {
  const opened: string[] = [];
  const ssh = fakeSsh([{ event: "paste", url: google }, { event: "done", email: "edihasaj@gmail.com" }]);
  const email = await remoteLogin("macbook-server", "gemini", undefined, { spawn: ssh.spawn, openUrl: async url => { opened.push(url); },
    waitForPort: async () => true, log: () => {}, askCode: async () => "  4/0Abc-code  " });
  assert.equal(email, "edihasaj@gmail.com");
  assert.deepEqual(opened, [google]);
  assert.deepEqual(ssh.written, ["4/0Abc-code\n"]);
  assert.equal(ssh.calls.length, 1, "no tunnel for a pasted code");
});

test("a foreign paste link or a multi-line code is refused before anything is sent", async () => {
  const deps = (lines: RemoteLoginEvent[], code = "x") => ({ spawn: fakeSsh(lines).spawn, openUrl: async () => {}, waitForPort: async () => true, log: () => {}, askCode: async () => code });
  await assert.rejects(remoteLogin("macbook-server", "gemini", undefined, deps([{ event: "paste", url: "https://evil.example/o/oauth2/" }])), /unexpected sign-in link/);
  await assert.rejects(remoteLogin("macbook-server", "gemini", undefined, deps([{ event: "paste", url: google }], "a\nb")), /not one line/);
});

/** A fake `agy`: `acp --login` prints a Google link, reads one line and signs in as the account in ./email when the code is right. */
test("the server half drives agy through pipes and keeps the previous login when the account is wrong", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-remote-gemini-test-"));
  const saved = { PATH: process.env.PATH };
  try {
    const { mkdir } = await import("node:fs/promises"); const bin = join(directory, "bin"); await mkdir(bin);
    await writeFile(join(bin, "agy"), `#!/bin/sh
if [ "$1 $2" = "acp --login" ]; then
  echo "Open this link in a browser to log in with Google:"
  echo "  ${google}"
  printf "Then paste the authorization code, or the full URL of the page you land on, and press Enter: "
  read code
  [ "$code" = "4/good" ] || { echo "couldn't log in: invalid_grant"; exit 1; }
  mkdir -p "$HOME/.gemini/antigravity-cli"
  printf '{"token":{"access_token":"new","refresh_token":"r"}}' > "$HOME/.gemini/antigravity-cli/antigravity-oauth-token"
  echo "Logged in as $(cat "${directory}/email")."
  exit 0
fi
exit 1
`);
    await chmod(join(bin, "agy"), 0o755);
    process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
    const home = join(directory, "gemini-home");
    const provider = { id: "gemini", type: "gemini-subscription", geminiCli: "antigravity", geminiHome: home, models: {} } as ProviderConfig;
    // GateFox gives agy a stripped environment, so the fake reads the account from a file.
    await writeFile(join(directory, "email"), "edihasaj@gmail.com");
    const events: RemoteLoginEvent[] = [];
    await serveRemoteLogin(provider, "edihasaj@gmail.com", event => events.push(event), undefined, async () => "4/good");
    assert.deepEqual(events, [{ event: "paste", url: google }, { event: "done", email: "edihasaj@gmail.com" }]);
    const { antigravityTokenFile } = await import("../providers/antigravity-home.js");
    const before = await readFile(antigravityTokenFile(home), "utf8");
    await writeFile(join(directory, "email"), "someone@else.example");
    await assert.rejects(serveRemoteLogin(provider, "edihasaj@gmail.com", () => {}, undefined, async () => "4/good"), /not edihasaj@gmail.com; the previous login was kept/);
    assert.equal(await readFile(antigravityTokenFile(home), "utf8"), before);
    await assert.rejects(serveRemoteLogin(provider, undefined, () => {}, undefined, async () => "4/wrong"), /did not complete/);
  } finally {
    process.env.PATH = saved.PATH;
    // The stub Keychain the sign-in provisions is read-only on purpose.
    (await import("node:child_process")).execFileSync("chmod", ["-R", "u+w", directory]);
    await rm(directory, { recursive: true, force: true });
  }
});
