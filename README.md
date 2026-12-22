# Nightshift Commander

Night Shift Hackathon project. Nightshift connects the local webhook receiver to two live Omega agents and resumes interrupted investigations from disk. The standalone Phase 2 probe and Phase 1 smoke demo remain available. Opt-in repair produces a reviewable local patch, never a change to the original checkout.

## Run locally

Use Node.js 22.18+ and npm.

```sh
npm ci
npm run typecheck
npm run build
npm test
```

`npm test` builds and runs offline with Node's test runner. Only offline tests and the explicitly offline rehearsal use scripted providers. They exercise the actual Omega router, inspect what Repair Lead received, reopen disk state and check failure paths.

## Phase 6 — Autonomous night shift

Use a trusted, clean Git checkout on Linux/WSL. Install Node 22.18+, npm and `/usr/bin/git`, run `npm ci`, and keep the machine awake with a stable clock and local disk. For live runs also complete **both** OAuth setups below (Omega CLI on PATH using `omega-cli:openai` and the dedicated ChatGPT Tirion home), and check the Phase 5 Node and Bubblewrap prerequisites. Use a persistent terminal such as `tmux`. No daemon or external webhook server is needed.

```sh
# Offline by default: three real local HTTP batches and Omega workflows, no model calls.
npm run rehearse -- --run-id rehearsal-01
npm run verify-run -- --run-id rehearsal-01

# Optional offline namespace integration check (requires working Bubblewrap).
npm run build && node --test dist/test/isolated-reuse.js

# Explicitly LIVE rehearsal: three accelerated cycles; consumes Omega/Tirion quota.
npm run rehearse:live -- --run-id rehearsal-live-01

# LIVE: leave this process running for seven hours. Use a new ID for each new shift.
npm run shift -- --run-id night-01 --hours 7 --interval-minutes 10
# After the runner releases ownership:
npm run report -- --run-id night-01
npm run verify-run -- --run-id night-01
```

Both rehearsal modes are **non-qualifying** and cannot be resumed as overnight runs. The offline provider supplies deterministic responses through the real Omega router, replay, approval gate and Repair Lead. It never launches Tirion or claims a verified patch. Live modes never substitute a test provider. These commands do not publish, apply or deploy changes.

### Cadence and cost controls

- Defaults: 7 hours (1–24), 10 minutes (1–60), 42 slots starting immediately. Omega 1.8.3 `runDueOmegaDurableTaskSchedules` queues unique epochs. Like [Cookbook 41](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/41-nightly-scheduled-agent/index.mjs), the controller persists its own last successful scheduled deadline. It uses the in-process durable graph for native OAuth handoffs, not the cookbook's echo worker or simulated clock. The runner waits for real deadlines, skips expired windows instead of backfilling them, never overlaps work, and lets a running cycle settle before exiting.
- Each seed reproduces a fresh ordered batch on a new loopback receiver: varied strings and integers, duplicate bursts, zero and safe-integer boundaries, compatibility, malformed/invalid payloads and periodic numeric repeats. Receipts and actual mismatches, not timer ticks, count as work. Reviews prioritize new or changed failure groups; otherwise they reassess fresh evidence with prior occurrence and regression counts.
- Set environment variables or use `.env`: `NIGHTSHIFT_MAX_REVIEWS=8` (0–24, at most one per cycle and spread across the shift), `NIGHTSHIFT_MAX_REPAIRS=2` (0–2 different cases), `NIGHTSHIFT_MAX_ATTEMPTS=2` (1–2 per case), `NIGHTSHIFT_REPAIR_TIMEOUT_SECONDS=180` (5–900). Zero reviews disables agents; zero repairs keeps reviews only. A host-wide lock permits **one** repair worker. The provider must be `NIGHTSHIFT_MODEL=omega-cli:openai` for a live shift.
- A review is not one API call. Usage records Omega CLI dispatches and separates corrections and rate-limit retries (at most two per review, 2s then 4s), worker attempts and Tirion model-command dispatches. These are controller observations, not provider billing or hidden client retries. Auth checks are not counted as model calls. Quota errors, timeouts and uncertain worker outcomes never authorize another repair. Monitoring continues after individual failures.
- Verified patches are archived by fingerprint. Every following batch checks the archived SHA-256, reconstructs and inspects the candidate against the original commit, builds it in isolation and repeats the exact HTTP workload in a fresh network namespace. Invalid-input regressions, digest mismatches and unavailable checks require human review.

### Recovery, evidence and troubleshooting

Repeat the **same command** with the same Git revision, ID and budgets after a restart. An abstract Unix socket excludes a second owner. SIGINT/SIGTERM request a stop at a safe boundary. A restart records the interruption, reconciles queued work with private receipts and leaves unknown external actions for manual review. Completed runs are not replayed. Never edit or share `.nightshift/runs/<id>/`: it holds owner-only checkpoints, the evidence commitment and per-review Omega journals. Do not reuse IDs from other commands.

`runs/<id>/` contains `events.jsonl`, `cycles.jsonl`, `incidents.json`, `repairs.json`, `verification.json`, `usage.json`, `shift-summary.json`, `morning-report.md`, `run-verification.json` and any verified `.patch` files. Snapshots are flushed after each cycle. Timestamps are UTC, with IST in the briefing. `report` rebuilds the Markdown from checked evidence. `verify-run` independently correlates deliveries, seeds, receipts, time windows, usage, regressions and patch digests with the local manifest commitment. Preserve both directories. This detects edited public files, not a hostile machine owner controlling the clock and private state.

A qualifying verdict requires a complete live run, **more than 21,600 elapsed seconds** and at least six hours between real delivery timestamps, distributed successful handoffs, consistent evidence, no missing slots, interruptions, duplicate dispatches, unexplained gaps or failed candidate rechecks. A completed rehearsal can exit verification successfully but always reports `qualified: false`. A non-qualifying live run exits verification nonzero. Check the JSON verdict before claiming unattended execution.

If ownership is busy, wait for the original local runner. If the revision/configuration differs, restore it instead of deleting receipts. For missing calls check the local Omega subscription and limits; for `HELD` check dedicated login, static binary, directory ownership and namespace support. Do not disable isolation. A sleeping host or a slow cycle may miss slots: preserve the evidence and use a fresh ID for another qualifying attempt.

## Phase 5 — Supervised local code repair

This is a **live** command. It consumes Omega and Tirion model quota. Use a trusted Linux/WSL checkout with `npm ci`, the normal Omega login below, `/usr/bin/git`, Node 22.18+ at `/usr/bin/node`, and `/usr/bin/bwrap` with unprivileged user, PID and network namespaces enabled. Use a native, user-owned static Tirion executable at `$HOME/.local/bin/tirion` (not a PATH shim or symlink). The installed CLI supports `--prompt -` for noninteractive stdin.

Provision a **new, dedicated** Tirion home outside the project. Do not copy your normal home, API keys, Git credentials, skills, hooks, MCP configuration or application state into it. From a terminal outside the checkout, choose **ChatGPT** (`chatgpt`) and a subscription-supported Build model during setup:

```sh
mkdir -m 700 "$HOME/.nightshift-tirion"
TIRION_HOME="$HOME/.nightshift-tirion" "$HOME/.local/bin/tirion" auth login --setup
TIRION_HOME="$HOME/.nightshift-tirion" "$HOME/.local/bin/tirion" auth status chatgpt --json
```

Keep the full JSON private. The isolated preflight requires exactly one entry in `data.statuses` with `provider: "chatgpt"`, `oauth: true`, `oauth_configured: true` and `status: "ok"`. It ignores unrelated fields. The worker uses the same profile via `--build-provider-profile chatgpt`.

Run from the checkout, using a fresh ID. `NIGHTSHIFT_REPAIR_TIMEOUT_SECONDS` optionally sets the per-worker timeout (5–900 seconds, default 180).

```sh
npm run repair -- --run-id repair-01
# Only after interruption, or to view an already completed decision:
npm run resume -- --run-id repair-01
```

The repair graph requires one reproducible incident and an approved native handoff. A detached Git worktree is created from the recorded HEAD, not unstaged code. Use the same trusted commit and matching dependencies on resume. The baseline must build and reproduce 3/18 mismatches. The controller starts a single headless Tirion worker under bubblewrap. Only the target is exposed read-only, alongside sanitized evidence on stdin. The isolated static CLI has provider networking, a fresh temporary home, dedicated OAuth storage for refresh, and no shell, Git, main workspace, child agents or inherited environment. Missing isolation or authentication produces `HELD`, never an unsandboxed fallback.

Tirion supplies only the new `normalizeId` function body. The supervisor admits a small expression vocabulary, checks tracked, ignored and untracked paths, links, modes and a 40-line change budget, then recreates the candidate in a separate worktree. At most two attempts are allowed, with another attempt only for rejected candidate output. A timeout fails; an unconfirmed invocation on resume is held for manual reconciliation. A completed candidate is never regenerated on resume.

The identical trusted probe must reach 0/18. Candidate typecheck, build, original receiver tests, additional compatibility and negative checks run without external network in separate namespaces. The complete unmodified offline suite runs against the pristine recorded commit because investigation and recovery tests deliberately require the seeded defect. Neither suite is supplied by Tirion.

`runs/<run-id>/` adds `repair.json`, `verification.json`, the decision in `events.jsonl` and `report.md`, and `candidate.patch` when a candidate passes scope checks. Check its SHA-256 against `repair.json`. Only `VERIFIED_LOCAL` passes the gates, and **human review is still required**. `HELD` and `FAILED` return nonzero. No code is applied, committed, pushed, merged or deployed. The unchanged `demo` command never invokes repair.

## Phase 4 — Durable execution and crash recovery

On Ubuntu or WSL Linux, use the same Git checkout, Node version, model and Omega login for both commands. Start with an unused run ID. These commands use **live** model quota.

```sh
npm run demo -- --run-id crash-01 --pause-after diagnosis
```

Wait for **PAUSED after diagnosis**. In another terminal, run `kill -KILL <PID>` with the printed **Node worker PID**, not the npm or shell PID. The worker has synced its diagnosis and Omega's pending handoff. Repair Lead has not run. After the worker dies:

```sh
npm run resume -- --run-id crash-01
```

Resume skips the completed work, approves the saved handoff, runs Repair Lead and publishes the report. The pause applies only to the original invocation. This is a single run, not a polling service: a paused worker can wait six hours or longer without periodic model calls. There is no application expiry on the checkpoint. Resume still requires a working provider login. Repeating resume after completion reads the existing result without calling either model. Run `npm run test:recovery` for the offline version: separate Node workers, real loopback traffic, scripted model responses and actual `SIGKILL`.

- **Omega execution:** `AgentWorkflowRunner` runs the graph with synchronous `onCheckpoint` persistence, a durable task journal and a breakpoint after diagnosis. `runner.resume` restores the saved graph frontier. Investigator defers approval; `resumeHandoff` verifies Omega's pending record before dispatch. The graph tools are isolated from model tools.
- **Private state:** `.nightshift/runs/<run-id>/checkpoint.json` contains the Omega checkpoint, evidence, case IDs, Git SHA, timestamps, pending work, stage receipts and execution counts. The controller checkpoints replay before the first model call. The Investigator receipt saves the validated pending Omega handoff; the diagnosis step records its findings without another inference. Completed replay receipts are reused even if the graph checkpoint was interrupted. File and directory sync plus atomic rename protect each generation. A complete, checksummed `.next` can be reconciled after a kill; a torn scratch file cannot replace the committed state.
- **Ownership and retry:** one worker binds a run-specific abstract Unix socket on the local host. The kernel releases it even on `SIGKILL`. This is not a distributed lock. Missing, corrupt or incompatible checkpoints stop execution. If a worker dies after dispatch but before a model receipt can be confirmed, resume stops for manual reconciliation rather than risk a second billable call. Local incomplete operations can be retried. Do not edit or share private runtime data.
- **Recovery evidence:** `runs/<run-id>/recovery.jsonl` records UTC restore and completion events, skipped actions and counts. The four Phase 3 artifacts retain the original run and case IDs. A normal `npm run demo` also checkpoints, with an automatically generated ID and no pause.

## Phase 3 — Autonomous incident investigation

From a Git checkout, with the Omega CLI and stored OpenAI OAuth login described below:

```sh
npm run demo
```

This is a **live** run that consumes model quota. It needs neither a separately running server nor an OpenAI API key. The controller sends the 18 ordered fixtures to an ephemeral loopback receiver, correlates replies with application logs by request ID, and closes the listener in a `finally` block. The current defect yields 3 successes (including one valid duplicate delivery), 12 expected rejections and 3 unexpected failures: one incident plus two recurrences.

- The controller compares the complete response with the fixture contract. It groups mismatches by a fingerprint of the observed status, result, ID type, exception class and recognized failure site. Only fixed fixture references, structured outcomes and allowlisted diagnostic fields reach the agents, not bodies, raw IDs, headers or log text.
- The controller verifies each unexpected failure group against the capture, runs the same sequence on a fresh listener once per case, and compares new evidence against the original observations. Neither agent has a replay tool. Replay traffic is not counted as new incidents.
- Investigator receives the original failures, controls and actual replay comparisons. Its only tool is the native Omega handoff. The CLI adapter allows one syntax correction before dispatch for malformed or ambiguous handoff text, without echoing rejected text. It does not retry any executed tool or the workflow.
- Omega's approval gate checks the case, fingerprint, cited fixtures, expected rejection count and replay claim before native handoff to Repair Lead. A recommendation needs matching replay, adequate confidence, source evidence and exactly one allowed file: `sample/src/normalize.ts`. Insufficient evidence escalates; invalid responses or provider failures fail closed. There is no scripted fallback, and only `repair` or explicit live Phase 6 operation authorizes the repair workflow.
- `runs/<run-id>/` contains sanitized `events.jsonl`, `investigation.json`, `recommendation.json` and `report.md`. Match case IDs and fixture refs across files. The SHA identifies the checkout's HEAD, not uncommitted edits. A failed agent stage exits nonzero and records its stage without exposing provider errors.
- `.nightshift/runs/<run-id>/` holds private receiver logs, the durable workflow state and the `checkpoints.jsonl` stage history. Both runtime and generated reports are ignored by Git.

## Phase 2 — Reproduce the webhook incident

```sh
npm run receiver          # terminal 1: http://127.0.0.1:8787/events
npm run generate          # terminal 2: deliver all 18 fixtures in order
npm run generate -- zero  # replay one named case
```

The receiver accepts `POST /events` with `Content-Type: application/json` and a body of up to 16 KiB containing just `id`. Strings must remain non-empty after trimming; `" 0042 "` becomes `"0042"`. Non-negative safe integers should become decimal strings. First deliveries return **202**, duplicates of a normalized ID **200**, and malformed JSON or invalid IDs **400**. The duplicate set is in memory: restart the receiver for a clean sequence. The `duplicate` case follows `string`.

**Intentionally broken:** `sample/src/normalize.ts` calls `.trim()` on valid numbers. The generator reports HTTP outcomes without treating the seeded 500s as delivery failures. See `sample/fixtures.ts` for exact bodies and intended outcomes.

```sh
npm run probe
```

The independent probe starts and closes its own loopback receiver on an ephemeral port. It compares every response with the intended contract. **Exit 1 is expected now:** `numeric`, `zero` and `max-safe` return 500 instead of 202. The probe exits 0 only when all cases match. No live provider or separately running receiver is needed.

`sample/runtime/application.jsonl` is private, append-only evidence. Match a request ID to the UTC timestamp, replay reference, status and result. Normalization failures include the ID type, error class and failure site. Replay a named fixture using `npm run generate -- <replayRef>` against the running receiver. Raw payloads and credentials are not logged.

GitHub Actions runs typecheck, build and offline tests on pushes to `main` and on pull requests. Neither the intentionally failing probe nor the live smoke test runs in CI. SonarQube Cloud uses its existing automatic analysis.

## Phase 1 — Live Omega demonstration

With the `omega` CLI on `PATH` (tested with 1.8.3) and an existing OpenAI ChatGPT OAuth login in the same user account, run:

```sh
npm run smoke
```

No `.env` or OpenAI API key is required. The command builds, sends synthetic data to the live provider, and prints a run ID, investigation and recommendation. It uses subscription quota. A failed check exits nonzero, never with a scripted answer. If authentication fails, check `omega auth status` locally; don't share its output or copy tokens.

**Why the CLI:** Omega's [SDK model factory](https://github.com/future-agi/omega/blob/main/docs/public-docs/get-started/first-real-model.md) uses a separate API key for `openai:`. The default `omega-cli:openai` is our adapter, not an SDK model name. It checks for [stored OpenAI OAuth](https://github.com/future-agi/omega/blob/main/docs/public-docs/chat/setup-and-login.md), rejects a gateway override and removes OpenAI key and base URL overrides from the child environment. Each call runs `omega run --backend openai` in a fresh temporary directory with no project tools or MCP. Omega's `withTextToolCalling` converts the live model's text action into a tool call for the SDK router. The CLI manages authentication; this app never opens the credential store.

To switch, copy `.env.example` to `.env` and set `NIGHTSHIFT_MODEL`. These are explicit alternatives, never automatic fallbacks:

- `ollama:qwen3` — run a local, tool-capable model already installed in Ollama. No cloud key.
- `groq:openai/gpt-oss-20b` — requires `GROQ_API_KEY`. Verify your [Groq free-plan limits](https://console.groq.com/docs/rate-limits) and account billing before use. The app cannot enforce a provider's free tier.

## How the Phase 1 smoke test works

1. Zod validates the incident before any model call. **Investigator** must call Omega's `omega_handoff` tool with a likely cause, evidence and the original incident ID.
2. Omega checks the payload schema. An automatic approval callback validates the ID and saves a checkpoint before allowing the one permitted hop to **Repair Lead**. Only the handoff reason and payload are passed on, not the original transcript.
3. `runJson` checks Repair Lead's corrective action and rationale against its output schema. A missing handoff, invalid reply or changed incident ID fails the run. Neither agent can edit code or execute a repair.

## Local data

- `.nightshift/state.json`: Omega `FileMemoryStore` records for the handoff and completed result. Each run has a fresh session ID and owner `nightshift`. A failed second step leaves the investigation available on disk.
- `.nightshift/execution.jsonl`: append-only UTC timestamps, run IDs, events and checkpoint record IDs. Logs omit raw provider errors and message content.

Keep `.env`, `.nightshift/` and `.omega/` private. All are ignored by Git. State contains model-generated text; do not put credentials in incident data. Existing Omega chat state is not used.

## Omega references

The project pins [Future AGI Omega](https://github.com/future-agi/omega) packages at 1.8.3. [Cookbook 39](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/39-crash-safe-workflow/index.mjs) informed the synchronous workflow checkpoints, separate worker kill and resume from the saved next nodes; [41](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/41-nightly-scheduled-agent/index.mjs) informed recording completion only after success. [45](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/45-triage-handoff-desk/index.mjs) shows Omega's native handoff routing. Automatic resumption, scheduling, code changes, fix validation and morning reports are outside Phase 1.
