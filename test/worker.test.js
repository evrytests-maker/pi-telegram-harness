import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { executeIsolated } from '../src/worker/executor.js';
import { detectStrictImageMime, prepareVisionBuffer } from '../src/worker/vision-child.js';
import { createWorkerServer, hashBearerToken, isValidAuthorization } from '../src/worker/server.js';
import { isPublicIPv4, publicText } from '../src/web.js';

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

test('vision-child validates magic bytes strictly, resizes oversized images to <=1600px JPEG, and rejects SVG/TIFF/garbage', async () => {
  const smallPng = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 20, g: 120, b: 220 } } }).png().toBuffer();
  const largePng = await sharp({ create: { width: 2000, height: 1000, channels: 3, background: { r: 200, g: 50, b: 80 } } }).png().toBuffer();
  const smallWebp = await sharp({ create: { width: 40, height: 40, channels: 3, background: { r: 10, g: 200, b: 10 } } }).webp().toBuffer();
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100"/></svg>');
  const tiff = await sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 1, g: 2, b: 3 } } }).tiff().toBuffer();
  const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0x41)]);

  assert.equal(detectStrictImageMime(smallPng), 'image/png');
  assert.equal(detectStrictImageMime(smallWebp), 'image/webp');
  assert.equal(detectStrictImageMime(svg), null);
  assert.equal(detectStrictImageMime(tiff), null);

  const smallOut = await prepareVisionBuffer(smallPng);
  assert.equal(smallOut.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(smallOut.data, 'base64'), smallPng);

  const largeOut = await prepareVisionBuffer(largePng);
  assert.equal(largeOut.mimeType, 'image/jpeg');
  const decoded = Buffer.from(largeOut.data, 'base64');
  assert(decoded.length <= 3_500_000);
  const meta = await sharp(decoded).metadata();
  assert.equal(meta.format, 'jpeg');
  assert(meta.width <= 1600 && meta.height <= 1600);

  await assert.rejects(prepareVisionBuffer(svg), /Unsupported|invalid/i);
  await assert.rejects(prepareVisionBuffer(tiff), /Unsupported|invalid/i);
  await assert.rejects(prepareVisionBuffer(fakePng));
});

test('worker server uses hash-based timing-safe auth, splits ocrBusy/piBusy, serves /vision-prepare, and cleans ephemeral TMPDIR', async () => {
  const token = 't'.repeat(48);
  const expectedDigest = hashBearerToken(`Bearer ${token}`);
  assert.equal(isValidAuthorization(`Bearer ${token}`, expectedDigest), true);
  assert.equal(isValidAuthorization('Bearer short', expectedDigest), false);
  assert.equal(isValidAuthorization(`Bearer ${'u'.repeat(48)}`, expectedDigest), false);
  assert.equal(isValidAuthorization('', expectedDigest), false);

  const workspaceRoot = await mkdtemp(join(tmpdir(), 'pi-worker-srv-'));
  let releaseOcr;
  const ocrGate = new Promise((r) => { releaseOcr = r; });
  let ocrStarted;
  const ocrStartedGate = new Promise((r) => { ocrStarted = r; });

  const { server, close } = createWorkerServer({
    token,
    workspaceRoot,
    allowSharedUidForTests: true,
    maxSessions: 1,
    recognize: async () => {
      ocrStarted();
      await ocrGate;
      return { text: 'recognized', confidence: 95 };
    },
  });

  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  const authHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };

  try {
    // Health & auth checks
    assert.equal((await fetch(`${baseUrl}/health`)).status, 200);
    assert.equal((await fetch(`${baseUrl}/pi/session`, { method: 'POST', headers: { authorization: 'Bearer bad' }, body: '{}' })).status, 401);

    // Start slow OCR -> occupies ocrBusy ONLY
    const ocrReq = fetch(`${baseUrl}/ocr`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
      body: Buffer.from('img'),
    });
    await ocrStartedGate;

    // Second /vision-prepare gets 429 while ocrBusy is held
    const busyVision = await fetch(`${baseUrl}/vision-prepare`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ imageBase64: Buffer.from('x').toString('base64') }),
    });
    assert.equal(busyVision.status, 429);

    // Meanwhile /pi/session succeeds immediately (independent piBusy slot!)
    const piSessionRes = await fetch(`${baseUrl}/pi/session`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ allowed: ['read'], privileged: true }),
    });
    assert.equal(piSessionRes.status, 200);
    const piSession = await piSessionRes.json();
    assert(typeof piSession.id === 'string');

    // Non-privileged session cannot evict privileged session -> returns 429
    const blockedRes = await fetch(`${baseUrl}/pi/session`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ allowed: ['read'] }),
    });
    assert.equal(blockedRes.status, 429);

    // Release OCR and verify it succeeded
    releaseOcr();
    const ocrRes = await ocrReq;
    assert.equal(ocrRes.status, 200);
    assert.deepEqual(await ocrRes.json(), { text: 'recognized', confidence: 95 });

    // End-to-end /vision-prepare spawns vision-child.js with ephemeral TMPDIR and cleans it up
    const bigPng = await sharp({ create: { width: 1800, height: 900, channels: 3, background: { r: 12, g: 34, b: 56 } } }).png().toBuffer();
    const visionRes = await fetch(`${baseUrl}/vision-prepare`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ imageBase64: bigPng.toString('base64'), mimeType: 'image/png' }),
    });
    assert.equal(visionRes.status, 200);
    const visionJson = await visionRes.json();
    assert.equal(visionJson.mimeType, 'image/jpeg');
    const outMeta = await sharp(Buffer.from(visionJson.data, 'base64')).metadata();
    assert(outMeta.width <= 1600 && outMeta.height <= 1600);

    // SVG rejected fail-closed with 400
    const svgRes = await fetch(`${baseUrl}/vision-prepare`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ imageBase64: Buffer.from('<svg></svg>').toString('base64'), mimeType: 'image/svg+xml' }),
    });
    assert.equal(svgRes.status, 400);

    // Ephemeral vision-* temp directories are cleaned up
    const leftover = (await readdir(workspaceRoot)).filter((name) => name.startsWith('vision-') || name.startsWith('ocr-'));
    assert.deepEqual(leftover, []);
  } finally {
    await close();
    await rm(workspaceRoot, { recursive: true, force: true });
  }
});

test('web.js blocks 192.88.99.0/24 6to4 anycast and enforces overall redirect deadline', async () => {
  assert.equal(isPublicIPv4('192.88.99.1'), false);
  assert.equal(isPublicIPv4('192.88.99.254'), false);
  assert.equal(isPublicIPv4('192.88.98.1'), true);
  await assert.rejects(publicText('https://example.com/', { deadline: Date.now() - 1 }), /timed out/i);
});
