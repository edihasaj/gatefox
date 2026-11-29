import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { provisionStubKeychain, releaseStubKeychains, stubKeychainDirectory, type SecurityRunner } from "../providers/antigravity-keychain.js";
import { sweepGeminiScratch } from "../providers/gemini-scratch-sweep.js";

const scratch = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix));
const mode = (path: string): number => statSync(path).mode & 0o777;

test("the stub keychain is made, set as the home's default while writable, then made read-only", async () => {
  const home = scratch("keychain-fake-");
  const calls: string[][] = [];
  const security: SecurityRunner = async (runHome, args) => {
    assert.equal(runHome, home);
    calls.push(args);
    if (args[0] === "create-keychain") writeFileSync(args.at(-1)!, "stub", { mode: 0o600 });
    if (args[0] === "default-keychain") assert.equal(mode(join(stubKeychainDirectory(home), "login.keychain-db")), 0o600);
  };
  assert.equal(await provisionStubKeychain(home, { platform: "darwin", security }), true);
  assert.deepEqual(calls.map(args => args[0]), ["create-keychain", "list-keychains", "default-keychain"]);
  assert.equal(mode(join(stubKeychainDirectory(home), "login.keychain-db")), 0o400);
  assert.equal(mode(stubKeychainDirectory(home)), 0o500);
  // A home that already has one is left as it is.
  assert.equal(await provisionStubKeychain(home, { platform: "darwin", security }), true);
  assert.equal(calls.length, 3);
  releaseStubKeychains(home);
  rmSync(home, { recursive: true, force: true });
});

test("off macOS, or when security fails, nothing is made and nothing throws", async () => {
  const home = scratch("keychain-fail-");
  assert.equal(await provisionStubKeychain(home, { platform: "linux", security: async () => assert.fail("not on linux") }), false);
  assert.equal(await provisionStubKeychain(home, { platform: "darwin", security: async () => { throw new Error("denied"); } }), false);
  assert.equal(mode(stubKeychainDirectory(home)), 0o700);
  rmSync(home, { recursive: true, force: true });
});

test("a session root and a sign-in home holding a stub keychain can be removed after release", () => {
  for (const nested of [true, false]) {
    const root = scratch("keychain-release-");
    const directory = stubKeychainDirectory(nested ? join(root, "home") : root);
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "login.keychain-db"), "stub", { mode: 0o400 });
    execFileSync("chmod", ["0500", directory]);
    releaseStubKeychains(root);
    rmSync(root, { recursive: true, force: true });
    assert.throws(() => statSync(root));
  }
});

test("the sweep removes an orphaned session root that holds a stub keychain", async () => {
  const root = scratch("keychain-sweep-");
  const session = join(root, "gateway-gemini-live-orphan");
  const directory = stubKeychainDirectory(join(session, "home"));
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(session, "owner.json"), JSON.stringify({ pid: 2 ** 22 + 7, bootId: "gone", startedAtMs: 1 }));
  writeFileSync(join(directory, "login.keychain-db"), "stub", { mode: 0o400 });
  execFileSync("chmod", ["0500", directory]);
  assert.equal(await sweepGeminiScratch(root), 1);
  assert.throws(() => statSync(session));
  rmSync(root, { recursive: true, force: true });
});

test("on macOS the real stub keychain becomes the home's default and leaves the user's keychains alone", { skip: process.platform !== "darwin" }, async () => {
  const before = execFileSync("/usr/bin/security", ["list-keychains", "-d", "user"], { encoding: "utf8" });
  const home = scratch("keychain-real-");
  assert.equal(await provisionStubKeychain(home), true);
  const reported = execFileSync("/usr/bin/security", ["default-keychain", "-d", "user"], { env: { HOME: home, PATH: "/usr/bin:/bin" }, encoding: "utf8" });
  assert.match(reported, /Library\/Keychains\/login\.keychain-db/);
  assert.ok(reported.includes(home.replace(/^\/private/, "")) || reported.includes(home));
  assert.equal(execFileSync("/usr/bin/security", ["list-keychains", "-d", "user"], { encoding: "utf8" }), before);
  releaseStubKeychains(home);
  rmSync(home, { recursive: true, force: true });
});
