# pi-contract

**Plan it. Contract it. Build it fresh. Prove it at the gate.**
A spec-first workflow extension for the [Pi coding agent](https://pi.dev).

## Why

A plain "implement this" prompt mixes planning, coding and debugging in one
ever-growing context, and the agent grades its own work. Contract keeps the
parts that actually buy quality and drops the ceremony:

1. **Plan in the conversation you're already in.** `/contract:plan` switches
   this session into planning mode: the planner's role (push back with
   evidence, recommend the cleanest design, keep a living ledger) joins every
   turn, file writes are refused, and experiments go to `ct_try` — a scratch
   copy where code can run without touching the project. Nothing is built yet,
   so a better idea costs least now.
2. **Freeze the spec.** When you're happy you type `/contract:build` — only
   that ends planning. The planner records the contract (`contract.md`):
   Goal, Decisions, Out of scope, a **Done when** checklist (one observable
   line per behaviour, abuse cases included), Pointers, Facts.
3. **Build fresh.** The build starts in a new session whose whole context is
   the contract plus the files it names — no planning chatter, no dead ends.
   The builder writes a test per behaviour as it goes.
4. **The gate decides "done", not the builder.** `ct_done` runs the gate in a
   private copy: format, build, the suite, lint, hygiene (secrets, conflict
   markers), weakened-test checks — and the **fail-before proof**: each new
   test is run against the code as it was before the change and must fail
   there, then pass on the build. Failures come back to the builder in its
   session; a build that stops getting less red pauses for you.
5. **Commit when ready.** `/contract:commit` commits exactly the contract's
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
| `/contract:plan [what]` | planning mode in this conversation (files stay untouched); `/contract:plan off` leaves it |
| `/contract:build [--here] [direction]` | freeze the contract and build it in a fresh session (`--here`: this session); on a paused build, one more pass with your direction |
| `/contract:check` | run the gate now on the active change |
| `/contract:commit` | commit the contract's files after you confirm |
| `/contract:status` | where the active contract stands |

Tool: **`ct_try`** — settle a question by running code in a scratch copy and
get back only the answer. Its shell refuses remote writes, installs, sudo,
credential files and writes outside the copy, and runs sandboxed where the
machine has `sandbox-exec`/`bwrap`.

## Configuration

`.pi/contract/config.json` (unknown keys are named, not ignored):

| Key | Default | Meaning |
|---|---|---|
| `commands` | auto-detected | per-key `format`/`build`/`test`/`lint` command, or `null` to disable |
| `maxAttempts` | 3 | gate stalls (no fewer failures) before the build pauses for you |
| `trySteps` | 25 | tool-call budget for one `ct_try` run |
| `gateTimeoutSec` | 1800 | per-command gate timeout (0 = none) |
| `extra.plan` / `extra.build` | — | your own instructions appended to those roles |

Detection reads the project's own manifests (`package.json` scripts,
`Cargo.toml`, `pom.xml`, pytest, `go.mod`, `Makefile`). Contract never
installs a tool.

## v0 known gaps (deliberate)

- **Single repository.** Multi-repo changes are future work.
- **`ct_try` shares the host process environment.** Its guard refuses
  credential files and risky commands, but unlike a spawned process it does
  not scrub `HOME`/credential variables. Treat `ct_try` questions accordingly.
- **No reviewer/referee.** The gate + fail-before proof are the check; a
  triggered review for large/risky diffs is planned, not built.
- **Gate copies are fresh per run** (no warm incremental copy yet), and
  fail-before runs the project's test command on the base tree plus overlayed
  current tests — correct, but it costs a second suite run when tests change.
- **No spec revision flow.** To change a frozen contract, freeze it again
  (`/contract:plan` → `ct_spec` overwrites `contract.md` and re-bases).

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
