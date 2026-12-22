import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createProviderFromModel, OMEGA_HANDOFF_TOOL_NAME, ReActParseError, withTextToolCalling, type ModelProvider } from '@future-agi/omega-core';
import { agent } from '@future-agi/omega-sdk';
import { z } from 'zod';

const exec = promisify(execFile);
export class ProviderError extends Error {}

// Read only the CLI's public status report. Ignore account information and masked previews.
const statusSchema = z.object({
  vendors: z.array(z.object({ vendor: z.string(), source: z.string(), authMode: z.string().optional() })),
  oneKeyGateway: z.object({ configured: z.boolean() }).optional(),
});

export function requireOAuth(status: unknown) {
  const { vendors, oneKeyGateway } = statusSchema.parse(status);
  const oauth = vendors.some(v => v.vendor === 'openai' && v.source === 'store' && v.authMode === 'oauth');
  if (!oauth || oneKeyGateway?.configured) {
    throw new ProviderError('Expected stored Omega OpenAI OAuth without a gateway override. Check omega auth status.');
  }
}

// `openai:` in createProviderFromModel requires a separate API key. Delegate text
// generation to the official CLI instead; the SDK still owns routing and validation.
export type OmegaDispatch = (agent: string, invoke: () => Promise<string>, signal?: AbortSignal) => Promise<string>;

export function cliProvider(source: NodeJS.ProcessEnv, dispatch?: OmegaDispatch, executable = 'omega'): ModelProvider {
  const env: NodeJS.ProcessEnv = { ...source, OMEGA_TELEMETRY: '0', OMEGA_FI_TRACING: 'off' };
  delete env.OPENAI_API_KEY;
  delete env.OPENAI_BASE_URL;
  return cliTextTools({
    id: 'omega-cli:openai',
    supports: ['text'],
    async generate({ agent: current, messages, signal }) {
      // Never run the CLI against the project's existing .omega/ workspace.
      const cwd = await mkdtemp(join(tmpdir(), 'nightshift-omega-'));
      try {
        const options = { cwd, env, signal, timeout: 60_000, encoding: 'utf8' as const };
        const status = await exec(executable, ['auth', 'status', '--json'], options);
        requireOAuth(JSON.parse(status.stdout));
        const instructions = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
        const input = messages.filter(m => m.role !== 'system');
        const { spec } = agent({ name: current.name, instructions, model: 'openai', tools: [] });
        await writeFile(join(cwd, 'agent.json'), JSON.stringify(spec), { mode: 0o600 });
        const invoke = async () => {
          const { stdout } = await exec(executable, [
            'run', '--backend', 'openai', '--spec', 'agent.json', '--input', JSON.stringify(input),
            '--no-mcp', '--no-learned-skills', '--no-route-policy', '--no-context-repair-policy',
          ], options);
          return stdout.trim();
        };
        return { content: dispatch ? await dispatch(current.id, invoke, signal) : await invoke() };
      } catch (error) {
        if (error instanceof ProviderError) throw error;
        // execFile errors include arguments and CLI output. Do not forward them.
        const diagnostic = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
        if (/EACCES|EPERM|read-only file system|mkdir/i.test(diagnostic)) {
          throw new ProviderError('Omega CLI could not access its runtime directory.');
        }
        if (/401|403|expired|unauthorized/i.test(diagnostic)) throw new ProviderError('Omega CLI authorization failed.');
        if (/429|usage limit/i.test(diagnostic)) throw new ProviderError('Omega CLI reported a usage limit.');
        if (/fetch failed|ENOTFOUND|EAI_AGAIN|ECONN|timed out/i.test(diagnostic)) {
          throw new ProviderError('Omega CLI could not reach the provider.');
        }
        throw new ProviderError('Omega CLI failed. Check omega --version, OAuth login and model selection.');
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    },
  });
}

export function cliTextTools(provider: ModelProvider): ModelProvider {
  const handoff = withTextToolCalling({
    id: provider.id, supports: provider.supports,
    async generate(request) {
      const response = await provider.generate(request);
      const text = response.content;
      // Omega uses the first action in text. Reject ambiguous handoffs before
      // dispatch instead of approving just part of a multi-action response.
      if (typeof text === 'string' && request.agent.id === 'investigator') {
        const lines = text.split('\n').map(line => line.trim());
        if (lines.filter(line => /^Action:/i.test(line)).length > 1
          || lines.filter(line => /^Action Input:/i.test(line)).length > 1) {
          throw new ReActParseError('too_many_steps', text.length);
        }
      }
      return response;
    },
  }, {
    maxParseRetries: 0,
    promptTemplate: [
      'Tools available through the caller:\n{tools}',
      'Request the available tool by returning exactly these two lines, with actual JSON arguments:',
      'Action: {tool_names}',
      'Action Input: <JSON object>',
    ].join('\n'),
  });
  return {
    ...handoff,
    async generate(request) {
      try {
        return await handoff.generate(request);
      } catch (error) {
        // One correction for malformed handoff syntax only, before dispatch.
        // Do not echo untrusted output, retry a tool, or retry the whole run.
        if (request.agent.id !== 'investigator' || request.tools.length !== 1 || request.tools[0]?.name !== OMEGA_HANDOFF_TOOL_NAME
          || !(error instanceof ReActParseError) || !['invalid_action_input', 'too_many_steps'].includes(error.code)) throw error;
        request.signal?.throwIfAborted();
        return handoff.generate({ ...request, messages: [...request.messages, {
          role: 'user', content: 'The handoff did not parse. Return one Action and one Action Input containing a single JSON object.',
        }] });
      }
    },
  };
}

export function liveProvider(env: NodeJS.ProcessEnv = process.env): ModelProvider {
  const model = env.NIGHTSHIFT_MODEL?.trim() || 'omega-cli:openai';
  if (model === 'omega-cli:openai') return cliProvider(env);
  if (model.startsWith('ollama:') && model.slice(7).trim()) {
    return createProviderFromModel(model, { env: {}, retry: false });
  }
  if (model.startsWith('groq:') && model.slice(5).trim()) {
    const key = env.GROQ_API_KEY?.trim();
    if (!key) throw new ProviderError('Groq requires GROQ_API_KEY. Check your free-plan limits before use.');
    return createProviderFromModel(model, { env: { GROQ_API_KEY: key }, retry: false });
  }
  throw new ProviderError('Set NIGHTSHIFT_MODEL to omega-cli:openai, ollama:<model> or groq:<model>.');
}
