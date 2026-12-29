import { createHash } from "node:crypto";
import { declaredResponsesTools, normalizeResponsesToolChoice, normalizeResponsesTools } from "../protocol/request.js";
import type { ResponseToolIdentity, ResponsesRequest, ResponsesTool } from "../protocol/types.js";
import { ProviderError } from "./provider.js";
import { toolIdentityFailure } from "./tool-identity.js";

type Item = Record<string, unknown>;
type StrictFlag = { present: boolean; value?: unknown };
type Binding = { identity: ResponseToolIdentity; wireName: string; alias: string; strict: StrictFlag };

export interface ResponsesFunctionToolBridge {
  body: ResponsesRequest;
  /** Restores a provider wire name before the standard Responses call validator runs. */
  restoreItem(item: Item): Item;
}

const record = (value: unknown): Item | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Item : undefined;
const identityKey = (identity: ResponseToolIdentity): string => JSON.stringify([identity.type, identity.namespace || "", identity.name]);
const invalidRequest = () => new ProviderError("invalid_request", "Responses request contains an invalid caller tool", 400);


/** A custom tool has exactly one caller-visible string; extra fields would be discarded. */
export function validCustomFunctionEnvelope(identity: ResponseToolIdentity, arguments_: string): boolean {
  if (identity.type !== "custom") return true;
  try {
    const value = JSON.parse(arguments_);
    return record(value) !== undefined && typeof (value as Item).input === "string" && Object.keys(value as Item).length === 1;
  } catch { return false; }
}

type WirePrefix = "grok" | "or" | "ds";
function hashedWireName(identity: ResponseToolIdentity, prefix: WirePrefix): string {
  // A full SHA-256 base64url digest has only ASCII identifier characters and is
  // stable independently of catalog order, while staying below the providers' 64-character cap.
  return `${prefix}_${createHash("sha256").update(identityKey(identity)).digest("base64url")}`;
}

/**
 * Models copy readable names reliably and opaque hashes poorly: Claude-style clients on DeepSeek
 * answered `Bash` instead of `or_<hash>` in 7.9% of requests. Ordinary names therefore travel as
 * themselves, namespaced ones with a length prefix (`n5_files_read`) so separators stay unambiguous.
 * Reserved shapes (`n<digits>_`, the hash prefix), unsafe or long names use the stable hash.
 */
function readableWireName(identity: ResponseToolIdentity, prefix: WirePrefix): string | undefined {
  const ordinary = (name: string) => /^[A-Za-z][A-Za-z0-9_-]*$/.test(name);
  const namespace = identity.namespace && identity.namespace !== "functions" ? identity.namespace : undefined;
  if (!ordinary(identity.name) || namespace !== undefined && !ordinary(namespace)) return;
  const name = namespace ? `n${namespace.length}_${namespace}_${identity.name}` : identity.name;
  if (name.length > 64 || !namespace && (/^n\d+_/.test(name) || name.startsWith(`${prefix}_`))) return;
  return name;
}

/** One readable name per identity; names two identities share (a function and a custom tool) fall back to hashes. */
function wireName(identity: ResponseToolIdentity, prefix: WirePrefix, shared: ReadonlySet<string>): string {
  const readable = readableWireName(identity, prefix);
  return readable && !shared.has(readable) ? readable : hashedWireName(identity, prefix);
}

function strictFlags(tools: ResponsesTool[]): Map<string, StrictFlag> {
  const result = new Map<string, StrictFlag>();
  const add = (source: unknown, namespace?: string) => {
    const tool = record(source); if (!tool || tool.type !== "function") return;
    const nested = record(tool.function);
    const definition = nested || tool;
    if (typeof definition.name !== "string") return;
    const identity: ResponseToolIdentity = { type: "function", name: definition.name, ...(namespace ? { namespace } : {}) };
    const owner = Object.hasOwn(definition, "strict") ? definition : tool;
    result.set(identityKey(identity), Object.hasOwn(owner, "strict") ? { present: true, value: owner.strict } : { present: false });
  };
  for (const source of tools) {
    const namespace = record(source);
    if (namespace?.type !== "namespace") { add(source); continue; }
    if (!Array.isArray(namespace.tools)) continue;
    const prefix = namespace.name === "functions" ? undefined : typeof namespace.name === "string" ? namespace.name : undefined;
    for (const child of namespace.tools) add(child, prefix);
  }
  return result;
}

function replayBinding(bindings: Map<string, Binding>, item: Item, type: ResponseToolIdentity["type"], prefix: WirePrefix, taken: ReadonlySet<string>): Binding {
  if (typeof item.name !== "string" || !item.name) throw invalidRequest();
  const rawNamespace = item.namespace;
  if (rawNamespace !== undefined && typeof rawNamespace !== "string") throw invalidRequest();
  const namespace = rawNamespace === "functions" ? undefined : rawNamespace;
  const identity: ResponseToolIdentity = { type, name: item.name, ...(namespace ? { namespace } : {}) };
  // History may contain a tool the caller removed or changed since its previous
  // turn. It still has to reach the provider under the identity it had when issued; only
  // fresh provider calls are limited to the active catalog below.
  // An undeclared historical tool never borrows a declared tool's readable name.
  return bindings.get(identityKey(identity)) || { identity, wireName: wireName(identity, prefix, taken), alias: namespace ? `${namespace}.${identity.name}` : identity.name, strict: { present: false } };
}

function replayItem(item: Item, bindings: Map<string, Binding>, prefix: WirePrefix, taken: ReadonlySet<string>): Item | undefined {
  if (item.type === "additional_tools") return;
  if (item.type === "function_call" || item.type === "custom_tool_call") {
    const binding = replayBinding(bindings, item, item.type === "custom_tool_call" ? "custom" : "function", prefix, taken);
    const { namespace: _namespace, name: _name, input, arguments: arguments_, ...rest } = item;
    if (item.type === "custom_tool_call") {
      if (typeof input !== "string") throw invalidRequest();
      return { ...rest, type: "function_call", name: binding.wireName, arguments: JSON.stringify({ input }) };
    }
    if (typeof arguments_ !== "string") throw invalidRequest();
    return { ...rest, type: "function_call", name: binding.wireName, arguments: arguments_ };
  }
  if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
    const { namespace: _namespace, name: _name, ...rest } = item;
    return { ...rest, type: "function_call_output" };
  }
  return item;
}

/** Translate tools only after a provider-specific route has selected the function-only wire. */
export function responsesFunctionTools(body: ResponsesRequest, prefix: WirePrefix): ResponsesFunctionToolBridge {
  // Use the already copy-on-write outgoing body, so collaboration's plaintext
  // schema normalization remains effective without ever mutating the caller.
  const declared = declaredResponsesTools(body);
  const strict = strictFlags(declared);
  const bindings = new Map<string, Binding>();
  const identities = new Map<string, Binding>();
  const aliases = new Map<string, Binding>();
  const definitions = normalizeResponsesTools(declared);
  const owners = new Map<string, Set<string>>();
  for (const definition of definitions) {
    const readable = readableWireName(definition.function.responseTool!, prefix);
    if (readable) owners.set(readable, (owners.get(readable) ?? new Set()).add(identityKey(definition.function.responseTool!)));
  }
  const shared = new Set([...owners].filter(([, keys]) => keys.size > 1).map(([name]) => name));
  const wireTools = definitions.map(definition => {
    const identity = definition.function.responseTool!;
    const binding: Binding = { identity, wireName: wireName(identity, prefix, shared), alias: definition.function.name, strict: strict.get(identityKey(identity)) || { present: false } };
    const collision = bindings.get(binding.wireName);
    if (collision && identityKey(collision.identity) !== identityKey(identity)) throw invalidRequest();
    bindings.set(binding.wireName, binding); identities.set(identityKey(identity), binding); aliases.set(binding.alias, binding);
    // `normalizeResponsesTools` supplies the shared custom grammar description
    // and its `{input: string}` schema. Replace only the local alias and private
    // responseTool metadata with the provider's function wire definition.
    const { responseTool: _responseTool, name: _alias, ...wireDefinition } = definition.function;
    const description = typeof wireDefinition.description === "string" ? wireDefinition.description : "";
    // A namespaced or hashed wire name is a transport identifier. Keep the
    // caller-visible alias in the prompt so existing instructions such as
    // `functions.exec_command` retain their meaning after flattening.
    return { type: "function" as const, name: binding.wireName, ...wireDefinition,
      description: `Caller tool identity: ${binding.alias}${description ? `\n${description}` : ""}`,
      ...(binding.strict.present ? { strict: binding.strict.value } : {}) };
  });
  let toolChoice = body.tool_choice;
  const normalizedChoice = normalizeResponsesToolChoice(body.tool_choice);
  if (typeof normalizedChoice === "object") {
    const binding = aliases.get(normalizedChoice.function.name);
    if (!binding) throw invalidRequest();
    toolChoice = { type: "function", name: binding.wireName };
  } else if (normalizedChoice !== undefined) toolChoice = normalizedChoice;
  const taken = new Set([...bindings.keys(), ...shared]);
  const input = Array.isArray(body.input) ? body.input.flatMap(source => {
    const item = record(source); if (!item) return [source];
    const transformed = replayItem(item, identities, prefix, taken);
    return transformed === undefined ? [] : [transformed];
  }) as ResponsesRequest["input"] : body.input;
  const bridged: ResponsesRequest = { ...body, tools: wireTools, ...(input !== body.input ? { input } : {}), ...(toolChoice !== body.tool_choice ? { tool_choice: toolChoice } : {}) };
  return {
    body: bridged,
    restoreItem(item): Item {
      if (item.type !== "function_call") return item;
      if (typeof item.name !== "string" || !item.name) throw toolIdentityFailure("missing_tool_name");
      if (item.namespace !== undefined) throw toolIdentityFailure("unexpected_tool_namespace");
      const binding = bindings.get(item.name); if (!binding) throw toolIdentityFailure("unknown_wire_tool");
      return { ...item, name: binding.identity.name, ...(binding.identity.namespace ? { namespace: binding.identity.namespace } : {}) };
    },
  };
}
