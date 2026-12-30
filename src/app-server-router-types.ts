/** Types shared by `AppServerRouter` and its sibling `app-server-router-*` modules. */
import type { ChatKind } from "./chat-identity.js";

export type ObjectValue = Record<string, unknown>;
/** `kind` decides every gateway rule; `provider` is only what the chat was saved with, reported as its identity. */
export type ThreadRoute = { kind: ChatKind; provider?: string; model?: string; serviceTier?: string | null; nativeChildModel?: string };
