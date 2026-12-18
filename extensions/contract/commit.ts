/**
 * `/c:commit`: commit exactly the contract's as-yet-uncommitted
 * changed files, per repository, after the human confirms the full list —
 * in an editor, every offered file visible and removable, never anything
 * Contract did not offer. The last gate verdict rides along, bound to the
 * tree it judged: a PASS whose tree has since changed, a red or missing
 * gate, or a build still running all need an explicit commit-anyway. A
 * successful commit ends the contract: the active pointer is cleared, so
 * the next plan starts from idle instead of rebuilding the finished one.
 * With no UI to confirm in, it refuses — a commit is the human's act.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { computeTreeHash, readGate } from "./gate.ts";
import { changedFiles, deleteBaseRefs, git, hashFileContent, headSha, listedFiles, repoProblem, submoduleContentDirty } from "./git.ts";
import { clearActiveIf, readActive, readChange, resolveRepos, shownRepoPath } from "./state.ts";

/** A staged blob's bytes by object id (binary-safe), or undefined when git cannot produce it. */
function stagedBlob(cwd: string, oid: string): Buffer | undefined {
  const r = spawnSync("git", ["cat-file", "blob", oid], { cwd, maxBuffer: 256 * 1024 * 1024 });
  return r.status === 0 ? r.stdout : undefined;
}

/** Paths with uncommitted changes against HEAD (untracked files included). */
async function uncommittedFiles(root: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (!(await headSha(root))) {
    for (const file of await listedFiles(root)) out.add(file);
    return out;
  }
  const diff = await git(root, ["diff", "--name-only", "--no-renames", "-z", "HEAD"], { allowFail: true });
  if (diff.exitCode !== 0) throw new Error(`git diff failed in ${root}`);
  for (const file of diff.stdout.split("\0").filter(Boolean)) out.add(file);
  const untracked = await git(root, ["ls-files", "--others", "--exclude-standard", "-z"], { allowFail: true });
  if (untracked.exitCode !== 0) throw new Error(`git ls-files failed in ${root}`);
  for (const file of untracked.stdout.split("\0").filter(Boolean)) out.add(file);
  return out;
}

export function registerCommit(pi: ExtensionAPI, onPhaseChange?: (ctx: ExtensionContext) => void): void {
  pi.registerCommand("c:commit", {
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
      // Identity snapshot: dialogs/editors can take minutes, and another
      // session may close this contract and freeze a successor meanwhile.
      // File bytes are re-proved below; the *contract* must be re-proved too,
      // or this command would close (and delete the anchors of) the successor.
      const identity = { name: active.name, generation: change?.specGeneration ?? 0 };
      const stillOurs = (): boolean => {
        const now = readActive(ctx.cwd);
        return Boolean(now && now.name === identity.name && (readChange(ctx.cwd, now.name)?.specGeneration ?? 0) === identity.generation);
      };
      const movedNotice = (): void =>
        ctx.ui.notify(`Contract: "${identity.name}" is no longer the active contract (it moved in another session), so nothing was committed or closed here. Rerun /c:commit.`, "warning");
      const baseShas = active.baseShas ?? change?.baseShas ?? {};
      const repos = resolveRepos(ctx.cwd, change?.repos ?? active.repos ?? []);
      const perRepo: { rel: string; root: string; files: string[] }[] = [];
      for (const repo of repos) {
        // A repo that vanished or stopped being a work tree is named and
        // refused by name — never silently skipped (its files would strand).
        const problem = await repoProblem(repo.root);
        if (problem) {
          ctx.ui.notify(`Contract: ${problem} — refusing to commit a partial set. Restore it, then rerun /c:commit.`, "error");
          return;
        }
        const base = baseShas[repo.rel] ?? (repo.rel === "." ? active.baseSha : null);
        // Against the contract base, minus anything already committed: a
        // retry after a partial multi-repo commit offers only what is left.
        let files: string[];
        try {
          const uncommitted = await uncommittedFiles(repo.root);
          files = (await changedFiles(repo.root, base)).filter((f) => uncommitted.has(f));
        } catch (err) {
          ctx.ui.notify(`Contract: could not list ${repo.rel}'s changed files (${err instanceof Error ? err.message : String(err)}) — refusing to commit a partial set.`, "error");
          return;
        }
        // A gitlink whose submodule worktree is dirty must never be
        // offered as if `git add` carried its content: committing the
        // gitlink lands only the recorded commit (the gate judged the
        // dirty content), and an uncommitted-only submodule makes
        // `git commit --only -- sub` fail "no changes" forever. Refuse
        // by name, whole commit, until the human commits or stashes
        // inside the submodule.
        for (const f of files) {
          const abs = path.join(repo.root, f);
          try {
            const st = fs.lstatSync(abs);
            if (st.isDirectory() && fs.existsSync(path.join(abs, ".git")) && (await submoduleContentDirty(abs))) {
              ctx.ui.notify(
                `Contract: submodule ${shownRepoPath(repo.rel, f)} has uncommitted changes — commit or stash inside ${f} first, then rerun /c:commit. A gitlink commit carries only the recorded commit, never the dirty content the gate judged.`,
                "error",
              );
              return;
            }
          } catch {
            /* vanished mid-listing: the offer below re-lists on rerun */
          }
        }
        if (files.length > 0) perRepo.push({ rel: repo.rel, root: repo.root, files });
      }
      const total = perRepo.reduce((n, r) => n + r.files.length, 0);
      if (total === 0) {
        if (active.phase === "done" || active.phase === "paused") {
          const choice = await ctx.ui.select(
            `Contract "${active.name}" is ${active.phase} and nothing of its is left uncommitted — its files are already committed or discarded (by you, or by an earlier /c:commit). Close the contract?`,
            ["Close the contract", "Leave it active"],
          );
          if (choice === "Close the contract") {
            if (!stillOurs()) return movedNotice();
            for (const repo of repos) await deleteBaseRefs(repo.root, [baseShas[repo.rel] ?? (repo.rel === "." ? active.baseSha : "")].filter(Boolean) as string[]);
            // Conditional at removal: a successor frozen during the
            // awaits above keeps its pointer.
            if (!clearActiveIf(ctx.cwd, active.name, identity.generation)) return movedNotice();
            onPhaseChange?.(ctx);
            ctx.ui.notify(`Contract: "${active.name}" closed. /c:plan starts the next one.`, "info");
          }
        } else {
          ctx.ui.notify(
            `Contract: nothing changed against the contract's bases. Nothing to commit. Contract "${active.name}" is still ${active.phase} — /c:abandon closes it without committing.`,
            "info",
          );
        }
        return;
      }
      let subject = change?.title ?? active.name;
      // Files with the human's own uncommitted work at freeze are marked:
      // confirming commits those pre-freeze hunks too, and the editor is the
      // last moment that can be said out loud.
      const dirtyAtFreeze = new Set(change?.dirtyAtFreeze ?? []);
      const annotate = (shown: string): string => (dirtyAtFreeze.has(shown) ? `${shown} — had your uncommitted changes at freeze` : shown);
      const listing = perRepo.flatMap((r) => r.files.map((f) => annotate(shownRepoPath(r.rel, f))));
      // The verdict rides along with the confirmation, bound to its tree: a
      // PASS over exactly these bytes is a plain commit; a red or missing
      // gate, a PASS the tree has since moved away from, or a build still
      // running needs an explicit commit-anyway, never a plain commit.
      const gate = readGate(ctx.cwd, active.name);
      const bound = Boolean(gate?.treeHash) && (await computeTreeHash(ctx.cwd, active.name)) === gate?.treeHash;
      // A PASS earned under changed measurement instruments, or proved
      // only by missing surface, is not a plain PASS: the confirmation
      // must name what the verdict did not establish.
      const weak = gate?.failBefore.filter((f) => f.weak) ?? [];
      const weakMissing = weak.filter((f) => f.kind !== "preservation").length;
      const weakPreservation = weak.filter((f) => f.kind === "preservation").length;
      const instrumentChanged = gate?.instrumentChanged ?? [];
      const plainPass = Boolean(gate?.ok && bound && weak.length === 0 && instrumentChanged.length === 0);
      const verdictLines: string[] = [];
      if (!gate) verdictLines.push("Last gate: no gate run yet for this contract.");
      else if (!gate.ok) verdictLines.push(`Last gate: FAIL (${new Date(gate.at).toLocaleString()}) — committing lands a red build.`);
      else if (bound) verdictLines.push(`Last gate: PASS (${new Date(gate.at).toLocaleString()}) on exactly this tree.`);
      else verdictLines.push(`Last gate: PASS (${new Date(gate.at).toLocaleString()}), but the tree has changed since — committing lands changes that PASS never judged.`);
      if (gate?.ok && instrumentChanged.length > 0) {
        verdictLines.push(`Measurement changed vs the contract base (${instrumentChanged.join(", ")}): the PASS was earned under today's test/build scripts and runner config, which differ from the base's.`);
      }
      if (gate?.ok && weakMissing > 0) {
        verdictLines.push(`${weakMissing} test file(s) proved only by missing surface (a load/compile death on code this change provides) — existence, not a failing assertion on the base.`);
      }
      if (gate?.ok && weakPreservation > 0) {
        verdictLines.push(`${weakPreservation} test file(s) are preservation only (they existed at the base, declare no new test, and stay green there) — weak evidence, named at commit.`);
      }
      // The close consequence, in the same words abandon uses: committing
      // ends tracking in every phase — over a live build that stops its
      // builder (ct_done and guards follow the active pointer).
      if (active.phase === "building") verdictLines.push("The build is still running in another session; these files are mid-work. Committing closes the contract and stops the builder — it loses ct_done and its guards, exactly as on abandon. For a checkpoint that keeps tracking, copy the files aside instead.");
      else if (active.phase === "planning") verdictLines.push("The contract is still in planning: frozen, but no build has gated it. Committing closes it without a build.");
      const needsAnyway = !plainPass || active.phase === "building" || active.phase === "planning";
      const header = `Commit ${total} file(s)${perRepo.length > 1 ? ` across ${perRepo.length} repositories` : ""}?`;
      const listingText = `${listing.slice(0, 20).join("\n")}${listing.length > 20 ? `\n… and ${listing.length - 20} more` : ""}`;
      const hasEditor = typeof ctx.ui.editor === "function";
      if (needsAnyway || !hasEditor) {
        const choices = needsAnyway ? [active.phase === "building" ? "Commit and stop the builder" : "Commit anyway", "Not yet"] : ["Commit them", "Not yet"];
        const choice = await ctx.ui.select(
          `${header}\n${verdictLines.join("\n")}\n${listingText}\n\nMessage:\n${subject}\n\nContract: ${active.name}`,
          choices,
        );
        if (!choice || !choices.includes(choice) || choice === "Not yet") return;
        if (!stillOurs()) return movedNotice();
      }
      // The full list, editable: remove lines to leave files out, edit the
      // first line for the message subject. Only offered paths can come back
      // — a line Contract never offered is ignored, never committed.
      let chosen = perRepo;
      const expectedHashes = new Map<string, string>();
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
        const lines = edited
          .split("\n")
          .map((l) => l.trim().replace(/ — had your uncommitted changes at freeze$/, ""))
          .filter(Boolean);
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
        if (!stillOurs()) return movedNotice();
        // Bytes can move under the minutes-long editor (a builder in
        // another window): re-prove every picked file against the snapshot
        // taken as the editor opened, whatever the verdict path.
        for (const repo of chosen) {
          for (const file of repo.files) {
            if ((await hashFileContent(path.join(repo.root, file))) !== offeredHashes.get(shownRepoPath(repo.rel, file))) {
              ctx.ui.notify("Contract: a file changed while the commit editor was open, so committing would land bytes you never confirmed. Nothing was committed — rerun /c:commit.", "warning");
              return;
            }
          }
        }
        for (const repo of chosen) {
          for (const file of repo.files) {
            expectedHashes.set(`${repo.root}\0${file}`, offeredHashes.get(shownRepoPath(repo.rel, file)) ?? "");
          }
        }
      }
      // A plain PASS skipped the commit-anyway ask on the strength of the
      // binding checked before the editor — re-prove it now, after the
      // minutes-long editor window, or the commit would land bytes the
      // PASS never judged under a plain confirmation.
      if (plainPass && (await computeTreeHash(ctx.cwd, active.name)) !== gate?.treeHash) {
        ctx.ui.notify("Contract: the tree changed while the commit editor was open, so the PASS no longer describes it. Nothing was committed — rerun /c:commit.", "warning");
        return;
      }
      const chosenTotal = chosen.reduce((n, r) => n + r.files.length, 0);
      // Removing lines in the editor commits a subset the gate never judged
      // as a tree: downgrade a plain PASS to an explicit commit-anyway that
      // names the subset, instead of sailing it through as "exactly this tree".
      const dropped = total - chosenTotal;
      if (plainPass && dropped > 0) {
        const choice = await ctx.ui.select(
          `You removed ${dropped} file(s) in the editor — this subset was never gated as a tree and may not build. Commit it anyway?`,
          ["Commit anyway", "Not yet"],
        );
        if (choice !== "Commit anyway") return;
      }
      if (!stillOurs()) return movedNotice();
      // Without an editor there is no offered-bytes snapshot: take it
      // now, after the last dialog, so the per-repo verification below
      // has the same meaning on every path.
      if (expectedHashes.size === 0) {
        for (const repo of chosen) {
          for (const file of repo.files) {
            expectedHashes.set(`${repo.root}\0${file}`, await hashFileContent(path.join(repo.root, file)));
          }
        }
      }
      // Commit from a verified temp index, never `git commit --only`:
      // `--only` re-reads the *worktree* at commit time, so a byte
      // landing between the per-file hash check and the commit
      // subprocess would be committed unconfirmed and then close the
      // contract. Instead each repo's picked files are staged into a
      // temp index on top of HEAD, every staged blob is re-hashed and
      // compared to the confirmed bytes, and only then committed from
      // that index. The human's real index is untouched until success,
      // when its entries for the committed paths are synced to the
      // committed blobs (other staged work stays staged).
      for (const repo of chosen) {
        // Prove at use: re-hash this repo's picked files immediately
        // before staging them — after the last dialog (the subset
        // commit-anyway ask is exactly the plain-PASS case, human-paced,
        // with a live builder able to move bytes under it).
        let moved: string | undefined;
        for (const file of repo.files) {
          const exp = expectedHashes.get(`${repo.root}\0${file}`);
          if (exp !== undefined && (await hashFileContent(path.join(repo.root, file))) !== exp) {
            moved = file;
            break;
          }
        }
        if (moved) {
          ctx.ui.notify(
            `Contract: ${shownRepoPath(repo.rel, moved)} changed before it could be committed, so committing would land bytes you never confirmed. Nothing (further) was committed — rerun /c:commit.`,
            "error",
          );
          return;
        }
        const idxDir = fs.mkdtempSync(path.join(os.tmpdir(), "contract-commit-idx-"));
        const idxEnv = { ...process.env, GIT_INDEX_FILE: path.join(idxDir, "index") };
        try {
          const head = await headSha(repo.root);
          const readTree = head
            ? await git(repo.root, ["read-tree", head], { allowFail: true, env: idxEnv })
            : await git(repo.root, ["read-tree", "--empty"], { allowFail: true, env: idxEnv });
          if (readTree.exitCode !== 0) {
            ctx.ui.notify(`Contract: could not prepare the commit index in ${repo.rel}; nothing (further) committed.`, "error");
            return;
          }
          const added = await git(repo.root, ["--literal-pathspecs", "add", "--", ...repo.files], { allowFail: true, env: idxEnv });
          if (added.exitCode !== 0) {
            ctx.ui.notify(`Contract: git add failed in ${repo.rel}; nothing (further) committed.`, "error");
            return;
          }
          // Verify the staged blobs are exactly the confirmed bytes,
          // in hashFileContent's format (mode + content / link target).
          const stagedEntries = new Map<string, { mode: string; oid: string }>();
          let stagedMoved: string | undefined;
          for (const file of repo.files) {
            const listing = await git(repo.root, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", file], { allowFail: true, env: idxEnv });
            const entry = listing.stdout.split("\0").filter(Boolean)[0] ?? "";
            const m = /^(\d+) ([0-9a-f]{40}) \d+\t/.exec(entry);
            if (!m) {
              // Staged deletion: the confirmed hash must be "<absent>".
              const exp = expectedHashes.get(`${repo.root}\0${file}`);
              if (exp !== undefined && exp !== "<absent>") stagedMoved ??= file;
              continue;
            }
            const [, mode, oid] = m;
            stagedEntries.set(file, { mode, oid });
            if (mode === "160000") {
              if ((await headSha(path.join(repo.root, file))) !== oid) stagedMoved ??= file;
              continue;
            }
            const exp = expectedHashes.get(`${repo.root}\0${file}`);
            if (exp === undefined) continue;
            const blob = stagedBlob(repo.root, oid);
            if (blob === undefined) {
              stagedMoved ??= file;
              continue;
            }
            const stagedHash =
              mode === "120000"
                ? crypto.createHash("sha256").update(`link\0${blob.toString("utf8")}`).digest("hex").slice(0, 32)
                : crypto.createHash("sha256").update(mode === "100755" ? "file:100755\0" : "file:100644\0").update(blob).digest("hex").slice(0, 32);
            if (stagedHash !== exp) stagedMoved ??= file;
          }
          if (stagedMoved) {
            ctx.ui.notify(
              `Contract: ${shownRepoPath(repo.rel, stagedMoved)} staged bytes differ from the confirmed bytes, so committing would land content you never confirmed. Nothing (further) was committed — rerun /c:commit.`,
              "error",
            );
            return;
          }
          const committed = await git(repo.root, ["commit", "-q", "-m", subject, "-m", `Contract: ${active.name}`], {
            allowFail: true,
            env: idxEnv,
          });
          if (committed.exitCode !== 0) {
            ctx.ui.notify(`Contract: git commit failed in ${repo.rel}; nothing (further) committed (files you staged yourself are untouched).`, "error");
            return;
          }
          // Sync the real index's entries for the committed paths to the
          // committed blobs, so status is clean for them and the human's
          // other staged work stays staged.
          const indexLines = repo.files.map((file) => {
            const e = stagedEntries.get(file);
            return e ? `${e.mode} ${e.oid} 0\t${file}` : `0 0000000000000000000000000000000000000000 0\t${file}`;
          });
          await git(repo.root, ["update-index", "--index-info"], { allowFail: true, input: `${indexLines.join("\n")}\n` });
        } finally {
          fs.rmSync(idxDir, { recursive: true, force: true });
        }
      }
      // Close is atomic with completeness: only a commit covering
      // everything offered closes the contract (base refs + active
      // pointer). An editor subset leaves the contract active — the
      // removed files are still this contract's, and a rerun offers
      // exactly the remainder (base-minus-uncommitted) instead of
      // stranding them as the next freeze's pre-existing dirt.
      if (dropped > 0) {
        if (!stillOurs()) {
          ctx.ui.notify(`Contract: committed ${chosenTotal} file(s): ${subject}. But "${identity.name}" is no longer the active contract — its successor was left untouched, and the ${dropped} removed file(s) are no longer tracked by it.`, "warning");
          return;
        }
        onPhaseChange?.(ctx);
        ctx.ui.notify(
          `Contract: committed ${chosenTotal} file(s): ${subject}. The ${dropped} file(s) removed in the editor are not committed and still belong to "${identity.name}" — rerun /c:commit to commit the remainder, or /c:abandon to stop tracking them.`,
          "info",
        );
        return;
      }
      for (const repo of repos) await deleteBaseRefs(repo.root, [baseShas[repo.rel] ?? (repo.rel === "." ? active.baseSha : "")].filter(Boolean) as string[]);
      if (!clearActiveIf(ctx.cwd, identity.name, identity.generation)) {
        ctx.ui.notify(`Contract: committed ${chosenTotal} file(s): ${subject}. But "${identity.name}" is no longer the active contract — its successor was left untouched.`, "warning");
        return;
      }
      onPhaseChange?.(ctx);
      ctx.ui.notify(`Contract: committed ${chosenTotal} file(s)${chosen.length > 1 ? ` across ${chosen.length} repositories` : ""}: ${subject}. The contract is closed — /c:plan starts the next one.`, "info");
    },
  });

  // The explicit end for a contract that will not be committed: tracking
  // stops, the tree stays exactly as it is. A running builder loses its
  // ownership (ct_done and its guards follow the active pointer) — that is
  // the point, and the confirmation says so.
  pi.registerCommand("c:abandon", {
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
      const generation = readChange(ctx.cwd, active.name)?.specGeneration ?? 0;
      const choice = await ctx.ui.select(
        `Abandon contract "${active.name}" (${active.phase})? Its files stay exactly as they are; Contract stops tracking it, and a running builder loses ct_done and its guards.`,
        ["Abandon it", "Keep it"],
      );
      if (choice !== "Abandon it") return;
      // Re-prove identity after the dialog: the active contract may have been
      // closed and replaced while the human was deciding.
      const now = readActive(ctx.cwd);
      if (!now || now.name !== active.name || (readChange(ctx.cwd, now.name)?.specGeneration ?? 0) !== generation) {
        ctx.ui.notify(`Contract: "${active.name}" is no longer the active contract — nothing abandoned here. Rerun /c:abandon if that is what you mean.`, "warning");
        return;
      }
      const shas = active.baseShas ?? readChange(ctx.cwd, active.name)?.baseShas ?? {};
      for (const repo of resolveRepos(ctx.cwd, active.repos ?? [])) {
        await deleteBaseRefs(repo.root, [shas[repo.rel] ?? (repo.rel === "." ? active.baseSha : "")].filter(Boolean) as string[]);
      }
      // Conditional at removal, after the awaits: a successor frozen in
      // that window keeps its pointer (and says so here).
      if (!clearActiveIf(ctx.cwd, active.name, generation)) {
        ctx.ui.notify(`Contract: "${active.name}" is no longer the active contract — its successor was left untouched. Rerun /c:abandon if that is what you mean.`, "warning");
        return;
      }
      onPhaseChange?.(ctx);
      ctx.ui.notify(`Contract: "${active.name}" abandoned. Its files are untouched; /c:plan starts the next one.`, "info");
    },
  });
}
