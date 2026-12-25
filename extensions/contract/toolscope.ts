/**
 * Contract's model-facing tools are phase-scoped: ct_spec freezes a plan and
 * belongs to a planning conversation, ct_done runs the builder's gate and
 * belongs to the contract's builder session; ct_explore and ct_try belong to
 * every session. Pi declares only the active tools to the model, so the
 * extension keeps each phase tool active exactly where it applies — one
 * declaration less to read, and a model cannot reach for the wrong phase's
 * tool without being told why. A direct call of a hidden tool still happens
 * (compaction, a model's memory of an earlier session): Pi 1.11's
 * `directCallError` on the always-active tools turns it into where-and-how
 * guidance instead of `Tool ct_done not found`.
 */
import type { ExtensionAPI, ExtensionContext, ToolLoadout } from "@earendil-works/pi-coding-agent";
import { isBuilderSession } from "./build.ts";
import { isPlanningSession } from "./plan.ts";

/**
 * Align the active tools with this session's phase: ct_spec active iff
 * planning here, ct_done active iff this is the active contract's builder
 * session. Every other tool keeps its place untouched (a user's --tools
 * allowlist stays authoritative: an unregistered name is ignored by Pi).
 *
 * Called only before an agent run: Pi's setActiveTools drops restored
 * pending tool names when an active tool is deactivated, and Pi clears the
 * same pending set at run start anyway — so syncing before the first run is
 * free, while syncing at session_start could drop late-registering restored
 * tools (an MCP server connecting after resume) during the startup window.
 */
export function syncContractTools(pi: ExtensionAPI, ctx: ExtensionContext): void {
  if (typeof pi.getActiveTools !== "function" || typeof pi.setActiveTools !== "function") return;
  try {
    const active = pi.getActiveTools();
    const planning = isPlanningSession(ctx);
    const building = isBuilderSession(ctx);
    const next = active.filter((name) => {
      if (name === "ct_spec") return planning;
      if (name === "ct_done") return building;
      return true;
    });
    if (planning && !next.includes("ct_spec")) next.push("ct_spec");
    if (building && !next.includes("ct_done")) next.push("ct_done");
    if (next.length === active.length && next.every((name, index) => name === active[index])) return;
    pi.setActiveTools(next);
  } catch {
    /* a replaced session's stale pi, or a test double without the tool runtime */
  }
}

/**
 * The model's direct call of a Contract tool this turn does not declare.
 * Undefined for tools it knows nothing about (and for tools the turn does
 * declare, which Pi may activate mid-batch), so the loop's own
 * `Tool <name> not found` stays for everything else.
 */
export function hiddenContractToolError(toolName: string, loadout: ToolLoadout): string | undefined {
  if (loadout?.declared?.some((tool) => tool.name === toolName)) return undefined;
  if (toolName === "ct_spec") {
    return "ct_spec freezes a plan as the contract and is available only while planning in this conversation. Type /c:plan to start planning; /c:build freezes the plan from the planning session.";
  }
  if (toolName === "ct_done") {
    return "ct_done runs the contract gate and is available only in the contract's builder session. The builder calls it when the work is done; from another session type /c:check to run the gate now.";
  }
  return undefined;
}
