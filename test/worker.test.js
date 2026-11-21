import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { executeIsolated } from '../src/worker/executor.js';

async function execute(code, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pi-worker-test-'));
  try {
    return await executeIsolated(code, { root, uid: process.getuid(), gid: process.getgid(), timeoutMs: 2000, ...options });
  } finally { await rm(root, { recursive: true, force: true }); }
}

test('job computes and writes only its own scratch files without inherited secrets', async () => {
  process.env.PI_TEST_SECRET = 'must-not-inherit';
  const response = await execute("import fs from 'node:fs'; fs.writeFileSync('result.txt', '42'); console.log(fs.readFileSync('result.txt','utf8')); console.log(process.env.PI_TEST_SECRET)");
  assert.equal(response.exitCode, 0);
  assert.match(response.output, /42\nundefined/);
  delete process.env.PI_TEST_SECRET;
});

test('job cannot read host files, spawn processes, use workers or access network', async () => {
  for (const code of [
    "import fs from 'node:fs'; fs.readFileSync('/etc/passwd')",
    "import cp from 'node:child_process'; cp.execSync('id')",
    "import {Worker} from 'node:worker_threads'; new Worker('console.log(1)',{eval:true})",
    "await fetch('https://example.com')",
  ]) {
    const response = await execute(code);
    assert.notEqual(response.exitCode, 0);
    assert.match(response.output, /ERR_ACCESS_DENIED|permission|fetch failed/i);
  }
});

test('infinite and verbose jobs are bounded', async () => {
  const timeout = await execute('while(true){}', { timeoutMs: 100 });
  assert.equal(timeout.timedOut, true);
  const verbose = await execute("console.log('x'.repeat(100000))");
  assert.equal(verbose.truncated, true); assert(verbose.output.length <= 16000);
});
