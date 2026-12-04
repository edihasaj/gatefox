import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adoptClaudeFallbackCredentials, claudeKeychainService, type SecurityRunner } from "../providers/claude-keychain.js";

const credentials = JSON.stringify({ claudeAiOauth: { accessToken: "fixture-access", refreshToken: "fixture-refresh", expiresAt: 1 } });
const stamp = (ms: number) => {
  const d = new Date(ms); const p = (n: number) => String(n).padStart(2, "0");
  return `    "mdat"<timedate>=0x00  "${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z\\000"\n`;
};

/** A fake Keychain: one entry, a lock switch, and a record of every command. */
function keychain(initial: number | null, locked = false) {
  let mdat = initial; let stored: string | undefined; const calls: string[][] = []; const inputs: string[] = [];
  const run: SecurityRunner = async (args, input) => {
    calls.push(args); if (input !== undefined) inputs.push(input);
    if (locked) return { code: 36, stdout: "" };
    if (args[0] === "find-generic-password") return mdat === null ? { code: 44, stdout: "" } : { code: 0, stdout: stamp(mdat) };
    const hex = /-X "([0-9a-f]+)"/.exec(input ?? "")?.[1];
    stored = hex && Buffer.from(hex, "hex").toString("utf8"); mdat = Date.now(); return { code: 0, stdout: "" };
  };
  return { run, calls, inputs, stored: () => stored };
}

async function fixture(contents = credentials, mtime = Date.now()) {
  const directory = await mkdtemp(join(tmpdir(), "gateway-claude-keychain-"));
  const file = join(directory, ".credentials.json");
  await writeFile(file, contents, { mode: 0o600 });
  await utimes(file, mtime / 1000, mtime / 1000);
  return { directory, file, done: () => rm(directory, { recursive: true, force: true }) };
}
const exists = (path: string) => stat(path).then(() => true, () => false);

test("service name matches the CLI's per-directory Keychain entry", () => {
  assert.equal(claudeKeychainService("/Users/edi/.claude-secondary"), "Claude Code-credentials-f9e9397a");
});

test("a fallback file newer than the Keychain entry is adopted and removed", async () => {
  const { directory, file, done } = await fixture();
  try {
    const fake = keychain(Date.now() - 7 * 86_400_000);
    assert.equal(await adoptClaudeFallbackCredentials(directory, { platform: "darwin", security: fake.run, account: "edi" }), "adopted");
    assert.equal(fake.stored(), credentials);
    assert.equal(await exists(file), false);
    // The secret travels only on stdin, never in argv.
    assert.ok(fake.calls.every(args => !args.join(" ").includes("fixture-access")));
    assert.match(fake.inputs[0], new RegExp(`-s "${claudeKeychainService(directory)}"`));
  } finally { await done(); }
});

test("a missing Keychain entry is created from the fallback file", async () => {
  const { directory, file, done } = await fixture();
  try {
    const fake = keychain(null);
    assert.equal(await adoptClaudeFallbackCredentials(directory, { platform: "darwin", security: fake.run, account: "edi" }), "adopted");
    assert.equal(await exists(file), false);
  } finally { await done(); }
});

test("a newer Keychain entry wins and the file is left alone", async () => {
  const { directory, file, done } = await fixture(credentials, Date.now() - 86_400_000);
  try {
    const fake = keychain(Date.now());
    assert.equal(await adoptClaudeFallbackCredentials(directory, { platform: "darwin", security: fake.run, account: "edi" }), "current");
    assert.equal(fake.inputs.length, 0);
    assert.equal(await exists(file), true);
  } finally { await done(); }
});

test("a locked Keychain keeps the file for a later attempt", async () => {
  const { directory, file, done } = await fixture();
  try {
    const fake = keychain(Date.now() - 86_400_000, true);
    assert.equal(await adoptClaudeFallbackCredentials(directory, { platform: "darwin", security: fake.run, account: "edi" }), "keychain_unavailable");
    assert.equal(await exists(file), true);
  } finally { await done(); }
});

test("malformed files, other platforms and default directories are never touched", async () => {
  const { directory, file, done } = await fixture("{\"claudeAiOauth\":{}}");
  try {
    const fake = keychain(null);
    assert.equal(await adoptClaudeFallbackCredentials(directory, { platform: "darwin", security: fake.run, account: "edi" }), "invalid");
    assert.equal(await adoptClaudeFallbackCredentials(directory, { platform: "linux", security: fake.run }), "unsupported");
    assert.equal(await adoptClaudeFallbackCredentials(undefined, { platform: "darwin", security: fake.run }), "unsupported");
    assert.equal(fake.calls.length, 0);
    assert.equal(await exists(file), true);
  } finally { await done(); }
});

test("an absent file costs no Keychain call", async () => {
  const directory = await mkdtemp(join(tmpdir(), "gateway-claude-keychain-"));
  try {
    const fake = keychain(null);
    assert.equal(await adoptClaudeFallbackCredentials(directory, { platform: "darwin", security: fake.run }), "absent");
    assert.equal(fake.calls.length, 0);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
