# Nightshift Commander — Phase 1

A one-shot demo for the Night Shift Hackathon. The synthetic incident in `src/contracts.ts` contains two HTTP 504s while an order webhook waits for inventory. No production data or webhook endpoint is needed.

## Run locally

Use Node.js 22.18+ and npm.

```sh
npm ci
npm run typecheck
npm run build
npm test
```

`npm test` builds and runs offline with Node's test runner. Only tests use Omega's scripted provider. They exercise the actual Omega router, inspect what Repair Lead received, reopen disk state and check failure paths.

## Live demonstration

With the `omega` CLI on `PATH` (tested with 1.8.3) and an existing OpenAI ChatGPT OAuth login in the same user account, run:

```sh
npm run smoke
```

No `.env` or OpenAI API key is required. The command builds, sends synthetic data to the live provider, and prints a run ID, investigation and recommendation. It uses subscription quota. A failed check exits nonzero, never with a scripted answer. If authentication fails, check `omega auth status` locally; don't share its output or copy tokens.

**Why the CLI:** Omega's [SDK model factory](https://github.com/future-agi/omega/blob/main/docs/public-docs/get-started/first-real-model.md) uses a separate API key for `openai:`. The default `omega-cli:openai` is our adapter, not an SDK model name. It checks for [stored OpenAI OAuth](https://github.com/future-agi/omega/blob/main/docs/public-docs/chat/setup-and-login.md), rejects a gateway override and removes OpenAI key and base URL overrides from the child environment. Each call runs `omega run --backend openai` in a fresh temporary directory with no project tools or MCP. Omega's `withTextToolCalling` converts the live model's text action into a tool call for the SDK router. The CLI manages authentication; this app never opens the credential store.

To switch, copy `.env.example` to `.env` and set `NIGHTSHIFT_MODEL`. These are explicit alternatives, never automatic fallbacks:

- `ollama:qwen3` — run a local, tool-capable model already installed in Ollama. No cloud key.
- `groq:openai/gpt-oss-20b` — requires `GROQ_API_KEY`. Verify your [Groq free-plan limits](https://console.groq.com/docs/rate-limits) and account billing before use. The app cannot enforce a provider's free tier.

## How it works

1. Zod validates the incident before any model call. **Investigator** must call Omega's `omega_handoff` tool with a likely cause, evidence and the original incident ID.
2. Omega checks the payload schema. An automatic approval callback validates the ID and saves a checkpoint before allowing the one permitted hop to **Repair Lead**. Only the handoff reason and payload are passed on, not the original transcript.
3. `runJson` checks Repair Lead's corrective action and rationale against its output schema. A missing handoff, invalid reply or changed incident ID fails the run. Neither agent can edit code or execute a repair.

## Local data

- `.nightshift/state.json`: Omega `FileMemoryStore` records for the handoff and completed result. Each run has a fresh session ID and owner `nightshift`. A failed second step leaves the investigation available on disk.
- `.nightshift/execution.jsonl`: append-only UTC timestamps, run IDs, events and checkpoint record IDs. Logs omit raw provider errors and message content.

Keep `.env`, `.nightshift/` and `.omega/` private. All are ignored by Git. State contains model-generated text; do not put credentials in incident data. Existing Omega chat state is not used.

## Omega references

The project pins [Future AGI Omega](https://github.com/future-agi/omega) packages at 1.8.3. [Cookbook 39](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/39-crash-safe-workflow/index.mjs) informed the checkpoint before the next step; [41](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/41-nightly-scheduled-agent/index.mjs) informed recording completion only after success. [45](https://github.com/future-agi/omega/blob/v1.0.1/examples/cookbook/45-triage-handoff-desk/index.mjs) shows Omega's native handoff routing. Automatic resumption, scheduling, code changes, fix validation and morning reports are outside Phase 1.
