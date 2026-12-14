import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiSession, PiSessionManager, PI_TOOL_NAMES } from '../src/worker/pi-session.js';
import { killJobProcesses } from '../src/worker/job-processes.js';
import { manageToolChild } from '../src/worker/pi-tool-process.js';
import { assertOnlyExpectedGroups } from '../src/worker/group-guard.js';
import { allowedPiTools, createPiTools } from '../src/pi-tools.js';
import { WorkerClient } from '../src/worker-client.js';
import { loadConfig } from '../src/config.js';
import { loadToolInstructions } from '../src/tool-instructions.js';

const text = (result) => result.content.filter((item) => item.type === 'text').map((item) => item.text).join('\n');
async function fixture(allowed = PI_TOOL_NAMES) {
  const root = await mkdtemp(join(tmpdir(), 'pi-standard-tools-test-'));
  const session = await PiSession.create({ root, allowed, uid: process.getuid(), gid: process.getgid(),
    allowSharedUidForTests: true, defaultTimeoutMs: 2000, maxTimeoutMs: 2000 });
  return { root, session };
}

test('official Pi tools share write → edit → read → grep/find/ls → bash workspace and clean it', async () => {
  const { root, session } = await fixture();
  process.env.PI_TEST_SECRET = 'must-not-inherit';
  process.env.HTTPS_PROXY = 'http://egress-proxy:3128';
  try {
    await session.execute('write', { path: 'notes/result.txt', content: 'alpha\nbeta\n' });
    const edited = await session.execute('edit', { path: 'notes/result.txt', edits: [{ oldText: 'alpha', newText: 'gamma' }] });
    assert.match(text(edited), /Successfully replaced 1 block/);
    assert.match(text(await session.execute('read', { path: 'notes/result.txt' })), /gamma\nbeta/);
    assert.match(text(await session.execute('grep', { pattern: 'gamma', path: 'notes' })), /result\.txt.*gamma/);
    assert.match(text(await session.execute('grep', { pattern: 'gamma', path: 'notes/result.txt' })), /result\.txt.*gamma/);
    assert.match(text(await session.execute('find', { pattern: '*.txt', path: 'notes' })), /result\.txt/);
    assert.match(text(await session.execute('ls', { path: 'notes' })), /result\.txt/);
    const bash = await session.execute('bash', { command: 'cat notes/result.txt && printf "\\nSECRET=%s\\nPROXY=%s" "${PI_TEST_SECRET:-unset}" "${HTTPS_PROXY:-unset}"', timeout: 2 });
    assert.match(text(bash), /gamma\nbeta\n+SECRET=unset\nPROXY=http:\/\/egress-proxy:3128/);
    assert.equal(bash.structuredContent.exit_code, 0);
    await assert.rejects(session.execute('bash', { command: 'sleep 2', timeout: 0.1 }), /timed out/i);
  } finally {
    const workspace = session.root;
    await session.close();
    assert.equal(existsSync(workspace), false);
    await rm(root, { recursive: true, force: true });
    delete process.env.PI_TEST_SECRET;
    delete process.env.HTTPS_PROXY;
  }
});

test('worker allowlist rejects bash/write and file tools reject traversal and symlinks', async () => {
  const { root, session } = await fixture(['read', 'grep', 'find', 'ls']);
  try {
    await assert.rejects(session.execute('bash', { command: 'true' }), /not allowed/);
    await assert.rejects(session.execute('write', { path: 'x', content: 'x' }), /not allowed/);
    await assert.rejects(session.execute('read', { path: '../../../etc/passwd' }), /escapes sandbox/);
    await assert.rejects(session.execute('find', { pattern: '*', path: '/etc' }), /escapes sandbox/);
    await symlink('/etc/passwd', join(session.root, 'leak'));
    await assert.rejects(session.execute('read', { path: 'leak' }), /Symbolic links/);
  } finally { await session.close(); await rm(root, { recursive: true, force: true }); }
});

test('session manager applies its independent hard cap and closes unknown sessions idempotently', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-session-manager-test-'));
  const manager = new PiSessionManager({ root, serverAllowed: ['read'], allowSharedUidForTests: true });
  try {
    const created = await manager.create(PI_TOOL_NAMES);
    assert.deepEqual(created.tools, ['read']);
    await assert.rejects(manager.get(created.id).execute('bash', { command: 'true' }), /not allowed/);
    await manager.close(created.id); await manager.close(created.id);
  } finally { await manager.closeAll(); await rm(root, { recursive: true, force: true }); }
});

test('production sessions reject implicit/shared identities; non-root tests require explicit opt-in', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-identity-test-'));
  try {
    if (process.getuid() !== 0) {
      await assert.rejects(PiSession.create({ root, allowed: ['read'], uid: 20000, gid: 20000 }), /require root/);
      await assert.rejects(PiSession.create({ root, allowed: ['read'], uid: process.getuid() + 1,
        gid: process.getgid(), allowSharedUidForTests: true }), /restricted to explicit non-root tests/);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('production manager allocates different UIDs and bash cannot read a sibling session', {
  skip: process.getuid() !== 0 ? 'requires root to allocate production UIDs' : false,
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-production-isolation-test-'));
  await chmod(root, 0o711); // Production child identities must be able to traverse the fixture parent.
  const manager = new PiSessionManager({ root, defaultTimeoutMs: 2000, maxTimeoutMs: 2000 });
  try {
    const first = await manager.create(PI_TOOL_NAMES); const second = await manager.create(PI_TOOL_NAMES);
    const a = manager.get(first.id); const b = manager.get(second.id);
    assert.notEqual(a.uid, b.uid);
    await b.execute('write', { path: 'private.txt', content: 'SIBLING_MARKER' });
    const result = await a.execute('bash', { command: `cat ${b.root}/private.txt`, timeout: 1 });
    assert.notEqual(result.structuredContent.exit_code, 0);
    assert.doesNotMatch(text(result), /SIBLING_MARKER/);
  } finally { await manager.closeAll(); await rm(root, { recursive: true, force: true }); }
});

test('symlink replacement race never reads an outside-workspace marker', async () => {
  const { root, session } = await fixture(['read']);
  const outside = join(root, 'outside.txt');
  const link = join(session.root, 'race'); const replacement = join(session.root, 'replacement');
  await writeFile(outside, 'OUTSIDE_WORKSPACE_MARKER');
  const racer = spawn('/bin/bash', ['-c', `while :; do printf regular > ${replacement}; mv -Tf ${replacement} ${link}; ln -s ${outside} ${replacement}; mv -Tf ${replacement} ${link}; done`],
    { detached: true, stdio: 'ignore' });
  try {
    for (let i = 0; i < 20; i++) {
      try {
        const result = await session.execute('read', { path: 'race' });
        assert.doesNotMatch(text(result), /OUTSIDE_WORKSPACE_MARKER/);
      } catch (error) {
        assert.doesNotMatch(error.message, /OUTSIDE_WORKSPACE_MARKER/);
      }
    }
  } finally {
    try { process.kill(-racer.pid, 'SIGKILL'); } catch {}
    await session.close(); await rm(root, { recursive: true, force: true });
  }
});

test('FIFO and oversized sparse files fail promptly without blocking or reading them fully', async () => {
  const { root, session } = await fixture(['read', 'write', 'bash', 'ls']);
  try {
    await session.execute('bash', { command: 'mkfifo gate && truncate -s 2097152 huge', timeout: 1 });
    const started = Date.now();
    await assert.rejects(session.execute('read', { path: 'gate' }), /regular file/);
    assert(Date.now() - started < 2000);
    await assert.rejects(session.execute('read', { path: 'huge' }), /read limit/);
    assert.match(text(await session.execute('ls', { path: '.' })), /gate/);
    await assert.rejects(session.execute('write', { path: 'gate', content: 'not written' }));
  } finally { await session.close(); await rm(root, { recursive: true, force: true }); }
});

test('abort cancels a running tool and cleanup kills descendants in a different process group', async () => {
  const { root, session } = await fixture(['bash']);
  let child;
  let descendant;
  try {
    const controller = new AbortController();
    const pending = session.execute('bash', { command: 'sleep 30', timeout: 30 }, controller.signal);
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(pending, /aborted/i);

    const pidFile = join(root, 'descendant.pid');
    child = spawn('/bin/bash', ['-c', `setsid bash -c 'echo $$ > ${pidFile}; exec sleep 30'; sleep 30`],
      { detached: true, stdio: 'ignore' });
    for (let i = 0; i < 100 && !descendant; i++) {
      try { descendant = Number(await readFile(pidFile, 'utf8')); }
      catch { await new Promise((resolve) => setTimeout(resolve, 10)); }
    }
    assert(Number.isSafeInteger(descendant) && descendant > 1);
    assert.equal(await killJobProcesses({ uid: process.getuid(), rootPid: child.pid, sharedUidForTests: true }), true);
    let alive = true;
    try {
      const status = await readFile(`/proc/${descendant}/status`, 'utf8');
      alive = !/^State:\s+Z/m.test(status);
    } catch { alive = false; }
    assert.equal(alive, false);
  } finally {
    if (descendant) { try { process.kill(descendant, 'SIGKILL'); } catch {} }
    if (child?.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    await session.close(); await rm(root, { recursive: true, force: true });
  }
});

test('termination deadline rejects without close, uses immediate fallback and retries failed cleanup', async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter(); child.stderr = new EventEmitter(); child.pid = 424242;
  let kills = 0; let cleanups = 0;
  const started = Date.now();
  await assert.rejects(manageToolChild({
    child, job: { uid: process.getuid(), rootPid: child.pid, sharedUidForTests: true },
    timeoutMs: 20, terminationMs: 40, cleanupTimeoutMs: 20,
    killRoot: () => { kills++; },
    cleanupFn: async () => { cleanups++; throw new Error('injected /proc failure'); },
  }), (error) => error.code === 'SANDBOX_CLEANUP_FAILED');
  assert(Date.now() - started < 500);
  assert(kills >= 2);
  assert(cleanups >= 2, 'rejected cleanup must not be cached');
});

test('cleanup failure taints a session and rejected close remains retryable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-taint-test-'));
  const failure = new Error('injected cleanup failure'); failure.code = 'SANDBOX_CLEANUP_FAILED';
  const tainted = await PiSession.create({ root, allowed: ['read'], uid: process.getuid(), gid: process.getgid(),
    allowSharedUidForTests: true, toolRunner: async () => { throw failure; } });
  let closeAttempts = 0;
  const retryable = await PiSession.create({ root, allowed: ['read'], uid: process.getuid(), gid: process.getgid(),
    allowSharedUidForTests: true, processCleaner: async () => {
      closeAttempts++;
      if (closeAttempts === 1) throw new Error('injected close failure');
      return true;
    } });
  try {
    await assert.rejects(tainted.execute('read', { path: 'x' }), /injected cleanup failure/);
    assert.equal(tainted.tainted, true);
    assert.equal(tainted.closed, true);
    await assert.rejects(tainted.execute('read', { path: 'x' }), /closed/);
    await tainted.close();

    await assert.rejects(retryable.close(), /injected close failure/);
    await retryable.close();
    assert.equal(closeAttempts, 2);
  } finally {
    await tainted.close(); await retryable.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('child group guard accepts only empty/expected groups and rejects inherited root groups', () => {
  assert.doesNotThrow(() => assertOnlyExpectedGroups(20000, []));
  assert.doesNotThrow(() => assertOnlyExpectedGroups(20000, [20000]));
  assert.throws(() => assertOnlyExpectedGroups(20000, [20000, 0]), /unexpected supplementary groups/);
  assert.throws(() => assertOnlyExpectedGroups(20000, [20000, 20000]), /unexpected supplementary groups/);
  assert.throws(() => assertOnlyExpectedGroups(20000, [0]), /unexpected supplementary groups/);
  assert.throws(() => assertOnlyExpectedGroups(Number.NaN, []), /unexpected supplementary groups/);
});

test('PiSession readFile reads binary files safely, rejects escapes/symlinks, and manager reuses sessions across turns', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-readfile-test-'));
  const manager = new PiSessionManager({ root, serverAllowed: PI_TOOL_NAMES, maxSessions: 1, allowSharedUidForTests: true });
  try {
    const first = await manager.create(PI_TOOL_NAMES);
    assert.equal(first.reused, false);
    const session = manager.get(first.id);
    await session.execute('bash', { command: 'printf "\\x89PNG\\r\\n\\x1a\\nhello" > image.png', timeout: 2 });

    // Reusing the same session ID keeps files intact across turns.
    const reused = await manager.create(PI_TOOL_NAMES, first.id);
    assert.equal(reused.id, first.id);
    assert.equal(reused.reused, true);

    const file = await session.readFile('image.png');
    assert.equal(file.filename, 'image.png');
    assert.equal(file.size, 13);
    assert.deepEqual(Buffer.from(file.contentBase64, 'base64'), Buffer.from('\x89PNG\r\n\x1a\nhello', 'binary'));

    await assert.rejects(session.readFile('../outside.txt'), /escapes sandbox/);
    await symlink('/etc/passwd', join(session.root, 'sym'));
    await assert.rejects(session.readFile('sym'), /Symbolic links/);

    // Creating a new session when maxSessions=1 evicts the oldest idle session cleanly.
    const second = await manager.create(PI_TOOL_NAMES);
    assert.notEqual(second.id, first.id);
    assert.equal(existsSync(session.root), false);
  } finally {
    await manager.closeAll();
    await rm(root, { recursive: true, force: true });
  }
});

test('both roles receive identical isolated task tools and adapter always closes remote session', async () => {
  const config = loadConfig({ TELEGRAM_BOT_TOKEN: '123456:abcdefghijklmnopqrstuvwxyz', ADMIN_IDS: '1', ALLOWED_CHAT_IDS: '-1', LLM_API_KEY: 'test', WORKER_TOKEN: 'x'.repeat(64) });
  assert.deepEqual(allowedPiTools(config, false), PI_TOOL_NAMES);
  assert.deepEqual(allowedPiTools(config, true), PI_TOOL_NAMES);
  const calls = [];
  const worker = {
    createPiSession: async (allowed) => ({ id: 'remote', tools: allowed }),
    executePiTool: async (...args) => { calls.push(args); return { content: [{ type: 'text', text: 'remote result' }] }; },
    closePiSession: async (id) => { calls.push(['close', id]); return {}; },
  };
  const pi = await createPiTools({ worker, instructions: loadToolInstructions(config), allowed: allowedPiTools(config) });
  assert.deepEqual(pi.tools.map((tool) => tool.name), PI_TOOL_NAMES);
  assert.equal(text(await pi.tools.find((tool) => tool.name === 'read').execute('call', { path: 'x' })), 'remote result');
  assert.equal(pi.tools.find((tool) => tool.name === 'read').description, loadToolInstructions(config).read.description);
  await pi.close(); await pi.close();
  assert.deepEqual(calls.at(-1), ['close', 'remote']);
  assert.equal(calls.filter((call) => call[0] === 'close').length, 1);
});

test('WorkerClient runs OCR/vision and Pi queues concurrently without head-of-line blocking, forbids redirects, and drains error bodies', async () => {
  const order = [];
  let releaseFirstOcr;
  const firstOcrGate = new Promise((r) => { releaseFirstOcr = r; });
  let firstOcrStarted;
  const startedGate = new Promise((r) => { firstOcrStarted = r; });
  let canceledErrors = 0;

  const client = new WorkerClient({
    WORKER_URL: 'http://sandbox:8080',
    WORKER_TOKEN: 'x'.repeat(64),
    OCR_MAX_QUEUE: 2,
    OCR_TIMEOUT_MS: 5000,
    SANDBOX_ENABLED: true,
    SANDBOX_TIMEOUT_MS: 8000,
    PI_SESSION_MAX: 4,
  }, {
    fetchImpl: async (url, opts) => {
      assert.equal(opts.redirect, 'error');
      const path = new URL(url).pathname;
      if (path === '/ocr' && order.length === 0) {
        order.push('ocr-1-start');
        firstOcrStarted();
        await firstOcrGate;
        order.push('ocr-1-end');
        return { ok: true, json: async () => ({ text: '1', confidence: 90 }) };
      }
      if (path === '/pi/close') {
        order.push('pi-error');
        return { ok: false, status: 503, body: { cancel: async () => { canceledErrors++; } } };
      }
      order.push(path);
      return { ok: true, json: async () => ({ ok: true, path }) };
    },
  });

  // Fill OCR queue completely (OCR_MAX_QUEUE=2)
  const ocr1 = client.ocr(Buffer.from('a'));
  await startedGate;
  const ocr2 = client.ocr(Buffer.from('b'));
  // Third OCR is rejected because OCR queue is full
  await assert.rejects(client.ocr(Buffer.from('c')), /Очередь OCR/);
  // Pi request runs CONCURRENTLY with in-flight ocr1 without waiting for OCR to finish!
  const piReq = client.createPiSession(['read']);
  await piReq;
  assert.deepEqual(order, ['ocr-1-start', '/pi/session']);
  releaseFirstOcr();
  await Promise.all([ocr1, ocr2]);
  assert.deepEqual(order, ['ocr-1-start', '/pi/session', 'ocr-1-end', '/ocr']);

  // Error response body is canceled on non-2xx
  await assert.rejects(client.closePiSession('bad'), /503/);
  assert.equal(canceledErrors, 1);
});

test('WorkerClient splices aborted queued requests, supports prepareVision and forwards privileged option', async () => {
  const seen = [];
  let releaseOcr1;
  const ocr1Gate = new Promise((r) => { releaseOcr1 = r; });
  let ocr1Started;
  const ocr1StartedGate = new Promise((r) => { ocr1Started = r; });

  const client = new WorkerClient({
    WORKER_URL: 'http://sandbox:8080',
    WORKER_TOKEN: 'x'.repeat(64),
    OCR_MAX_QUEUE: 2,
    OCR_TIMEOUT_MS: 5000,
    SANDBOX_ENABLED: true,
    SANDBOX_TIMEOUT_MS: 8000,
    PI_SESSION_MAX: 4,
  }, {
    fetchImpl: async (url, opts) => {
      const path = new URL(url).pathname;
      const body = opts.headers['content-type'] === 'application/json' ? JSON.parse(opts.body) : opts.body;
      seen.push({ path, body });
      if (path === '/ocr' && seen.filter((s) => s.path === '/ocr').length === 1) {
        ocr1Started();
        await ocr1Gate;
        return { ok: true, json: async () => ({ text: 'ok', confidence: 90 }) };
      }
      if (path === '/vision-prepare') {
        if (body.mimeType === 'image/svg+xml') return { ok: false, status: 400 };
        return { ok: true, json: async () => ({ data: body.imageBase64, mimeType: 'image/jpeg' }) };
      }
      return { ok: true, json: async () => ({ id: 's1', tools: body.allowed }) };
    },
  });

  // Aborting a queued OCR request removes it immediately and frees pending slot
  const ocr1 = client.ocr(Buffer.from('1'));
  await ocr1StartedGate;
  const abortQueued = new AbortController();
  const ocr2 = client.ocr(Buffer.from('2'), abortQueued.signal);
  assert.equal(client.ocrPending, 2);
  abortQueued.abort(new Error('cancelled while queued'));
  await assert.rejects(ocr2, /cancelled while queued/);
  assert.equal(client.ocrPending, 1, 'pending counter must decrement immediately on queued abort');

  // prepareVision succeeds via OCR/vision slot (both options object and string mimeType) and returns null on invalid input/400
  const visionPromise = client.prepareVision(Buffer.from('fake-jpg'), { mimeType: 'image/jpeg' });
  releaseOcr1();
  const [, prepared] = await Promise.all([ocr1, visionPromise]);
  assert.deepEqual(prepared, { type: 'image', data: Buffer.from('fake-jpg').toString('base64'), mimeType: 'image/jpeg' });
  assert.deepEqual(
    await client.prepareVision(Buffer.from('fake-png'), 'image/png'),
    { type: 'image', data: Buffer.from('fake-png').toString('base64'), mimeType: 'image/jpeg' },
  );
  assert.equal(seen.filter((s) => s.path === '/ocr').length, 1, 'aborted queued OCR must never be fetched');
  assert.equal(await client.prepareVision(Buffer.from('<svg/>'), { mimeType: 'image/svg+xml' }), null);
  assert.equal(await client.prepareVision(Buffer.alloc(0)), null);

  // createPiSession supports both legacy (allowed, sessionId) and ({ privileged })
  await client.createPiSession(['read'], 'legacy-id');
  await client.createPiSession(['read'], { privileged: true });
  await client.createPiSession(['read'], 'staff-id', { privileged: true });
  const piBodies = seen.filter((s) => s.path === '/pi/session').map((s) => s.body);
  assert.deepEqual(piBodies, [
    { allowed: ['read'], sessionId: 'legacy-id' },
    { allowed: ['read'], privileged: true },
    { allowed: ['read'], sessionId: 'staff-id', privileged: true },
  ]);
});

test('native Pi find/grep enforce path normalization, truncation details, and glob flag-injection defense', async () => {
  const { root, session } = await fixture(['write', 'find', 'grep', 'read']);
  try {
    await session.execute('write', { path: 'sub/deep/a.txt', content: `needle ${'x'.repeat(650)}\nneedle second\n` });
    await session.execute('write', { path: 'sub/deep/b.txt', content: 'other\n' });
    await symlink('/etc/passwd', join(session.root, 'sub/sym'));

    // find path pattern normalization (sub/deep/*.txt -> **/sub/deep/*.txt)
    const foundPath = await session.execute('find', { pattern: 'sub/deep/*.txt' });
    assert.match(text(foundPath), /sub\/deep\/a\.txt/);
    assert.match(text(foundPath), /sub\/deep\/b\.txt/);

    // find limit details from native Pi createFindTool
    const limitedFind = await session.execute('find', { pattern: '*.txt', path: 'sub/deep', limit: 1 });
    assert.equal(limitedFind.details?.resultLimitReached, 1);

    // find rejects symlinks & escapes cleanly
    await assert.rejects(session.execute('find', { pattern: '*', path: 'sub/sym' }), /Symbolic links/);
    await assert.rejects(session.execute('find', { pattern: '*', path: '../../etc' }), /escapes sandbox/);

    // grep uses native Pi truncateLine + matchLimitReached details
    const grepLimited = await session.execute('grep', { pattern: 'needle', path: 'sub/deep', limit: 1 });
    assert.equal(grepLimited.details?.matchLimitReached, 1);
    assert.equal(grepLimited.details?.linesTruncated, true);
    assert.match(text(grepLimited), /\[truncated\]/);

    // grep --glob flag injection (--glob=--pre=...) must not execute flags or crash rg
    const grepGlobInjection = await session.execute('grep', { pattern: 'needle', path: 'sub/deep', glob: '--pre=false' });
    assert.match(text(grepGlobInjection), /No matches found/);
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('bash applies ulimit caps, preserves multiline quotes/exit codes, and sanitizes fullOutputPath', async () => {
  const { root, session } = await fixture(['bash', 'read']);
  try {
    // Verify ulimits (-f, -t, -n), multiline heredoc, quotes, and exit code preservation
    const limits = await session.execute('bash', {
      command: `cat <<'EOF'\nquoted 'single' "double"\nEOF\nprintf "F=%s T=%s N=%s\\n" "$(ulimit -f)" "$(ulimit -t)" "$(ulimit -n)"\nexit 7`,
      timeout: 2,
    });
    assert.equal(limits.structuredContent.exit_code, 7);
    const out = text(limits);
    assert.match(out, /quoted 'single' "double"/);
    const match = /F=(\d+) T=(\d+) N=(\d+)/.exec(out);
    assert(match, `expected ulimit values in output: ${out}`);
    assert(Number(match[1]) <= 32768);
    assert(Number(match[2]) <= 15);
    assert(Number(match[3]) <= 64);

    // Verify truncated bash output sanitizes absolute workspace path in content & details.fullOutputPath
    const big = await session.execute('bash', {
      command: `python3 -c 'print(("0123456789abcdef" * 4 + "\\n") * 1200)'`,
      timeout: 2,
    });
    assert.equal(big.structuredContent.exit_code, 0);
    assert(typeof big.details?.fullOutputPath === 'string');
    assert.match(big.details.fullOutputPath, /^pi-bash-[0-9a-f]+\.log$/);
    assert(!big.details.fullOutputPath.includes(session.root));
    assert(!text(big).includes(session.root));
    assert(!text(big).includes('/workspace/pi-session-'));
    // Relative sanitized log filename can be read back with read tool
    const logContent = await session.execute('read', { path: big.details.fullOutputPath, limit: 2 });
    assert.match(text(logContent), /0123456789abcdef/);
  } finally {
    await session.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('PiSessionManager requires exact tool-set match on reuse and protects privileged sessions from eviction', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-privileged-test-'));
  const manager = new PiSessionManager({
    root, serverAllowed: PI_TOOL_NAMES, maxSessions: 2, allowSharedUidForTests: true,
  });
  try {
    const broad = await manager.create(['read', 'bash'], { privileged: true });
    // Subset request MUST NOT reuse broader session
    const subset = await manager.create(['read'], broad.id);
    assert.equal(subset.reused, false);
    assert.notEqual(subset.id, broad.id);
    assert.deepEqual(subset.tools, ['read']);

    // At maxSessions=2 (1 privileged + 1 non-privileged), new session evicts non-privileged first!
    const third = await manager.create(['ls'], { privileged: true });
    assert.equal(manager.sessions.has(broad.id), true, 'privileged session must be preserved');
    assert.equal(manager.sessions.has(subset.id), false, 'non-privileged session should be evicted first');
    assert.equal(manager.sessions.has(third.id), true);

    // Now both idle sessions are privileged: non-privileged create MUST fail with 429 busy!
    await assert.rejects(
      manager.create(['read']),
      (err) => err.status === 429 && err.code === 'PI_SESSION_BUSY',
    );
    assert.equal(manager.sessions.has(broad.id), true);
    assert.equal(manager.sessions.has(third.id), true);

    // Privileged create CAN evict oldest idle privileged session
    const fourth = await manager.create(['read'], { privileged: true });
    assert.equal(manager.sessions.has(fourth.id), true);
  } finally {
    await manager.closeAll();
    await rm(root, { recursive: true, force: true });
  }
});

test('PiSessionManager promotes privileged=true on shared chat session reuse without wiping files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pi-shared-promote-test-'));
  const manager = new PiSessionManager({
    root, serverAllowed: PI_TOOL_NAMES, maxSessions: 2, allowSharedUidForTests: true,
  });
  try {
    // 1. Regular member starts a shared chat session (privileged=false) and writes a file.
    const memberSess = await manager.create(PI_TOOL_NAMES, { privileged: false });
    assert.equal(memberSess.reused, false);
    assert.equal(manager.get(memberSess.id).privileged, false);
    await manager.get(memberSess.id).execute('write', { path: 'shared.txt', content: 'from-member' });

    // 2. Admin reuses the same shared chat session -> reused=true, privileged promoted to true, files preserved.
    const adminReused = await manager.create(PI_TOOL_NAMES, { sessionId: memberSess.id, privileged: true });
    assert.equal(adminReused.reused, true);
    assert.equal(adminReused.id, memberSess.id);
    assert.equal(manager.get(memberSess.id).privileged, true);
    const readBack = await manager.get(memberSess.id).execute('read', { path: 'shared.txt' });
    assert.match(text(readBack), /from-member/);

    // 3. Another non-privileged session is evicted BEFORE the promoted shared session.
    const otherChat = await manager.create(PI_TOOL_NAMES, { privileged: false });
    const thirdPriv = await manager.create(PI_TOOL_NAMES, { privileged: true });
    assert.equal(manager.sessions.has(memberSess.id), true, 'promoted shared session must be protected from eviction');
    assert.equal(manager.sessions.has(otherChat.id), false, 'non-privileged session must be evicted first');
    assert.equal(manager.sessions.has(thirdPriv.id), true);
  } finally {
    await manager.closeAll();
    await rm(root, { recursive: true, force: true });
  }
});
