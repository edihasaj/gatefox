import type { ServiceComponent, ServicePlan } from "./service-plan.js";

/**
 * The SSH tunnels `next` adds to `current` when that is the plan's only change: every existing component is kept
 * verbatim and in order, the plan-wide settings are unchanged, and each new component is a tunnel (`gateway tunnel install` writes only OpenSSH ones). A
 * running supervisor starts exactly these in place, so `gateway tunnel install` needs no service restart. Any
 * other difference (a removal, a changed argument, a new non-tunnel component) returns undefined and keeps its
 * existing rule: it applies at the next service restart.
 */
export function addedTunnels(current: ServicePlan, next: ServicePlan): ServiceComponent[] | undefined {
  const { components: before, ...settings } = current; const { components: after, ...nextSettings } = next;
  if (JSON.stringify(settings) !== JSON.stringify(nextSettings) || after.length <= before.length) return undefined;
  if (before.some((component, index) => JSON.stringify(component) !== JSON.stringify(after[index]))) return undefined;
  const added = after.slice(before.length);
  if (added.some(component => component.kind !== "tunnel")) return undefined;
  return added;
}

/** How often a running supervisor looks for tunnels added to its plan. */
export const planWatchMs = (): number => Number(process.env.GATEWAY_PLAN_WATCH_MS) || 15_000;
