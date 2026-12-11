/**
 * `/contract:commit`: commit exactly the contract's changed files, per
 * repository, after the human confirms the full list. Never `.pi/`, never
 * anything Contract did not offer. With no UI to confirm in, it refuses —
 * a commit is the human's act.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { changedFiles, git } from "./git.ts";
import { readActive, readChange, resolveRepos, shownRepoPath } from "./state.ts";

export function registerCommit(pi: ExtensionAPI): void {
  pi.registerCommand("contract:commit", {
    description: "Commit the contract's changed files (per repository, when the contract spans several), after you confirm the list and message.",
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
      const change = readChange(ctx.cwd, active.name);
      const baseShas = active.baseShas ?? change?.baseShas ?? {};
      const repos = resolveRepos(ctx.cwd, change?.repos ?? active.repos ?? []);
      const perRepo: { rel: string; root: string; files: string[] }[] = [];
      for (const repo of repos) {
        const base = baseShas[repo.rel] ?? (repo.rel === "." ? active.baseSha : null);
        const files = await changedFiles(repo.root, base);
        if (files.length > 0) perRepo.push({ rel: repo.rel, root: repo.root, files });
      }
      const total = perRepo.reduce((n, r) => n + r.files.length, 0);
      if (total === 0) {
        ctx.ui.notify("Contract: nothing changed against the contract's bases. Nothing to commit.", "info");
        return;
      }
      const message = `${change?.title ?? active.name}\n\nContract: ${active.name}`;
      const listing = perRepo.flatMap((r) => r.files.map((f) => shownRepoPath(r.rel, f)));
      const choice = await ctx.ui.select(
        `Commit ${total} file(s)${perRepo.length > 1 ? ` across ${perRepo.length} repositories` : ""}?\n${listing.slice(0, 20).join("\n")}${listing.length > 20 ? `\n… and ${listing.length - 20} more` : ""}\n\nMessage:\n${message}`,
        ["Commit them", "Not yet"],
      );
      if (choice !== "Commit them") return;
      for (const repo of perRepo) {
        const added = await git(repo.root, ["add", "--", ...repo.files], { allowFail: true });
        if (added.exitCode !== 0) {
          ctx.ui.notify(`Contract: git add failed in ${repo.rel}; nothing (further) committed.`, "error");
          return;
        }
        const committed = await git(repo.root, ["commit", "-q", "-m", message.split("\n")[0], "--only", "--", ...repo.files], { allowFail: true });
        if (committed.exitCode !== 0) {
          ctx.ui.notify(`Contract: git commit failed in ${repo.rel}; files are staged but not committed.`, "error");
          return;
        }
      }
      ctx.ui.notify(`Contract: committed ${total} file(s)${perRepo.length > 1 ? ` across ${perRepo.length} repositories` : ""}: ${change?.title ?? active.name}`, "info");
    },
  });
}
