import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { configEdits, gatewayPreferenceKeys, gatewayTargetMessage, nativeWritesViolation, partitionConfigEdits, type GatewayIdentity } from "./app-server-config-writes.js";
import { writePrivateJson } from "./config.js";
import { withPrivateFileLock } from "./private-file-lock.js";
import { applyDesktopEdits, isDesktopPreferenceKey, readDesktopPreferences } from "./desktop-preferences.js";
import { declaresServiceTier } from "./app-server-tier-offers.js";
import { gatewayProvider } from "./chat-identity.js";
import { object } from "./app-server-request-fields.js";
import { AppServerRoutingError } from "./app-server-routing-error.js";
import { inheritWrapperCliPath } from "./node-repl-cli-path.js";
import type { AppServerRouter } from "./app-server-router.js";
import type { ObjectValue } from "./app-server-router-types.js";

/**
 * The gateway's saved defaults and the configuration writes that reach them.
 * Each function is the body of the `AppServerRouter` method of the same name and runs with the instance as `this`; the class
 * delegates to it, so calls still go through the instance. Members it reads that the class marks `@internal` are shared for this.
 */

export async function readPreferences(this: AppServerRouter): Promise<void> {
  let saved: unknown;
  try { saved = JSON.parse(await readFile(this.preferencesPath, "utf8")); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") { this.preferences = {}; return; } throw new AppServerRoutingError("Gateway desktop preferences are unreadable"); }
  const preferences = object(saved);
  this.preferences = Object.fromEntries(Object.entries(preferences).filter(([key]) => gatewayPreferenceKeys.has(key)));
  if (typeof this.preferences.model !== "string" || !this.preferences.model) delete this.preferences.model;
  try {
    const desktop = readDesktopPreferences(preferences.desktop);
    if (Object.keys(desktop).length) this.preferences.desktop = desktop;
  } catch { throw new AppServerRoutingError("Gateway desktop display preferences are invalid"); }
}
/**
 * Gateway defaults are saved privately; every other edit is the caller's own native
 * configuration and reaches the native engine as it was sent. A batch that carries both
 * validates the private part first, forwards the native part, and saves only once that
 * write succeeded, so a refusal at either step leaves both files untouched.
 * A request with no gateway default reads and writes no private file, but it waits in the
 * same queue: one connection's configuration writes must reach the native engine in send
 * order, and a write that fails must not hold back the writes queued behind it.
 */
export async function writeConfig(this: AppServerRouter, method: string, request: ObjectValue): Promise<ObjectValue> {
  // ChatGPT stores the gateway wrapper as node_repl's CLI path; Local Work refuses that literal (see node-repl-cli-path.ts).
  const params = inheritWrapperCliPath(method, request, this.config.stateDirectory);
  const { privateEdits, nativeEdits } = partitionConfigEdits(configEdits(method, params));
  if (nativeEdits.length) {
    // The engine resolves a relative path in a native value against its own home, never against the
    // folder of the file this request happens to name, so a relative value is tried against that
    // home in both of its spellings: the one it is written with and the one its links resolve to.
    const identity: GatewayIdentity = { provider: gatewayProvider, isGatewayModel: value => typeof value === "string" && this.aliases.has(value),
      stateDirectory: resolve(this.config.stateDirectory), catalogPath: this.catalogPath, homeDirectory: homedir(), nativeHome: resolve(this.nativeHome) };
    const refusal = typeof params.filePath === "string" && params.filePath === this.preferencesPath ? gatewayTargetMessage
      : nativeWritesViolation(nativeEdits, identity);
    if (refusal) throw new AppServerRoutingError(refusal);
  }
  const queued = async (): Promise<ObjectValue> => privateEdits.length
    ? withPrivateFileLock(this.preferencesPath, async () => {
      await this.readPreferences();
      const preferences = this.planPreferences(params, privateEdits);
      if (!nativeEdits.length) return this.commitPreferences(preferences);
      // The native engine answers a mixed batch, so its result is what the caller sees.
      return this.backend(method, { ...params, edits: nativeEdits }).then(forwarded => this.commitPreferences(preferences, forwarded));
    })
    // No private part: the whole request belongs to the native engine and is forwarded unchanged.
    : this.backend(method, params);
  // A native write may change the engine's default provider, so the next chat list reads it again.
  const operation = this.writes.then(queued).finally(() => { if (nativeEdits.length) this.nativeDefault = undefined; });
  this.writes = operation.catch(() => undefined); return operation;
}
/** Checks a batch aimed at gateway defaults and returns the file it produces, without saving it. */
export function planPreferences(this: AppServerRouter, params: ObjectValue, edits: ObjectValue[]): ObjectValue {
  const modelEdit = edits.find(edit => edit.keyPath === "model");
  const chosen = modelEdit ? modelEdit.value : this.preferences.model;
  const local = edits.filter(edit => gatewayPreferenceKeys.has(String(edit.keyPath)));
  const desktopEdits = edits.filter(edit => isDesktopPreferenceKey(edit.keyPath));
  if (local.length && (typeof chosen !== "string" || !chosen)) throw new AppServerRoutingError("Select a model before saving its reasoning preferences");
  // Do not redirect writes explicitly aimed at a project or other profile.
  if (typeof params.filePath === "string" && params.filePath !== this.preferencesPath) throw new AppServerRoutingError("Gateway defaults are scoped to this adapter; choose a model without a custom config-file target");
  if (params.expectedVersion !== undefined && params.expectedVersion !== null) throw new AppServerRoutingError("Gateway default writes do not support a native config version guard");
  for (const edit of local) {
    if (!["replace", "upsert"].includes(String(edit.mergeStrategy)) || (edit.value !== null && typeof edit.value !== "string")) throw new AppServerRoutingError("Gateway defaults require string values with replace or upsert merge strategy");
    if (edit.keyPath === "service_tier" && edit.value !== null && typeof chosen === "string" && this.aliases.has(chosen) && !declaresServiceTier(this.extraModels, chosen, edit.value as string)) {
      throw new AppServerRoutingError("This gateway model does not offer that speed, so it cannot be the saved default. Choose Standard, or pick a model that offers it, then save again.", -32002);
    }
  }
  let desktop: ObjectValue;
  try { desktop = applyDesktopEdits(object(this.preferences.desktop), desktopEdits); }
  catch { throw new AppServerRoutingError("Gateway desktop display settings contain an unsupported value"); }
  const preferences: ObjectValue = { ...this.preferences, ...Object.fromEntries(local.map(edit => [String(edit.keyPath), edit.value])),
    ...(Object.keys(desktop).length ? { desktop } : {}) };
  if (modelEdit && chosen !== this.preferences.model && !local.some(edit => edit.keyPath === "service_tier")) delete preferences.service_tier;
  return preferences;
}
/** Saves the planned defaults; a mixed batch answers with what the native engine returned. */
export async function commitPreferences(this: AppServerRouter, preferences: ObjectValue, forwarded?: ObjectValue): Promise<ObjectValue> {
  await writePrivateJson(this.preferencesPath, preferences); this.preferences = preferences;
  return forwarded ?? { status: "ok", version: createHash("sha256").update(JSON.stringify(preferences)).digest("hex"), filePath: this.preferencesPath, overriddenMetadata: null };
}
