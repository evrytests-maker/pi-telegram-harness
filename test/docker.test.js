import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Docker build ships no env secrets and worker only receives its own settings', () => {
  const dockerfile = readFileSync('Dockerfile', 'utf8');
  const ignore = readFileSync('.dockerignore', 'utf8');
  const compose = readFileSync('compose.yaml', 'utf8');
  assert(ignore.split('\n').includes('.env'));
  assert(!dockerfile.includes('COPY . .'));
  assert(dockerfile.includes('chmod 0711 /workspace'));
  assert(!dockerfile.includes('chmod 1777 /workspace'));
  const sandbox = compose.split('\n  sandbox:')[1].split('\nnetworks:')[0];
  assert(!sandbox.includes('env_file:'));
  assert(!sandbox.includes('TELEGRAM_BOT_TOKEN'));
  assert(!sandbox.includes('LLM_API_KEY'));
  assert(!compose.includes('/var/run/docker.sock'));
  assert(!compose.includes('privileged: true'));
  assert(compose.includes('internal: true'));
  assert(dockerfile.includes('ripgrep fd-find'));
  assert(dockerfile.includes('curl ca-certificates'));
  assert(dockerfile.includes('python3 python-is-python3'));
  assert(sandbox.includes('PI_WORKER_TOOLS'));
  assert(sandbox.includes('HTTP_PROXY: http://egress-proxy:3128'));
  assert(sandbox.includes('HTTPS_PROXY: http://egress-proxy:3128'));
  assert(sandbox.includes('networks: [worker, sandbox-egress]'));
  assert(sandbox.includes('/tmp:size=64m,mode=0700,noexec,nosuid,nodev'));
  assert(sandbox.includes('/workspace:size=64m,mode=0711,noexec,nosuid,nodev'));
  assert(!sandbox.includes('mode=1777'));
  assert(!sandbox.includes('internet'));
  assert(!sandbox.includes('ADMIN_IDS'));
  assert(!sandbox.includes('DATABASE_PATH'));
  assert(compose.includes('egress-proxy:'));
  assert(compose.includes('networks: [proxy-internet, sandbox-egress]'));
  assert(compose.includes('subnet: 172.30.240.0/24'));
  assert(compose.includes('sandbox-egress:\n    internal: true'));
  const fwScript = readFileSync('scripts/setup-egress-firewall.sh', 'utf8');
  assert(fwScript.includes('172.30.240.0/24'));
  assert(fwScript.includes('DOCKER-USER'));
  assert(fwScript.includes('169.254.0.0/16'));

  const squid = readFileSync('docker/squid.conf', 'utf8');
  assert(squid.includes('access_log none'));
  assert(!squid.includes('access_log stdio:'));
  assert(squid.includes('dns_nameservers 9.9.9.9 1.1.1.2'));
  assert(squid.includes('http_access deny manager'));
  assert(squid.includes('http_access deny to_localhost'));
  assert(squid.indexOf('http_access deny manager') < squid.indexOf('http_access deny !Safe_ports'));
  assert(squid.indexOf('http_access deny to_localhost') < squid.indexOf('http_access deny !Safe_ports'));
  assert(squid.includes('http_access deny direct_ipv4'));
  assert(squid.includes('http_access deny private_dst'));
  for (const cidr of ['192.88.99.0/24', '2002::/16', '64:ff9b:1::/48', '::ffff:0:0:0/96', '2001::/32', '2001:db8::/32', 'fec0::/10', '100::/64']) {
    assert(squid.includes(cidr), `squid.conf private_dst must include ${cidr}`);
  }
  assert(squid.includes('request_body_max_size 1 MB'));
  assert(squid.includes('reply_body_max_size 5 MB'));
  assert(squid.includes('connect_timeout 10 seconds'));
  assert(squid.includes('read_timeout 15 seconds'));
  assert(squid.includes('client_lifetime 60 seconds'));

  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(pkg.scripts['start:universal'], 'node --env-file-if-exists=.env src/main.js --mode universal');
  assert(compose.includes('bot-universal:'));
  assert(compose.includes('./instructions-universal:/app/instructions-universal:ro'));
  assert(compose.includes('--mode", "universal"') || compose.includes('BOT_MODE: universal'));
  assert(compose.indexOf('bot-universal:') < compose.indexOf('\n  sandbox:'));
  // bot-universal must be opt-in via Compose profile and never inherit moderator TELEGRAM_BOT_TOKEN (prevents 409 polling conflicts)
  const botUniversal = compose.split('\n  bot-universal:')[1].split(/\n  [a-z0-9_-]+:|\nnetworks:/)[0];
  assert.match(botUniversal, /profiles:\s*\[\s*["']?universal["']?\s*\]/);
  assert.match(botUniversal, /TELEGRAM_BOT_TOKEN:\s*""/);
});
