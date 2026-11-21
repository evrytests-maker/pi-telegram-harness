import { spawn } from 'node:child_process';
import { mkdtemp, chown, rm } from 'node:fs/promises';
import { join } from 'node:path';

export async function executeIsolated(code, { root = '/workspace', timeoutMs = 8000, uid = 10001, gid = 10001 } = {}) {
  const job = await mkdtemp(join(root, 'job-'));
  await chown(job, uid, gid);
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [
        '--permission', `--allow-fs-read=${job}`, `--allow-fs-write=${job}`,
        '--disable-proto=throw', '--max-old-space-size=64', '--input-type=module', '-e', code,
      ], { cwd: job, uid, gid, env: { LANG: 'C.UTF-8' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      let output = ''; let timedOut = false; let truncated = false;
      const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ } };
      const timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
      const collect = (chunk) => {
        if (output.length + chunk.length > 16000) { truncated = true; kill(); }
        output = (output + chunk.toString('utf8')).slice(0, 16000);
      };
      child.stdout.on('data', collect); child.stderr.on('data', collect);
      child.once('error', (error) => { clearTimeout(timer); reject(error); });
      child.once('close', (exitCode) => {
        clearTimeout(timer); kill(); resolve({ output, exitCode, timedOut, truncated });
      });
    });
  } finally { await rm(job, { recursive: true, force: true }); }
}
