import assert from "node:assert/strict";
import test from "node:test";
import { ARCHIVE_EXTRACT_TIMEOUT_MS, BUNDLE_VERIFY_TIMEOUT_MS, SHORT_COMMAND_TIMEOUT_MS } from "../app-updates/limits.js";
import type { Command } from "../app-updates/types.js";
import { verificationTimeoutCode, verifyAppBundle } from "../app-updates/verify.js";

const team = "T8J48M4QVY";
interface Call { file: string; args: string[]; timeoutMs?: number }

/** A fake child runner with a fake clock: each command takes `duration` milliseconds and is stopped (code 124) when its limit is shorter. */
function runner(duration: (file: string, args: string[]) => number, overrides: (file: string, args: string[]) => { code: number; stdout?: string; stderr?: string } | undefined = () => undefined) {
  const calls: Call[] = [];
  let elapsed = 0;
  const command: Command = async (file, args, options = {}) => {
    calls.push({ file, args, timeoutMs: options.timeoutMs });
    const took = duration(file, args), limit = options.timeoutMs ?? SHORT_COMMAND_TIMEOUT_MS;
    if (took > limit) { elapsed += limit; return { code: 124, stdout: "", stderr: "" }; }
    elapsed += took;
    const custom = overrides(file, args);
    if (custom) return { code: custom.code, stdout: custom.stdout ?? "", stderr: custom.stderr ?? "" };
    if (file === "/usr/bin/codesign" && args[0] === "-d") return { code: 0, stdout: "", stderr: `Identifier=x\nTeamIdentifier=${team}\n` };
    if (file === "/usr/sbin/spctl") return { code: 0, stdout: "", stderr: "source=Notarized Developer ID\n" };
    return { code: 0, stdout: "", stderr: "" };
  };
  return { command, calls, elapsed: () => elapsed };
}
const isDeep = (file: string, args: string[]) => file === "/usr/bin/codesign" && args.includes("--deep");

test("the updater's limits keep the release-script policy: 5 minute bundle checks, 15 minute extraction, 30 second short reads", () => {
  assert.equal(BUNDLE_VERIFY_TIMEOUT_MS, 5 * 60_000);
  assert.equal(ARCHIVE_EXTRACT_TIMEOUT_MS, 15 * 60_000);
  assert.equal(SHORT_COMMAND_TIMEOUT_MS, 30_000);
});

test("deep codesign and spctl get the long limit while single-binary reads keep 30 seconds", async () => {
  const fake = runner(() => 10);
  assert.equal(await verifyAppBundle(fake.command, "/Applications/GateFox.app", team, true), team);
  const limits = fake.calls.map(call => [call.file.split("/").pop(), call.args.includes("--deep") ? "deep" : call.args[0], call.timeoutMs]);
  assert.deepEqual(limits, [
    ["codesign", "deep", BUNDLE_VERIFY_TIMEOUT_MS],
    ["codesign", "-d", SHORT_COMMAND_TIMEOUT_MS],
    ["codesign", "--verify", SHORT_COMMAND_TIMEOUT_MS],
    ["codesign", "--verify", SHORT_COMMAND_TIMEOUT_MS],
    ["codesign", "--verify", SHORT_COMMAND_TIMEOUT_MS],
    ["spctl", "--assess", BUNDLE_VERIFY_TIMEOUT_MS],
  ]);
});

test("a deep verify that takes 45.6 seconds on a loaded Mac is accepted", async () => {
  const fake = runner((file, args) => isDeep(file, args) ? 45_600 : file === "/usr/sbin/spctl" ? 5_400 : 200);
  assert.equal(await verifyAppBundle(fake.command, "/Applications/GateFox.app", team, false), team);
  assert.ok(fake.elapsed() > SHORT_COMMAND_TIMEOUT_MS);
});

test("a check stopped by its limit is reported as a timeout, not as an unsigned app", async () => {
  const slowDeep = runner((file, args) => isDeep(file, args) ? BUNDLE_VERIFY_TIMEOUT_MS + 1 : 1);
  await assert.rejects(verifyAppBundle(slowDeep.command, "/a.app", team, true), { code: verificationTimeoutCode });
  const slowGatekeeper = runner(file => file === "/usr/sbin/spctl" ? BUNDLE_VERIFY_TIMEOUT_MS + 1 : 1);
  await assert.rejects(verifyAppBundle(slowGatekeeper.command, "/a.app", team, true), { code: verificationTimeoutCode });
  const slowBinary = runner((file, args) => file === "/usr/bin/codesign" && args[0] === "--verify" && !args.includes("--deep") ? SHORT_COMMAND_TIMEOUT_MS + 1 : 1);
  await assert.rejects(verifyAppBundle(slowBinary.command, "/a.app", team, true), { code: verificationTimeoutCode });
});

test("real signature, team, and Gatekeeper failures still reject as before", async () => {
  await assert.rejects(verifyAppBundle(runner(() => 1, (file, args) => isDeep(file, args) ? { code: 1 } : undefined).command, "/a.app", team, true), /not signed/);
  await assert.rejects(verifyAppBundle(runner(() => 1).command, "/a.app", "AAAAAAAAAA", true), /not signed/);
  await assert.rejects(verifyAppBundle(runner(() => 1, (file, args) => file === "/usr/bin/codesign" && args[0] === "--verify" && !args.includes("--deep") ? { code: 3 } : undefined).command, "/a.app", team, true), /not signed/);
  await assert.rejects(verifyAppBundle(runner(() => 1, file => file === "/usr/sbin/spctl" ? { code: 3, stderr: "rejected" } : undefined).command, "/a.app", team, true), /not notarized/);
  await assert.rejects(verifyAppBundle(runner(() => 1, file => file === "/usr/sbin/spctl" ? { code: 0, stderr: "source=Developer ID" } : undefined).command, "/a.app", team, true), /not notarized/);
});
