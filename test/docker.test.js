import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Docker build ships no env secrets and worker only receives its own settings', () => {
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  const ignore = readFileSync('.dockerignore', 'utf8');
  const compose = readFileSync('compose.yaml', 'utf8');
  assert(ignore.split('\n').includes('.env'));
  assert(!dockerfile.includes('COPY . .'));
  const sandbox = compose.split('\n  sandbox:')[1].split('\nnetworks:')[0];
  assert(!sandbox.includes('env_file:'));
  assert(!sandbox.includes('TELEGRAM_BOT_TOKEN'));
  assert(!sandbox.includes('LLM_API_KEY'));
  assert(!compose.includes('/var/run/docker.sock'));
  assert(!compose.includes('privileged: true'));
  assert(compose.includes('internal: true'));
  assert(dockerfile.includes('ripgrep fd-find'));
  assert(sandbox.includes('PI_WORKER_TOOLS'));
  assert(!sandbox.includes('ADMIN_IDS'));
  assert(!sandbox.includes('DATABASE_PATH'));
});
