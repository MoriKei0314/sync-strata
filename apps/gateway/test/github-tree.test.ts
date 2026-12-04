import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { freezePushFiles, resolveApprovedPushFiles } from '../src/github-tree.js';

describe('github push from the working tree', () => {
  let fixtureDir: string;
  let devRoot: string;
  const path = 'docs/tree.txt';
  const content = '作業ツリー\n';

  function writeFixture(relativePath: string, text: string) {
    const destination = join(devRoot, relativePath);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, text, 'utf8');
  }

  beforeEach(() => {
    fixtureDir = mkdtempSync(join(tmpdir(), 'github-tree-'));
    devRoot = join(fixtureDir, 'dev');
    writeFixture(path, content);
  });

  afterEach(() => {
    rmSync(fixtureDir, { recursive: true, force: true });
  });

  describe('freezePushFiles', () => {
    it('fixes the SHA-256 and byte size computed from the file', () => {
      expect(freezePushFiles([{ path }], devRoot)).toEqual([{
        path,
        sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
        size: Buffer.byteLength(content, 'utf8'),
      }]);
    });

    it.each([
      { sha256: createHash('sha256').update(content, 'utf8').digest('hex') },
      { size: Buffer.byteLength(content, 'utf8') },
    ])('rejects caller-supplied metadata: %j', (metadata) => {
      expect(() => freezePushFiles([{ path, ...metadata }], devRoot)).toThrow();
    });

    it('rejects a missing file', () => {
      expect(() => freezePushFiles([{ path: 'missing.txt' }], devRoot)).toThrow();
    });

    it.each(['.github/workflows/example.yml', '.env'])('rejects a denied path: %s', (deniedPath) => {
      writeFixture(deniedPath, 'fixture only');
      expect(() => freezePushFiles([{ path: deniedPath }], devRoot)).toThrow();
    });

    it('rejects a path outside devRoot', () => {
      writeFileSync(join(fixtureDir, 'outside.txt'), 'outside fixture');
      expect(() => freezePushFiles([{ path: '../outside.txt' }], devRoot)).toThrow();
    });

    it('rejects duplicate paths across path-only and inline entries', () => {
      expect(() => freezePushFiles([{ path }, { path, content: 'inline' }], devRoot)).toThrow();
    });

    it('preserves inline content without requiring a working-tree file', () => {
      const files = [{ path: 'inline.txt', content: 'inline\n' }, { path: 'empty.txt', content: '' }];
      expect(freezePushFiles(files, devRoot)).toEqual(files);
    });
  });

  describe('resolveApprovedPushFiles', () => {
    it('returns the content of an unchanged file', () => {
      const approved = freezePushFiles([{ path }], devRoot);
      expect(resolveApprovedPushFiles(approved, devRoot)).toEqual([{ path, content }]);
    });

    it.each(['changed', 'deleted'])('identifies the path and requires reapproval when %s', (change) => {
      const approved = freezePushFiles([{ path }], devRoot);
      if (change === 'changed') {
        // Keep the byte size identical so that only the hash detects the change.
        writeFixture(path, '作業ファイ\n');
      } else {
        unlinkSync(join(devRoot, path));
      }
      expect(() => resolveApprovedPushFiles(approved, devRoot)).toThrow(/docs\/tree\.txt.*re-approval required/);
    });

    it('rejects an entry without inline content or fixed metadata', () => {
      expect(() => resolveApprovedPushFiles([{ path }], devRoot)).toThrow();
    });

    it('resolves mixed inline and path-only entries in order', () => {
      const inline = { path: 'inline.txt', content: '' };
      const approved = freezePushFiles([inline, { path }], devRoot);
      expect(resolveApprovedPushFiles(approved, devRoot)).toEqual([inline, { path, content }]);
    });
  });
});
