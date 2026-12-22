import { spawn } from 'node:child_process';

export class IsolationError extends Error {}
export class WorkerTimeout extends Error {}
export class WorkerRateLimit extends Error {}

// The caller cannot supply a program, shell, inherited environment, or command
// string. Bubblewrap's PID namespace and parent-death signal also cover children.
export const isolation = [
  '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
  '--clearenv', '--cap-drop', 'ALL', '--dev', '/dev', '--tmpfs', '/tmp',
  '--setenv', 'NIGHTSHIFT_CHILD', '1', '--chdir', '/workspace',
];

export type CommandResult = { code: number | null; stdout: string; rateLimited?: boolean };
export function isolated(args: string[], timeoutMs: number, input = ''): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/bwrap', args, { env: {}, cwd: '/', stdio: ['pipe', 'pipe', 'pipe'] });
    // Classify quota failures without retaining or exposing diagnostic text.
    let rateLimited = false;
    child.stderr.on('data', chunk => {
      if (/\b429\b|rate.limit|usage limit|quota exceeded/i.test(String(chunk))) rateLimited = true;
    });
    const timer = setTimeout(() => {
      expired = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    let expired = false;
    let overflow = false;
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length + chunk.length > 256_000) {
        overflow = true;
        child.kill('SIGKILL');
      } else stdout += chunk;
    });
    child.stdin.on('error', () => { /* early exit is classified by close */ });
    child.stdin.end(input);
    child.once('error', () => {
      clearTimeout(timer);
      reject(new IsolationError('Bubblewrap is unavailable. Install /usr/bin/bwrap with user namespaces enabled.'));
    });
    child.once('close', code => {
      clearTimeout(timer);
      if (expired || code === 143) reject(new WorkerTimeout('Execution timed out.'));
      else if (overflow) reject(new Error('Output exceeded limit.'));
      else resolve({ code, stdout, ...(rateLimited && { rateLimited }) });
    });
  });
}
