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
   format, then build, the suite, lint, hygiene (secrets,
   conflict markers), weakened-test checks and the **fail-before proof** in
   a private copy with per-run private tool caches (judged code never
   writes your real `~/.m2`/`~/.gradle`/`~/.npm`). Measurement files the
   build changed vs the contract base (scripts, runner config, lockfiles)
   fail the gate until you approve their exact bytes with
   `/c:approve-instruments` — a PASS is never earned under rewritten
   instruments. Each new
   test file is overlaid alone on a built copy of the code as it was before
   the change and must fail there on its own account (a baseline run without
   it proves the failure is this test's, by identity — a baseline already red
   lends nothing), then pass on the build. (A test that cannot even load or
   compile on the old code proves by *missing surface* when what it lacks is
   a file, export or symbol this change itself provides — the only proof a
   genuinely new entry point can offer there — and proves nothing when the
   missing surface is not part of the change.) Preservation is proved differently: a test file owes fail-before only where its case count grew, so a refactor reports its existing suite and passes on it staying green. Failures come back to the builder in its
   session; a build that stops getting less red pauses for you.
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
included, stay inside the copy too), and runs sandboxed where
the machine has `sandbox-exec`/`bwrap`.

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
| `allowUnsandboxed` | false | run `ct_try`/gate scripts without a proven OS sandbox (text-judged only) instead of refusing by name |
| `gateNetwork` | false | let gate commands reach the network (loopback TCP is always allowed); outbound is sandbox-denied otherwise |
| `gateEnv` | [] | extra environment variable names passed to gate commands beyond the toolchain allowlist (e.g. a test `DATABASE_URL`) |
| `extra.plan` / `extra.build` | — | your own instructions appended to those roles (capped at 4000 characters each) |

**Config trust:** execution/security keys (`allowUnsandboxed`, `gateNetwork`, `gateEnv`, `commands`, `extra`, `workspace`) are honored from `~/.pi/contract/config.json` (user-level, layered underneath) or from an *untracked* local `.pi/contract/config.json` — the normal gitignored file. In a *tracked* `.pi/contract/config.json` (a repo-shipped file, delivered by clone) those keys are refused by name: a repo cannot disarm its own judge, grant itself secrets/network, or inject prompt text. Untrack the file (`git rm --cached .pi/contract/config.json`) or move the keys to the user-level config.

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

- **Unattended execution is confined, not text-judged.** `ct_try` and gate
  scripts run in the OS sandbox where one exists — writes confined to the
  copy, reads confined to the copy/siblings/system/toolchain homes
  (seatbelt), credential stores (`~/.ssh`, `~/.aws`, …) unreadable, network
  egress denied (loopback stays; `gateNetwork` lifts it for the gate), and
  credential-shaped environment variables unset / allowlist-only. Gate
  commands run with per-run private build-tool caches redirected by env —
  judged code never writes the developer's real `~/.m2`, `~/.gradle` or
  `~/.npm` (ct_try and the attended shells already worked this way). With no
  working sandbox they refuse by name unless `allowUnsandboxed` is set, and
  sandbox-incompatible commands (sudo, system installs, SwiftPM) are
  refused in `ct_try` rather than run unwrapped — there is no unwrapped
  unattended execution. The attended planner/builder shells are scrubbed
  and network-denied by default too (approved install/remote/git risks and
  plain fetch-class verbs lift the network deny); what still needs a
  credential in env is named via the user-level config, not inherited
  silently. Compounds are never unwrapped or kind-approved as a unit —
  a `git add . && ./scripts/x.sh` line is refused and split into separate
  calls, each judged on its own; model-supplied bash timeouts are clamped
  to 600s, and every shell approval is recorded in
  `.pi/contract/audit.jsonl`.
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
`.pi/contract/changes/<name>/` holding `contract.md`, `state.json`, `gate.json`.

## License

MIT
