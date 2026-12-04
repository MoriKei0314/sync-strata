import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { isDeniedPushPath, validatePushFiles, validateRepoPath } from './github.js';

const MAX_FILES = 20;
const MAX_TREE_FILE_BYTES = 1_000_000;
const MAX_TREE_TOTAL_BYTES = 5_000_000;

type InlineFile = { path: string; content: string };
type TreeFile = { path: string; sha256: string; size: number };
export type ApprovedPushFile = InlineFile | TreeFile;

function hasOwn(item: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(item, key);
}

function parseEntries(raw: unknown): { path: string; item: Record<string, unknown> }[] {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_FILES) {
    throw new Error(`github.push: files must contain 1–${MAX_FILES} entries`);
  }
  const seen = new Set<string>();
  const entries = Array.from(raw, (value: unknown) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('github.push: invalid file entry');
    }
    const item = value as Record<string, unknown>;
    const path = validateRepoPath(item.path);
    if (!path) throw new Error('github.push: invalid repository-relative path');
    if (isDeniedPushPath(path)) throw new Error(`github.push: denied path ${path}`);
    if (seen.has(path)) throw new Error(`github.push: duplicate path ${path}`);
    seen.add(path);
    return { path, item };
  });
  const inline = entries.filter(({ item }) => hasOwn(item, 'content'))
    .map(({ path, item }) => ({ path, content: item.content }));
  if (inline.length && !validatePushFiles(inline)) {
    throw new Error('github.push: invalid inline content or existing inline size limit exceeded');
  }
  return entries;
}

class TreeReadError extends Error {}

// Linux: walk relative to open directory descriptors, refusing symlinks at
// every component. Do not fall back to a check-then-open pathname on other hosts.
function readTreeFile(devRoot: string, path: string, remaining: number): Buffer {
  if (process.platform !== 'linux') {
    throw new TreeReadError('secure worktree reads require Linux with /proc/self/fd');
  }
  const parts = path.split('/');
  if (parts.some((part) => part.toLowerCase() === '.git')) {
    throw new TreeReadError('Git metadata is not a worktree file');
  }
  const root = realpathSync.native(devRoot);
  const dirFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
  const fds: number[] = [];
  try {
    const open = (name: string, flags: number): number => {
      const fd = openSync(name, flags);
      fds.push(fd);
      return fd;
    };
    let fd = open(root, dirFlags);
    for (const part of parts.slice(0, -1)) {
      fd = open(`/proc/self/fd/${fd}/${part}`, dirFlags);
    }
    // NONBLOCK prevents a FIFO substitution from blocking the synchronous hook.
    fd = open(`/proc/self/fd/${fd}/${parts[parts.length - 1]}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 ||
        realpathSync.native(`/proc/self/fd/${fd}`) !== join(root, ...parts)) {
      throw new TreeReadError('expected a regular, unlinked-to worktree file inside dev.root');
    }
    const limit = Math.min(MAX_TREE_FILE_BYTES, remaining);
    const tooLarge = () => new TreeReadError(remaining < MAX_TREE_FILE_BYTES
      ? 'worktree files exceed 5 MB total' : 'worktree file exceeds 1 MB');
    if (stat.size > limit) throw tooLarge();
    // Read at most one byte past the limit, even if the file grows after fstat.
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > limit) throw tooLarge();
    return bytes.subarray(0, length);
  } finally {
    for (const fd of fds.reverse()) closeSync(fd);
  }
}

function utf8(bytes: Buffer): string {
  const content = bytes.toString('utf8');
  if (!Buffer.from(content, 'utf8').equals(bytes)) {
    throw new TreeReadError('file cannot round-trip as UTF-8');
  }
  return content;
}

function sha256(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function reason(error: unknown): string {
  // Do not leak host filesystem paths from raw fs errors.
  return error instanceof TreeReadError ? error.message : 'unable to safely read worktree file';
}

/** Public request -> approval record. devRoot must come from the file.read dev resolver. */
export function freezePushFiles(raw: unknown, devRoot: string): ApprovedPushFile[] {
  let remaining = MAX_TREE_TOTAL_BYTES;
  return parseEntries(raw).map(({ path, item }) => {
    if (hasOwn(item, 'sha256') || hasOwn(item, 'size')) {
      throw new Error(`github.push: ${path}: approval metadata is server-only`);
    }
    if (hasOwn(item, 'content')) return { path, content: item.content as string };
    try {
      const bytes = readTreeFile(devRoot, path, remaining);
      utf8(bytes);
      remaining -= bytes.length;
      return { path, sha256: sha256(bytes), size: bytes.length };
    } catch (error) {
      throw new Error(`github.push: ${path}: ${reason(error)}`);
    }
  });
}

/** Only use with args loaded from the approval record, never with public request args. */
export function resolveApprovedPushFiles(raw: unknown, devRoot: string): InlineFile[] {
  let remaining = MAX_TREE_TOTAL_BYTES;
  return parseEntries(raw).map(({ path, item }) => {
    if (hasOwn(item, 'content')) return { path, content: item.content as string };
    const { size, sha256: expected } = item;
    try {
      if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 ||
          size > MAX_TREE_FILE_BYTES || typeof expected !== 'string' ||
          !/^[0-9a-f]{64}$/.test(expected)) {
        throw new TreeReadError('missing or invalid approval metadata');
      }
      const bytes = readTreeFile(devRoot, path, remaining);
      if (bytes.length !== size || sha256(bytes) !== expected) {
        throw new TreeReadError('worktree file has changed');
      }
      remaining -= bytes.length;
      return { path, content: utf8(bytes) };
    } catch (error) {
      throw new Error(`github.push: ${path}: ${reason(error)}; re-approval required`);
    }
  });
}
