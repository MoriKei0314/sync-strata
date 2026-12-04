import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * ルート制限付きファイルツール。
 * - アクセスは登録されたルート配下のみ（パストラバーサルとシンボリックリンク
 *   逃げは実体パスで検査する）
 * - 資格情報らしい名前（.env、鍵、OAuth 資格情報など）はルート内でも拒否する
 * - 読み取りはテキストのみ・上限つき
 */

export interface ToolRoot {
  name: string;
  path: string;
}

export const MAX_LIST_ENTRIES = 200;
export const MAX_READ_CHARS = 16_000;

const DENIED_BASENAME = [
  /^\.env($|\.)/i,
  /\.keystore$/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)/i,
  /google-oauth.*\.json$/i,
  /connector-key/i,
  /bantoh-go-key/i,
  /\.sqlite$/i,
];

function isDenied(rel: string): boolean {
  const segments = rel.split(/[\\/]/).filter(Boolean);
  if (segments.some((s) => s === '.bantoh-secrets' || s === '.codex' || s === '.ssh' || s === 'node_modules')) return true;
  const base = segments[segments.length - 1] ?? '';
  return DENIED_BASENAME.some((re) => re.test(base));
}

function isWriteDenied(rel: string): boolean {
  const segments = rel.split(/[\\/]/).filter(Boolean);
  return segments.includes('.git') || (segments[0] === '.github' && segments[1] === 'workflows');
}

export class FileTools {
  constructor(private roots: ToolRoot[]) {}

  rootNames(): string[] {
    return this.roots.map((r) => r.name);
  }

  private async rootReal(rootName: string): Promise<string> {
    const root = this.roots.find((r) => r.name === rootName);
    if (!root) {
      throw new Error(`unknown root: ${rootName} (available: ${this.rootNames().join(', ')})`);
    }
    return fs.realpath(root.path);
  }

  private clean(rel: string): string {
    const cleanRel = rel.replace(/^[/\\]+/, '');
    if (isDenied(cleanRel)) throw new Error('access to credential-like files is denied');
    return cleanRel;
  }

  private cleanForWrite(rel: string): string {
    const cleanRel = this.clean(rel);
    if (isWriteDenied(cleanRel)) throw new Error('writes to .git and .github/workflows are denied');
    return cleanRel;
  }

  /** 既存ファイル/ディレクトリ用: 実体パスがルート内にあることを厳密に検査する */
  private async resolveExisting(rootName: string, rel: string): Promise<string> {
    const rootReal = await this.rootReal(rootName);
    const real = await fs.realpath(path.join(rootReal, this.clean(rel)));
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      throw new Error('path escapes the root');
    }
    return real;
  }

  /** 書き込み用: 既存の最深の祖先ディレクトリの実体で検査し、作成先パスを返す */
  private async resolveForWrite(rootName: string, rel: string): Promise<string> {
    const rootReal = await this.rootReal(rootName);
    const lexical = path.resolve(rootReal, this.cleanForWrite(rel));
    if (lexical !== rootReal && !lexical.startsWith(rootReal + path.sep)) {
      throw new Error('path escapes the root');
    }
    let ancestor = path.dirname(lexical);
    while (true) {
      try {
        const real = await fs.realpath(ancestor);
        if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
          throw new Error('path escapes the root');
        }
        break;
      } catch (err) {
        if (err instanceof Error && err.message === 'path escapes the root') throw err;
        const parent = path.dirname(ancestor);
        if (parent === ancestor) throw new Error('no existing ancestor inside the root');
        ancestor = parent;
      }
    }
    return lexical;
  }

  async list(args: Record<string, unknown>): Promise<unknown> {
    const root = String(args.root ?? '');
    const rel = String(args.path ?? '');
    this.clean(rel);
    const dir = await this.resolveExisting(root, rel);
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const out = entries
      .filter((e) => !isDenied(path.join(rel, e.name)))
      .slice(0, MAX_LIST_ENTRIES)
      .map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' }));
    out.sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    return { root, path: rel, entries: out, truncated: entries.length > MAX_LIST_ENTRIES };
  }

  async read(args: Record<string, unknown>): Promise<unknown> {
    const root = String(args.root ?? '');
    const rel = String(args.path ?? '');
    if (!rel) throw new Error('path is required');
    const offset = args.offset;
    if (offset !== undefined && (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0)) {
      throw new Error('offset must be a non-negative safe integer');
    }
    const file = await this.resolveExisting(root, rel);
    const buf = await fs.readFile(file);
    if (buf.includes(0)) throw new Error('binary file cannot be read as text');
    const text = buf.toString('utf8');
    const start = Math.min(offset ?? 0, text.length);
    const end = Math.min(start + MAX_READ_CHARS, text.length);
    const truncated = end < text.length;
    return {
      root,
      path: rel,
      content: text.slice(start, end),
      truncated,
      bytes: buf.length,
      ...(offset !== undefined && truncated ? { nextOffset: end } : {}),
    };
  }

  async write(args: Record<string, unknown>): Promise<unknown> {
    const root = String(args.root ?? '');
    const rel = String(args.path ?? '');
    if (!rel) throw new Error('path is required');
    const content = String(args.content ?? '');
    const overwrite = args.overwrite === true;
    const target = await this.resolveForWrite(root, rel);
    const exists = await fs.stat(target).then(() => true).catch(() => false);
    if (exists && !overwrite) throw new Error('file exists (set overwrite: true to replace)');
    // 既存ファイルがシンボリックリンクで外を指す場合は実体側でも検査する
    if (exists) await this.resolveExisting(root, rel);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
    return { root, path: rel, bytes: Buffer.byteLength(content, 'utf8'), overwritten: exists };
  }

  async remove(args: Record<string, unknown>): Promise<unknown> {
    const root = String(args.root ?? '');
    const rel = String(args.path ?? '');
    if (!rel) throw new Error('path is required');
    this.cleanForWrite(rel);
    const target = await this.resolveExisting(root, rel);
    const stat = await fs.stat(target);
    if (!stat.isFile()) throw new Error('only files can be deleted');
    await fs.unlink(target);
    return { root, path: rel, deleted: true };
  }
}
