import { constants } from 'node:fs';
import { open, readdir, mkdir } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';

const { O_RDONLY, O_WRONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_CREAT, O_TRUNC } = constants;
const DIRECTORY_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK;
const fdPath = (handle, suffix = '') => `/proc/self/fd/${handle.fd}${suffix ? `/${suffix}` : ''}`;

export function inside(root, path) {
  if (typeof path !== 'string' || path.includes('\0')) throw new Error('Invalid sandbox path');
  const target = resolve(root, path);
  if (target !== root && !target.startsWith(`${root}${sep}`)) throw new Error('Path escapes sandbox workspace');
  return target;
}

function noSymlinks(error) {
  if (error?.code === 'ELOOP') return new Error('Symbolic links are not allowed in Pi tool paths');
  return error;
}

async function openChild(parent, name, flags, mode) {
  try {
    return await open(fdPath(parent, name), flags, mode);
  } catch (error) {
    throw noSymlinks(error);
  }
}

async function closeQuietly(handle) {
  if (handle) await handle.close().catch(() => {});
}

/** Open root and every component separately. Open descriptors pin the walked directory tree. */
async function openComponents(root, parts, { createDirectories = false } = {}) {
  let current;
  try {
    current = await open(root, DIRECTORY_FLAGS);
  } catch (error) {
    throw noSymlinks(error);
  }
  try {
    for (const part of parts) {
      if (createDirectories) {
        try { await mkdir(fdPath(current, part), 0o700); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      const next = await openChild(current, part, DIRECTORY_FLAGS);
      await closeQuietly(current);
      current = next;
    }
    return current;
  } catch (error) {
    await closeQuietly(current);
    throw error;
  }
}

async function openSecure(root, path, { finalFlags = O_RDONLY, createDirectories = false, finalMode } = {}) {
  const target = inside(root, path);
  const parts = relative(root, target).split(sep).filter(Boolean);
  if (!parts.length) return openComponents(root, []);
  const parent = await openComponents(root, parts.slice(0, -1), { createDirectories });
  try {
    return await openChild(parent, parts.at(-1), finalFlags | O_NOFOLLOW | O_NONBLOCK, finalMode);
  } finally {
    await closeQuietly(parent);
  }
}

async function withSecure(root, path, options, callback) {
  const handle = await openSecure(root, path, options);
  try { return await callback(handle); }
  finally { await closeQuietly(handle); }
}

function requireRegular(stats) {
  if (!stats.isFile()) throw new Error('Pi file tools require a regular file; FIFOs, devices and sockets are not allowed');
}

export async function secureReadFile(root, path, maxFileBytes) {
  return withSecure(root, path, { finalFlags: O_RDONLY }, async (handle) => {
    const stats = await handle.stat();
    requireRegular(stats);
    if (stats.size > maxFileBytes) throw new Error('File exceeds sandbox read limit');
    const chunks = [];
    let total = 0;
    while (total <= maxFileBytes) {
      const length = Math.min(65536, maxFileBytes + 1 - total);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, null);
      if (!bytesRead) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
    if (total > maxFileBytes) throw new Error('File exceeds sandbox read limit');
    return Buffer.concat(chunks, total);
  });
}

export async function secureWriteFile(root, path, content, maxFileBytes) {
  const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  if (data.length > maxFileBytes) throw new Error('File exceeds sandbox write limit');
  return withSecure(root, path, {
    finalFlags: O_WRONLY | O_CREAT | O_TRUNC, finalMode: 0o600,
  }, async (handle) => {
    requireRegular(await handle.stat());
    let offset = 0;
    while (offset < data.length) {
      const { bytesWritten } = await handle.write(data, offset, data.length - offset);
      if (!bytesWritten) throw new Error('Unable to write sandbox file');
      offset += bytesWritten;
    }
  });
}

export async function secureAccess(root, path, mode) {
  const flags = (mode & constants.W_OK) ? O_WRONLY : O_RDONLY;
  return withSecure(root, path, { finalFlags: flags }, async (handle) => {
    requireRegular(await handle.stat());
  });
}

export async function secureStat(root, path) {
  return withSecure(root, path, { finalFlags: O_RDONLY }, (handle) => handle.stat());
}

export async function secureReaddir(root, path) {
  return withSecure(root, path, { finalFlags: DIRECTORY_FLAGS }, async (handle) => readdir(fdPath(handle)));
}

export async function secureMkdir(root, path) {
  const target = inside(root, path);
  const parts = relative(root, target).split(sep).filter(Boolean);
  const handle = await openComponents(root, parts, { createDirectories: true });
  await closeQuietly(handle);
}

/** Open a pinned file/directory for a short-lived rg/fd child. */
export async function openSearchTarget(root, path, { directory } = {}) {
  const handle = await openSecure(root, path, { finalFlags: directory ? DIRECTORY_FLAGS : O_RDONLY });
  try {
    const stats = await handle.stat();
    if ((directory === true && !stats.isDirectory()) || (directory === false && !stats.isFile())
      || (directory === undefined && !stats.isDirectory() && !stats.isFile())) {
      throw new Error(directory === true ? 'Not a directory' : 'Pi file tools require a regular file');
    }
    return { handle, path: fdPath(handle), stats };
  } catch (error) {
    await closeQuietly(handle);
    throw error;
  }
}

export async function closeSearchTarget(target) {
  await closeQuietly(target?.handle);
}

