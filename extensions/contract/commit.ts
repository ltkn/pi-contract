/**
 * `/contract:commit`: commit exactly the contract's as-yet-uncommitted
 * changed files, per repository, after the human confirms the full list.
 * Never `.pi/`, never anything Contract did not offer. A successful commit
 * ends the contract: the active pointer is cleared, so the next plan starts
 * from idle instead of rebuilding the finished one. With no UI to confirm
 * in, it refuses — a commit is the human's act.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readGate } from "./gate.ts";
import { changedFiles, git, headSha, listedFiles } from "./git.ts";
import { readActive, readChange, resolveRepos, shownRepoPath, writeActive } from "./state.ts";

/** Paths with uncommitted changes against HEAD (untracked files included). */
async function uncommittedFiles(root: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (!(await headSha(root))) {
    for (const file of await listedFiles(root)) out.add(file);
    return out;
  }
  const diff = await git(root, ["diff", "--name-only", "-z", "HEAD"], { allowFail: true });
  for (const file of diff.stdout.split("\0").filter(Boolean)) out.add(file);
  const untracked = await git(root, ["ls-files", "--others", "--exclude-standard", "-z"], { allowFail: true });
  for (const file of untracked.stdout.split("\0").filter(Boolean)) out.add(file);
  return out;
}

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
        // Against the contract base, minus anything already committed: a
        // retry after a partial multi-repo commit offers only what is left.
        const uncommitted = await uncommittedFiles(repo.root);
        const files = (await changedFiles(repo.root, base)).filter((f) => uncommitted.has(f));
        if (files.length > 0) perRepo.push({ rel: repo.rel, root: repo.root, files });
      }
      const total = perRepo.reduce((n, r) => n + r.files.length, 0);
      if (total === 0) {
        ctx.ui.notify("Contract: nothing changed against the contract's bases. Nothing to commit.", "info");
        return;
      }
      const message = `${change?.title ?? active.name}\n\nContract: ${active.name}`;
      const listing = perRepo.flatMap((r) => r.files.map((f) => shownRepoPath(r.rel, f)));
      // The verdict rides along with the one confirmation: a red (or never
      // run) gate needs an explicit commit-anyway, never a plain commit.
      const gate = readGate(ctx.cwd, active.name);
      const verdict = !gate
        ? "Last gate: no gate run yet for this contract."
        : gate.ok
          ? `Last gate: PASS (${new Date(gate.at).toLocaleString()})`
          : `Last gate: FAIL (${new Date(gate.at).toLocaleString()}) — committing lands a red build.`;
      const choices = gate?.ok ? ["Commit them", "Not yet"] : ["Commit anyway", "Not yet"];
      const choice = await ctx.ui.select(
        `Commit ${total} file(s)${perRepo.length > 1 ? ` across ${perRepo.length} repositories` : ""}?\n${verdict}\n${listing.slice(0, 20).join("\n")}${listing.length > 20 ? `\n… and ${listing.length - 20} more` : ""}\n\nMessage:\n${message}`,
        choices,
      );
      if (!choice || !choices.includes(choice) || choice === "Not yet") return;
      for (const repo of perRepo) {
        const added = await git(repo.root, ["add", "--", ...repo.files], { allowFail: true });
        if (added.exitCode !== 0) {
          ctx.ui.notify(`Contract: git add failed in ${repo.rel}; nothing (further) committed.`, "error");
          return;
        }
        const committed = await git(
          repo.root,
          ["commit", "-q", "-m", change?.title ?? active.name, "-m", `Contract: ${active.name}`, "--only", "--", ...repo.files],
          { allowFail: true },
        );
        if (committed.exitCode !== 0) {
          ctx.ui.notify(`Contract: git commit failed in ${repo.rel}; files are staged but not committed.`, "error");
          return;
        }
      }
      writeActive(ctx.cwd, undefined);
      ctx.ui.notify(`Contract: committed ${total} file(s)${perRepo.length > 1 ? ` across ${perRepo.length} repositories` : ""}: ${change?.title ?? active.name}. The contract is closed — /contract:plan starts the next one.`, "info");
    },
  });

  // The explicit end for a contract that will not be committed: tracking
  // stops, the tree stays exactly as it is. A running builder loses its
  // ownership (ct_done and its guards follow the active pointer) — that is
  // the point, and the confirmation says so.
  pi.registerCommand("contract:abandon", {
    description: "Abandon the active contract: Contract stops tracking it (files stay as they are).",
    handler: async (_args, ctx) => {
      const active = readActive(ctx.cwd);
      if (!active) {
        ctx.ui.notify("Contract: no active contract to abandon.", "warning");
        return;
      }
      if (!ctx.hasUI) {
        ctx.ui.notify("Contract: refusing to abandon without a human to confirm.", "error");
        return;
      }
      const choice = await ctx.ui.select(
        `Abandon contract "${active.name}" (${active.phase})? Its files stay exactly as they are; Contract stops tracking it, and a running builder loses ct_done and its guards.`,
        ["Abandon it", "Keep it"],
      );
      if (choice !== "Abandon it") return;
      writeActive(ctx.cwd, undefined);
      ctx.ui.notify(`Contract: "${active.name}" abandoned. Its files are untouched; /contract:plan starts the next one.`, "info");
    },
  });
}
