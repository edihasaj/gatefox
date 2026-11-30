import { join } from "node:path";
import type { Command, CommandResult } from "./types.js";
import { BUNDLE_VERIFY_TIMEOUT_MS, SHORT_COMMAND_TIMEOUT_MS, STOPPED_EXIT_CODE } from "./limits.js";

export const appIdentifier = "com.edihasaj.harness-gateway.app";
const fixedServiceIdentifier = "com.edihasaj.harness-gateway.service";
const fixedNodeIdentifier = "com.edihasaj.harness-gateway.node";
const fixedUpdaterIdentifier = "com.edihasaj.harness-gateway.updater";
export const trustedTeam = "T8J48M4QVY";

/** The error code of a check that was stopped before it answered. It is not a signature failure. */
export const verificationTimeoutCode = "verification_timeout";

function stopped(result: CommandResult): boolean { return result.code === STOPPED_EXIT_CODE; }
function inconclusive(): Error {
  return Object.assign(new Error("verification did not finish in time"), { code: verificationTimeoutCode });
}

/**
 * Verifies the app's signature, team, identifiers, notarization and Gatekeeper assessment with `command`.
 * A check stopped by its time limit throws `verification_timeout`; a check that answered no throws
 * "not signed" or "not notarized".
 */
export async function verifyAppBundle(command: Command, app: string, expectedTeam: string, candidate: boolean): Promise<string> {
  const requirement = `anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and identifier "${appIdentifier}"`;
  const verified = await command("/usr/bin/codesign", ["--verify", "--deep", "--strict", `-R=${requirement}`, app], { timeoutMs: BUNDLE_VERIFY_TIMEOUT_MS });
  if (stopped(verified)) throw inconclusive();
  const details = await command("/usr/bin/codesign", ["-d", "--verbose=4", app], { timeoutMs: SHORT_COMMAND_TIMEOUT_MS });
  if (stopped(details)) throw inconclusive();
  const team = details.stderr.match(/(?:^|\n)TeamIdentifier=([A-Z0-9]{10})/)?.[1];
  if (verified.code !== 0 || details.code !== 0 || team !== expectedTeam) throw new Error("not signed");
  for (const [path, identifier] of [[join(app, "Contents/MacOS/GatewayService"), fixedServiceIdentifier],
    ...(candidate ? [[join(app, "Contents/MacOS/GatewayUpdateInstaller"), fixedUpdaterIdentifier]] : []),
    [join(app, "Contents/Resources/backend/runtime/bin/node"), fixedNodeIdentifier]]) {
    const result = await command("/usr/bin/codesign", ["--verify", "--strict",
      `-R=anchor apple generic and certificate leaf[subject.OU] = "${team}" and identifier "${identifier}"`, path], { timeoutMs: SHORT_COMMAND_TIMEOUT_MS });
    if (stopped(result)) throw inconclusive();
    if (result.code !== 0) throw new Error("not signed");
  }
  const gatekeeper = await command("/usr/sbin/spctl", ["--assess", "--type", "execute", "--verbose=4", app], { timeoutMs: BUNDLE_VERIFY_TIMEOUT_MS });
  if (stopped(gatekeeper)) throw inconclusive();
  if (gatekeeper.code !== 0 || !/source=Notarized Developer ID/.test(`${gatekeeper.stdout}\n${gatekeeper.stderr}`)) throw new Error("not notarized");
  return team;
}
