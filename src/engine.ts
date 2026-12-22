import { join } from 'node:path';
import { AgentWorkflowRunner, defineWorkflow, FileOmegaDurableTaskJournalStore, toolStep } from '@future-agi/omega-core';
import { createOmega, tool } from '@future-agi/omega-sdk';
import { caseActions, repairActions, RecoveryError, type RunStore } from './durability.js';

const nodes = ['traffic', 'detection', ...caseActions] as const;
type Step = typeof nodes[number] | typeof repairActions[number] | 'report';

// The graph drives execution, not just logging. Each tool wraps a receipt-aware
// controller operation. No workflow tools are registered on the model agents.
export async function runGraph(store: RunStore, actions: Record<Step, () => Promise<void>>, pause: boolean) {
  const { state } = store;
  // Keep the original graph identity and edges for pre-upgrade paused runs.
  const steps: Step[] = nodes.filter(n => state.version !== 1 || (n !== 'replay' && n !== 'investigation'));
  if (state.version === 3) steps.push(...repairActions);
  steps.push('report');
  const graph = defineWorkflow({
    name: 'Nightshift investigation', id: `nightshift-v${state.version}`,
    steps: steps.map(name => toolStep(name, tool({
      name, description: `Run the ${name} stage`, inputSchema: { type: 'object', additionalProperties: false },
      annotations: { idempotent: true },
      async execute() {
        await actions[name]();
        return { stage: name };
      },
    }), { arguments: {} })),
  });
  const { runtime } = createOmega({ tools: graph.tools });
  const runner = new AgentWorkflowRunner({
    runtime, durability: 'sync',
    journal: { runId: state.runId, store: new FileOmegaDurableTaskJournalStore(join(store.runtime, 'omega.jsonl')) },
    ...(pause && { breakpoints: { after: ['diagnosis'] } }),
    async onCheckpoint(checkpoint) {
      if (checkpoint.phase === 'failed') return; // retain the preceding resumable boundary
      state.checkpoint = checkpoint;
      await store.save();
    },
  });
  const checkpoint = state.checkpoint;
  const result = checkpoint
    ? await runner.resume(graph.workflow, { input: checkpoint.state.input! }, { checkpoint })
    : await runner.run(graph.workflow, { input: { runId: state.runId } });
  if (result.status === 'waiting' && pause) return 'paused';
  if (result.status !== 'succeeded' || !store.done('report')) throw new RecoveryError('Workflow stopped. Check the private run checkpoint.');
  return 'finished';
}
