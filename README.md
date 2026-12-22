# Nightshift Commander

[![GitHub Actions: Offline checks](https://github.com/PRATIK-DHARME/nightshift-commander/actions/workflows/ci.yml/badge.svg)](https://github.com/PRATIK-DHARME/nightshift-commander/actions)
[![SonarQube Cloud Quality Gate](https://sonarcloud.io/api/project_badges/measure?project=PRATIK-DHARME_nightshift-commander&metric=alert_status)](https://sonarcloud.io/project/overview?id=PRATIK-DHARME_nightshift-commander)

**Nightshift Commander turns repeated overnight webhook failures into one reproducible incident, an independently tested local patch and a morning decision for the on-call engineer.**

Built for the **WeMakeDevs Night Shift hackathon** · [GitHub repository](https://github.com/PRATIK-DHARME/nightshift-commander)

One defect can trigger hundreds of alerts while a team sleeps. By morning, the next engineer still has to separate repeats from new failures, reproduce the bug and decide whether a proposed fix is safe. Nightshift does that investigation against a local service and leaves the decision to a person.

## Start Here for Judges

**[Read the morning report](runs/night-01/morning-report.md)** first. The seven-hour run ended with **one pending human review**. The candidate is a patch file; nothing was applied to the original checkout, merged or deployed.

| Question | Evidence |
| --- | --- |
| Did the shift run uninterrupted? | [Seven-hour execution evidence](runs/night-01/shift-summary.json) · [Run verification JSON](runs/night-01/run-verification.json) |
| What happened every ten minutes? | [Timestamped cycle logs](runs/night-01/cycles.jsonl) · [Original HTTP deliveries](runs/night-01/events.jsonl) |
| What did the agents decide? | [Incident and handoff history](runs/night-01/incidents.json) · [Model dispatches](runs/night-01/usage.json) |
| What changed, and did it work? | [Candidate repair patch](runs/night-01/97ffad7fbb9c7fd3.patch) · [Repair checks](runs/night-01/repairs.json) · [Regression verification results](runs/night-01/verification.json) |
| How is the repository checked? | [GitHub Actions](https://github.com/PRATIK-DHARME/nightshift-commander/actions) · [SonarQube Cloud dashboard](https://sonarcloud.io/project/overview?id=PRATIK-DHARME_nightshift-commander) |

## Verified live execution: `night-01`

**22 December 2026, UTC** · Execution Git SHA: [`c2ba9b9c84a1e49438e2deaf33972a26e1444c7b`](https://github.com/PRATIK-DHARME/nightshift-commander/commit/c2ba9b9c84a1e49438e2deaf33972a26e1444c7b)

| Measure | Recorded result |
| --- | --- |
| Shift elapsed time | **7 hours uninterrupted** (25,200.058 s), 10:22:19.044–17:22:19.102 |
| First to last original HTTP delivery | **6 h 50 min** (24,600.062 s), 10:22:19.110–17:12:19.172 |
| Monitoring | **42/42 cycles** · 927 original HTTP deliveries · 132 unexpected outcomes |
| Deduplication | **1 unique incident** · 131 duplicate cases suppressed |
| Omega | 8 investigations · 8 native handoffs · 16 calls · 0 retries |
| Tirion | 1 dispatch · 1 independently verified local repair (`VERIFIED_LOCAL`) |
| Fixed 18-case probe | **3/18 baseline mismatches → 0/18 candidate mismatches** |
| Fresh regression checks | **42/42 passed** with zero candidate mismatches and invalid inputs still rejected |
| Run verdict | Integrity and qualification passed · 1 pending human review decision |

The first slot started immediately. Slot 42 started 410 minutes later, and the scheduler waited until the seven-hour deadline. **Elapsed time includes waiting**; the delivery span is not continuous processing time. Replay and candidate traffic are separate from the 927 original deliveries. Call counts are controller observations, not provider billing records.

### What failed, and where an agent got it wrong

The [webhook contract](sample/fixtures.ts) accepts nonblank strings and non-negative safe integers. The [seeded defect](sample/src/normalize.ts) calls `.trim()` on numbers, producing HTTP 500 instead of 202. The cycle-001 candidate converts numbers with `String(id)` and trims only strings. The original receiver kept failing throughout the shift because the candidate ran separately.

In **cycle-038**, Repair Lead's [validation advice](runs/night-01/incidents.json#L1817-L1831) incorrectly said: “Verify zero is rejected according to the existing ID validity rules.” In fact, [zero must normalize to `"0"`](sample/fixtures.ts#L16-L18). The agent's prose did not define the tests. The [independent cycle-038 result](runs/night-01/verification.json#L15290-L15306) records HTTP **202 accepted** for zero. [No new repair was requested](runs/night-01/incidents.json#L1661-L1665); all 42 checks used the same candidate digest.

**Limits:** The requests were real loopback HTTP, but the inputs were synthetic and the fault was deliberately seeded. This run demonstrates one local repair against a known contract, not production traffic coverage, general-purpose remediation or a production rollout.

## Architecture

```mermaid
flowchart TD
    S["Omega scheduler and shift controller"] --> W["Seeded HTTP workload on loopback"]
    W --> D["Compare with contract and deduplicate incidents"]
    D -->|Selected for review| R["Deterministic replay on a fresh receiver"]
    R --> I["Omega Investigator"]
    I -->|Validated native handoff| L["Omega Repair Lead"]
    L -->|Eligible case and budget| B["Confirm baseline in a detached worktree"]
    B --> T["Isolated Tirion repair worker"]
    T -->|Function body only| V["Scope checks and independent verification"]
    V -->|Verified local patch| A["Archived candidate"]
    A --> C["Rebuild and recheck against the current batch"]
    W -->|Same seeded inputs| C
    S -.-> P["Durable shift and workflow checkpoints"]
    I -.-> P
    D --> E["Cycle evidence and decisions"]
    C --> E
    L -->|Recommendation or escalation| E
    E --> M["Morning report"]
    M --> H["Human approval required before any real change"]
```

### Who does what

1. **Controller:** The [scheduler](src/shift.ts) uses Omega's `runDueOmegaDurableTaskSchedules` for unique slots, never overlaps cycles and skips expired windows instead of backfilling them. It [correlates HTTP responses with logs](src/traffic.ts) by request ID and fingerprints mismatches by status, result, ID type, exception class and failure site. It prioritizes new or changed groups, then periodic reviews. It replays the ordered batch itself; agents cannot choose URLs or send traffic.
2. **Omega Investigator:** Receives structured failures, successful controls, expected rejections and replay comparisons, not raw request bodies. Its only tool is the native `omega_handoff`. The [controller checks](src/investigate.ts) the case, fingerprint, fixture references, rejection count and reproduction claim before saving the deferred handoff.
3. **Omega Repair Lead:** Omega resumes the validated handoff with `resumeHandoff`. Repair Lead recommends a scoped change and validation steps, or escalates. Neither Omega agent edits files. This automated handoff approval is **not** approval to ship a fix.
4. **Tirion at runtime:** For an eligible, reproducible case, the [repair supervisor](src/repair.ts) sends the source and sanitized evidence to a separate headless worker. Tirion returns only a proposed `normalizeId` body. The controller constructs the patch, runs trusted checks and records the decision. This narrow role is distinct from Tirion's use as the project's primary coding agent during development.

## Safety and trust

- **Isolation and credentials.** [Bubblewrap](src/sandbox.ts) clears the environment and drops capabilities. The [Tirion worker](src/worker.ts) gets a temporary home, read-only target source and settings, and separate writable OAuth storage for refresh. It has network access for the provider, but no host shell, Git, main checkout or subagents. Omega uses its own CLI login in a fresh working directory with project tools and MCP disabled.
- **Patch scope.** The [patch inspector](src/patch.ts) allows only a restricted expression vocabulary inside `normalizeId` in `sample/src/normalize.ts`, with at most 40 added plus removed lines. It audits tracked, ignored and untracked paths, links, modes and index changes. Worktrees start at the recorded commit, not unstaged edits.
- **Independent tests.** The [verifier](src/verification.ts) requires the original 3/18 failure, reconstructs the candidate in another worktree and checks typecheck, build, the same probe, receiver tests, compatibility and negative inputs with no external network. The complete offline suite runs on the **pristine commit** because some tests require the seeded defect. Tirion supplies neither tests nor verdicts.
- **Continued verification.** Starting in the repair cycle, each batch checks the archived SHA-256, rebuilds the candidate and repeats that batch in a fresh network namespace. A changed digest, unavailable check or regression calls for human review. The fixed 18-case probe and these variable-size batches are different tests.
- **Fail closed.** Missing isolation, invalid evidence, provider failure or an unconfirmed dispatch cannot authorize a repair. `HELD` and `FAILED` are not approvals. Monitoring can continue after a failed review. Live modes never substitute scripted responses, and even `VERIFIED_LOCAL` stops at human review.

### Execution budgets

Set these in the environment or a private `.env` before a shift. The default schedule is 7 hours (range 1–24) at 10-minute intervals (1–60).

| Setting | Default | Limit |
| --- | ---: | --- |
| `NIGHTSHIFT_MAX_REVIEWS` | 8 | 0–24, spread across the shift; 0 disables agent reviews |
| `NIGHTSHIFT_MAX_REPAIRS` | 2 | 0–2 distinct cases; 0 keeps reviews only |
| `NIGHTSHIFT_MAX_ATTEMPTS` | 2 | 1–2 per case; retry only for rejected candidate output |
| `NIGHTSHIFT_REPAIR_TIMEOUT_SECONDS` | 180 | 5–900 seconds per worker |

[Review accounting](src/shift-review.ts) distinguishes initial calls, syntax corrections and rate-limit retries (at most two rate-limit retries per review, after 2 s and 4 s). A host-wide lock allows one Tirion worker at a time, with one model request per invocation. Timeouts, quota failures and uncertain worker outcomes do not trigger another repair attempt.

## Installation and reproduction

### Inspect the published run without credentials

A clone contains the ten published files in [runs/night-01/](runs/night-01/). No installation or model access is needed to read them. From the repository root, count the records and compare the patch hash with `digest` in [repairs.json](runs/night-01/repairs.json):

```sh
wc -l runs/night-01/cycles.jsonl runs/night-01/events.jsonl
sha256sum runs/night-01/97ffad7fbb9c7fd3.patch
```

The [shift summary](runs/night-01/shift-summary.json) also lists hashes for the logs, JSON summaries and report. These comparisons check consistency, **not independent proof of the host clock or provenance**.

**Do not run `verify-run` or `report` on the published ID.** Both [commands](src/shift-evidence.ts) require the original private `.nightshift/runs/<id>/shift.json` and `manifest.sha256` alongside `runs/<id>/`. They write the verdict or regenerate the report. A public clone lacks that private state. Use them on your own runs after the runner exits, and keep both directories intact.

### Offline setup and rehearsal — no model quota

Use a trusted, clean Git checkout on Linux or WSL Linux, Node.js **22.18+**, npm and `/usr/bin/git`. Run from the repository root. Use a fresh ID for every new run; retain it for verification or recovery.

```sh
npm ci --ignore-scripts
npm run typecheck
npm run build
npm test
npm run test:recovery

rehearsal="rehearsal-$(date +%s)"
npm run rehearse -- --run-id "$rehearsal"
npm run verify-run -- --run-id "$rehearsal"
npm run report -- --run-id "$rehearsal"
```

`npm test` builds and runs the offline Node test suite. `test:recovery` runs just the recovery tests, including a real worker kill. The three-cycle offline rehearsal uses real local HTTP, replay and Omega routing with scripted model responses. It never launches Tirion or claims a verified patch. **Both offline and live rehearsals are non-qualifying**: a complete rehearsal can exit verification successfully with `qualified: false`.

<details>
<summary>Reproduce the seeded failure without an agent</summary>

```sh
npm run probe
```

The probe starts its own receiver. **Exit 1 is expected** on the unchanged checkout: `numeric`, `zero` and `max-safe` return 500 instead of 202. To inspect individual requests manually:

```sh
npm run receiver          # Terminal 1: http://127.0.0.1:8787/events
npm run generate          # Terminal 2: all 18 fixtures in order
npm run generate -- zero  # Terminal 2: one named fixture
```

`POST /events` accepts JSON up to 16 KiB with just `id`. Strings are trimmed without losing leading zeros. Non-negative safe integers should become decimal strings. First deliveries return 202, normalized duplicates 200 and invalid inputs 400. Restart the receiver to clear its in-memory duplicate set. The generator reports responses; the probe checks the contract. Keep `sample/runtime/application.jsonl` private.

</details>

### Live authentication and prerequisites

**Omega:** Install the `omega` CLI on `PATH` (tested with 1.8.3) and sign in under the same OS account as the runner. The repository pins the Omega SDK packages at 1.8.3. Skip login if already configured.

```sh
omega auth login --openai --oauth
omega auth status
```

The default [CLI adapter](src/provider.ts) uses stored OpenAI OAuth, rejects a gateway override and removes OpenAI API key and base URL overrides from the child environment. No `.env` or OpenAI API key is required. Live rehearsals and shifts require `NIGHTSHIFT_MODEL=omega-cli:openai`. For standalone `smoke` or `demo`, [`.env.example`](.env.example) also shows explicit Ollama and Groq alternatives. Ollama needs an installed tool-capable model; Groq needs `GROQ_API_KEY`. Neither is an automatic fallback.

**Tirion:** For live repair, also install Node 22.18+ at `/usr/bin/node`, `/usr/bin/bwrap` with unprivileged user, PID and network namespaces, and a user-owned static Tirion executable at `$HOME/.local/bin/tirion` (not a shim or symlink). It must support noninteractive `--prompt -`. From **outside the checkout**, create a new dedicated home, select ChatGPT (`chatgpt`) and a subscription-supported Build model:

```sh
mkdir -m 700 "$HOME/.nightshift-tirion"
TIRION_HOME="$HOME/.nightshift-tirion" "$HOME/.local/bin/tirion" auth login --setup
TIRION_HOME="$HOME/.nightshift-tirion" "$HOME/.local/bin/tirion" auth status chatgpt --json
```

Keep the output private. Preflight expects exactly one `data.statuses` entry with `provider: "chatgpt"`, `oauth: true`, `oauth_configured: true` and `status: "ok"`. Never copy your normal home, credentials, hooks, skills or MCP configuration into this directory. Keep `.env`, `.omega/` and `.nightshift/` private. If isolation fails, fix the installation or permissions rather than disabling the sandbox.

Optional **offline** namespace check, back in the checkout:

```sh
npm run build && node --test dist/test/isolated-reuse.js
```

### Live commands — consume model quota

These are **alternatives**, not required setup steps. `smoke` and `demo` use Omega only. `repair`, `rehearse:live` and `shift` can also dispatch Tirion. No separate receiver is needed.

```sh
npm run smoke                                      # Synthetic Omega handoff
npm run demo                                       # HTTP investigation, no repair
npm run repair -- --run-id "repair-$(date +%s)"    # One supervised local repair run
npm run rehearse:live -- --run-id "live-$(date +%s)"  # Three accelerated cycles
```

For a seven-hour run, keep the machine awake with a stable clock and local disk. Use a persistent terminal such as `tmux`. Save the ID printed below so you can restart with the same value if necessary.

```sh
shift_id="shift-$(date +%s)"
echo "$shift_id"
npm run shift -- --run-id "$shift_id" --hours 7 --interval-minutes 10

# After the runner releases ownership; neither command calls a model.
npm run verify-run -- --run-id "$shift_id"
npm run report -- --run-id "$shift_id"
```

`verify-run` checks the manifest, delivery records, seeds, timestamps, receipts, budgets, patch digests and regression results. It does not rerun the agents. [Qualification](src/verify-shift.ts) requires a complete live shift, more than six hours elapsed, at least six hours between deliveries, distributed successful handoffs, no interruptions, missing slots, unexplained gaps or duplicate external actions, and passing repair checks where applicable. A non-qualifying live shift exits verification nonzero.

## Crash recovery

The [Omega workflow](src/engine.ts) journals steps and saves synchronous checkpoints. The [run store](src/durability.ts) persists the graph position, pending handoff, case IDs, evidence, revision and action receipts in `.nightshift/runs/<id>/checkpoint.json`. It writes a checksummed generation, syncs it, renames it atomically and syncs the directory. A torn `.next` file cannot replace the committed checkpoint. A run-specific abstract Unix socket excludes a competing local owner; the kernel releases it even after `SIGKILL`.

### Kill and resume an investigation

Use `npm run test:recovery` for the [offline demonstration](test/recovery.test.ts). The manual version below **uses live Omega quota**. In terminal 1:

```sh
crash_id="crash-$(date +%s)"
npm run demo -- --run-id "$crash_id" --pause-after diagnosis
```

Wait for **`PAUSED after diagnosis`**. In terminal 2, run `kill -KILL <PID>`, replacing `<PID>` with the printed **Node worker PID**, not npm's or the shell's PID. The replay, Investigator diagnosis and deferred native handoff are already on disk. Repair Lead has not run. Once the worker exits, return to terminal 1 with the same revision, dependencies, model and login:

```sh
npm run resume -- --run-id "$crash_id"
cat "runs/$crash_id/recovery.jsonl"
npm run resume -- --run-id "$crash_id"  # Completed result; no new model calls
```

Omega restores the saved workflow position. Receipts skip capture, detection, replay, investigation and diagnosis. The controller validates the pending handoff, runs Repair Lead and writes the report. `recovery.jsonl` records skipped actions and execution counts. An interrupted standalone `repair` also uses `npm run resume -- --run-id` followed by its original ID; unfinished model work can consume quota. Missing or incompatible checkpoints stop recovery. An unconfirmed external dispatch requires manual reconciliation rather than a second billable call.

**For a shift**, repeat the original `shift` command with the same ID, Git SHA, cadence and budgets, not `resume`. The [shift store](src/shift-store.ts) restores the active cycle, reservations and completed work. `SIGINT` and `SIGTERM` request a safe stop. A restart is recorded and disqualifies uninterrupted execution; it does not erase missed slots. A completed shift is not replayed.

## Engineering quality and AI tooling

[GitHub Actions](.github/workflows/ci.yml) runs `npm ci --ignore-scripts`, typecheck, build and offline tests on pull requests and pushes to `main`. It does not run live agents or the intentionally failing standalone probe. **SonarQube Cloud** provides automatic repository static analysis and the quality gate shown above. The isolated candidate was evaluated by local checks, not by that quality gate.

Git history records fixes for SonarQube findings: [disable dependency lifecycle scripts in CI](https://github.com/PRATIK-DHARME/nightshift-commander/commit/26f57c21cb22a80a471c7e2dce1578746f0e1efa) (S6505), [use the trusted `/usr/bin/git` path](https://github.com/PRATIK-DHARME/nightshift-commander/commit/3d5376e32f87a973793a2620887c9ad8c0ba986a) (S4036), and [harden temporary worker and verification storage](https://github.com/PRATIK-DHARME/nightshift-commander/commit/0d5817af6c90b2f2cc229e869d0bf7ff85ca8f93).

**Disclosure:** Tirion was the primary coding agent during development and separately served as the constrained runtime repair worker. [Omega](https://github.com/future-agi/omega) provided runtime orchestration, scheduling, durable workflows and native handoffs. ChatGPT assisted with planning, debugging and prompt preparation. SonarQube Cloud provided static analysis. A human supervised development and reviewed the work; approval of the `night-01` candidate remains pending.
