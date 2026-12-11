/**
 * `/contract:commit`: commit exactly the contract's changed files, after the
 * human confirms. Never `.pi/`, never anything pb did not offer. With no UI
 * to confirm in, it refuses — a commit is the human's act.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { changedFiles, git } from "./git.ts";
import { readActive, readChange } from "./state.ts";

export function registerCommit(pi: ExtensionAPI): void {
  pi.registerCommand("contract:commit", {
    description: "Commit the contract's changed files, per repository (one here), after you confirm the list and message.",
    handler: async (_args, ctx) => {
      const active = readActive(ctx.cwd);
      if (!active) {
        ctx.ui.notify("Contract: no active contract to commit.", "warning");
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify("Contract: refusing to commit without a human to confirm.", "error");
        return;
      }
      const files = await changedFiles(ctx.cwd, active.baseSha);
      if (files.length === 0) {
        ctx.ui.notify("Contract: nothing changed against the contract's base. Nothing to commit.", "info");
        return;
      }
      const change = readChange(ctx.cwd, active.name);
      const message = `${change?.title ?? active.name}\n\nContract: ${active.name}`;
      const choice = await ctx.ui.select(
        `Commit ${files.length} file(s)?\n${files.slice(0, 20).join("\n")}${files.length > 20 ? `\n… and ${files.length - 20} more` : ""}\n\nMessage:\n${message}`,
        ["Commit them", "Not yet"],
      );
      if (choice !== "Commit them") return;
      const added = await git(ctx.cwd, ["add", "--", ...files], { allowFail: true });
      if (added.exitCode !== 0) {
        ctx.ui.notify("Contract: git add failed; nothing committed.", "error");
        return;
      }
      const committed = await git(ctx.cwd, ["commit", "-m", message.split("\n")[0], "--only", "--", ...files], { allowFail: true });
      if (committed.exitCode !== 0) {
        ctx.ui.notify("Contract: git commit failed; files are staged but not committed.", "error");
        return;
      }
      ctx.ui.notify(`Contract: committed ${files.length} file(s): ${change?.title ?? active.name}`, "info");
    },
  });
}
