import test from "node:test";
import assert from "node:assert/strict";
import { claudeDoctorRow } from "../claude-doctor.js";
import { claudeKeychainService } from "../providers/claude-keychain.js";

const directory = "/Users/test/.claude-secondary";

test("a claude.ai login is ready without touching the Keychain", async () => {
  const row = await claudeDoctorRow({ loggedIn: true, authMethod: "claude.ai" }, directory, { platform: "darwin", security: async () => { throw new Error("unexpected"); } });
  assert.equal(row.ready, true);
});

test("a locked Keychain over SSH with the account entry present is not reported as login needed", async () => {
  const calls: string[][] = [];
  const row = await claudeDoctorRow({ loggedIn: false }, directory, { platform: "darwin", security: async args => { calls.push(args); return { code: 0, stdout: "" }; } });
  assert.equal(row.ready, true);
  assert.match(row.detail, /Keychain locked/);
  assert.ok(calls[0].includes(claudeKeychainService(directory)));
  assert.ok(!calls[0].includes("-w"), "the secret must never be read");
});

test("a missing Keychain entry is still login needed", async () => {
  const row = await claudeDoctorRow({ loggedIn: false }, directory, { platform: "darwin", security: async () => ({ code: 44, stdout: "" }) });
  assert.equal(row.ready, false);
});

test("other platforms rely on the CLI status only", async () => {
  const row = await claudeDoctorRow(undefined, directory, { platform: "linux", security: async () => ({ code: 0, stdout: "" }) });
  assert.equal(row.ready, false);
});
