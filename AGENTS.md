# pi-contract — project map

Contract is a Pi extension: plan in the current conversation, freeze a spec
(`contract.md`), build in a fresh session from the spec alone, and let a
programmatic gate decide "done" (`ct_done`).

- `extensions/contract/index.ts` — composition root: registers plan/build/try/
  commit/status and the footer status line. Its one refresh callback (footer
  + config notes) is passed to plan/build/commit and fired after every
  command phase write, since commands run at idle with no turn_end redraw.
- `plan.ts` — planning mode (per-session toggle, one recorded owner session
  at a time: takeover asks, only the owner's `ct_spec` freezes): planner
  prompt section, write-block + sandboxed/asked shell (every dialog outcome
  remembered per session), changed-file naming over all measured roots by
  status + content fingerprint, taken before the dialog so approved
  commands are measured too, context watchdog, `ct_spec` freeze (refused
  over building/paused/done; refuses when the tree cannot be snapshotted;
  re-proves owner + active record after the snapshot loop; mints fresh
  build evidence and stamps `frozenBy`; clears the old verdict),
  `/c:build` dispatch (fresh session via `ctx.newSession`, or
  `--here` in-session; builder claim is compare-and-swap, a frozen spec
  builds from any session — owner-aware routing, so a displaced planner
  builds directly; pending dispatches arm only their own session's freeze
  generation and expire with their contract; `/c:plan` refuses
  inside the live builder session; one intent table (`buildIntentFor`) routes
  `/c:build` — freeze vs resume vs build-frozen vs close-first, so a new-topic
  plan over a paused contract closes it first instead of resuming it).
  Planning ownership is reconciled on session restore (fork/resume).
  Persisted session keys prefer the session file, then Pi's session id —
  never the per-process ephemeral counter.
- `build.ts` — the builder session: file guard (no writes land in a repo's
  `.git`/`.pi` — hooks, config and Contract's state — judged where bytes
  land, roots canonicalised; same segment rule as `risk.ts`'s shell
  verdict), `ct_done` (gate + weighted-score stall attempts; paused-phase
  calls record tests without gating; a red gate after PASS drops to
  paused; reported tests normalized/deduped, drops named; an aborted gate
  records nothing; PASS/pause ping via `notify.ts`; file guard also refuses
  installed-dependency trees (`node_modules`/.venv/site-packages) the gate links
  rather than copies), `/c:check`
  (asks before gating another session's build; verdict moves the phase
  both ways — paused↔done, and building→done only from the owning session —
  only for the exact record snapshot, narrating its effect (recorded /
  advisory-ephemeral / moved-during-gate) from one derivation).
- `gate.ts` — per contract repository: format in the repo's gate mirror
  (sandboxed, installs denied, read-confined, credential-scrubbed env;
  formatted bytes applied back to the real tree and named; skipped on
  ephemeral checks and refused copies),
  then build/test/lint in a private copy with linked installs (every judged
  command runs with per-run private tool caches — `caches: false` + env
  redirection under the run's temp root, Cargo targets likewise — so judged
  code can never poison the developer's real caches); frozen instruments
  (`isInstrument`: manifests, every `*config*`, lockfiles, runner rc files —
  changed-vs-base instruments fail the gate unless pinned by hash via
  `/c:approve-instruments`, approvals in `instruments.json` reset at freeze;
  ephemeral checks only name them); hygiene,
  weakened-test detection (one net ledger across changed test files over
  enabled, row-expanded case counts — `.only`/skip losers excluded, `.each`/
  parametrize/`@RepeatedTest` rows counted; oversize test/harness files are
  named failures), format re-listing so
  format-created files are judged and named (`formatChanged`), and
  per-file fail-before proof (delta-based obligation — a file owes proof only
  where its case count grew, byte-identical moves excepted, so refactors pass
  on the existing suite; each obligated test
  file overlaid alone on the base tree extracted from that repo's frozen
  base — submodules materialised at their recorded commits — built first
  and rebuilt after overlay, today's harness (config,
  setup/mocks/fixtures/helpers — one `isHarnessLike` predicate, proved
  files excluded) overlaid, each file alone over that, and a genuine
  no-overlay baseline whose failing identities subtract by file+leaf
  (`failBeforeVerdict`: an attributable failing identity whose name the file
  did not declare at base — deletion-only consolidation excepted — with
  output file attribution vetoing name-matching, compile/load deaths
  unproved in every detected runner's spelling unless the death is
  missing surface this change provides (`missingSurface` + today's
  `providedIdentifiers` — then it proves, named as such, in the verdict
  and in the rebuild-after-overlay path alike; a baseline itself
  compile/load-dead lends nothing), and bare `error:` never a
  death signal: cargo's failure trailer is one);
  proofs cached per file
  by hash of base + build/test commands + test and harness contents in
  `gate.json`; judged-bytes hashes are taken immediately before each repo's
  copy). One aggregate gate deadline (`gateDeadlineSec`) bounds the whole
  run across per-command timeouts, and without a proven OS sandbox the gate
  refuses by name unless `allowUnsandboxed`. One gate at a
  time (`gate.lock` claim). Every verdict carries `treeHash`, the hash of
  the changed files it judged — mode and link target included
  (`computeTreeHash` re-derives it; commit compares).
- `try.ts` + `research.ts` — `ct_try`: a fresh in-process SDK session in a
  scratch copy mirroring the real layout (project and siblings keep their
  basenames under one parent, so `../<sibling>` references resolve; absolute
  install links/.pth files remapped to the mirrors); an inline guard
  extension refuses `commandRisk` hits and wraps bash in the OS sandbox
  (private build-tool caches under the temp root via env redirection — the
  real ones are never granted; scratch `.git` unprotected since the copy is
  disposable, so git works in scratch). Refuses by name up front when a
  root `repoProblem` (missing / not a git work tree) would copy empty.
  Fresh sessions go through one helper (`createFreshSession`): Pi
  does not reload a caller-supplied loader, so it reloads and proves the
  guard and prompt landed, and passes `projectTrusted: false` settings to
  loader and session alike so a scratch copy's `.pi/settings.json` cannot
  configure shells or installs. Runs are step-budgeted, not time-capped
  (Esc still stops them, races the prompt, and salvages partial answers);
  at most two scratch copies run at once; the guard defaults every bash
  call's timeout (600s) so one hung step cannot hold the asking turn. Known
  gap: no env scrub (shared process).
- `explore.ts` — `ct_explore`: read-only SDK session in the real project
  (tools `read/grep/find/ls` only, reads guarded to the contract's repos —
  shared temp excluded). Both fresh tools run through the one
  `runFreshSession` runner in `try.ts` (deadline, step budget, salvage, usage
  recorded with `pi.appendUsage` for both).
- Multi-repo: `ct_spec`'s `repos` declares siblings; state keeps `baseShas`
  per repo; the builder may edit exactly the contract's repos.
- `report.ts` — structured runner reports (JUnit XML + TAP parsers): executed
  identities/counts from the runner verbatim; gate execution evidence reads
  JUnit testcases first when present.
- `risk.ts` — the one command-risk rule, a shell lexer (quote removal and
  concatenation, `${IFS}`, wrapper peeling with elevation recorded, fd
  redirects, heredoc bodies as data unless fed to a shell, substitutions
  judged recursively, per-verb destination operands, assignment-tracked
  env printing, mutating-git verbs askable even sandboxed — exempt only in
  a disposable temp copy; sandbox-first policy: where a sandbox wraps the
  command it is the write boundary, unsandboxed write judging is frozen
  degraded mode, and the lexer grows only for risks a sandbox cannot
  contain); `dialog.ts` — the one shell-dialog policy shared by plan/build
  (hard classes remembered per exact command, mutating git/installs per kind
  when the human picks "Always this kind this session" — kind grants apply
  to single simple commands only (`Risk.simple`), compounds always decide
  exactly and are never kind-approved or unwrapped as a compound; every
  decision is appended to `.pi/contract/audit.jsonl`; model bash timeouts
  clamp to 600s); `sandbox.ts` —
  proven OS sandbox (seatbelt/bwrap
  probe; `.git`/`.pi` denied whether or not they exist yet, env-derived
  cache roots incl. lock files, `unprotectTemp` for disposable copies;
  `restrictReads` now enforced on bwrap too (tmpfs `$HOME` + allowlisted
  rebinds) and on attended shells; env scrubbing is the one allowlist
  (`envNameAllowed`, attended extras `ATTENDED_ENV_EXTRA`) — the
  credential-name denylist is gone);
  `git.ts` — git listing/copying (`repoProblem` names missing/non-git roots
  for every entry point; submodule and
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
  a build passes or pauses. `stack.ts` detects stacks per toolchain (never
  precedence-merged): Node scripts/subpackages (scaffold placeholders
  skipped), Cargo, Maven/Gradle wrapper-aware, evidence-based Python
  (pytest only when evidenced anywhere in the bounded tree walk, else
  unittest — or `manage.py test` for Django; venv interpreters from the
  one `PYTHON_VENV_DIRS` inventory copy-mirroring also uses, Poetry cache
  as evidence only, never a gate command), Go modules via `go.mod`
  (nested discovery when no `go.work`), pnpm workspaces from
  `pnpm-workspace.yaml`, Yarn Berry dialect from the lockfile header,
  .NET, Swift,
  and Makefile fillers. Repository roots are proven by one predicate
  (`repoRootProblem`: toplevel == root) at every entry point; gate/fail-before copies mirror venvs per entry (bin + real `pyvenv.cfg`) so
  prefix resolution stays in the copy.
- `state.ts` — `.pi/contract/` state (incl. the planning owner); change
  names validated before paths; Done-when caps are refused at freeze
  (`doneWhenOverflow`), never silently truncated. Persisted JSON is
  schema-validated on read (unknown phase/malformed verdict reads as
  absent), and every write plus the CAS sections (builder claim,
  conditional close, freeze block) runs under one cross-process
  O_EXCL state lock (`withStateLockSync`). Sandbox containment now also
  denies credential-store reads and (gate/ct_try) network egress with
  loopback kept, scrubs/allow-lists gate environments, and the sandbox
  probe is empirical (write-deny verified, fail-closed otherwise).
- `prompts.ts` — every prompt Contract sends.

Tests: `npm run check` (strict typecheck + `node --test`). `test/fake-sdk.mjs`
stands in for Pi's SDK, injected via the `sdk` option. No CI is configured;
run the check locally.
