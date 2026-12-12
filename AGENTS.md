# pi-contract — project map

Contract is a Pi extension: plan in the current conversation, freeze a spec
(`contract.md`), build in a fresh session from the spec alone, and let a
programmatic gate decide "done" (`ct_done`).

- `extensions/contract/index.ts` — composition root: registers plan/build/try/
  commit/status and the footer status line.
- `plan.ts` — planning mode (per-session toggle, one recorded owner session
  at a time: takeover asks, only the owner's `ct_spec` freezes): planner
  prompt section, write-block + sandboxed/asked shell, changed-file naming,
  context watchdog, `ct_spec` freeze (refused over building/paused/done;
  refuses when the tree cannot be snapshotted; re-proves owner + active
  record after the snapshot loop; clears the old verdict),
  `/contract:build` dispatch (fresh session via `ctx.newSession`, or
  `--here` in-session; builder claim is compare-and-swap, a frozen spec
  builds from any session, pending dispatches expire with their contract).
  Planning ownership is reconciled on session restore (fork/resume).
- `build.ts` — the builder session: file guard (no writes land in a repo's
  `.git`/`.pi` — hooks, config and Contract's state — judged where bytes
  land, roots canonicalised; same segment rule as `risk.ts`'s shell
  verdict), `ct_done` (gate + weighted-score stall attempts; paused-phase
  calls record tests without gating; a red gate after PASS drops to
  paused; reported tests normalized/deduped, drops named; an aborted gate
  records nothing; PASS/pause ping via `notify.ts`), `/contract:check`
  (asks before gating another session's build; verdict moves the phase
  both ways, only for the exact record snapshot).
- `gate.ts` — per contract repository: format in the real tree (sandboxed,
  credential-scrubbed env, skipped on ephemeral checks and refused copies),
  then build/test/lint in a private copy with linked installs; hygiene,
  weakened-test detection (one net ledger across changed test files over
  enabled, row-expanded case counts — `.only`/skip losers excluded, `.each`/
  parametrize/`@RepeatedTest` rows counted; oversize test/harness files are
  named failures), format re-listing so
  format-created files are judged and named (`formatChanged`), and
  per-file fail-before proof (each new test
  file overlaid alone on the base tree extracted from that repo's frozen
  base — submodules materialised at their recorded commits — built first
  and rebuilt after overlay, today's harness (config, test files,
  setup/mocks/fixtures — one `isHarnessLike` predicate) overlaid,
  a no-overlay baseline run attributing the failure by test identity
  (`failBeforeVerdict`: an attributable failing identity whose name the file
  did not declare at base — deletion-only consolidation excepted — with
  compile/load deaths unproved in every detected runner's spelling);
  proofs cached per file
  by hash of base + build/test commands + test and harness contents in
  `gate.json`; a base run that dies structurally — `loadFailureFile`:
  missing added module, missing export, missing added fixture — is
  unproved, never cached as proof). One gate at a
  time (`gate.lock` claim). Every verdict carries `treeHash`, the hash of
  the changed files it judged — mode and link target included
  (`computeTreeHash` re-derives it; commit compares).
- `try.ts` + `research.ts` — `ct_try`: a fresh in-process SDK session in a
  scratch copy (declared/config siblings beside it as `../sibling-<name>`);
  an inline guard extension refuses `commandRisk` hits and wraps bash in the
  OS sandbox (with no build-tool caches — a trier must not write the real
  ones). Fresh sessions go through one helper (`createFreshSession`): Pi
  does not reload a caller-supplied loader, so it reloads and proves the
  guard and prompt landed, and passes `projectTrusted: false` settings to
  loader and session alike so a scratch copy's `.pi/settings.json` cannot
  configure shells or installs. The run's deadline starts at entry (copy
  included), races the prompt, and salvages partial answers; at most two
  scratch copies run at once. Known gap: no env scrub (shared process).
- `explore.ts` — `ct_explore`: read-only SDK session in the real project
  (tools `read/grep/find/ls` only, reads guarded to the contract's repos —
  shared temp excluded — usage recorded with `pi.appendUsage`).
- Multi-repo: `ct_spec`'s `repos` declares siblings; state keeps `baseShas`
  per repo; the builder may edit exactly the contract's repos.
- `risk.ts` — the one command-risk rule, a shell lexer (quote removal and
  concatenation, `${IFS}`, wrapper peeling with elevation recorded, fd
  redirects, heredoc bodies as data unless fed to a shell, substitutions
  judged recursively, per-verb destination operands, assignment-tracked
  env printing); `sandbox.ts` — proven OS sandbox (seatbelt/bwrap probe;
  `.git`/`.pi` denied whether or not they exist yet, caches optional per
  caller); `git.ts` — git listing/copying (submodule and
  symlinked-dir aware, links recreated, every entry containment-checked;
  change detection mode/type-aware so chmod and file↔link swaps stay
  changes, `--no-renames` so moves surface as delete+add; base submodules
  materialised at their recorded commits at any depth; `freezeBase` throws
  rather than falling back to HEAD, anchors snapshots under
  `refs/contract/base-<sha>` (swept when unreferenced) and snapshots
  zero-commit repos; `landingPath` mirrors Pi's path semantics and walks
  symlink-first-then-`..`; `initSnapshotRepo` gives copies a git identity)
  and bounded shell (output capped during the run, whole process group
  killed and awaited on timeout/abort, `NODE_TEST_CONTEXT` scrubbed so
  nested `node --test` runs actually run); `notify.ts` — desktop ping when
  a build passes or pauses. `stack.ts` detects Gradle, monorepo
  subpackages, scaffold placeholders and venv interpreters.
- `state.ts` — `.pi/contract/` state (incl. the planning owner); change
  names validated before paths; Done-when caps are refused at freeze
  (`doneWhenOverflow`), never silently truncated.
- `prompts.ts` — every prompt Contract sends.

Tests: `npm run check` (strict typecheck + `node --test`). `test/fake-sdk.mjs`
stands in for Pi's SDK, injected via the `sdk` option. No CI is configured;
run the check locally.
