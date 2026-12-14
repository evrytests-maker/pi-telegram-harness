import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { guardPiToolGroups } from './group-guard.js';

const MAX_INPUT_PIXELS = 16_000_000;
const MAX_DIMENSION = 1600;
const MAX_OUTPUT_BYTES = 3_500_000;

const FORMAT_TO_MIME = new Map([
  ['jpeg', 'image/jpeg'],
  ['png', 'image/png'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
]);

/** Strictly validate JPEG/PNG/WebP/GIF magic bytes; reject SVG/TIFF/unknown fail-closed. */
export function detectStrictImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) return 'image/png';
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF'
    && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  const gif = buffer.subarray(0, 6).toString('ascii');
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  return null;
}

export async function prepareVisionBuffer(buffer, sharpImpl = null) {
  const detectedMime = detectStrictImageMime(buffer);
  if (!detectedMime) throw new Error('Unsupported or invalid image format');

  const sharp = sharpImpl || (await import('sharp')).default;
  sharp.concurrency(1);

  const sharpOptions = { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error', sequentialRead: true };
  const meta = await sharp(buffer, sharpOptions).metadata();
  const parsedMime = FORMAT_TO_MIME.get(meta.format);
  if (!parsedMime || parsedMime !== detectedMime) {
    throw new Error('Image format does not match magic bytes');
  }
  if (!Number.isSafeInteger(meta.width) || !Number.isSafeInteger(meta.height)
    || meta.width <= 0 || meta.height <= 0 || meta.width * meta.height > MAX_INPUT_PIXELS) {
    throw new Error('Image dimensions invalid or exceed pixel limit');
  }

  const needsResize = meta.width > MAX_DIMENSION || meta.height > MAX_DIMENSION || buffer.length > MAX_OUTPUT_BYTES;
  if (!needsResize) {
    return { data: buffer.toString('base64'), mimeType: detectedMime };
  }

  let output = await sharp(buffer, sharpOptions)
    .rotate()
    .resize({ width: MAX_DIMENSION, height: MAX_DIMENSION, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 82 })
    .toBuffer();

  if (output.length > MAX_OUTPUT_BYTES) {
    output = await sharp(buffer, sharpOptions)
      .rotate()
      .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 70 })
      .toBuffer();
  }

  if (!output.length || output.length > MAX_OUTPUT_BYTES) {
    throw new Error('Prepared image exceeds maximum output size');
  }

  return { data: output.toString('base64'), mimeType: 'image/jpeg' };
}

async function runCli() {
  if (process.env.PI_PRODUCTION === '1' && typeof process.getuid === 'function' && process.getuid() === 0) {
    throw new Error('vision-child must not run as root in production');
  }
  if (typeof process.getuid !== 'function' || process.getuid() !== 0) {
    guardPiToolGroups();
  }

  const maxInputBytes = Math.min(15_000_000, Math.max(1, Number(process.env.OCR_MAX_BYTES || 6_000_000) || 6_000_000));
  let bytes = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > maxInputBytes) throw new Error('Image too large');
    chunks.push(chunk);
  }
  const result = await prepareVisionBuffer(Buffer.concat(chunks));
  process.stdout.write(JSON.stringify(result));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli();
}
