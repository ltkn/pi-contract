# Changelog

## Unreleased

- Planning prompt fixes:
  - Contract rules: Done-when covers new, fixed and pure-refactor-preserved behaviours, allows a refactor's preservation line as weak proof (named at commit) while keeping the warning against new preservation tests that pass on base; the gate sentence distinguishes a required base failure from weak missing-surface and weak preservation proofs; the freeze caps are stated where the planner writes (name at most 48 characters, at most 60 Done-when lines of at most 500 characters each). The "flag it in your assumptions" line now names the builder's `ct_done` assumptions.
  - Planner role: own-shell vs `ct_try` guidance aligned with the first planning prompt; write/edit refusal is described as global (even temp files), scratch files are written with shell redirection, and a shell command's workspace change is named and left out of the change; the write-guard refusal says the same; "second reversal" scoped to factual questions; a ready plan is summarized and waits for `/c:build` instead of exploring further; the name rule matches what `ct_spec` accepts (lowercase letters and digits with single hyphens); the first prompt says edit rather than change.
  - Planner compaction summary always preserves the goal, the recommendation as last stated (settled or open) with its risks, and confirmed findings with their paths, even after a ledger exists. `ct_spec` parameter descriptions and short-contract refusal name every section and cap.

- Builder, subagent and tool-description accuracy pass:
  - Builder prompt: scopes "a test that passes on the pre-change code" to new behaviour (preservation proves only as preservation), tells the builder to run the project's formatter before `ct_done` (the gate's format check is check-only), and triggers `ct_done` on touched-file tests with the gate running the full suite; `ct_done` parameter descriptions state the 40-test / 20-assumption caps.
  - Trier/explorer prompts and briefs: `ct_try` refuses inline or stdin code (`python -c`, `node -e`, `bash <<EOF`, `eval`, `source`), so scripts go in files; the shell environment is described as scrubbed to an allowlist with direct dumps refused; the explorer names its exact readable roots (project plus config `workspace` and active contract siblings); both briefs say further tool calls are refused after the step budget is spent and explorer reads count against it.
  - Tool descriptions and messages: `ct_explore` notes it has no shell (use `ct_try` to run code); `ct_try` says at most two calls run at once and mentions inline-code refusal; subagent questions over 8,000 characters are cut with a visible marker and the cap is documented; change-name validation reports the exact spelling rule and the 48-character limit separately; `/c:plan` says write/edit are refused rather than all file writes.

- DeepSeek Harness-inspired loop-hygiene pass:
  - Repeated-tool reminder: exact repeated calls (tool + canonical arguments, result ignored) are counted per builder session and a hidden steering reminder is sent at 3, 5 and 8 consecutive repeats, with a capped argument preview at later thresholds. `ct_done` is transparent to the chain (neither counts nor resets), nested calls are ignored, a different tool call resets it, and a human user message or session start starts a fresh chain. The tool result itself is not rewritten.
  - Bounded builder continuation: after a compaction that interrupted an active build (Contract's watchdog or Pi's threshold pass, not Pi's own overflow retry, a human `/compact`, a paused build or pending human input), or on a resumed/started builder session whose last turn was interrupted, Contract re-anchors the contract and queues one hidden continuation prompt (triggering a turn) asking the builder to check interrupted tool outcomes and continue to `ct_done`. At most three continuations are sent between human messages, counted from the session log; completed, aborted and error turns are left to the human.
  - Spill hardening: `.pi/contract/spill/` is created owner-only (0700), spill files use exclusive `wx` creation with mode 0600 and an unpredictable random suffix, and a one-shot startup sweep reclaims regular `.txt` spill files older than 30 days without following symlinks or touching directories.

- Agent-loop recovery pass (harness patterns from Mistral Vibe):
  - Gate spill: `writeGate` writes `gate.txt` beside `gate.json` with every failure, changed file, hygiene issue and fail-before proof; `gateSummary` accepts `fullPath` and truncated model-facing summaries (ct_done and the resumed builder prompt) name that path (falling back to `gate.json`); `removeGate` clears both. `ct_explore`/`ct_try` answers over the inline cap spill their full text to `.pi/contract/spill/` (`writeSpillFile`, containment-checked) and return head/tail with the saved path instead of silently dropping the middle.
  - Subagent recovery in the shared `runFreshSession` runner: a completion cut at the output token limit without a tool call is discarded and retried with feedback aimed at whether it stopped in reasoning or the answer (bounded at two retries); a final reply containing a tool call written as text (outside code fences/inline code) is discarded and retried with a schema reminder (bounded at three); the last discarded text is the answer of last resort. Helpers live in `recovery.ts`.
  - Builder compaction re-anchor: on every `session_compact` in the active builder session, the exact frozen contract text is appended as a hidden custom message (`contract-anchor`), so the contract survives compaction as an invariant rather than as a summary's best effort.

- Prompts pass:
  - Contract rules: Done-when lines name the entry point a test calls (with a UI/deploy-user-action fallback) and Pointers now ask for an existing test to imitate; Done-when caps raised to 60 lines / 500 characters (tracked prompts, freeze preview and gate count) and the overflow message no longer claims lines are silently dropped. Planner, explorer and builder are told to cite only paths and lines they actually read; freeze now tells the planner to wait for an answer after a blocking question before calling ct_spec.
  - Builder prompt restructured into How to build / Constraints / This pass / When to call ct_done with the contract fenced in `<contract>` tags; one testing rule (touched test file, or the narrowest package/module the runner can select); removed the unused `doneWhen` parameter; config `extra` runs through the same control-character sanitisation as contract text. `ct_done`'s not-builder reply says to tell the human to type `/c:build --here`.
  - Subagent briefs state an answer budget (~1,200 words / 15,000 chars; try caps Commands/Result lines). `research.ts` truncates an over-cap answer by keeping the head and tail with a marker and appends the stopped/changed suffix after truncation instead of cutting it.
  - `gateSummary` narrates truncated failure lists ("showing 12 of 15") and char cuts instead of silently slicing; trier prompt split into Workspace / Refused commands / Budget and answer.
  - Compaction summaries: planner preserves the in-progress plan when no ledger exists yet; builder preserves per-Done-when status and files changed so far.

- UX + speed pass:
  - Unchanged-tree verdict reuse: each stored verdict carries `inputKey` (tree hash, contract text, freeze generation/bases, reported tests, gate config, adapters, resolved roots, workspace-sibling contents, approved instruments); a red or green gate with the same inputs returns instantly (narrated as reused) instead of re-copying, rebuilding and re-running the suite. A no-op ct_done tells the builder nothing changed.
  - Fail-before proofs run only after build and tests are green (the gate already skipped a red build; a red tests check now skips them too, as the builder edits tests/code anyway and per-file proof keys carry forward). A red format check skips build/tests/lint/proofs for that repo.
  - Builder prompt: iterate with only the touched test file(s), leaving full suite/typecheck/lint to ct_done; manifests, lockfiles, runner configs, tsconfig and contract.adapter.json are frozen instruments needing /c:approve-instruments when changed.
  - Config `compactAt` (default 0.7, was fixed 0.55): fewer summarisation calls and cold prompt caches on long sessions. Config `subagentModel` and `subagentThinking` (default off) for ct_try/ct_explore; subagents no longer inherit the main session's reasoning effort by default. New keys join the effort/security keys refused from tracked config.
  - Contract rules: each Done-when line names the entry point a test calls, and the list stays to distinct new/fixed behaviours. Planner system section and always-on ct_explore/ct_try tool descriptions trimmed where they duplicated each other.
  - /c:check description and dialog corrected: the gate is check-only and never formats the real tree.

- Pi 1.11 adoption (peer/dev dependency raised to 1.11.0):
  - Phase-scoped tool declarations (`toolscope.ts`): ct_spec is active only in a planning conversation and ct_done only in the active contract's builder session; the always-active ct_explore/ct_try answer the model's direct call of a hidden phase tool through Pi 1.11's `directCallError` with where-and-how guidance instead of `Tool ... not found`. Declarations are synced before every agent run only (a restored planning session or a builder claim landing in `withSession` included), leaving restored pending tool names untouched during the startup window.
  - Fresh ct_try/ct_explore sessions retire their own `ModelRuntime` with Pi 1.11's `dispose()` when the run ends (and when creation fails): catalog refreshes and auth resolution stop, and credential writes in progress finish before the tool returns.

- Review fixes (P0/P1), by family:
  - Session replacement invalidates the captured ctx/pi: `startBuild` captures the session key and cwd before `ctx.newSession()` and does all post-replacement work (builder claim, phase refresh, claim-lost notice) inside `withSession`'s `next` ctx; a fresh `/c:build` no longer throws the stale-ctx error after the builder starts, and a lost claim is narrated in the new session.
  - One fail-before proof rule for stdout and structured-report identities (`failBeforeVerdict`): compile/load deaths and missing-surface attribution apply in both shapes (including a base build failure), suite-load report rows (`Test suite failed to run`, path-shaped names) are not executed identities and never earn strong proof, and a report-mode load death proves weak missing-surface instead of `no-file-tests` (the canonical new-export workflow passes under `contract.adapter.json` again). `failBeforeFromReports` is removed.
  - Changed-set listings are path-scoped: `changedFiles` asks `ls-tree -- <candidates>` batched (never a full-tree listing) and `pathsAt` replaces whole-tree `filesAt`; path-scoped lookups use `--literal-pathspecs`; planning's snapshot raises its listing buffer and fingerprints ignored files by metadata (no content hashing per planning command).
  - Shell judge option/operand split: attached, `=` and separate option values and short clusters are parsed once for remote, install, git and write checks (`gh api --method POST`, `-XPOST`, `curl -XPOST`, `-d@file`, `-chdir`, `-nprod` are judged; `mv` sources are write targets); credential paths are judged on path-role operands only, so commit messages, grep patterns and echo arguments mentioning `.env`/`credentials` no longer ask.
  - A gate verdict is identity-bound: `writeGate` re-proves under the state lock that the active contract name and freeze generation are still the ones the gate started with, so a contract committed, abandoned or re-frozen mid-gate never inherits the verdict or its proof keys.
  - JUnit parsing strips XML text containers (CDATA, comments, processing instructions, system-out/err) before tag scanning; test output quoting `<testcase>` no longer rejects the whole report.
  - Workspace detection covers exactly the subpackages its declared patterns match; unmatched packages (or an empty/malformed `workspaces` list) keep their own per-package stacks instead of being silently folded into a workspace command that never runs them.

- Adapter + structured-report pass (radical cut toward explicit interfaces):
  - `adapter.ts`: `contract.adapter.json` at a repository root declares stacks/commands/test globs/report format, harness globs and instrument globs. When present, gate stack detection, harness overlay, instrument pinning and proof keys use exactly those declarations (no name heuristics); malformed adapters fail by name. Legacy auto-detection remains the starter path when no adapter exists.
  - `report.ts`: JUnit XML, generic Contract JSON and Vitest/Jest JSON reports; fail-before consumes failed identities from reports written at `$CONTRACT_REPORT`, never stdout grammar or source-text test names. A stack without a report is unproved by design; report count growth distinguishes weak preservation from unproved new passing tests.
  - Adapter projects skip the shell-risk table, dialog and env scrub in plan/builder shells (private cache redirect only; Pi's own shell/tool permissions are the boundary); legacy projects unchanged.
  - Main-gate tool caches are reusable under `os.tmpdir()/contract-gate-cache`, keyed by repo + adapter + lockfile bytes + gateEnv/config commands; base proofs keep per-run caches. Steps from the proposed split into standalone tools / deleting ct_try were not taken.
  - Fresh-eyes P0/P1 review of the adapter/report pass: the adapter file itself is an instrument (editing it fails the gate until `/c:approve-instruments`) and shell trust applies only while the adapter matches the contract base byte-for-byte (a builder-written adapter cannot mint the dialog/env-scrub bypass mid-build); report paths that escape a copy through a symlinked parent are refused before any host delete/mkdir; absolute report paths compare canonical roots (macOS `/var` vs `/private/var`) and Vitest/Jest JUnit classname paths plus Java package classnames attribute to source files; truncated, closing-early or count-mismatched JUnit reports and malformed Vitest/Jest JSON fail closed instead of reading as a smaller suite; a base tree with an existing reported file can no longer pass an unwritten report as an empty baseline.
- Post-simplification P0/P1 fixes, by family:
  - Name predicates no longer classify application source as test infrastructure: instruments are manifests and tool-prefixed runner/build config names (`jest.config.*`, `runner-config.json`, `tooling.config.*`, `tsconfig*`, lockfiles, runner rc files) — `src/config.ts`, `src/app.config.ts` and `src/app-config.ts` are source; harness support segments (`support`, `helpers`, `mocks`, `fixtures`, `testing`) count only inside a test tree (test-only names and filename patterns still count everywhere, and `setup.*` stays harness as the test bootstrap shape). A normal change to `src/config.ts` no longer fails as an unapproved instrument, and fail-before no longer overlays today's `src/support/*`/`src/helpers/*` onto the base.
  - Preservation proof requires no growth in declared test names: a pre-existing file that declares more tests than its base must make the new ones fail on the base (passing there is unproved, not weak preservation); renames and consolidations (same or fewer names) stay weak preservation named at commit.
  - Every reported test path is resolved against the contract's repositories, must exist and be listed in the judged copy; an undeclared path or one that never existed at the base fails by name instead of silently disappearing, while a reported base file deleted in a rename/removal is tolerated (visible in the commit list).
  - The verdict's tree hash and end-of-gate proof derive from the judged-bytes snapshot, with a two-way current-vs-snapshot check: a file deleted or reverted mid-gate now moves the binding as a file modified mid-gate does.
  - Compile/load death matching is anchored to compiler/runner error lines, and word matches in test names or assertion diffs no longer turn an executed failure into "compile".
  - One `hygienePrefix` (scrub first, then cache exports) shared by plan/build/try, one cache-name table feeding both redirect and allowlist (a host `YARN_CACHE_FOLDER`/`BUN_INSTALL_CACHE_DIR` can no longer wipe the redirect); the approval dialog shows the command and states the fixed scrub/cache wrapper.
  - Gate tripwires only git config/hooks: Contract's state dir is no longer hashed, so a concurrent `/c:plan`, `/c:abandon` or `/c:commit` during a long gate no longer fails it as judged-code drift.
  - Weak proof kind is carried (`missing-surface` / `preservation`) and narrated separately in `gateSummary` and the commit dialog instead of calling preservation "missing surface".
  - State containment resolves every component under `.pi/contract`: a symlink at `changes`, `changes/<name>` or a state file (`state.json`, `gate.json`, `audit.jsonl`, `contract.md`) is refused like one at `.pi`/`.pi/contract`, and a symlink that resolves to an ancestor of `.pi/contract` (`.pi/contract -> .`) is refused too.
  - Planning measures the active contract's declared repositories as well as config workspace siblings (risk, snapshots, `/c:plan` repo warnings).
  - A displaced planner's `/c:build` with no frozen spec is told immediately instead of sending a freeze prompt `ct_spec` must refuse.
  - P2 cleanup: venv-named directories are skipped only when `pyvenv.cfg` marks them (a source package named `env` is discovered); base anchors are deleted only for the replaced predecessor or closed contract, never by sweeping `refs/contract/base-*` (another project sharing a sibling keeps its anchors); dead `report.ts` parsers, the unused `TRIer_SYSTEM` alias and the always-empty `weakening` verdict field are removed.

- Trusted-machine simplification (second analysis-driven cut, same rule as the sandbox deletion): the dev machine is trusted, so mechanisms that only existed to surveil execution on it are deleted rather than patched again.
  - `risk.ts` (1,999 → ~1,160 lines): the full-parity shell judge is replaced by a short hard-class table (elevation, remote writes, installs, mutating git, credential paths at the landing path, literal `.git`/`.pi`/outside-root destinations, fetch-piped-to-executor, inline-code payloads, keyword prefixes, effective-dir git exemption). Deleted: the env-derivation/leak model, wrapper-parity tables, interpreter payload denylists, and the write-target verb allowlist's long tail. Script files and unlisted shapes now run unasked — accepted and documented, prompts no longer claim otherwise. Installs lose kind eligibility (package identity is the risk).
  - Gate measurement machinery deleted: per-language case counters, assertion corpus/literal substitution, the net weakening ledger, delta-based proof obligation, and all executed-evidence parsing (counts, zero-exec grammars, report-file evidence). Obligation is now simply: every reported test file proves — strong (fails on base by a new identity), weak (present-at-base preservation / missing surface, named at commit), or unproved. A base-absent file passing on base is unproved, never weak. Coverage floor is reported-files-exist, plus textual `.only` and deleted-without-replacement guards. Harness overlay is name-pattern files only (importer classification deleted).
  - Format is check-only: formatters run in a throwaway copy and would-change files fail by name; the gate never writes the real tree (apply-back removed — it had written formatter-created `.pi/extensions/*` into the real tree through the host).
  - Instruments compare whole files (no scripts-only/recipe-only surfaces — `jest.testPathIgnorePatterns` in package.json and Makefile variables no longer redefine measurement invisibly); `Package.swift`, `*.runsettings`, `vitest.workspace.*` added; name matching case-insensitive.
  - Config trust fails closed: merge is null-prototype with dangerous keys refused (`__proto__` smuggled all security keys past the refusal — verified and fixed); provenance is judged on resolved path components (tracked, gitlink, or symlink ancestor ⇒ repo-delivered; any git error except not-a-repo ⇒ delivered); effort keys (`gateTimeoutSec`, budgets, `maxAttempts`) join the refused-from-delivered set.
  - Host-side writes into judged trees unlink destination symlinks first (harness overlay, proved overlays, restores, install clones); `changedFiles` uses one safe reader (a FIFO at a tracked path no longer hangs Pi synchronously; oversize files stay "changed"); hygiene no longer skips files containing NUL bytes; host `git status` in ct_try scratch ignores trier-planted fsmonitor/hooks config.
  - Ephemeral session keys are never honoured when persisted (a restarted process could re-mint `ephemeral-1` and inherit a dead session's builder/owner claim).
  - `.pi/` stays gitignored: Contract state is machine-local; the git objects the gate relies on live in `.git/`.

- Sandbox deleted (execution-boundary refactor): the hand-rolled seatbelt/bwrap OS sandbox (`sandbox.ts`, ~780 lines of profile generation, probe, and dual-backend policy) is removed entirely. Twenty iterations of hardening kept losing to platform delegation surfaces — empirically, judged code inside the generated seatbelt profile escaped via LaunchServices (`open` of a locally built `.app` ran unsandboxed and wrote where the profile forbids), and bwrap exposed the host PID namespace/user bus while dropping `readableRoots` outside `$HOME`. The confinement claim was false; the feature is gone rather than patched again.
  - What replaces it (`execenv.ts`): execution hygiene only — the one exact-name env allowlist (`envNameAllowed`; prefix namespaces like `CARGO_*`/`NPM_CONFIG_*` deleted, secret-shaped names always stripped), env scrub prepended to *every* attended/trier shell (fixing the no-sandbox fall-through that ran approved commands with the full host env), and per-run private tool-cache redirection. Gate/ct_try no longer refuse without a sandbox; `allowUnsandboxed` and `gateNetwork` config keys are removed (named as unknown if present in old configs).
  - Installs are cloned, not linked (`linkInstalls` → `mirrorInstalls`): without a kernel write-deny, per-entry symlinks into the real `node_modules`/venv let judged code tamper with the developer's actual dependencies. Copies now COW-clone install trees (absolute store/interpreter links dereferenced and cloned; `.pth`/PEP 660 rewrites preserved).
  - Gate tripwires: before any judged script runs, the gate hashes each repo's git config + hooks (incl. `core.hooksPath`) and Contract's state dir, and fails by name if judged code changed them — detection replacing the kernel deny. Formatter apply-back, harness overlay, and base-restore writes are symlink-contained (`parentEscapesBoundary`): a planted parent link can no longer make the host write/delete outside the real tree or the disposable copies, and mirror-absent paths the copy merely skipped are no longer read as formatter deletions.
  - `risk.ts` loses the `sandboxed` mode and `Risk.sandboxIncompatible`: write-target judging always applies (installs incl. exec-family fetches always ask; Swift builds are ordinary builds), mutating-git gains `restore`/`checkout-index`, and dialog kind scopes drop the wrapped/unwrapped dimension. Attended compounds are no longer refused outright — the dialog shows the whole line.
  - Known residual, stated in the README: judged code runs as your user and can read credential files by path, reach the network, and write by absolute path. Treat a cloned repo's test suite like `make test` in any cloned repo.

- Class-killing refactor pass (execution boundary + frozen instruments), by family:
  - No compound unwraps: a sandbox-incompatible segment (sudo, mutating git, system installs, Swift) in a compound command line is refused outright — the model splits it into separate calls — instead of unwrapping the whole line with its unjudged script-file tails. Compounds are never kind-approvable ("always this kind" applies to single simple commands only), and approved unwrapped commands are still env-scrubbed and cache-redirected. `Risk.simple` (single segment, no pipe/heredoc/substitution/payload) is the one predicate for both rules.
  - Env scrubbing is an allowlist, everywhere: one shared list (`sandbox.ts`: `ENV_ALLOW_NAMES`/`envNameAllowed`) gates the gate env, ct_try, and attended shells (attended adds `SSH_AUTH_SOCK`/`EDITOR`/`VISUAL`/`PAGER`/`LESS`). The credential-name denylist is deleted — `REDIS_URL`/`MONGO_URI`-shaped secrets the denylist missed no longer ride through (`CREDENTIAL_ENV_NAME` removed).
  - Attended shells are read-confined like unattended ones (`restrictReads` on seatbelt; bwrap now enforces it too — `$HOME` is tmpfs-covered with only allowlisted subpaths rebound, instead of the previous read-everything `--ro-bind /`). `~/.gradle/gradle.properties` and `~/.m2/settings.xml` join the in-kernel credential deny; `~/.npmrc` is an exact-path read like gitconfig. Seatbelt read allows now emit both spellings — firmlinked `/etc/hosts` read EPERM before.
  - Gate caches are private per run: every judged gate/fail-before/format command runs with `caches: false` and env-redirected private cache homes under the run's temp root (ct_try/attended already did this; the gate was the missed surface that could poison the developer's real `~/.m2`/`~/.gradle`/`~/.npm`). Cargo targets likewise live under the per-run cache root.
  - Frozen instruments: measurement files changed vs the contract base (broad set — manifests, every `*config*` incl. tsconfig/vitest/jest, lockfiles, runner rc files via `isInstrument`) are pinned by hash once the human approves them (`/c:approve-instruments`); unapproved changes fail the gate by name instead of being merely recorded. A re-freeze resets approvals. Ephemeral/ad-hoc checks still only name them.
  - Budgets: model-supplied bash timeouts are clamped to 600s (was: only defaulted when missing); `ct_try`/`ct_explore` get a total wall-clock budget (`subagentTimeoutSec`, default 600, 0 = none) so a hung model call cannot hold the asking turn. Shell approvals are recorded append-only in `.pi/contract/audit.jsonl`.
  - `/c:build` now shows the frozen Done-when lines and confirms before dispatching the builder (the spec is written after the human's go-signal; the build provably starts from terms the human saw). Tree copying yields periodically so Esc/abort stay responsive during large copies.

- Class-killing refactor pass (trust + confinement + evidence + snapshot integrity), by family:
  - Config trust split: security keys (`allowUnsandboxed`, `gateNetwork`, `gateEnv`, `commands`, `extra`, `workspace`) in a git-tracked repo config are refused by name — a repo-shipped config cannot disarm its own judge, grant secrets/network, or inject prompt text. Honored from the user-level `~/.pi/contract/config.json` (layered underneath) or an untracked local config.
  - No unwrapped unattended execution: `ct_try` refuses every sandbox-incompatible class by name (SwiftPM included — the gate still generates `swift --disable-sandbox` inside its own sandbox). Unattended profiles gain seatbelt read confinement (`restrictReads`: reads limited to roots, siblings, system and toolchain homes, credential stores denied last). Attended planner/builder shells now scrub credential env everywhere and deny network by default (lifted for approved install/remote/git risks and fetch-class verbs). Egress classes (rsync remote) judge before the sandboxed return; credential-name matching is glob-aware (`*.env*`); git-config persistence is an allowlist of inert keys with effect-scoped dialog kinds (destructive spellings never ride a normal grant).
  - Gate evidence: JUnit `<skipped>` no longer counts as executed; runner-written report files in the copy (`test-results`, surefire) outrank stdout grammar; execution floors are per-stack; manifest/script changes vs the base are recorded (`instrumentChanged`) and downgrade a plain PASS at commit; fail-before is two-tier (missing-surface proofs are `weak`, named at gate and commit, and survive the proof cache); proof keys (v8) cover workspace-sibling contents and gateEnv/gateNetwork. Weakening ledger is set-based (distinct assertions deleted with no additions hard-fails; imported case tables don't false-trigger); corpus-only obligations that pass on the base are preservation-shaped weak evidence, not impossible proofs; snapshot/golden artifacts are judged by bytes, not text size.
  - Snapshot integrity: format runs in the gate mirror (installs denied) with bytes applied back and named — never unattended in the real tree. Judged-bytes hashes are a snapshot-once taken after formatting; files appearing after it are "tree moved", never bound by a live fallback hash. Detected commands quote directory names at one seam (spaced/`;` dirs). `/c:commit` stages into a verified temp index and commits that snapshot (staged blobs re-hashed against the confirmed bytes) — `git commit --only`'s worktree re-read can no longer land unconfirmed bytes; the real index is synced per committed path afterwards.
  - State transactions: lock steals are atomic renames with live-claim restore (state and gate locks); owner clear, freeze re-proofs, owner reclaim and fork adoption compare-and-write inside the state lock; `.pi/contract` is containment-checked (a shipped `.pi` symlink escaping the project is refused); planner change-naming also measures ignored files outside install trees (capped).

- Class-killing refactor pass (containment + structured proof + locked state), by family:
  - Enforcement by containment, not text: sandboxed shells now deny credential-store reads (`~/.ssh`, `~/.aws`, keychains, …) and — for gate and ct_try — network egress (loopback TCP kept on seatbelt, verified empirically; bwrap loses loopback too), in-kernel regardless of spelling (heredocs, script files). Credential-shaped env vars are unset in planner/ct_try shells and gate environments are an allowlist (`gateEnv` config passes named vars such as a test `DATABASE_URL` through). Without a proven OS sandbox, ct_try and the gate refuse by name unless `allowUnsandboxed`; the sandbox probe now empirically verifies write-denial.
  - Dialog kind-memory is scope-typed: local/global/system installs and wrapped/unwrapped variants never share an "always this kind" grant (previously keyed on the reason string alone). Persistent git config keys (`core.hooksPath`, credential helpers, shell aliases, includes, …) are a hard, never-kind-eligible class with their own reason. SwiftPM's sandbox unwrap is operand-confined to the writable roots.
  - Attended shells no longer write the real build caches: private per-process caches via env redirection (the ct_try list, now shared as `cacheEnvFor` in sandbox.ts), so `rm -rf ~/.npm` and friends are impossible rather than un-judged.
  - Gate evidence: Mocha/AVA summary grammars (`0 passing` no longer reads as ran); a JUnit XML report parser (`report.ts`) whose testcase elements are the executed set when present; TAP parser with TODO handling. Assertion corpus substitutes simple literal bindings, so tampering an expected constant (`expected = 2 → 3`) registers as an added expression and owes fail-before proof, while renaming the constant does not.
  - One aggregate `gateDeadlineSec` (default 3600s) bounds the whole gate across per-command timeouts; bounded stack discovery that hits its walk cap fails the gate by name instead of silently dropping subpackages (`detectStacksEx`).
  - State integrity: one cross-process O_EXCL state lock serialises every state write and the CAS sections (builder claim, conditional close, freeze block); persisted active/change/gate JSON is schema-validated on read (unknown phase or malformed verdict reads as absent); judged-bytes hashes are taken immediately before each repo's copy, closing the copy→hash window. Read guards judge the symlink-resolved landing path and grep globs at every surface.


- Fresh-iteration P0/P1 pass, by family (iteration 15 — macOS audit of f9ebdcf):
  - `osascript` is judged a hard, sandbox-incompatible risk (it executes in unsandboxed applications via AppleEvents, which no file-write rule contains), and the seatbelt profile denies `/usr/bin/osascript` outright — approved attended runs go unwrapped and named, unattended gate/ct_try executions die EPERM instead of escaping.
  - Shell writes into install trees are judged before the sandboxed return (`INSTALL_SEGMENTS` is now the one list in git.ts, shared by the file guard, the shell judge and the sandbox), non-installer commands deny the install subpaths in-kernel (with the `node_modules/.cache` tool-cache carve-out), and `uv sync`/`python -m venv` join the install classes. Hard-link creation is judged by where its source lands, and the file-tool guard refuses existing targets with link count > 1.
  - Sandbox temp grants are private: one per-process root (or the caller's per-run root) replaces the blanket os.tmpdir() grant, with TMPDIR redirected inside, so copy code can no longer write a concurrent run's sibling scratch trees. Cargo's shared target moved under the same private root.
  - Payload env-access extraction covers every idiomatic spelling (bracket, `.get(`, `ENV[`, getenv, `$_ENV[`) with the printenv branch's derived/visibility rules, and flags on send channels (fetch/urlopen/…) as well as prints — ordinary names and header-style *use* stay allowed.
  - Gate participation is one definition enforced at all three points: behaviours over an empty changed set fail; execution evidence is parsed from runner output (zero-exec summaries and silent scripts count as not ran, recognisable counts must reach the behaviour count); counted/proved tests must be in the copy's listed set (a gitignored reported test fails by name); an existing test file whose assertion corpus *adds* an expression owes fail-before proof (weaken-in-place), while pure removals stay ledger-judged so consolidation still passes.
  - Stack detection walks project roots at any depth ≤4 (nested Cargo/Maven/Gradle/.NET/Swift/Node/Python, Tauri included) with per-directory commands and longest-prefix ownership; Python evidence, interpreter and runner (Django `manage.py`, pytest, unittest — `tests.py` included) resolve inside each project, and out-of-tree Poetry venvs are mirrored into copies as `.venv` and named as such.
  - The package manager resolves once per project (pin before lockfile dialect, Berry from the lockfile header): per-PM script execution everywhere, Berry `foreach` scoped to script-declaring workspaces, Yarn Classic falling back to per-package stacks, pnpm workspaces without a root package.json detected, `.yarn/cache` and PnP loaders mirrored into copies. Wrappers are named only when executable (644 clones run via `bash`), and NuGet roots join the cache grants.
  - Gate and fail-before copies mirror the sibling layout under one temp parent (declared repos plus config workspace siblings, read-only mirrors, remap spanning all roots; base trees at their recorded commits) — `../sib` path deps and relative imports resolve in the copy as at home instead of failing or reading the real sibling.
  - Harness classification extends name patterns with support-named, test-only-imported base files (`src/testClient.mjs`): they overlay, join the proof key (v7), and lose missing-surface credit. The support-name requirement keeps the module under test itself — whose only importers are usually its tests — out of the harness set.
  - The verdict binds judged bytes: the gate re-hashes the real tree before writing it and fails "tree moved during gate" on drift. `/c:commit` re-hashes each picked file immediately before its repo's `git add` (after the last dialog), refuses a dirty submodule gitlink by name, and every close path clears the active pointer conditionally (`clearActiveIf`, re-read name+generation at removal) so a successor frozen during the awaits keeps its pointer. `freezeBase` refuses a dirty submodule worktree by name.

- Fresh-iteration P0/P1 pass, by family (iteration 14 — macOS close-out audit of 52079e0):
  - `env -S` splitting is the complete BSD grammar (verified cell-by-cell against /usr/bin/env): `\#` is a literal hash, `\_` is a word separator unquoted and a space in double quotes, `\c` truncates unquoted and is invalid in double quotes, `` \` `` is invalid, backslash + an actual whitespace character passes through literally, and only the exact `${VARNAME}` form expands — `${VAR:-x}` operator forms and bare `$` invalidate the splice, `\$` stays inert, and single-quoted `$` is literal (inert placeholder) while single-quoted `${VAR}` still expands. Iteration 13's splitter lacked `\#`, `\_`, `\c` handling and accepted escape/operator forms real env rejects, hiding spliced executions behind false invalid verdicts in both directions.
  - Caller-expansion derivations are export-aware uniformly: prefix-assignment values resolve sequential only for exported (and declare/typeset/local-created) variables, snapshot-derived otherwise — real bash expands `A=hello B=$A …` from the caller's A when A is unexported (prints the credential) and from the new value when exported (prints hello). Substitution states fork the export/declare/imported/cleared dimensions; payload states drop exported/declared but keep cleared, with imported variables visible-but-snapshot-derived (exec-import timing verified against bash: imported vars are visible to printenv yet expand prefix words from the imported snapshot).
  - `unset` is option-aware (`-v` unsets variables, `-f` functions, invalid options unset nothing) and drops tracked state including attributes; `declare -x` exports without printing, bare `-p` forms print, `export -n` unexports. Print-class leaks suppress on stdout-to-/dev/null redirects, which reach no transcript.
  - Swift row identities canonicalize by declared type: `Set<…>` parameters (plumbed from signature parsing into failingTests/failBeforeVerdict) sort like dictionaries, ordered arrays/tuples stay verbatim, and every bracket group in a value is canonicalized recursively (a tuple's second dictionary counts) — iteration 13 sorted all brackets (collapsing ordered rows) yet still missed sets and tuple suffixes.
  - Abort narration is consistent across the whole verdict: downstream checks record aborted (not "the build failed"), the fail-before check records skipped/aborted instead of failed, and phantom fail-before details never reach the failures list — only "gate aborted" remains, at every phase and in multi-repo partials.

- Fresh-iteration P0/P1 pass, by family (iteration 13 — macOS close-out audit of 2db92f9):
  - `env -S` splitting is the full BSD grammar (verified cell-by-cell against /usr/bin/env, 190 executions): `\n \t \r \f \v` become control characters (double quotes included), `\\ \' \" \$ \` \<space> \#` become literals — with `` \` `` invalid, `\_` a word separator unquoted and a space in double quotes, `\c` truncating unquoted and invalid in double quotes, invalid sequences and unterminated quotes invalidating the invocation, and `#` at a word boundary commenting out the rest. `\$` reaches the peel as inert text; only `${VAR}` expands (bare `$` forms invalidate). Iteration 12's splitter lacked `\#`, `\_`, `\c` and wrongly accepted `` \` ``, hiding spliced executions behind a false invalid verdict.
  - Tracked state separates shell variables from environment: printenv-shaped checks consult the exported set (plus this segment's leading assignments, env-overlay sets, and payload imports — each visible to the child for its own reason), `unset` records tracked-unset and drops attributes, declare/typeset/local creations join the sequential-derivation set while `readonly` does not, `declare -x` exports without printing and bare `export -p`/`declare -p` print, and payload children import exported+overlay variables as a distinct imported set (visible, but snapshot-derived — exec-import timing verified against bash). `envLeakReason` swaps exported/declared/imported/cleared at both boundaries, restoring parity.
  - Swift Testing row identities canonicalize only dictionary-shaped brackets (top-level `k: v` pairs), recursively and quote-aware: arrays and tuples keep their order (sorting them collapsed distinct rows into false FAILs in iteration 12), brackets inside string literals are inert, and nested dictionaries sort at every level.
  - Gate narration is abort-aware at every phase: format/build/tests record an aborted check instead of a phantom failure, fail-before lines are suppressed once aborted, and a missing sibling repository refuses the gate by name in the measure loop (a failure entry) instead of throwing a raw git error that `ct_done` advised retrying forever.

- Fresh-iteration P0/P1 pass, by family (iteration 12 — final macOS-round audit of 027d5a1):
  - `env -S` splitting follows BSD grammar: `\n \t \r \f \v` become control characters and `\\ \' \" \$ \` \<space>` become literals (outside single quotes, double quotes included — verified against the real binary), `#` at a word boundary comments out the rest, and invalid escapes/unterminated quotes are invalid invocations. Iteration 11's quote-aware splitter still treated `\n` as an escaped letter and `#x` as a verb, hiding a spliced `sudo` and a comment-only env dump behind one word.
  - Tracked state carries the export attribute through every boundary: prefix-expansion derivation is sequential only for exported (and declare/typeset/local-created) variables, snapshot-derived otherwise — real bash expands `A=hello B=$A` from the caller's A unless A is exported, and declare-created variables behave sequential without being exported. Substitution states fork the export/declare sets; payload states drop them (exec-import semantics, verified against bash). `readonly` stays snapshot-derived.
  - `envLeakReason` swaps exported/declared/cleared with env at substitution and payload boundaries, restoring parity with `commandRisk` in both directions (`env -i echo $(printenv API_KEY)` leaks in the caller and is now flagged by the walker too).
  - `-i` clearing is one overlay fact everywhere: cluster `i` records the clear op like standalone `-i`, payload judge states inherit `envCleared`, and credential references derive through cleared-aware checks — `env -iv printenv API_KEY`, `env -iS'…'`, and `env -i bash -c 'K=$API_KEY printenv K'` no longer draw env-dump asks for prints that cannot happen. GNU long options judge invalid on BSD env (verified rejected there; normal on Linux).
  - Swift Testing row identities canonicalize argument values: bracketed-list elements are sorted (Dictionary/Set printings are hash-seed-ordered per process, so verbatim values made one row prove against itself across runs), and the values capture anchors to the final `at file:line:col:` so location-shaped string arguments stay one row.

- Fresh-iteration P0/P1 pass, by family (iteration 11 — fresh-eyes audit of 9d9fa83):
  - `env -S` splices shell-words, not whitespace: quoted split strings keep their payloads intact (`-S'bash -c "git push"'` judges the push; `-S'bash -c "echo ${API_KEY}"'` judges the print), closing a false-allow in both attached and standalone forms (BSD env -S respects quotes, verified against the real binary).
  - Leading-assignment derivation is export-aware: real bash expands a later prefix word's `$VAR` from the just-applied value only when VAR is exported, from the pre-segment state otherwise (`export A=$API_KEY; A=hello B=$A …` prints hello; unexported `A=$API_KEY; A=hello B=$A …` prints the caller's credential). Tracked state now carries the export attribute, threaded through leading, export-family (snapshot-derived, applied after), and env-op derivations. One auditor cell expectation (export-builtin sequential) did not survive re-execution against real bash — the snapshot model is what bash does there.
  - Swift Testing row identities include the argument values (`stParam(x:)[x → 3]`, captured from real swift test output): label-only identities collapsed every row into one, so a genuinely new failing row over a red baseline could never prove.
  - The env peel has an options-ended state: after `--` or the first assignment, a dash word (lone `-` included) is the command name env then fails to exec, judged clean instead of option-skipped; before them, a lone `-` is still skipped and parsing continues. Unknown cluster characters invalidate the invocation (BSD env rejects them before anything runs), `-S` splices its attached rest as the split string, `-0` latches across the splice re-peel, and digit-led clusters (`-0v`) parse as clusters.
  - `env -i` clearing and credential-named `-u` are tracked segment-locally: a cleared/unset name no longer draws an env-dump ask for a print that cannot happen, while values set after clearing derive again. GNU long options judge as invalid on BSD env (verified rejected there; judged normally on Linux).
  - Venvs under `dist/`/`build/` participate in the one enumeration (removed from its skip set): detection, copy carrying, and narration now agree instead of falling back to system python3 while copies carried the venv.

- Fresh-iteration P0/P1 pass, by family (iteration 10 — fresh-eyes audit of d2fb7ca):
  - Detection shortcuts name venvs canonically like enumeration and mirroring: `pythonInterpreterAt` resolves the candidate's real path and names the interpreter under its real-relative path inside the root, so a direct-leaf symlink (`.venv -> shared/.venv`, gitignored) can no longer be detected logically while mirrored canonically — iteration 9's canonical naming bypassed both detection shortcuts, and every gate attempt on that layout exited 127. Enumeration also dedupes the leaf+real double route to one canonical name.
  - Caller-expansion derivations judge against the pre-segment snapshot uniformly: env-op values AND export-family arguments derive from state before this segment's leading assignments apply (real bash expands every word before applying any of them) — iteration 9 snapshot after the leading loop, missing `K=hello env K2=$K …` (false negative) and refusing the empty expansion in its twin (false positive). Leading assignments themselves stay sequential, as real prefix assignments apply left-to-right for their command.
  - The env peel treats unknown cluster characters as an invalid invocation (BSD env rejects `-ix`/`-vx` before anything runs; consuming past them manufactured false sudo asks), splices an attached `-S<rest>` as its own split string (`env -Sgit push` judges the push), ends option parsing at a lone `-`, stops option parsing at the first assignment (a dash word there is the command name env then fails to exec), and admits digit-led clusters (`-0v` alone still judges as the env dump it is).
  - `envLeakReason` skips payload recursion for invalid invocations (`env -0 bash -c …` never runs) while keeping the substitution walk, restoring parity with `commandRisk`.

- Fresh-iteration P0/P1 pass, by family (iteration 9 — fresh-eyes audit of 7122c98):
  - Walks report and mirror venvs under their canonical real-relative path when that path is inside the root (`shared/.venv`, `dist/.venv`), shared identically by enumeration and mirroring: iteration 8's first-logical-path claiming let an alias win the claim while the real path was never created in the copy (dangling recreated symlink, venv mirrored nowhere, every gate attempt exit 127). Outside-root symlinked venvs keep their logical in-tree name.
  - Substitutions judge from the pre-segment environment snapshot: `$(…)` expands in the caller, before the segment's leading assignments and env overlay apply — judging them post-overlay missed the credential a caller-exported variable prints through `env K=hello echo $(printenv K)` and refused the empty expansion in `env K=$API_KEY echo $(printenv K)`. Payloads (child processes) keep the post-overlay state, as real shells behave. The exported `envLeakReason` walker follows the same split and now recurses payloads.
  - The `env` peel walks option clusters and attached values (`-iu`, `-uNAME`, `-v`, `-P`, attached `-Cdir`): iteration 8 added attached `-u` alone, so a cluster stopped the peel at the option string and hid sudo/push/derived-printenv behind it. `env -0 <cmd>` is judged as what it is — an invocation that errors before anything runs.

- Fresh-iteration P0/P1 pass, by family (iteration 8 — fresh-eyes audit of c341489):
  - `env`-wrapper ops are a segment-local overlay in source order: peel records assigns/unsets (including attached `-uNAME`) as one ordered op list, derived-checked against the pre-segment snapshot, visible to the segment and its substitutions, restored afterwards. Iteration 7 recorded them into persistent cross-segment state (all assigns before all unsets), so `env K=hello true` hid an exported credential from a later `printenv K`, `-u`+assign order flipped the verdict, and caller-expansion semantics (`env A=$API_KEY B=$A …`) inverted both ways — all verified against real bash.
  - The Japanese VSTest verb is 失敗 (U+5931 U+6557), distinct from simplified 失败 — iteration 7's alternation duplicated the simplified token and dropped the Japanese one, leaving ja-locale row-growth proofs unattributed. Written as escapes so the two tokens cannot be confused again.
  - The coverage floor reads the same execution facts as its sibling: when counting never happened (aborted gate, refused copy, multi-repo partial where a refused sibling was never counted), no "only N test case(s)" verdict is emitted against a partial count.
  - Bounded walks claim directories by real path inside the root: symlink loops mint no phantom venvs and ancestor links (`up -> ..`) cannot re-enter the tree or name/mirror interpreters outside it, while symlinked venvs and in-tree symlinked intermediates still resolve (one guard shared by enumeration and mirroring).

- Fresh-iteration P0/P1 pass, by family (iteration 7 — fresh-eyes audit of 18031fa):
  - Walks stat-follow directory entries: a symlinked `.venv` (shared/worktree layouts) is enumerated, detected, and mirrored per-entry like a real one at root and nested — iteration 6's Dirent-based walk silently dropped it (detection named an interpreter no copy carried, exit 127 every attempt; a regression of the root loop it replaced, which followed links). One Dirent-blindness, three walks (enumeration, mirroring, detection) now agree.
  - VSTest verbs are the runner's real per-test words per locale (Fehler, Con error, Non superato, Com falha — captured from dotnet test, replacing the summary words guessed in iteration 6), and arguments anchor to the trailing duration bracket: string args containing `)` and MSTest's space-before-args both parse.
  - Swift declaration scanning is balanced-paren throughout: tuple-typed, closure-typed, and default-call parameters declare their tests (the `[^)]*` spans stopped at the first inner paren), and `@Test(.tags(...), arguments: [...])` rows count — trait-before-arguments rows were invisible to counting and weakening.
  - `env`-wrapper assignments are tracked like leading ones: `env K=$API_KEY printenv K` (and echo / `bash -c` forms) judge as the credential dump they are, instead of laundering the derived value through the peel. A pre-aborted gate also no longer emits "no test command executed" beside "gate aborted".

- Fresh-iteration P0/P1 pass, by family (iteration 6 — fresh-eyes audit of f3ef319):
  - Aggregation never re-flattens: `judgeList` flattens nested verdicts' `reasons[]` when combining, so a `bash -c` payload's hard tail (`sudo`, a push) survives into the dialog conjunction and ct_try's all-swift pass — nesting a command in `bash -c` no longer hides its segments behind the first segment's headline (iteration 5's conjunction was defeated exactly there).
  - Detection and copying share one venv enumeration (`venvRootRels` in git.ts, `pyvenv.cfg`-marked, any depth): nested venvs mirror per-entry into gate/ct_try copies like root ones, and interpreter selection requires the same marker — a detected interpreter always exists in the copy (iteration 5 named `backend/.venv/bin/python` that no copy carried, failing every gate attempt on that layout with exit 127).
  - Swift Testing's declaration grammar is one shape for counting and declared names: `async` forms declare, `.disabled` traits don't count, `@Test(arguments: [...])` rows count, and parameterized failure identities (`paramAdds(a:b:c:)`, captured from real `swift test` output) parse with their arguments so row growth proves.
  - VSTest identities are duration- and locale-insensitive: any bracket content (`[< 1 ms]` fast rows no longer parse-or-not by timing) and the runner's localized failure verbs (Échoué and peers, verified against real dotnet output on a French locale); xUnit's `Assert.…() Failure:` joins the assertion signature.
  - Blocked execution is its own fact: a build failure (or refused copy) narrates as itself instead of also claiming "no test command executed — fix stack detection" (iteration 4 fixed the ran-and-failed sibling; this is the skipped-for-cause sibling).
  - `printenv`'s named-variable exemption honours assignment-derived credentials (`K=$API_KEY; printenv K` dumps the credential under an ordinary name — same tracked state the echo path consults).

- Fresh-iteration P0/P1 pass, by family (iteration 5 — fresh-eyes audit of iteration 4):
  - Compound softness is a conjunction: the shell dialog receives every judged segment's reason and offers "Always this kind" only when *all* are soft — a hard tail (`sudo`, a push) behind a soft head (`git add`) is a hard command again, never kind-approvable. (Iteration 4 aggregated the risks but left the dialog deciding softness by the first segment's headline.)
  - Missing-surface spellings cover the canonical new-API forms: Go package-qualified `undefined: calc.Mul` (candidates normalize across `.` as well as `::`), TS2305 `has no exported member`, C# CS0117/CS1061 `does not contain a definition for`, and Go's `no required module provides package …` crediting the added file in that package directory.
  - Runner samples are real conventions, not invented shapes: Swift Testing parses its actual output (`✘ Test adds() recorded an issue`, unquoted with `()` — captured from `swift test`); xUnit declared names come from bracket attributes (`[Fact]`/`[Theory]`), so attribution no longer falls back to filename stems; Swift counting requires the zero-argument XCTest signature (helpers are not cases) and scopes `XCTSkip` to its own function body.
  - The nested-venv fallback can reach `.venv`: the interpreter walk descends into venv-named directories despite their leading dot (iteration 4's walk skipped dot-dirs before recursing into the very dirs it searched).
  - macOS `ps auxe` is judged an environment dump: BSD bare clusters keep the lowercase `e` spelling (dashed `-ef` stays exempt as "all processes", dashed `-E` stays flagged).

- Fresh-iteration P0/P1 pass, by family (iteration 4 — derivation seams, not variants):
  - Compound commands judge every segment: `judgeList` collects all risks and aggregates them (joined reason, `reasons[]`, sandbox-incompatible when any segment is), so `git add . && git push` names both, kind-memory keys on the whole combination, and ct_try unwraps only when *every* risk is the self-sandboxing toolchain (`swift build; sudo true` stays refused). Exact-command dialog decisions outrank kind approvals — a refused command can no longer be resurrected by a later "Always this kind".
  - An approved install can complete on macOS: pnpm's native store (`~/Library/pnpm/store`) joins the sandbox cache grants (verified against `pnpm store path`; ct_try redirects the store via `XDG_DATA_HOME`, plus Yarn/Bun cache envs), and payload installs (`cargo install`, `go install`, `-g`) are sandbox-incompatible like system installers instead of approved into an EPERM.
  - Runner grammars cover every detected stack, row-granular: Swift counts XCTest (`func test…`, `XCTAssert*`) and parses XCTest/Swift Testing failures (the stack was detected but could never pass); Go subcase, Maven parameterized-row and xUnit theory growth prove by row identity (attribution by declared parent, freshness by full identity). A profile-completeness test pins one counting+parsing sample per runner detection can select.
  - One traveling/provided derivation: test-support shapes (`test-helpers`, `testsupport`, `testing-library`, `global-setup`, root `helpers.*`) travel to the base as harness and earn no missing-surface credit; `requirements*.txt`/`Pipfile` join the proof key as dependency manifests; the base overlay copies bytes (binary fixtures no longer corrupt into false proofs); provided surface includes a proved file's non-test regions (colocated Rust tests credit the function beside them).
  - Gate facts derive once: a suite that ran and failed is no longer also reported as never executed, timeouts are named as timeouts with the `gateTimeoutSec` knob, a non-building frozen base names the human recovery (abandon, land the fix, re-freeze), and ephemeral checks reuse on-disk fail-before proofs instead of re-paying them.
  - Stack detection and execution share one inventory for Python: the interpreter comes from the evidenced tree (nearest venv at/above the pytest evidence, else the shallowest nested venv), not root-only against tree-wide evidence.
  - Intent derives at read time: a planning session over a frozen spec that is paused/building/done is new-topic work even when the entry-moment flag was never set (lifecycle moved in another session) — `/c:build` closes first instead of silently resuming. The planner compaction watchdog clears on `onError` too (one failed compaction no longer disables it for the session), and a Contract-spawned fresh builder is no longer greeted with the stray-fork notice (session_start precedes the claim).
  - Builder confinement treats sibling checkouts under a temp workspace as repositories, not scratch: one derivation (`siblingCheckoutRoots`) behind the file-tool guard, the shell judge, and sandbox deny roots.

- Fresh-iteration P0/P1 pass, by family:
  - Fail-before deaths are attributed by *what* is missing: a load/compile
    death on surface this change provides (added file/export, or a symbol
    today's changed sources declare — `missingSurface`/`providedIdentifiers`,
    same rule on the rebuild-after-overlay path) proves, named
    "proved by missing surface"; surface the change never provides stays
    unproved, and a compile/load-dead baseline lends nothing. "Add X + test"
    contracts now pass the gate cleanly instead of pausing to commit-anyway.
  - Stack detection and execution share one inventory: `PYTHON_VENV_DIRS`
    (`.venv`/`venv`/`env`) drives both interpreter selection and per-entry
    copy mirroring; a Poetry-cache interpreter is evidence only, never a
    gate command. pytest evidence is the bounded tree walk (any
    `conftest.py`), Django gets `manage.py test`, `app/tests.py` is a test
    path, nested `go.mod` modules are discovered without `go.work`,
    `pnpm-workspace.yaml` globs declare workspaces, and the Yarn Berry
    dialect comes from the lockfile header. Fail-before ownership is by
    longest path prefix (`owningStackIndex`).
  - Runner grammars cover the runners detection selects: unittest
    `FAIL:`/`ERROR:` identities and parameterized Surefire rows parse;
    Python decorator spans are bracket-balanced (formatter-wrapped
    `parametrize` rows and wrapped skips count correctly).
  - One intent derivation (`sessionIntent` in plan.ts) feeds the
    `/c:build` router, footer/`/c:status`, and builder resume texts: a
    displaced new-topic planner is never urged to resume, a paused
    builder's tab is prescribed `/c:build --here`, red-after-PASS no longer
    says "call ct_done again", and `/c:check` re-proves identity after its
    confirmation dialog before gating.
  - `/c:commit` closes a contract only when the commit is complete: files
    removed in the editor stay tracked, and a rerun offers the remainder.
  - Sandbox-first shell policy, one rule: sandboxed exec-family fetches
    (`npx`, `pnpm exec`, `uvx`) are not installs to ask about (judged only
    unsandboxed); `bash -c` payloads recurse into the same judge (sudo,
    push, env printing inside a payload are judged); `ct_try` runs
    self-sandboxing toolchains (Swift) unwrapped in the scratch while all
    other risk classes stay refused. Plan/build shells get the same
    default bash timeout `ct_try` already had.
  - `ct_try` cache setup mkdirs only absolute path-valued dirs — the
    `MAVEN_OPTS=-D…` property string no longer plants a junk tree in the
    real project root. Hygiene's assignment-secret pattern no longer
    hard-fails dummy credentials in test files (format-shaped patterns
    still judge everywhere).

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
