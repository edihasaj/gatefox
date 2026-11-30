import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parsePs, type ProcessRow } from "./versions.js";

const exec = promisify(execFile);

/**
 * The first release whose desktop adapter and SSH listener carry a session through a host restart: with no native turn
 * running they rejoin the restarted host's engine as the same session (docs/engine-exits.md, "Surviving a host restart").
 */
export const hostRestartSurvivedFrom = "1.6.2";

/**
 * Whether a command line is an app attached to this Mac's gateway: a desktop adapter (ChatGPT's own app-server connection, or
 * a relay session) or an SSH listener serving a remote app. Each holds a control connection to the execution host, and moving
 * the host closes it. An outgoing SSH proxy to another Mac is not attached here.
 */
function attachedCommand(command: string): boolean {
  return /\bcli\.js codex-shim\b/.test(command) && (!/\s--ssh(\s|$)/.test(command) || !/\sproxy(\s|$)/.test(command));
}
export function attachedFromPs(output: string): boolean { return output.split("\n").some(attachedCommand); }
/** The attached apps in a `ps -o pid=,uid=,lstart=,command=` listing. */
export function attachedRows(output: string): ProcessRow[] { return parsePs(output).filter(row => attachedCommand(row.command)); }

const marker = /\/releases\/(\d+\.\d+\.\d+)\/\.gateway-release$/;
/**
 * The releases whose `.gateway-release` marker process `pid` holds open, from `lsof -a -p <pid> -Ffdn`. Every process of a
 * managed release keeps its release's marker open for as long as it runs (release-retention.ts), so this names the code it
 * loaded even when it started through the `current` link. Only a numeric descriptor of the matching process counts.
 */
export function heldReleaseMarkers(out: string, pid: number): string[] {
  const releases = new Set<string>(); let owns = false; let descriptor = false;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) { owns = line === `p${pid}`; descriptor = false; continue; }
    if (!owns) continue;
    if (line.startsWith("f")) { descriptor = /^\d+[rwu-]?$/.test(line.slice(1)); continue; }
    const match = descriptor && line.startsWith("n") ? marker.exec(line.slice(1)) : null;
    if (match) releases.add(match[1]!);
  }
  return [...releases];
}

const parts = (release: string) => release.split(".").map(Number);
/** Whether release `a` is `b` or later; both are `x.y.z`. */
export function releaseAtLeast(a: string, b: string): boolean {
  const [x, y] = [parts(a), parts(b)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return true;
}

const listProcesses = async () => (await exec("/bin/ps", ["-U", String(process.getuid?.() ?? 0), "-o", "pid=,uid=,lstart=,command="],
  { timeout: 5000, maxBuffer: 8 * 1024 * 1024 })).stdout;
// On a Mac at load 250, lsof took 5 to 9 s per process; each process is asked once (see AttachedApps).
const listFiles = async (pid: number) => (await exec("lsof", ["-a", "-p", String(pid), "-Ffdn"], { timeout: 30_000, maxBuffer: 8 * 1024 * 1024 })).stdout;

/**
 * The apps attached to this Mac's gateway, and whether a host restart would cut any of them. An app of release 1.6.2 or
 * later survives it; an older one, or one whose release cannot be told (a checkout run, or a process `lsof` could not read),
 * may not. A process's release never changes, so each is looked up once, by pid and start time.
 */
export class AttachedApps {
  /** Oldest release whose marker each process holds; `null` when it holds none, such as a run from a checkout. */
  private readonly releases = new Map<string, string | null>();
  constructor(private readonly ps: () => Promise<string> = listProcesses, private readonly lsof: (pid: number) => Promise<string> = listFiles) {}

  /** Whether an attached app may not survive a host restart. A process list that cannot be read counts as one: holding is safe. */
  async atRisk(): Promise<boolean> {
    let rows: ProcessRow[];
    try { rows = attachedRows(await this.ps()); } catch { return true; }
    const live = new Set(rows.map(row => `${row.pid}@${row.startedAt}`));
    for (const key of this.releases.keys()) if (!live.has(key)) this.releases.delete(key);
    for (const row of rows) {
      const key = `${row.pid}@${row.startedAt}`;
      if (!this.releases.has(key)) {
        let held: string[];
        try { held = heldReleaseMarkers(await this.lsof(row.pid), row.pid); } catch { return true; } // Asked again at the next check.
        this.releases.set(key, held.sort((a, b) => releaseAtLeast(a, b) ? 1 : -1)[0] ?? null);
      }
      const release = this.releases.get(key);
      if (!release || !releaseAtLeast(release, hostRestartSurvivedFrom)) return true;
    }
    return false;
  }
}

/** Whether any app is attached at all, from the process list alone. Unknown is attached: holding is the safe answer. */
export async function appsAttached(ps: () => Promise<string> = listProcesses): Promise<boolean> {
  try { return attachedFromPs(await ps()); } catch { return true; }
}
