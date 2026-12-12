# Changelog

## Unreleased

- Fresh-iteration P0/P1 pass, by family:
  - Fail-before proof is scoped to the file it proves: proved files are
    excluded from the harness overlay (each is overlaid alone over a base
    carrying today's harness), the baseline run is genuinely overlay-free
    and its failing identities subtract by file+leaf, output file
    attribution vetoes name-matching, and bare `error:` is no longer a
    compile-death signal (cargo's failure trailer meant no Rust test could
    ever prove); base proofs also run against their own cargo target —
    sharing one with the fixed copy lets cargo reuse the fixed test
    binary in the base. A clean baseline is judged by its output, not its
    exit code (empty suites exit 5 under pytest/unittest).
  - Stack detection is per-stack evidence: hybrid repos gate every
    declared stack and prove each file under its owning stack; `go.work`
    modules, top-level subpackages, `./mvnw`, .NET and Swift are detected;
    Python names pytest only when evidenced (else `unittest discover`,
    venv incl. `env/`/Poetry cache). Executed-row counting covers Go
    tables, Java parameterized sources, and JS/Python table variables;
    declaration-free assert scripts count their assertions.
  - Shell judging skips option values when finding subcommands
    (`kubectl -n prod apply`, `npm --prefix ../sib install`,
    `python3 -m pip install` all judge), git verbs are sub-aware
    (`stash list`/`tag -l`/`clean -n` read-only; `remote update`/
    `worktree add`/`update-index` ask instead of dying sandboxed), and an
    approved command stays sandboxed unless the risk carries
    `sandboxIncompatible` (mutating git, sudo, system installers, Swift).
    Install dialog kinds are per-installer. Seatbelt allows
    `/dev/stdout|stderr`; cache roots gain pnpm/Yarn/Bun stores, Maven's
    wrapper dir, SwiftPM and Darwin clang caches; `ct_try` redirects
    Maven/NuGet/Gem/Bundler caches privately.
  - Repository roots are one predicate (`repoRootProblem`: the work-tree
    top level must be the root) at config, planning, freeze and `ct_try` —
    a subdirectory launch is refused by name instead of judging a
    subtree-scoped tree. Venvs mirror per entry (`bin/` + real
    `pyvenv.cfg`) so copies import their own code, editable installs
    included. `ct_try`/`ct_explore` replay the asking session's provider
    registrations into the fresh runtime and fall back to the default
    model with a note instead of failing outright.
  - Roles reconcile on fork: an in-window fork of the builder adopts the
    claim in place (CAS, no re-prompt); a branched file is told once it is
    not the builder/planner. New-topic planning over a *building* contract
    routes close-first like paused/done (intent table, entry warning and
    footer share the derivation). `/c:commit` over a live build names the
    orphaned builder; `ct_done` after a close names the close; `/c:check`
    narrates its verdict effect and lets the owning tab's PASS complete
    its own build. Planning change-naming measures with `-z` listings
    (untracked dirs and spacey names included), and credential reads are
    refused on the main sessions' read tools too.

- Fresh-iteration P0/P1 pass, by family:
  - Planning intent is one persisted record: entering planning over a
    paused/done/building contract (bare `/c:plan` included, after restart,
    fork, or takeover) marks new-topic work in the session entry, so
    `/c:build` routes close-first instead of silently resuming the old
    build; footer/`/c:status` derive next-step from the same intent (and a
    stale PASS is named stale), freeze-settle outcomes are announced, and
    starting fresh from one's own builder tab asks before stranding it.
  - `/c:commit`/`/c:abandon` re-prove contract identity across dialogs and
    the editor and delete only their own base anchors; a refused repo or a
    failed git listing refuses by name instead of committing a partial set;
    editor-removed files downgrade a bound PASS to a named commit-anyway;
    files dirty at freeze are marked in the editor; Contract's own staging
    is rolled back on failure.
  - Lockfiles enter proof keys and base overlays by bytes and are exempt
    from the oversize hard failure — a dependency change rewriting a large
    lockfile can pass again.
  - PASS requires execution evidence (a test command actually ran); Mocha
    nested identities and VSTest lines attribute, colocated Rust tests are
    test-bearing by content with test-region transplant onto the base,
    requirements-era Python layouts are detected, declared workspace globs
    (`libs/*`) are scanned, and auto-detected watch scripts are one-shot
    normalized (`CI=true` in gate envs besides).
  - Gate and fail-before copies remap installs like `ct_try` (editable
    `.pth`/PEP 660 finders repointed at the copy); "git failed" no longer
    reads as "nothing changed" at the listing seam (checked listings,
    deletion/typechange-complete freeze dirt, `pipefail` submodule
    materialisation marking proofs unproved, anchored snapshots verified).
  - `/c:check` never advances a live build and is ephemeral (writes
    nothing, formats nothing) from a planning session.
  - `ct_try` shells get cache redirections as an `export …;` prefix (valid
    before chained/compound commands); the step budget is enforced in the
    guards (refused tool calls force a final answer) with last-answer
    salvage across tool boundaries; credential files are refused to the
    read tools too; the scratch snapshot commit never inherits global
    signing config and its failures are disclosed; the trier is told the
    copy's git is synthetic and gitignored files are absent.

- Commands are `/c:plan`, `/c:build`, `/c:check`, `/c:commit`, `/c:abandon`,
  `/c:status` (renamed from `/contract:*`).
- One build-intent table routes `/c:build` (`buildIntentFor`): a conversation that
  named a new topic over a paused contract closes that contract first instead of
  silently resuming it, `/c:plan` warns about a paused/done contract up front, and
  a wrong-session `ct_done` names the `/c:build --here` recovery.
- Fail-before obligation is delta-based: a test file owes proof only where its
  case count grew (new files, and byte-identical moves, excepted by content), so
  refactor/preservation contracts pass on the existing suite staying green.
  Assertion net-loss alone no longer reads as weakening when cases grow and
  assertions remain. Planner/builder prompts say where preservation belongs.
- Long work narrates: the gate reports phase boundaries (format/copy/build/
  tests/fail-before per file) through `ct_done` updates and the `/c:check`
  status line; `ct_try` narrates slot waits and the scratch copy.
- `ct_try` shells get a default per-call bash timeout (600s, or the model's own),
  so one hung step salvages instead of holding the asking turn until Esc.
  `ct_try` usage is recorded like `ct_explore`'s; both run through the one
  `runFreshSession` runner.
- Shell dialogs are one policy (`dialog.ts`): hard risk classes remember per
  exact command; mutating git and installs can be allowed per kind for the
  session ("Always this kind this session") instead of re-asking per variant.
- The builder may not edit installed dependencies (`node_modules/`, `.venv/`,
  `site-packages/`): gate copies link the real installs, so an edit would hide
  from the verdict and never ship.
- Sandbox-first policy, stated in `risk.ts`: where an OS sandbox wraps a
  command it is the write boundary; unsandboxed write-target judging is frozen
  degraded mode (new spellings wontfix by policy), and the lexer grows only for
  risks a sandbox cannot contain.
- Fresh `ct_try`/`ct_explore` sessions now actually load their guard and
  prompt: the loader is reloaded and verified before the session starts
  (Pi does not reload a caller-supplied loader, so earlier builds ran
  unguarded), and project settings from a scratch copy are never trusted
  (`shellPath`/package installs in a cloned repo's `.pi/settings.json`
  cannot configure the host). `ct_try`'s sandbox no longer grants the real
  build-tool caches.
- Fail-before proof is per test file, on a built base: each new test is
  overlaid alone on the base tree (build run first, rebuilt after overlay,
  today's runner config and lockfiles overlaid) and must fail there on its
  own account — a baseline run without it attributes the failure. A sibling
  vacuous test, a structural load death (missing export, missing fixture),
  or a build-to-test pipeline can no longer prove anything. Proof keys are
  per file and cover runner configs (`conftest.py`, `.mocharc.*`, dot-rc)
  and every lockfile.
- `commandRisk` is a shell lexer, not text patterns: quotes/concatenation
  and `${IFS}` are normalized, wrapper verbs peel to the real command,
  elevation is caught through wrappers, fd redirects (`2>file`), `dd of=`,
  `sed -i` file lists, `git -C` remote writes, credential files by segment
  and case, and environment printing through assignments are all judged;
  comments, heredoc data, `.env.example`, and ordinary `process.env.X`
  reads are no longer false asks.
- The sandbox denies `.git`/`.pi` whether or not they exist yet, so a
  sandboxed shell cannot create `.pi/extensions/` in a repository that has
  none. Mode-only changes (exec bit, file↔link) are changes: the gate
  judges them, `treeHash` moves, and commit offers them. `/contract:check`
  only moves the phase when the record it judged is still the record on
  disk (a successor build or re-freeze underneath is reported, not
  overwritten), and never marks a planning contract done.
- Lifecycle coherence: a paused build's old session records its reported
  tests at `ct_done` without gating (and says so); a red gate after a PASS
  drops the contract back to paused; stall accounting uses a weighted gate
  score so breaking the build never reads as progress. Builder claims are
  compare-and-swap (two racing `/contract:build`s claim exactly one
  builder, the loser is told and claims nothing), and `ct_spec` re-proves
  ownership and the active record after its snapshot loop before writing.
  Planning ownership is reconciled on session restore (forks don't inherit
  it, resumed owners reclaim it, displaced planners can take over with a
  bare `/contract:plan`). A frozen spec builds directly from any session.
  Pending freeze dispatches expire (contract closed, new topic, abort,
  mismatched retype) instead of firing on a later freeze. Reported test
  paths are normalized and deduped at `ct_done`, with drops named.
- Commit: a paused contract with nothing left uncommitted is offered
  closure (not trapped), and a plain-PASS editor confirmation rechecks the
  tree binding after the editor closes — a tree that changed underneath
  aborts the commit untouched.
- Gate copies are faithful trees: re-listed and re-measured after format
  (format-created files are judged and named in the verdict), given a
  snapshot git repo so git-dependent builds work, symlinks (file, broken)
  recreated instead of flattened or dropped, sizes measured with the same
  rules the copy uses, and deep submodules materialised in the base.
  Weakening is one net ledger across changed test files (consolidation
  and renames net out, deletions don't hide), renames no longer pair away
  in change detection (`--no-renames`), and oversize test/config files are
  named failures instead of silent skips.
- Stack detection: Gradle (wrapper-aware), monorepo subpackage suites,
  scaffold-placeholder test scripts skipped, the project's `.venv`
  interpreter detected and linked into copies like `node_modules`; case
  counting sees `@ParameterizedTest`/`@RepeatedTest`/`t.Run`/`[Fact]`.
- Frozen bases are anchored (`refs/contract/base-<sha>`, swept when no
  contract references them) so `git gc` cannot destroy a dirty-tree
  snapshot, and zero-commit repositories freeze against an empty snapshot
  instead of a null base.
- Shell and copy bounds are real: `runShell` caps output during the run
  and kills the whole process group (awaited) on timeout/abort; abort
  signals thread through copying/materialising; `ct_try`'s deadline starts
  at entry (copy included), races its prompt, and salvages partial
  answers; at most two scratch copies run at once. The gate lock claim is
  written whole and linked into place, with stale-claim guidance.
- Read/path confinement matches tool semantics: `landingPath` mirrors
  Pi's `~`/`@`/`file://` handling and walks components symlink-first then
  `..`; `ct_try`'s guard confines reads as well as writes (unknown tools
  default-denied); `ct_explore` no longer reads shared temp; copies
  containment-check every entry's real path. The `CONTRACT_SDK_MODULE`
  env override is gone — tests inject the SDK by option.
- No working OS sandbox is surfaced (session note, footer marker,
  `ct_try` result suffix) instead of silently falling back to text
  judging, and `/tmp`'s canonical path joins the sandbox temp roots.
  The suite is also verified against the latest Pi 1.x (1.10.0).
- Initial release of the spec-first flow: planning mode in the current
  conversation (planner prompt carried over from pi-plan-build, file writes
  refused, shell sandboxed or asked about), `ct_try` experiments in a scratch
  copy, spec freeze via `ct_spec`, a fresh build session from `contract.md`
  alone, and a programmatic gate (format/build/test/lint, hygiene, weakened
  tests, fail-before proof) behind `ct_done`.
- Multi-repository contracts: `ct_spec` declares sibling repos, freeze
  records a base per repo, the builder may edit exactly those, the gate loops
  them, `ct_try` copies them, and commit is per repo. `workspace` config
  predeclares siblings for planning/`ct_try`. The builder's shell is now
  sandbox-wrapped like planning's (closing a write-guard bypass), fail-before
  proofs are cached per test-file hash, and Rust gate builds share a
  per-repo `CARGO_TARGET_DIR`.
- Gate verdicts are bound to the tree they judged (`treeHash` in
  `gate.json`): `/contract:commit` re-checks it, so a PASS cannot silently go
  stale over later edits, a freeze clears the previous verdict, a failing
  `/contract:check` drops a done contract back to paused, and committing a
  done contract whose files already landed offers to close it. The commit
  confirmation is now an editor with the full offered list (remove lines to
  leave files out; the first line is the message subject; only offered paths
  can commit), and committing while a build runs or planning is unfinished
  is an explicit commit-anyway. `/contract:status` reports the last gate,
  attempts and reported tests; a PASS or a pause pings a desktop
  notification. One gate runs at a time (a lock claim; a live holder refuses,
  a dead one's is cleared), `/contract:check` asks before gating another
  session's live build, and an aborted gate records no verdict at all.
- Fail-before proofs cannot ride cached or base-configured runners: the
  proof key includes runner-configuration contents and the base run uses
  today's configuration. Gate commands run with credential-shaped
  environment variables scrubbed; format is sandbox-wrapped like every other
  gate command, skipped when the copy is refused, and never runs on an
  ephemeral check. Copies carry submodule working files and symlinked
  directories; the fail-before base materialises submodules at the recorded
  commits.
- Freeze refuses when the tree cannot be read or snapshotted instead of
  silently basing on HEAD, and `ct_spec` refuses over a paused or done
  contract until it is committed or abandoned. One session owns planning
  (recorded at `/contract:plan`); takeover asks the human, and only the
  owner's freeze goes through.
- Contract files are held to their caps loudly: a freeze with more than 30
  Done-when lines or any over 300 characters is refused with the count,
  instead of the excess silently never reaching the builder; test-case and
  assertion counting now sees `test.each`/`specify`/RSpec forms and ignores
  comments. A malformed or non-object `config.json` is named in the session's
  config notes instead of silently defaulting.
- The builder can no longer write a repository's `.git` or `.pi` by file
  tool or (unsandboxed) shell: hooks, git config (which can point at hook
  paths or helper commands) and Contract's state are refused by segment,
  judged where the bytes land, in both guards. Fail-before proof no longer
  counts a base run that cannot load the tests because they import a file
  this change adds — a load failure never executed an assertion — and such
  runs are named in the gate's detail; proofs cached before the check are
  re-earned.
- Environment-printing commands (`env`, `printenv`, `echo $API_KEY`,
  `ps eww`, printing `os.environ`, …) are refused by `commandRisk` in every
  role, while commands that merely use a credential variable still run.
- The footer status line and `/contract:status` share one next-step
  derivation, so both always show the next command (with a concrete example
  in status) for the current phase.
- `/contract:check` with no active contract now gates the tree against HEAD
  (fail-before runs for changed tests, no contract proof claimed, no state
  written) instead of only advising to freeze one first.
- Freeze snapshots a dirty tree as the contract's base (temporary-index
  snapshot commit), so pre-existing uncommitted work is never counted as the
  contract's changes or swept into its commit; the freeze names those files.
  Write/read guards judge symlink-resolved landing paths, gate and `ct_try`
  copies are refused past 2GB, planning mode shows in the footer and is
  restored on session resume, and sandboxed builds may use canonical cache
  folders even before they exist.
- PASS now requires proof: `ct_spec` refuses a contract with no Done-when
  lines, the gate floors reported test cases at the behaviour count, and a
  fail-before proof that cannot run (no test command, no base) fails the
  gate instead of being skipped when behaviours are outstanding.
- Sandbox wrapping now single-quotes the profile, command, and every
  `bwrap` argument, so the outer shell cannot expand `$(…)`, backticks, or
  `$VAR` before the sandbox starts (previously a substitution escaped
  confinement entirely). Recorded base revisions are validated as plain hex
  before reaching any shell string.
- `ct_explore`: broad code questions answered from a fresh read-only SDK
  session in the project (no shell, reads kept inside the contract's repos,
  usage recorded via `pi.appendUsage`).
- Fresh `ct_try`/`ct_explore` sessions load no discovered extensions
  (`noExtensions`), only their guard: user/project extensions — and a scratch
  copy's tracked `.pi/extensions/*` — no longer execute inside them.
- A committed contract ends: `/contract:commit` offers only uncommitted
  files and clears the active contract, and `/contract:build` freezes the
  plan as it stands in the current planning session (armed by freeze
  generation), so the next change never rebuilds the finished one.
- The gate fails when the contract file is missing instead of switching its
  proof floors off, and deleting a test file is weakening unless its test
  cases and assertions are carried into other test files.
- Prompt/tool alignment pass: planner no longer routes installs to `ct_try`
  (which refuses them), the trier prompt states the environment rule
  (use a key, never print it), the explorer prompt states its read
  confinement, and builder language matches the frozen-spec flow. The OS
  sandbox now actually engages (probe accepted `/bin/true`, absent on macOS,
  and its result cache was uninitialised), denies writes to `.git`/`.pi`
  inside writable roots, and allows existing build-tool caches.
- A resumed pass starts with a fresh stall budget and a handoff: the builder
  prompt carries the last gate's failures, the previous pass's assumptions,
  and the files that were already dirty at freeze. Starting a builder over a
  running build asks first, `ct_spec` refuses to freeze over one, and
  `ct_done` re-proves its ownership after the gate before writing anything.
  `/contract:abandon` ends a contract without committing (files untouched).
- `/contract:check` PASS marks the contract done, and `/contract:commit`
  shows the last gate verdict in its confirmation (red or never-run needs an
  explicit commit-anyway). A fail-before run that times out or is aborted
  proves nothing. `ct_try`/`ct_explore` return only post-tool text.
- The shell guard judges write targets where they land (symlinks followed)
  and asks about relative targets after a `cd`; the footer next-step knows
  whether *this* session is planning or building and refreshes on toggle;
  `extra.build` reaches the builder prompt and config problems are named
  once per session.
