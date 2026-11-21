import { guardPiToolGroups } from './group-guard.js';

// Verify actual kernel credentials before reading image bytes or starting OCR workers.
guardPiToolGroups();
const [{ default: sharp }, { createWorker }] = await Promise.all([import('sharp'), import('tesseract.js')]);

sharp.concurrency(1);

let bytes = 0; const chunks = [];
for await (const chunk of process.stdin) {
  bytes += chunk.length;
  if (bytes > 15000000) throw new Error('Image too large');
  chunks.push(chunk);
}
const image = await sharp(Buffer.concat(chunks), { limitInputPixels: 16000000, failOn: 'error' })
  .rotate().resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
  .flatten({ background: '#ffffff' }).greyscale().normalize().png().toBuffer();
const languages = process.env.OCR_LANGUAGES || 'rus+eng';
if (!/^[a-z]{3}(\+[a-z]{3})*$/.test(languages)) throw new Error('Invalid OCR language');
const worker = await createWorker(languages, 1, {
  langPath: process.env.OCR_LANG_PATH || '/opt/tessdata',
  cacheMethod: 'none', gzip: true, logger: () => {},
});
try {
  const { data } = await worker.recognize(image);
  process.stdout.write(JSON.stringify({ text: data.text.slice(0, 12000), confidence: data.confidence }));
} finally { await worker.terminate(); }
