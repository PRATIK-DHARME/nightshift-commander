# Nightshift Commander

Night Shift Hackathon project. Nightshift connects the local webhook receiver to two live Omega agents and resumes interrupted investigations from disk. The standalone Phase 2 probe and Phase 1 smoke demo remain available. No workflow changes application code.

## Run locally

Use Node.js 22.18+ and npm.

```sh
npm ci
npm run typecheck
npm run build
npm test
```

`npm test` builds and runs offline with Node's test runner. Only tests use Omega's scripted provider. They exercise the actual Omega router, inspect what Repair Lead received, reopen disk state and check failure paths.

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
- Omega's approval gate checks the case, fingerprint, cited fixtures, expected rejection count and replay claim before native handoff to Repair Lead. A recommendation needs matching replay, adequate confidence, source evidence and exactly one allowed file: `sample/src/normalize.ts`. Insufficient evidence escalates; invalid responses or provider failures fail closed. No scripted fallback or repair execution is available.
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
