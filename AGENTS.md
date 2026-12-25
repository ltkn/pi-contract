# pi-contract — project map

Contract is a Pi extension: plan in the current conversation, freeze a spec
(`contract.md`), build in a fresh session from the spec alone, and let a
programmatic gate decide "done" (`ct_done`).

- `extensions/contract/index.ts` — composition root: registers plan/build/try/
  commit/status and the footer status line. Its one refresh callback (footer
  + config notes) is passed to plan/build/commit and fired after every
  command phase write, since commands run at idle with no turn_end redraw.
  Its `session_start` also runs the one-shot age sweep of `.pi/contract/spill/`
  (`cleanupSpillFiles`, once per cwd per process).
  A `before_agent_start` handler syncs phase-scoped tool declarations
  (`toolscope.ts`) before every run — and only there, so restored pending
  tools survive the startup window — covering a restored plan and a builder
  claim landing in `withSession` alike.
- `toolscope.ts` — phase-scoped tool declarations: ct_spec is active only in
  a planning conversation, ct_done only in the active contract's builder
  session (`pi.setActiveTools` once per run, other active tools untouched);
  hidden tools answer a model's direct call through `directCallError` on
  the always-active ct_explore/ct_try with where-and-how guidance instead
  of `Tool ... not found`.
- `plan.ts` — planning mode (per-session toggle, one recorded owner session
  at a time: takeover asks, only the owner's `ct_spec` freezes): planner
  prompt section, write-block + asked, env-scrubbed shell (every dialog outcome
  remembered per session), changed-file naming over all measured roots by
  status + content fingerprint, taken before the dialog so approved
  commands are measured too, shared context watchdog (`compaction.ts`,
  threshold `compactAt` config, default 0.7),
  `ct_spec` freeze (refused
  over building/paused/done; refuses when the tree cannot be snapshotted;
  re-proves owner + active record after the snapshot loop; mints fresh
  build evidence and stamps `frozenBy`; clears the old verdict),
  `/c:build` dispatch (fresh session via `ctx.newSession`, or
  `--here` in-session; builder claim is compare-and-swap, a frozen spec
  builds from any session — owner-aware routing, so a displaced planner
  builds directly; after `ctx.newSession()` the captured ctx/pi are stale,
  so all post-replacement work runs inside `withSession`'s next ctx and
  pre-replacement data (session key, cwd) is captured first;
  pending dispatches arm only their own session's freeze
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
  paused; reported tests normalized/deduped and merged with the ones
  already recorded for the freeze generation — the listed set only grows,
  so an obligation cannot be dropped by omission, and vanished paths are
  named; assumptions merged the same way; builder compaction on Contract's
  own summary instructions (`compaction.ts`, `BUILDER_SUMMARY_INSTRUCTIONS`)
  keeps the contract and proof state, and every builder `session_compact`
  re-anchors the exact contract text as a hidden custom message
  (`contractAnchor`, `CONTRACT_ANCHOR_TYPE`) so it survives compaction as an
  invariant rather than a summary's best effort; after a compaction that
  interrupted an active build (Contract's watchdog compaction or Pi's own
  threshold pass — never Pi's in-flight overflow retry, a human's manual
  `/compact`, a paused build or waiting human input), the same handler queues
  one hidden continuation prompt (`continuationPrompt`, bounded by
  `continuation.ts`: at most three continuations since the last human user
  message, counted from the session log); a resumed/started builder session
  whose last turn was interrupted gets one bounded continuation the same way
  (`session_start` reason `startup`/`resume`, deferred out of the event so Pi
  finishes binding before the run starts); `tool_result` tracks exact
  repeated tool calls (tool + canonical arguments, result ignored) in a
  per-session chain and sends a hidden steering reminder (`REPEAT_REMINDER_TYPE`)
  at 3, 5 and 8 consecutive repeats, with `ct_done` transparent to the chain,
  nested calls ignored, and a fresh chain after a human user message; a
  different tool call resets the chain (`recovery.ts`);
  an aborted gate records nothing; PASS/pause ping via `notify.ts`; file
  guard also refuses installed-dependency trees (`node_modules`/.venv/site-packages) the gate clones
  into its copies rather than judging in place), `/c:check`
  (asks before gating another session's build; verdict moves the phase
  both ways — paused↔done, and building→done only from the owning session —
  only for the exact record snapshot, narrating its effect (recorded /
  advisory-ephemeral / moved-during-gate) from one derivation).
- `adapter.ts` — the explicit project adapter: `contract.adapter.json` at a
  repository root declares stacks (`kind`, `label`, `commands`, optional
  `tests` globs, optional `report` `{format, path}`), `harness` globs and
  `instruments` globs. When present, stack detection, harness overlay,
  instrument pinning and fail-before use exactly these declarations (no
  name heuristics); malformed adapters fail by name. The adapter file is
  itself an instrument (editing it fails the gate until approved), and
  shell trust requires the adapter to match a committed revision
  byte-for-byte: the contract base for the builder, the contract base when
  one exists and HEAD otherwise for the planner (planning writes no files,
  so the adapter on disk is the human's committed one). Auto-detection
  remains only as the legacy starter path when no adapter file exists.
- `report.ts` — structured test reports (JUnit XML, generic Contract JSON
  `{tests:[{file,name,status}]}`, Vitest/Jest JSON): test identities come
  from reports written at `$CONTRACT_REPORT`, never from stdout grammar.
  Absolute paths compare canonical roots (macOS `/var` vs `/private/var`);
  JUnit classnames attribute by path for Vitest, package suffix for Java and
  class suffix for Python; XML text containers (CDATA, comments, PIs,
  system-out/err) are stripped before tag scanning; suite-load rows
  (`Test suite failed to run`, path-shaped names) are not executed test
  identities (`isSuiteLoadIdentity`); a failed test carries the first line
  of its runner message (`ReportTest.message`, JUnit `<failure message>`,
  Jest/Vitest `failureMessages`), bounded, for the gate's failure summary.
  Truncated, unclosed or count-mismatched
  JUnit reports and malformed Vitest/Jest JSON fail closed (no smaller suite
  is read from them). Fail-before is one rule in gate.ts (`failBeforeVerdict`)
  over stdout identities or report identities alike: compile/load deaths
  prove only weak missing-surface when the change provides the missing
  file/export/symbol; a new failing test on base proves strong; a
  pre-existing file with no test-count growth and no new failure is weak
  preservation; a new file passing on base is unproved. A runner without a
  report (legacy path) keeps its stdout proof; an adapter stack declaring
  no report proves nothing.
- `gate.ts` — per contract repository (adapter repos use their declared
  stacks/harness/instruments and structured reports; legacy repos keep the
  starter heuristics): format check in a throwaway copy
  (scrubbed env, private caches; check-only — the gate never writes the
  real tree; would-change files fail by name; skipped on ephemeral
  checks and refused copies; a repo whose format check is red skips
  build/tests/lint/proofs, which are named skipped),
  then build/test/lint in a private copy with cloned installs (every judged
  command runs env-scrubbed with per-run private tool caches redirected by
  env under the run's temp root, Cargo targets likewise — judged code that
  ignores the redirects can still write real caches: there is no OS
  sandbox by design, and before/after tripwires hash each repo's git
  config/hooks, failing the gate if judged code wrote them; Contract's
  state is not tripwired because other Contract commands write it
  concurrently); frozen instruments
  (`isInstrument`: manifests, tool-prefixed runner/build config names
  (`jest.config.*`, `runner-config.json`, `tooling.config.*`, `tsconfig*`),
  lockfiles, runner rc files — never ordinary source such as
  `src/config.ts` or `src/app.config.ts`; changed-vs-base instruments fail the gate unless pinned
  by hash via `/c:approve-instruments`, approvals in `instruments.json`
  reset at freeze; ephemeral checks only name them); hygiene
  (oversize harness files are named failures; a reported test using
  `.only`/skip-focus fails by name), format would-change files named (`formatChanged`), and
  per-file fail-before proof (every reported test file is resolved to a
  declared repo and must exist in the copy (a base file deleted by a
  rename/removal is tolerated; a path never at the base or an undeclared
  one fails by name); every reported test file owes proof —
  byte-identical moves excepted; present-at-base files with no growth in
  declared test names (renames and consolidations stay weak) that pass or
  fail only with baseline failures are weak preservation proofs, so
  refactors pass on the existing suite without pretending new
  behaviour; a file declaring more tests than its base must fail the new
  ones on the base, never convert to preservation; each obligated test
  file overlaid alone on the base tree extracted from that repo's frozen
  base — submodules materialised at their recorded commits — built first
  and rebuilt after overlay, today's harness (runner config, test files,
  and support files under test roots / test-only name patterns — one
  `isHarnessLike` predicate, proved files excluded; ordinary
  `src/support`, `src/helpers`, `src/testing` are source, `setup.*`
  stays the test bootstrap shape) overlaid, each
  file alone over that, and a genuine
  no-overlay baseline whose failing identities subtract by file+leaf
  (`failBeforeVerdict`, one rule for stdout identities and report
  identities alike: an attributable failing identity whose name the file
  did not declare at base — deletion-only consolidation excepted — with
  output file attribution vetoing name-matching; compile/load deaths
  unproved in every detected runner's spelling unless the death is
  missing surface this change provides (`missingSurface` + today's
  `providedIdentifiers` — then it proves weak, named as such, in the verdict
  and in the rebuild-after-overlay path alike; a baseline itself
  compile/load-dead lends nothing), and bare `error:` never a
  death signal: cargo's failure trailer is one; suite-load report rows
  are never executed identities);
  a red build check or a red tests check skips fail-before for that repo
  (no base extract or per-file runs until build and tests are green —
  proofs run on the next green gate); a failed tests check names the failing identities and their
  runner messages from the structured report (`ReportTest.message`) beside
  the stdout tail; a base build that dies on surface this change provides
  proves weak missing-surface, not a broken base;
  proofs cached per file
  by hash of base + adapter + build/test commands + test and harness contents in
  `gate.json`; an unchanged input fingerprint (`inputKey`: tree hash,
  contract text, freeze generation/bases, reported tests, gate config,
  adapters, resolved roots, workspace-sibling contents, approved
  instruments) reuses the last verdict without
  re-copying or rebuilding, so a no-op ct_done or /c:check answers
  instantly; `gateSummary` narrates truncated failure lists
  (`showing X of Y`) and char cuts, and with `fullPath` points a truncated
  model-facing summary at the full report (`gate.txt` written beside
  `gate.json` with every failure, changed file and proof; `gate.json` is
  the fallback path; re-freeze `removeGate` clears both); judged-bytes hashes are taken immediately before each repo's
  copy; the verdict write re-proves under the state lock that the active
  contract name and freeze generation are still the ones the gate judged,
  so a contract committed, abandoned or re-frozen mid-gate never inherits
  the verdict or its proofs). Main-gate tool caches are reusable under `os.tmpdir()/contract-gate-cache`,
  keyed by repository + adapter + lockfile bytes + gateEnv/config commands
  (base proofs keep per-run caches). One aggregate gate deadline (`gateDeadlineSec`) bounds the whole
  run across per-command timeouts. One gate at a
  time (`gate.lock` claim). Every verdict carries `treeHash`, the hash of
  the changed files it judged — mode and link target included, derived
  from the judged-bytes snapshot and re-proved two-way at the end
  (`computeTreeHash` re-derives it; commit compares).
- `try.ts` + `research.ts` — `ct_try`: a fresh in-process SDK session in a
  scratch copy mirroring the real layout (project and siblings keep their
  basenames under one parent, so `../<sibling>` references resolve; absolute
  install links/.pth files remapped to the mirrors); an inline guard
  extension refuses `commandRisk` hits and prepends the env scrub +
  private-cache exports to bash (no OS sandbox by design; scratch `.git`
  usable since the copy is disposable, so git works in scratch). Refuses by name up front when a
  root `repoProblem` (missing / not a git work tree) would copy empty.
  Fresh sessions go through one helper (`createFreshSession`): Pi
  does not reload a caller-supplied loader, so it reloads and proves the
  guard and prompt landed, and passes `projectTrusted: false` settings to
  loader and session alike so a scratch copy's `.pi/settings.json` cannot
  configure shells or installs. Each fresh session's own `ModelRuntime` is
  retired with `dispose()` when the run ends (or when creation fails):
  catalog refreshes and auth resolution stop, and in-flight credential
  writes finish before the tool returns. Subagents run with config
  `subagentThinking` (default off) and optionally `subagentModel`
  (`provider/model`), so bounded searches and probes do not spend the
  planner's reasoning budget. Runs are step-budgeted, not time-capped
  (Esc still stops them, races the prompt, and salvages partial answers);
  at most two scratch copies run at once; the guard defaults every bash
  call's timeout (600s) so one hung step cannot hold the asking turn. The
  shared `runFreshSession` runner recovers bounded failures (`recovery.ts`):
  a completion cut at the output token limit with no tool call is discarded
  and retried with feedback aimed at where it stopped (answer or reasoning,
  at most `MAX_OUTPUT_LIMIT_RETRIES`), and a final reply containing a tool
  call written as text is discarded and retried with a schema reminder (at
  most `MAX_TEXT_TOOL_CALL_RETRIES`); the last discarded text stays as the
  answer of last resort. Answers over the cap keep head and tail with a
  marker and spill the full text to `.pi/contract/spill/`, naming its path
  in the marker. Known
  gap: no OS sandbox (shared process) — script-file writes outside the
  copy are not kernel-contained.
- `explore.ts` — `ct_explore`: read-only SDK session in the real project
  (tools `read/grep/find/ls` only, reads guarded to the contract's repos —
  shared temp excluded). Both fresh tools run through the one
  `runFreshSession` runner in `try.ts` (deadline, step budget, salvage, usage
  recorded with `pi.appendUsage` for both). Answers over the cap keep head
  and tail with a truncation marker and their saved path; the
  stopped/changed suffix is appended after truncation.
- `recovery.ts` — pure agent-loop recovery helpers: text-form tool-call
  detection (ignores reasoning and code fences/inline code), output-limit
  cut feedback by where the reply stopped, canonical tool-call identity
  (object key order ignored) and the 3/5/8-repeat advisory reminders.
- `continuation.ts` — pure builder-continuation decisions: session branch
  entries (branch preferred, entries fallback), continuation count since the
  last human user message (`CONTRACT_CONTINUATION_TYPE` custom messages),
  the cap (`MAX_BUILDER_CONTINUATIONS = 3`), and interruption detection for
  a resume (pending user/tool result, custom message or compaction boundary,
  or assistant with unfinished tool calls; completed/aborted/error turns are
  left to the human).
- Multi-repo: `ct_spec`'s `repos` declares siblings; state keeps `baseShas`
  per repo; the builder may edit exactly the contract's repos.
- `risk.ts` — the one command-risk rule, a short hard-class table over a
  simple shell lexer (quote removal/concatenation, `${IFS}`, basic wrapper
  peeling with elevation recorded, shell-keyword prefixes, fd redirects,
  heredoc-to-executor, substitutions judged recursively, literal write
  destinations landed via symlink resolution, `mv` sources judged as write
  targets, credential paths judged at the landing path like the read tools
  and only on path-role operands (redirects, write destinations, file
  operands — free text such as commit messages, grep patterns and echo
  arguments never ask), one option/operand split (`--opt=value`,
  `--opt value`, `-Xvalue`, short clusters, `--`) feeding the remote,
  install, git and write checks, pipes from a fetch into an
  executor, inline-code payloads, mutating-git verbs askable everywhere —
  exempt only in a disposable temp copy, keyed on the *effective* repo dir
  so `-C`/`--git-dir` redirections out of scratch are judged); deliberately
  NOT a shell-safety proof: script files and unlisted shapes run unasked
  on the trusted dev machine (the previous full-parity judge was deleted —
  adjacent ordinary spellings bypassed every sub-mechanism while selling
  reassurance; see CHANGELOG). `dialog.ts` — the one shell-dialog policy shared by plan/build
  (hard classes remembered per exact command, mutating git per kind
  when the human picks "Always this kind this session" — installs are
  never kind-eligible, their package identity is the risk; kind grants apply
  to single simple commands only (`Risk.simple`), compounds always decide
  exactly and are never kind-approved as a compound; every
  decision is appended to `.pi/contract/audit.jsonl`; model bash timeouts
  clamp to 600s); `execenv.ts` —
  execution hygiene, deliberately no sandbox: the one exact-name env
  allowlist (`envNameAllowed` — secret-shaped names always stripped,
  attended extras `ATTENDED_ENV_EXTRA`, the credential-name denylist
  gone), `cacheEnvFor`/`cacheRedirectPrefix` private-cache redirection
  shared by gate/ct_try/attended shells (one cache-name table feeds both
  the redirect and the allowlist), one `hygienePrefix` (scrub first, then
  cache exports) for attended shells, private temp/cache roots, and
  the temp-sibling-checkout derivation (`inSiblingCheckout`);
  `git.ts` — git listing/copying (`repoProblem` names missing/non-git roots
  for every entry point; submodule and
  symlinked-dir aware, links recreated, every entry containment-checked;
  change detection mode/type-aware so chmod and file↔link swaps stay
  changes, `--no-renames` so moves surface as delete+add; base blob/path
  lookups are path-scoped to the changed/reported paths (batched `ls-tree
  -- <paths>`; `pathsAt`), never a whole-tree listing; base submodules
  materialised at their recorded commits at any depth; `freezeBase` throws
  rather than falling back to HEAD, anchors snapshots under
  `refs/contract/base-<sha>` (deleted when the contract replaces/closes it, never by namespace sweep) and snapshots
  zero-commit repos; `landingPath` mirrors Pi's path semantics and walks
  symlink-first-then-`..`; `initSnapshotRepo` gives copies a git identity)
  and bounded shell (output capped during the run, whole process group
  killed and awaited on timeout/abort, `NODE_TEST_CONTEXT` scrubbed so
  nested `node --test` runs actually run); `notify.ts` — desktop ping when
  a build passes or pauses. `stack.ts` detects stacks per toolchain (never
  precedence-merged): Node scripts/subpackages (scaffold placeholders
  skipped; declared workspace patterns cover exactly the subpackages they
  match, and unmatched packages keep their own per-package stacks,
  selected by changed paths), Cargo, Maven/Gradle wrapper-aware, evidence-based Python
  (pytest only when evidenced anywhere in the bounded tree walk, else
  unittest — or `manage.py test` for Django; venv interpreters from the
  one `PYTHON_VENV_DIRS` inventory copy-mirroring also uses, venv-named
  directories skipped only when `pyvenv.cfg` marks them so a package
  named `env` is discovered, Poetry cache
  as evidence only, never a gate command), Go modules via `go.mod`
  (nested discovery when no `go.work`), pnpm workspaces from
  `pnpm-workspace.yaml`, Yarn Berry dialect from the lockfile header,
  .NET, Swift,
  and Makefile fillers. Repository roots are proven by one predicate
  (`repoRootProblem`: toplevel == root) at every entry point; gate/fail-before copies mirror venvs per entry (bin + real `pyvenv.cfg`) so
  prefix resolution stays in the copy.
- `state.ts` — `.pi/contract/` state (incl. the planning owner); change
  names validated before paths; every path component under
  `.pi/contract` is resolved and containment-checked (a symlink at
  `changes`, `changes/<name>` or a state file cannot escape); large derived
  outputs spill to `.pi/contract/spill/` (`writeSpillFile`: owner-only 0700
  directory, exclusive `wx` create with 0600 mode and a random suffix so a
  planted symlink cannot redirect it, project-relative path returned, failure
  returns undefined; `cleanupSpillFiles` one-shot age sweep reclaims regular
  `.txt` files older than 30 days without following symlinks, skipping
  dirs/unsafe owners); Done-when caps are refused at freeze
  (`doneWhenOverflow`), never silently truncated. Persisted JSON is
  schema-validated on read (unknown phase/malformed verdict reads as
  absent), and every write plus the CAS sections (builder claim,
  conditional close, freeze block) runs under one cross-process
  O_EXCL state lock (`withStateLockSync`). Gate environments are
  scrubbed/allow-listed at spawn (`gateCommandEnv`); there is no sandbox
  probe — execution is unsandboxed by design (see execenv.ts).
  Projects with `contract.adapter.json` are explicit trusted projects: plan
  and builder shells skip the shell-risk table, dialog and env scrub and
  only redirect private caches (Pi's own shell/tool permissions are the
  boundary) — only while the adapter matches a committed revision
  byte-for-byte: the contract base for the builder, and for the planner
  the contract base when one exists, else HEAD (planning writes no files),
  so a builder-written adapter cannot mint that trust.
- `prompts.ts` — every prompt Contract sends.

Tests: `npm run check` (strict typecheck + `node --test`). `test/fake-sdk.mjs`
stands in for Pi's SDK, injected via the `sdk` option. No CI is configured;
run the check locally.
