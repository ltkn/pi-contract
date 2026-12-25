# pi-contract

**Plan it. Contract it. Build it fresh. Prove it at the gate.**
A spec-first workflow extension for the [Pi coding agent](https://pi.dev).

## Why

A plain "implement this" prompt mixes planning, coding and debugging in one
ever-growing context, and the agent grades its own work. Contract keeps the
parts that actually buy quality and drops the ceremony:

1. **Plan in the conversation you're already in.** `/c:plan` switches
   this session into planning mode: the planner's role (push back with
   evidence, recommend the cleanest design, keep a living ledger) joins every
   turn, file writes are refused, and experiments go to `ct_try` — a scratch
   copy where code can run without touching the project. Nothing is built yet,
   so a better idea costs least now. One session owns planning at a time —
   a second session takes over only when you say so, and only the owner can
   freeze.
2. **Freeze the spec.** When you're happy you type `/c:build` — only
   that ends planning. The planner records the contract (`contract.md`):
   Goal, Decisions, Out of scope, a **Done when** checklist (one observable
   line per behaviour, abuse cases included), Pointers, Facts.
3. **Build fresh.** The build starts in a new session whose whole context is
   the contract plus the files it names — no planning chatter, no dead ends.
   The builder writes a test per behaviour as it goes.
4. **The gate decides "done", not the builder.** `ct_done` runs the gate:
   format (check-only — the gate never writes the real tree; run the
   formatter in the builder session and re-gate), then build, the suite,
   lint, hygiene (secrets, conflict markers) and the **fail-before proof**
   in a private copy with per-run private tool caches redirected by env
   (there is no OS sandbox — see Known gaps). A red format check stops
   before build/tests, fail-before proofs run only once build and tests
   are green, and a call with nothing changed since the last verdict reuses
   it instantly. Measurement files the
   build changed vs the contract base (scripts, runner config, lockfiles)
   fail the gate until you approve their exact bytes with
   `/c:approve-instruments` — a PASS is never earned under rewritten
   instruments. Each reported
   test file must belong to the contract's repositories, exist and be in the
   gate copy (a missing or undeclared path fails by name); it is overlaid
   alone on a built copy of the code as it was before
   the change and must fail there on its own account (a baseline run without
   it proves the failure is this test's, by identity — a baseline already red
   lends nothing), then pass on the build. (A test that cannot even load or
   compile on the old code proves by *missing surface* when what it lacks is
   a file, export or symbol this change itself provides — the only proof a
   genuinely new entry point can offer there — and proves nothing when the
   missing surface is not part of the change.) A reported file that already
   existed at the base, declares no more test names than its base, and passes there is
   *preservation* proof — recorded weak and named at commit, so a refactor
   reports its existing suite and passes on it staying green without
   pretending it proved new behaviour. A new test added to an existing file
   must still fail on the base; one that passes there is unproved, not
   preservation.
   (The gate does not count cases per behaviour — one reported file
   proving strongly is the floor; mapping behaviours to files is the
   builder prompt's job and visible at the freeze dialog.)
   Failures come back to the builder in its
   session; a build that stops getting less red pauses for you. The full
   gate report is kept beside the verdict (`gate.txt`): a truncated summary
   names that path, and an over-cap `ct_explore`/`ct_try` answer is saved
   under `.pi/contract/spill/` (owner-only files, swept after 30 days) with
   its path in the excerpt. A builder compaction re-anchors the exact
   contract text; an active build continues automatically after compaction
   or an interrupted resume, bounded to three continuations since the last
   human message; repeated identical tool calls get a hidden reminder at 3,
   5 and 8 calls.
5. **Commit when ready.** `/c:commit` commits exactly the contract's
   files, after you confirm.

One approval per change (ending planning), one gate that is a program, and no
reviewer rounds by default. Large or risky work is where the remaining
ceremony belongs; this flow is deliberately the light one.

## Install

```bash
pi install git:github.com/ltkn/pi-contract            # once published
pi install /path/to/pi-contract                       # a local checkout, loaded in place
```

Add `.pi/` to your `.gitignore`; Contract keeps its state in `.pi/contract/`.

## Commands

| Command | What it does |
|---|---|
| `/c:plan [what]` | planning mode in this conversation (file edits refused, shell changes named); `/c:plan off` leaves it |
| `/c:build [--here] [direction]` | freeze the contract and build it in a fresh session (`--here`: this session); on a paused build, one more pass with your direction |
| `/c:check` | run the gate now on the active change (a pass marks it done) |
| `/c:approve-instruments` | approve the measurement files changed vs the contract base (test/build scripts, runner config, lockfiles) by exact bytes — the gate refuses to PASS under unapproved instruments |
| `/c:commit` | commit the contract's files: full list in an editor (remove lines to leave files out), last gate verdict shown and bound to the tree it judged |
| `/c:abandon` | stop tracking the active contract; its files stay as they are |
| `/c:status` | where the active contract stands |

Tools: **`ct_explore`** — answer a broad question about the code from a fresh
read-only context and get back only the conclusion, so the asking session
stays lean. **`ct_try`** — settle a question by running code in a scratch copy
and get back only the answer; its shell refuses remote writes, installs,
sudo, credential files and writes outside the copy (its file tools, reads
included, stay inside the copy too). Its shell is risk-judged with no
dialog (refusals instead), env-scrubbed and cache-redirected; there is
deliberately no OS sandbox (see Known gaps).

## Configuration

`.pi/contract/config.json` (unknown keys are named, not ignored):

| Key | Default | Meaning |
|---|---|---|
| `workspace` | `[]` | sibling repositories (`"../platform-core"`) `ct_try` copies and planning measures even before a contract names them |
| `commands` | auto-detected | per-key `format`/`build`/`test`/`lint` command, or `null` to disable (project repository only; siblings auto-detect) |
| `maxAttempts` | 3 | red gates that don't improve the gate score before the build pauses (the first red gate sets the baseline and spends no stall) |
| `trySteps` | 25 | tool-call budget for one `ct_try` run |
| `exploreSteps` | 20 | tool-call budget for one `ct_explore` run |
| `gateTimeoutSec` | 1800 | per-command gate timeout (0 = none) |
| `gateDeadlineSec` | 3600 | aggregate wall-clock budget for one whole gate run (0 = none); per-command timeouts apply within it |
| `subagentTimeoutSec` | 600 | wall-clock budget for one `ct_try`/`ct_explore` run (0 = none, step budget only) |
| `compactAt` | 0.7 | compact a long Contract session at this share of its context window (0.1–0.95) |
| `subagentModel` | asking session's model | `provider/model` for `ct_try`/`ct_explore` (e.g. a faster/cheaper model for exploration) |
| `subagentThinking` | `off` | thinking level for `ct_try`/`ct_explore`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max` |
| `gateEnv` | [] | extra environment variable names passed to gate commands beyond the toolchain allowlist (e.g. a test `DATABASE_URL`) |
| `extra.plan` / `extra.build` | — | your own instructions appended to those roles (capped at 4000 characters each) |

**Project adapter (`contract.adapter.json`, recommended):** commit one file
at the repository root to replace auto-detection and name heuristics:

```json
{
  "stacks": [
    {
      "kind": "node",
      "label": "web",
      "commands": {
        "build": "npm run build",
        "test": "npm test -- --reporter=junit --outputFile=$CONTRACT_REPORT"
      },
      "tests": ["test/**/*.test.*"],
      "report": { "format": "junit", "path": ".contract/report.xml" }
    }
  ],
  "harness": ["test/**", "**/*.config.*"],
  "instruments": ["package.json", "package-lock.json", "**/*.config.*"]
}
```

`report.format` is `junit`, `json` (`{tests:[{file,name,status}]}`),
`vitest-json` or `jest-json`; the test command writes the report to
`$CONTRACT_REPORT` (the gate also sets `CONTRACT_REPORT_FORMAT` and
`CONTRACT_REPORT_PATH`). Fail-before takes failed test identities from those
reports only — no stdout identity parsing and no source-text test names; a
runner without a report keeps the legacy stdout proof for its identities, and
the one proof rule (`failBeforeVerdict`) applies compile/load deaths and
missing-surface attribution from the command output in both shapes (a
suite-load row such as "Test suite failed to run" is not an executed test
identity). A stack without a report in an adapter project cannot prove
fail-before. Adapter projects also skip the
shell-risk dialog/env scrub in plan and builder shells — but only while the
adapter matches a committed revision byte-for-byte (the contract base for a
build; the contract base, or HEAD while no contract is active, for
planning), and the adapter file itself is an instrument, so editing it needs
`/c:approve-instruments`.
Without an adapter the legacy starter detection and stdout-proof fallback remain.

**Config trust:** execution/security keys (`gateEnv`, `commands`, `extra`, `workspace`) — and the effort knobs that bound the judge or subagents (`gateTimeoutSec`, `gateDeadlineSec`, `subagentTimeoutSec`, `compactAt`, `subagentModel`, `subagentThinking`, step budgets, `maxAttempts`) — are honored from `~/.pi/contract/config.json` (user-level, layered underneath) or from an *untracked* local `.pi/contract/config.json` — the normal gitignored file. In a repo-delivered config (tracked, or under a gitlink/symlink ancestor such as a `.pi` submodule — provenance is judged on the resolved path, fail-closed on any git error) those keys are refused by name: a repo cannot disarm its own judge, grant itself secrets, inject prompt text, or disable its own timeouts. Untrack the file (`git rm --cached .pi/contract/config.json`) or move the keys to the user-level config. **Keep `.pi/` in `.gitignore`** — Contract state is machine-local (session ids, verdicts); the git objects the gate relies on (base snapshots) live in `.git/`, unaffected by gitignore.

Detection reads the project's own manifests, per stack — a hybrid repo
(Node + Python, Go + Node) gates every stack it declares and proves each
test file under its owning stack: `package.json` scripts (scaffold
placeholders skipped; a monorepo runs the touched subpackages' suites, or
workspace-wide when the root declares workspaces), `Cargo.toml`, `pom.xml`
and Gradle (wrapper-aware: `./mvnw`, `./gradlew`), Python (pytest only
when evidenced by config, dependency or venv, else `unittest discover`;
the project's venv interpreter — `.venv`, `venv`, `env`, Poetry's cache),
`go.mod`/`go.work` (one stack per module), `*.csproj`, `Package.swift`,
and `Makefile` targets for keys nothing else provides. Contract must be
launched at a repository root (a subdirectory launch is refused by name).
Contract never installs a tool.

## Multi-repository changes

When a change spans repositories — an endpoint in `../platform-core`, the UI
in this project — the planner names the siblings in `ct_spec` (`repos`).
Freeze records a base revision per repository; the builder may edit exactly
those repositories; the gate copies and checks each one (its own format,
build, tests, lint, fail-before proof); `ct_try` copies them into its
scratch; `/c:commit` commits each repo after one confirmation. An
undeclared repository stays locked to the builder and unmeasured — declare it
in the plan, or predeclare it in `workspace` config for `ct_try`/planning.

## v0 known gaps (deliberate)

- **No OS sandbox, by design.** Gate scripts, `ct_try` and the attended
  shells run **as your user** — in disposable copies, with an exact-name
  environment allowlist (secret-shaped names always stripped; `gateEnv`
  passes named exceptions for the gate), per-run private build-tool
  caches redirected by env, and kind approvals only ever for single
  simple commands (compounds always decide exactly, whole line shown).
  The gate additionally tripwires the real tree: it hashes each repo's
  git config/hooks before any judged script runs and fails by name if
  judged code changed them (Contract's own state is written by other
  Contract commands while a gate runs, so it is not tripwired). What this does **not**
  give you: judged code that ignores the env redirects can still read
  credential files by path, reach the network, write your real caches
  or install trees by absolute path, or spawn detached processes —
  installs are cloned (not linked) into copies and the tree hash binds
  the verdict, but there is no kernel jail. Treat a cloned repo's test
  suite the way you treat `make test` in any cloned repo. (A hand-rolled
  seatbelt/bwrap profile was maintained for twenty iterations and
  removed: it kept losing to platform delegation surfaces —
  LaunchServices/mach on macOS, user-bus//proc on Linux — while
  claiming confinement it did not have. See the CHANGELOG.)
  Model-supplied bash timeouts are clamped to 600s, and every shell
  approval is recorded in `.pi/contract/audit.jsonl`.
- **No reviewer/referee.** The gate + fail-before proof are the check; a
  triggered review for large/risky diffs is planned, not built.
- **Gate copies are fresh per run** (no warm copy, refused past 2GB): every
  attempt re-copies the tree and re-runs the suite. The two repeated costs are cached away —
  an unchanged test set reuses its fail-before proof instead of rebuilding
  the base, and Rust builds share a per-run `CARGO_TARGET_DIR` — but a cold
  compile still happens on the first gate of a large Rust/Maven change.
- **Cross-repo contracts are proven per repo, not live.** Each repository's
  tests run against its own copy; nothing runs both servers together. A
  shared contract-fixture file (provider asserts it matches, consumer tests
  against its copy) is future work.
- **No spec revision flow.** To change a frozen contract before it builds,
  keep planning and type `/c:build` again: the planner re-freezes the
  plan as it stands (`contract.md` overwritten, bases re-snapshotted) and
  exactly that generation builds. Once a contract is paused or done it must
  be committed or abandoned before another freeze — freezing over it would
  strand its files. Once committed, a contract is closed — plan the next
  change fresh.
- **Submodule contents are judged; submodule commits are yours.**
  Gate/`ct_try` copies carry submodule working files (and the fail-before
  base materialises them at the recorded commit), so builds see them. But
  Contract commits in the superproject record only the gitlink: commit
  inside the submodule first if the builder's changes there should ship
  (the builder's own `.git` writes are refused, by design).

## Development

```bash
npm install
npm run check        # typecheck + tests (no model needed)
pi -e ./             # run Pi with this checkout loaded
```

State layout: `.pi/contract/active.json`, plus per change
`.pi/contract/changes/<name>/` holding `contract.md`, `state.json`,
`gate.json` and `gate.txt` (the full gate report); large subagent answers
that overflow the inline cap are kept as private files under
`.pi/contract/spill/` and swept after 30 days.

## License

MIT
