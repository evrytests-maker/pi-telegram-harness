import { readdir, readFile } from 'node:fs/promises';

async function processTable() {
  const entries = await readdir('/proc');
  const rows = [];
  await Promise.all(entries.filter((name) => /^\d+$/.test(name)).map(async (name) => {
    const pid = Number(name);
    try {
      const status = await readFile(`/proc/${pid}/status`, 'utf8');
      const ppid = Number(/^PPid:\s+(\d+)$/m.exec(status)?.[1]);
      const uids = /^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)$/m.exec(status)?.slice(1).map(Number) || [];
      const state = /^State:\s+(\S+)/m.exec(status)?.[1] || '';
      rows.push({ pid, ppid, uids, state });
    } catch { /* Process exited between readdir and readFile. */ }
  }));
  return rows;
}

function descendants(rows, rootPid) {
  const selected = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!selected.has(row.pid) && selected.has(row.ppid)) { selected.add(row.pid); changed = true; }
    }
  }
  return [...selected];
}

function jobPidsFromRows(rows, { uid, rootPid, sharedUidForTests }) {
  if (sharedUidForTests) {
    if (!Number.isSafeInteger(rootPid) || rootPid <= 1) return [];
    return descendants(rows, rootPid).filter((pid) => pid !== process.pid);
  }
  // Production identities are unique and reserved until this cleanup succeeds.
  // Unlike process groups, real/effective UID covers setsid and double-fork children.
  return rows.filter((row) => row.uids[0] === uid || row.uids[1] === uid).map((row) => row.pid);
}

async function jobPids(job) {
  return jobPidsFromRows(await processTable(), job);
}

async function remainingPids(job) {
  const rows = await processTable();
  const candidates = new Set(jobPidsFromRows(rows, job));
  return rows.filter((row) => candidates.has(row.pid) && row.state !== 'Z').map((row) => row.pid);
}

export async function killJobProcesses(job) {
  const pids = await jobPids(job);
  // Kill descendants first; the detached root process is also killed by its group.
  for (const pid of pids.sort((a, b) => b - a)) {
    if (pid === process.pid) continue;
    try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
  }
  if (rootPidSafe(job.rootPid)) {
    try { process.kill(-job.rootPid, 'SIGKILL'); } catch { /* already exited */ }
  }
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const remaining = await remainingPids(job);
    if (!remaining.length) return true;
    for (const pid of remaining) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return (await remainingPids(job)).length === 0;
}

function rootPidSafe(pid) {
  return Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid;
}
