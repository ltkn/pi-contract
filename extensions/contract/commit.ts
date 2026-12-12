/**
 * `/contract:commit`: commit exactly the contract's as-yet-uncommitted
 * changed files, per repository, after the human confirms the full list —
 * in an editor, every offered file visible and removable, never anything
 * Contract did not offer. The last gate verdict rides along, bound to the
 * tree it judged: a PASS whose tree has since changed, a red or missing
 * gate, or a build still running all need an explicit commit-anyway. A
 * successful commit ends the contract: the active pointer is cleared, so
 * the next plan starts from idle instead of rebuilding the finished one.
 * With no UI to confirm in, it refuses — a commit is the human's act.
 */
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { computeTreeHash, readGate } from "./gate.ts";
import { changedFiles, git, hashFileContent, headSha, listedFiles, sweepBaseRefs } from "./git.ts";
import { readActive, readChange, resolveRepos, shownRepoPath, writeActive } from "./state.ts";

/** Paths with uncommitted changes against HEAD (untracked files included). */
async function uncommittedFiles(root: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (!(await headSha(root))) {
    for (const file of await listedFiles(root)) out.add(file);
    return out;
  }
  const diff = await git(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD"], { allowFail: true });
  for (const file of diff.stdout.split("\0").filter(Boolean)) out.add(file);
  const untracked = await git(root, ["ls-files", "--others", "--exclude-standard", "-z"], { allowFail: true });
  for (const file of untracked.stdout.split("\0").filter(Boolean)) out.add(file);
  return out;
}

export function registerCommit(pi: ExtensionAPI, onPhaseChange?: (ctx: ExtensionContext) => void): void {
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
        if (active.phase === "done" || active.phase === "paused") {
          const choice = await ctx.ui.select(
            `Contract "${active.name}" is ${active.phase} and nothing of its is left uncommitted — its files are already committed or discarded (by you, or by an earlier /contract:commit). Close the contract?`,
            ["Close the contract", "Leave it active"],
          );
          if (choice === "Close the contract") {
            writeActive(ctx.cwd, undefined);
            onPhaseChange?.(ctx);
            ctx.ui.notify(`Contract: "${active.name}" closed. /contract:plan starts the next one.`, "info");
          }
        } else {
          ctx.ui.notify(
            `Contract: nothing changed against the contract's bases. Nothing to commit. Contract "${active.name}" is still ${active.phase} — /contract:abandon closes it without committing.`,
            "info",
          );
        }
        return;
      }
      let subject = change?.title ?? active.name;
      const listing = perRepo.flatMap((r) => r.files.map((f) => shownRepoPath(r.rel, f)));
      // The verdict rides along with the confirmation, bound to its tree: a
      // PASS over exactly these bytes is a plain commit; a red or missing
      // gate, a PASS the tree has since moved away from, or a build still
      // running needs an explicit commit-anyway, never a plain commit.
      const gate = readGate(ctx.cwd, active.name);
      const bound = Boolean(gate?.treeHash) && (await computeTreeHash(ctx.cwd, active.name)) === gate?.treeHash;
      const plainPass = Boolean(gate?.ok && bound);
      const verdictLines: string[] = [];
      if (!gate) verdictLines.push("Last gate: no gate run yet for this contract.");
      else if (!gate.ok) verdictLines.push(`Last gate: FAIL (${new Date(gate.at).toLocaleString()}) — committing lands a red build.`);
      else if (bound) verdictLines.push(`Last gate: PASS (${new Date(gate.at).toLocaleString()}) on exactly this tree.`);
      else verdictLines.push(`Last gate: PASS (${new Date(gate.at).toLocaleString()}), but the tree has changed since — committing lands changes that PASS never judged.`);
      if (active.phase === "building") verdictLines.push("The build is still running in another session; these files are mid-work.");
      else if (active.phase === "planning") verdictLines.push("The contract is still in planning: frozen, but no build has gated it.");
      const needsAnyway = !plainPass || active.phase === "building" || active.phase === "planning";
      const header = `Commit ${total} file(s)${perRepo.length > 1 ? ` across ${perRepo.length} repositories` : ""}?`;
      const listingText = `${listing.slice(0, 20).join("\n")}${listing.length > 20 ? `\n… and ${listing.length - 20} more` : ""}`;
      const hasEditor = typeof ctx.ui.editor === "function";
      if (needsAnyway || !hasEditor) {
        const choices = needsAnyway ? ["Commit anyway", "Not yet"] : ["Commit them", "Not yet"];
        const choice = await ctx.ui.select(
          `${header}\n${verdictLines.join("\n")}\n${listingText}\n\nMessage:\n${subject}\n\nContract: ${active.name}`,
          choices,
        );
        if (!choice || !choices.includes(choice) || choice === "Not yet") return;
      }
      // The full list, editable: remove lines to leave files out, edit the
      // first line for the message subject. Only offered paths can come back
      // — a line Contract never offered is ignored, never committed.
      let chosen = perRepo;
      if (hasEditor) {
        const offered = new Map<string, { root: string; file: string }>();
        for (const repo of perRepo) {
          for (const file of repo.files) offered.set(shownRepoPath(repo.rel, file), { root: repo.root, file });
        }
        // Snapshot the offered bytes as the editor opens: whatever the
        // confirmation settles on must be exactly what it settles on at
        // commit time, on every path (plain PASS or commit-anyway).
        const offeredHashes = new Map<string, string>();
        for (const [shown, hit] of offered) offeredHashes.set(shown, await hashFileContent(path.join(hit.root, hit.file)));
        const edited = await ctx.ui.editor(
          `Contract commit — ${total} file(s); remove a line to leave that file out`,
          `${subject}\n\n${listing.join("\n")}`,
        );
        if (edited === undefined) return;
        const lines = edited.split("\n").map((l) => l.trim()).filter(Boolean);
        let rest = lines;
        if (lines.length > 0 && !offered.has(lines[0])) {
          subject = lines[0].slice(0, 200) || active.name;
          rest = lines.slice(1);
        }
        const picked = new Map<string, Set<string>>();
        for (const line of rest) {
          const hit = offered.get(line);
          if (!hit) continue;
          if (!picked.has(hit.root)) picked.set(hit.root, new Set());
          picked.get(hit.root)?.add(hit.file);
        }
        chosen = perRepo
          .map((repo) => ({ ...repo, files: repo.files.filter((f) => picked.get(repo.root)?.has(f)) }))
          .filter((repo) => repo.files.length > 0);
        if (chosen.length === 0) {
          ctx.ui.notify("Contract: no offered files left selected; nothing committed.", "warning");
          return;
        }
        // Bytes can move under the minutes-long editor (a builder in
        // another window): re-prove every picked file against the snapshot
        // taken as the editor opened, whatever the verdict path.
        for (const repo of chosen) {
          for (const file of repo.files) {
            if ((await hashFileContent(path.join(repo.root, file))) !== offeredHashes.get(shownRepoPath(repo.rel, file))) {
              ctx.ui.notify("Contract: a file changed while the commit editor was open, so committing would land bytes you never confirmed. Nothing was committed — rerun /contract:commit.", "warning");
              return;
            }
          }
        }
      }
      // A plain PASS skipped the commit-anyway ask on the strength of the
      // binding checked before the editor — re-prove it now, after the
      // minutes-long editor window, or the commit would land bytes the
      // PASS never judged under a plain confirmation.
      if (plainPass && (await computeTreeHash(ctx.cwd, active.name)) !== gate?.treeHash) {
        ctx.ui.notify("Contract: the tree changed while the commit editor was open, so the PASS no longer describes it. Nothing was committed — rerun /contract:commit.", "warning");
        return;
      }
      const chosenTotal = chosen.reduce((n, r) => n + r.files.length, 0);
      for (const repo of chosen) {
        const added = await git(repo.root, ["add", "--", ...repo.files], { allowFail: true });
        if (added.exitCode !== 0) {
          ctx.ui.notify(`Contract: git add failed in ${repo.rel}; nothing (further) committed.`, "error");
          return;
        }
        const committed = await git(repo.root, ["commit", "-q", "-m", subject, "-m", `Contract: ${active.name}`, "--only", "--", ...repo.files], {
          allowFail: true,
        });
        if (committed.exitCode !== 0) {
          ctx.ui.notify(`Contract: git commit failed in ${repo.rel}; files are staged but not committed.`, "error");
          return;
        }
      }
      for (const repo of repos) await sweepBaseRefs(repo.root, []);
      writeActive(ctx.cwd, undefined);
      onPhaseChange?.(ctx);
      ctx.ui.notify(`Contract: committed ${chosenTotal} file(s)${chosen.length > 1 ? ` across ${chosen.length} repositories` : ""}: ${subject}. The contract is closed — /contract:plan starts the next one.`, "info");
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
      for (const repo of resolveRepos(ctx.cwd, active.repos ?? [])) await sweepBaseRefs(repo.root, []);
      writeActive(ctx.cwd, undefined);
      onPhaseChange?.(ctx);
      ctx.ui.notify(`Contract: "${active.name}" abandoned. Its files are untouched; /contract:plan starts the next one.`, "info");
    },
  });
}
