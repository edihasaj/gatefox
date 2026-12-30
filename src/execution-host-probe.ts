import { createHash } from "node:crypto";
import type { Message } from "./app-server-connection.js";
import { ExecutionEngine, canonicalJson } from "./execution-host-engine.js";
import type { GatewaySdkRuntime } from "./gateway-sdk-runtime.js";
import type { ExecutionHostIdentity } from "./execution-host-attestation.js";
import { ExecutionProbeManager, type ScrubbedExecutionProbeReport } from "./execution-probe.js";
import type { ExecutionHostAttestation } from "./execution-host-types.js";

/** What `hostAttestation` reads from the host: its identity, its live generations and the SDK it runs. */
export interface AttestationSource {
  identity: ExecutionHostIdentity | undefined; engines: () => Iterable<ExecutionEngine>; codeModeAvailable: boolean; runtimeSha256: string; sdkSha256: string;
}
/** The host's attestation of itself and its generations, or undefined while its identity is unavailable. */
export const hostAttestation = (host: AttestationSource) => (): ExecutionHostAttestation | undefined => {
  const { identity, engines, codeModeAvailable, runtimeSha256, sdkSha256 } = host;
  if (!identity) return;
  const generations = [...engines()].filter(engine => !engine.closed && engine.owner.pid > 0).map(engine => ({
    revision: engine.record.revision,
    fingerprint: engine.fingerprint,
    toolModes: engine.descriptor.catalog.models.map(row => typeof row.tool_mode === "string" ? row.tool_mode : "unset"),
    runtimeBinarySha256: engine.descriptor.gatewaySdkSha256 ? runtimeSha256 : sdkSha256,
  })).sort((left, right) => left.revision.localeCompare(right.revision) || left.fingerprint.localeCompare(right.fingerprint));
  const compatibleGenerations = codeModeAvailable ? generations.length : generations.filter(row => row.toolModes.every(mode => mode === "direct")).length;
  return {
    ...identity,
    catalogFingerprint: createHash("sha256").update(canonicalJson(generations)).digest("hex"),
    sdkSha256: runtimeSha256,
    compatible: compatibleGenerations === generations.length,
    activeGenerations: generations.length,
    compatibleGenerations,
    incompatibleGenerations: generations.length - compatibleGenerations,
  };
};
/** What `hostProbe` reads from the host: its attestation, the runtime it selected at start, and whether it is closing or quiescing. */
export interface ProbeHost {
  attestation: () => ExecutionHostAttestation | undefined; selectedRuntime: () => Promise<GatewaySdkRuntime | undefined>;
  stopping: () => boolean; quiescing: () => boolean;
}
/** The execution probe: one canary run at a time, the last report while it still matches the host, and the manager's close. */
export function hostProbe(host: ProbeHost): { run(params: Message): Promise<ScrubbedExecutionProbeReport>; last(): ScrubbedExecutionProbeReport | undefined; close(): Promise<void> | undefined } {
  let probe: ExecutionProbeManager | undefined; let probing: Promise<ScrubbedExecutionProbeReport> | undefined;
  let lastProbe: ScrubbedExecutionProbeReport | undefined; let lastProbeAt = Number.NEGATIVE_INFINITY;
  const probeMatches = (report: ScrubbedExecutionProbeReport, current: ExecutionHostAttestation | undefined): boolean => !!current
    && report.hostPid === current.hostPid && report.startedAtMs === current.startedAtMs && report.runningRelease === current.runningRelease
    && report.sourceCommit === current.sourceCommit && report.catalogFingerprint === current.catalogFingerprint && report.sdkSha256 === current.sdkSha256;
  const executionProbe = (params: Message): Promise<ScrubbedExecutionProbeReport> => {
    if (Object.keys(params).length) return Promise.reject(new Error("Invalid execution probe"));
    if (host.stopping()) return Promise.reject(new Error("Execution host is closing"));
    if (host.quiescing()) return Promise.reject(new Error("Execution host is quiescing for an idle restart"));
    if (lastProbe && Date.now() - lastProbeAt < 30_000 && probeMatches(lastProbe, host.attestation())) return Promise.resolve(lastProbe);
    lastProbe = undefined;
    probe ??= new ExecutionProbeManager({
      // Revalidate the runtime the host selected at startup, while refusing a
      // repaired or replaced package as a new selection. A host that started
      // on the legacy app SDK cannot prove a packaged-SDK canary and must be
      // restarted before it adopts one.
      runtime: host.selectedRuntime,
      snapshot: (): ExecutionHostIdentity & { catalogFingerprint: string } => {
        const value = host.attestation();
        if (!value) throw new Error("Execution host identity is unavailable");
        return value;
      },
    });
    probing ??= probe.run().then(value => {
      lastProbe = value; lastProbeAt = Date.now(); return value;
    }).finally(() => { probing = undefined; });
    return probing;
  };
  return { run: executionProbe, last: () => lastProbe, close: () => probe?.close() };
}
