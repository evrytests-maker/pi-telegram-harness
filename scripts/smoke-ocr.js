import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import sharp from 'sharp';

// Optional integration smoke: downloads ~2MB English language data to approved tmp.
const dir = await mkdtemp('/tmp/opencode/pi-ocr-');
try {
  const response = await fetch('https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/4.1.0/eng.traineddata', { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`Language download HTTP ${response.status}`);
  await writeFile(join(dir, 'eng.traineddata.gz'), gzipSync(Buffer.from(await response.arrayBuffer())));
  const image = await sharp(Buffer.from('<svg width="1000" height="180"><rect width="100%" height="100%" fill="white"/><text x="30" y="110" font-family="DejaVu Sans" font-size="64" fill="black">CALL ADMIN 12345</text></svg>')).png().toBuffer();
  const data = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['src/worker/ocr-child.js'], {
      env: { ...process.env, PI_EXPECTED_GID: String(process.getgid()),
        PI_SHARED_UID_TEST: process.getuid() === 0 ? '0' : '1', PI_PRODUCTION: process.env.NODE_ENV === 'production' ? '1' : '0',
        OCR_LANGUAGES: 'eng', OCR_LANG_PATH: dir }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (part) => { stdout += part; });
    child.stderr.on('data', (part) => { stderr += part; });
    child.on('error', reject);
    child.on('close', (code) => code === 0 ? resolve(JSON.parse(stdout)) : reject(new Error(stderr || 'OCR failed')));
    child.stdin.end(image);
  });
  assert.match(data.text, /CALL ADMIN 12345/);
  assert(data.confidence > 70);
  console.log(`OCR smoke passed (sharp → Tesseract; confidence ${data.confidence}).`);
} finally { await rm(dir, { recursive: true, force: true }); }
