import { freemem, loadavg, totalmem } from "node:os";
import { telemetry } from "../telemetry.js";

/** Fixed labels for what a starting CLI printed on stderr. The text itself is never recorded. */
const stderrKinds: Array<[string, RegExp]> = [
  ["lock", /\block(ed|file)?\b|EBUSY|EAGAIN/i],
  ["network", /ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|fetch failed|socket hang up/i],
  ["auth", /oauth|unauthori[sz]ed|\b401\b|credential|keychain|not logged in|login/i],
  ["limit", /rate.?limit|\b429\b|overloaded|\b529\b/i],
  ["filesystem", /EACCES|EPERM|ENOSPC|EMFILE|ENFILE|ENOENT/i],
];
/** Only the start is classified; a long session's stderr is not scanned. */
const classifiedBytes = 64 * 1024;

/**
 * Records how far one Claude CLI start got, so a start that misses its deadline says where it stalled: before the
 * process printed anything, after it printed but before its tool server connected, or after the tool server
 * connected while `initialize` stayed unanswered. Counts, durations and fixed labels only.
 */
export class ClaudeStartProbe {
  private readonly startedAt = Date.now();
  private spawnedAt?: number; private firstOutputAt?: number; private outputLines = 0;
  private stderrBytes = 0; private readonly kinds = new Set<string>(); private done = false;

  spawned(): void { this.spawnedAt ??= Date.now(); }
  output(): void { if (this.done) return; this.firstOutputAt ??= Date.now(); this.outputLines++; }
  stderr(chunk: Buffer | string): void {
    if (this.done) return;
    const before = this.stderrBytes; this.stderrBytes += Buffer.byteLength(chunk);
    if (before >= classifiedBytes) return;
    const text = String(chunk);
    for (const [kind, pattern] of stderrKinds) if (pattern.test(text)) this.kinds.add(kind);
    if (!this.kinds.size && text.trim()) this.kinds.add("other");
  }
  /** The start finished, one way or the other; later output is the session's own. */
  finish(): void { this.done = true; }

  /** One `claude_start_stalled` event for a start that failed its deadline. */
  report(reason: "initialize_timeout" | "tool_server_timeout" | "spawn_failed", toolServer: "none" | "waiting" | "connected", exited: boolean): void {
    const now = Date.now();
    const stage = toolServer === "connected" ? "tool_server_connected" : this.firstOutputAt === undefined ? "no_output" : "output_before_tool_server";
    telemetry("claude_start_stalled", {
      reason, stage, toolServer, exited, elapsedMs: now - this.startedAt,
      spawnMs: this.spawnedAt === undefined ? null : this.spawnedAt - this.startedAt,
      firstOutputMs: this.firstOutputAt === undefined ? null : this.firstOutputAt - this.startedAt,
      outputLines: this.outputLines, stderrBytes: this.stderrBytes, stderrKinds: [...this.kinds].sort().join(",") || "none",
      load1: Math.round(loadavg()[0] * 10) / 10, freeMemoryPercent: Math.round(freemem() / totalmem() * 100),
    });
    this.finish();
  }
}
