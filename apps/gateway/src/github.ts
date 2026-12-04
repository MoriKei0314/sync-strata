import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { openSqlite, type SqliteDb } from '@bantoh/budget';
import { loadKeyFile } from '@bantoh/connectors';

/**
 * GitHub コネクタ（Personal Access Token 方式）。
 *
 * - トークンは AES-256-GCM で暗号化して SQLite に保存する（X アカウントと同じ方式）
 * - HTTP API が返すのは login 等のメタデータのみ。平文トークンを返す経路は存在しない
 * - 接続時は GET /user でトークンを検証してから保存する
 * - ツールは読み取りと承認制の GitHub 操作（書き込み・Actions dispatch）を提供する
 * - 鍵ファイルは既定 ./bantoh-github-key.txt（無ければ 0600 で生成）。バックアップ対象
 */

function encrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), enc.toString('base64')].join('.');
}

function decrypt(key: Buffer, packed: string): string {
  const [ivB64, tagB64, encB64] = packed.split('.');
  if (!ivB64 || !tagB64 || !encB64) throw new Error('corrupt github entry');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(encB64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export interface GitHubInfo {
  configured: boolean;
  login?: string;
  createdAt?: number;
}

interface GitHubRow {
  id: string;
  login: string;
  secret_enc: string;
  created_at: number;
}

/** PAT は空白・制御文字を含まない 10〜512 文字 */
export function validateGitHubToken(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (v.length < 10 || v.length > 512 || /\s/.test(v)) return null;
  return v;
}

/** owner/repo 形式の検証（.. 等のパス断片は弾く） */
export function validateRepoSlug(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v)) return null;
  const segments = v.split('/');
  if (segments.some((s) => s === '.' || s === '..' || s.startsWith('.'))) return null;
  return v;
}

/** GitHub 検索クエリの検証（1〜256 文字、制御文字を含まない） */
export function validateGitHubQuery(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (v.length < 1 || v.length > 256 || /[\x00-\x1f\x7f]/.test(v)) return null;
  return v;
}

/** リポジトリ内の相対パス検証（空文字はルートとして許可） */
export function validateRepoPath(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (
    trimmed.length > 512 ||
    trimmed.startsWith('/') ||
    trimmed.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    return null;
  }
  const normalized = trimmed.replace(/^\/+|\/+$/g, '');
  if (normalized === '') return '';
  const segments = normalized.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  return normalized;
}

export function validateBranchName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (
    v.length < 1 || v.length > 200 ||
    !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(v) ||
    v.includes('..') || v.includes('//') || v.endsWith('/') || v.endsWith('.')
  ) return null;
  const segments = v.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  return v;
}

export function validateWorkflowId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  return /^[A-Za-z0-9._-]+\.ya?ml$/.test(v) || /^\d+$/.test(v) ? v : null;
}

export function validateCommitMessage(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  if (v.length < 1 || v.length > 200 || /[\x00-\x1f\x7f]/.test(v)) return null;
  return v;
}

export function isDeniedPushPath(path: string): boolean {
  const base = path.split('/').pop() ?? '';
  return path === '.github/workflows' || path.startsWith('.github/workflows/') ||
    /^\.env/.test(base) || /\.(pem|key|keystore|sqlite)$/.test(base) ||
    /^id_/.test(base) || /^google-oauth.*\.json$/.test(base) || base === 'connector-key';
}

export function validatePushFiles(raw: unknown): { path: string; content: string }[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 20) return null;
  const files: { path: string; content: string }[] = [];
  let total = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object') return null;
    const path = validateRepoPath((item as Record<string, unknown>).path);
    const content = (item as Record<string, unknown>).content;
    if (path === null || !path || isDeniedPushPath(path) || typeof content !== 'string') return null;
    if (content.length > 200_000) return null;
    total += content.length;
    if (total > 1_000_000) return null;
    files.push({ path, content });
  }
  return files;
}

export class GitHubStore {
  private readonly db: SqliteDb;

  constructor(
    dbPath: string,
    private readonly key: Buffer,
  ) {
    this.db = openSqlite(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS github_account (
        id TEXT PRIMARY KEY,
        login TEXT NOT NULL,
        secret_enc TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  info(): GitHubInfo {
    const row = this.db.get<GitHubRow>('SELECT * FROM github_account WHERE id = ?', 'main');
    if (!row) return { configured: false };
    return { configured: true, login: row.login, createdAt: row.created_at };
  }

  save(login: string, token: string): GitHubInfo {
    const created_at = Date.now();
    this.db.run(
      'INSERT OR REPLACE INTO github_account (id, login, secret_enc, created_at) VALUES (?, ?, ?, ?)',
      'main', login, encrypt(this.key, token), created_at,
    );
    return { configured: true, login, createdAt: created_at };
  }

  remove(): boolean {
    const before = this.db.get('SELECT id FROM github_account WHERE id = ?', 'main');
    if (!before) return false;
    this.db.run('DELETE FROM github_account WHERE id = ?', 'main');
    return true;
  }

  /** 復号したトークン（サーバー内部用。API には絶対に出さない） */
  token(): string | null {
    const row = this.db.get<GitHubRow>('SELECT * FROM github_account WHERE id = ?', 'main');
    if (!row) return null;
    try {
      return decrypt(this.key, row.secret_enc);
    } catch {
      return null;
    }
  }
}

const API_BASE = 'https://api.github.com';
const CACHE_TTL_MS = 5 * 60 * 1000;
const CACHE_MAX_ENTRIES = 100;
const MAX_FILE_BYTES = 200_000;
const MAX_TEXT_CHARS = 20_000;

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

export class GitHubService {
  private cache = new Map<string, { at: number; value: unknown }>();

  constructor(
    private readonly store: GitHubStore,
    private readonly fetchFn: FetchFn = fetch,
  ) {}

  private async requestRaw(path: string, token: string, init?: RequestInit): Promise<Response> {
    return this.fetchFn(`${API_BASE}${path}`, {
      ...init,
      headers: {
        ...(init?.headers ?? {}),
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'user-agent': 'bantoh',
        'x-github-api-version': '2022-11-28',
      },
    });
  }

  private async request(path: string, token: string): Promise<Response> {
    return this.requestRaw(path, token);
  }

  private async apiJson(
    path: string,
    token: string,
    method: string,
    body?: unknown,
  ): Promise<unknown> {
    const res = await this.requestRaw(path, token, {
      method,
      ...(body === undefined ? {} : {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
    if (!res.ok) throw new Error(`GitHub API が ${res.status} を返しました`);
    if (res.status === 204) return undefined;
    return res.json();
  }

  private async api(path: string, token: string): Promise<unknown> {
    const res = await this.request(path, token);
    if (!res.ok) {
      throw new Error(`GitHub API が ${res.status} を返しました`);
    }
    return res.json();
  }

  private async apiOptional(path: string, token: string): Promise<unknown | null> {
    const res = await this.request(path, token);
    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`GitHub API が ${res.status} を返しました`);
    }
    return res.json();
  }

  private async cached<T>(key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < ttlMs) {
      return hit.value as T;
    }
    const value = await fn();
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    this.cache.set(key, { at: now, value });
    while (this.cache.size > CACHE_MAX_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey === undefined) break;
      this.cache.delete(oldestKey);
    }
    return value;
  }

  /** トークンを検証して保存する（GET /user で login を確定してから保存） */
  async connect(token: string): Promise<GitHubInfo> {
    const me = (await this.api('/user', token)) as { login?: unknown };
    if (typeof me.login !== 'string' || !me.login) {
      throw new Error('GitHub のユーザー情報を取得できませんでした');
    }
    return this.store.save(me.login, token);
  }

  private requireToken(): string {
    const token = this.store.token();
    if (!token) throw new Error('GitHub が未接続です（設定画面の「GitHub」から接続してください）');
    return token;
  }

  async listRepos(): Promise<{ repos: unknown[] }> {
    const token = this.requireToken();
    const data = await this.api('/user/repos?per_page=30&sort=updated', token);
    const rows = Array.isArray(data) ? data : [];
    return {
      repos: rows.map((r) => {
        const o = r as Record<string, unknown>;
        return {
          fullName: o.full_name,
          description: o.description ?? '',
          private: o.private === true,
          language: o.language ?? '',
          updatedAt: o.updated_at,
          url: o.html_url,
        };
      }),
    };
  }

  async listIssues(repo: string): Promise<{ issues: unknown[] }> {
    const token = this.requireToken();
    const data = await this.api(`/repos/${repo}/issues?per_page=30&state=open`, token);
    const rows = Array.isArray(data) ? data : [];
    return {
      issues: rows
        .filter((r) => !(r as Record<string, unknown>).pull_request)
        .map((r) => {
          const o = r as Record<string, unknown>;
          return {
            number: o.number,
            title: o.title,
            url: o.html_url,
            createdAt: o.created_at,
          };
        }),
    };
  }

  async searchRepos(
    query: string,
    limit?: number,
  ): Promise<{ total: number; fetchedAt: string; repos: unknown[] }> {
    const token = this.requireToken();
    const perPage = Math.min(Math.max(limit ?? 10, 1), 25);
    return this.cached(`search:${query}:${perPage}`, CACHE_TTL_MS, async () => {
      const data = (await this.api(
        `/search/repositories?q=${encodeURIComponent(query)}&per_page=${perPage}`,
        token,
      )) as { total_count?: unknown; items?: unknown };
      const rows = Array.isArray(data.items) ? data.items : [];
      const repos = rows.map((r) => {
        const o = r as Record<string, unknown>;
        return {
          fullName: o.full_name,
          description: o.description ?? '',
          stars: o.stargazers_count ?? 0,
          forks: o.forks_count ?? 0,
          language: o.language ?? '',
          updatedAt: o.updated_at,
          url: o.html_url,
          private: o.private === true,
        };
      });
      const total = typeof data.total_count === 'number' ? data.total_count : repos.length;
      return {
        total,
        fetchedAt: new Date().toISOString(),
        repos,
      };
    });
  }

  async readRepo(repo: string, path?: string): Promise<Record<string, unknown>> {
    const token = this.requireToken();
    const cleanPath = (path ?? '').replace(/^\/+|\/+$/g, '');
    return this.cached(`read:${repo}:${cleanPath}`, CACHE_TTL_MS, async () => {
      const meta = (await this.api(`/repos/${repo}`, token)) as Record<string, unknown>;
      const overview = {
        fullName: meta.full_name,
        description: meta.description ?? '',
        stars: meta.stargazers_count ?? 0,
        forks: meta.forks_count ?? 0,
        language: meta.language ?? '',
        topics: Array.isArray(meta.topics) ? meta.topics : [],
        defaultBranch: meta.default_branch ?? '',
        updatedAt: meta.updated_at,
        url: meta.html_url,
        private: meta.private === true,
        license: (meta.license as { spdx_id?: string } | null)?.spdx_id ?? null,
      };

      if (cleanPath) {
        const encodedPath = cleanPath.split('/').map(encodeURIComponent).join('/');
        const contents = await this.api(`/repos/${repo}/contents/${encodedPath}`, token);
        if (Array.isArray(contents)) {
          return {
            ...overview,
            kind: 'dir',
            path: cleanPath,
            entries: contents.map((e) => {
              const item = e as Record<string, unknown>;
              return {
                name: item.name,
                type: item.type,
                path: item.path,
              };
            }),
          };
        }
        if (
          contents &&
          typeof contents === 'object' &&
          (contents as Record<string, unknown>).type === 'file'
        ) {
          const file = contents as Record<string, unknown>;
          const size = typeof file.size === 'number' ? file.size : 0;
          if (size > MAX_FILE_BYTES) {
            throw new Error('ファイルが大きすぎて読めません');
          }
          const rawContent = typeof file.content === 'string' ? file.content : '';
          const decoded = Buffer.from(rawContent.replace(/\n/g, ''), 'base64').toString('utf8');
          const truncated = decoded.length > MAX_TEXT_CHARS;
          const text = truncated ? decoded.slice(0, MAX_TEXT_CHARS) : decoded;
          return {
            ...overview,
            kind: 'file',
            path: cleanPath,
            size,
            text,
            truncated,
          };
        }
        throw new Error('指定されたパスを読めませんでした');
      }

      const readmeData = (await this.apiOptional(`/repos/${repo}/readme`, token)) as {
        content?: unknown;
      } | null;
      if (readmeData && typeof readmeData.content === 'string') {
        const decoded = Buffer.from(readmeData.content.replace(/\n/g, ''), 'base64').toString(
          'utf8',
        );
        const readmeTruncated = decoded.length > MAX_TEXT_CHARS;
        const text = readmeTruncated ? decoded.slice(0, MAX_TEXT_CHARS) : decoded;
        return {
          ...overview,
          readme: text,
          readmeTruncated,
        };
      }
      return {
        ...overview,
        readme: null,
      };
    });
  }

  async repoPermissions(repo: string): Promise<{
    fullName: unknown;
    defaultBranch: unknown;
    private: boolean;
    permissions: { admin: boolean; push: boolean; pull: boolean };
  }> {
    const token = this.requireToken();
    const data = (await this.api('/repos/' + repo, token)) as Record<string, unknown>;
    const permissions = (data.permissions ?? {}) as Record<string, unknown>;
    return {
      fullName: data.full_name,
      defaultBranch: data.default_branch,
      private: data.private === true,
      permissions: {
        admin: permissions.admin === true,
        push: permissions.push === true,
        pull: permissions.pull === true,
      },
    };
  }

  async getRefSha(repo: string, branch: string): Promise<string | null> {
    const token = this.requireToken();
    const data = await this.apiOptional(
      `/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`,
      token,
    );
    const sha = data && typeof data === 'object' ? (data as Record<string, unknown>).object : undefined;
    const value = sha && typeof sha === 'object' ? (sha as Record<string, unknown>).sha : undefined;
    return typeof value === 'string' ? value : null;
  }

  async pushFiles(input: {
    repo: string;
    branch: string;
    message: string;
    files: { path: string; content: string }[];
  }): Promise<{ repo: string; branch: string; commitSha: string; verified: true; files: number; createdBranch: boolean }> {
    const token = this.requireToken();
    const permissions = await this.repoPermissions(input.repo);
    let baseBranch = input.branch;
    let baseSha = await this.getRefSha(input.repo, baseBranch);
    const createdBranch = baseSha === null;
    if (!baseSha) {
      if (typeof permissions.defaultBranch !== 'string' || !permissions.defaultBranch) {
        throw new Error('既定ブランチを取得できませんでした');
      }
      baseBranch = permissions.defaultBranch;
      baseSha = await this.getRefSha(input.repo, baseBranch);
      if (!baseSha) throw new Error('基準ブランチの参照を取得できませんでした');
    }
    const baseCommit = (await this.api(`/repos/${input.repo}/git/commits/${baseSha}`, token)) as Record<string, unknown>;
    const baseTree = (baseCommit.tree as Record<string, unknown> | undefined)?.sha;
    if (typeof baseTree !== 'string') throw new Error('基準ツリーを取得できませんでした');
    const tree = [];
    for (const file of input.files) {
      const blob = (await this.apiJson(`/repos/${input.repo}/git/blobs`, token, 'POST', {
        content: Buffer.from(file.content, 'utf8').toString('base64'), encoding: 'base64',
      })) as Record<string, unknown>;
      if (typeof blob.sha !== 'string') throw new Error('blob の作成結果を取得できませんでした');
      tree.push({ path: file.path, mode: '100644', type: 'blob', sha: blob.sha });
    }
    const treeData = (await this.apiJson(`/repos/${input.repo}/git/trees`, token, 'POST', {
      base_tree: baseTree, tree,
    })) as Record<string, unknown>;
    if (typeof treeData.sha !== 'string') throw new Error('tree の作成結果を取得できませんでした');
    const commit = (await this.apiJson(`/repos/${input.repo}/git/commits`, token, 'POST', {
      message: input.message, tree: treeData.sha, parents: [baseSha],
    })) as Record<string, unknown>;
    if (typeof commit.sha !== 'string') throw new Error('commit の作成結果を取得できませんでした');
    if (createdBranch) {
      await this.apiJson(`/repos/${input.repo}/git/refs`, token, 'POST', {
        ref: `refs/heads/${input.branch}`, sha: commit.sha,
      });
    } else {
      await this.apiJson(`/repos/${input.repo}/git/refs/heads/${encodeURIComponent(input.branch)}`, token, 'PATCH', {
        sha: commit.sha, force: false,
      });
    }
    const verifiedSha = await this.getRefSha(input.repo, input.branch);
    if (verifiedSha !== commit.sha) throw new Error('push の着地を確認できませんでした');
    return { repo: input.repo, branch: input.branch, commitSha: commit.sha, verified: true, files: input.files.length, createdBranch };
  }

  async deleteBranch(repo: string, branch: string): Promise<{ repo: string; branch: string; deleted: true }> {
    if (branch === 'main') throw new Error('main は削除できません');
    const token = this.requireToken();
    const permissions = await this.repoPermissions(repo);
    if (branch === permissions.defaultBranch) throw new Error('既定ブランチは削除できません');
    const res = await this.requestRaw(`/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, token, { method: 'DELETE' });
    if (res.status === 404) throw new Error('GitHub API が 404 を返しました');
    if (!res.ok) throw new Error(`GitHub API が ${res.status} を返しました`);
    return { repo, branch, deleted: true };
  }

  async listActionRuns(repo: string): Promise<{ runs: unknown[] }> {
    const token = this.requireToken();
    const data = (await this.api(`/repos/${repo}/actions/runs?per_page=10`, token)) as Record<string, unknown>;
    const rows = Array.isArray(data.workflow_runs) ? data.workflow_runs : [];
    return { runs: rows.map((row) => {
      const o = row as Record<string, unknown>;
      return { id: o.id, name: o.name, status: o.status, conclusion: o.conclusion, headBranch: o.head_branch, event: o.event, runNumber: o.run_number, createdAt: o.created_at, url: o.html_url };
    }) };
  }

  async dispatchWorkflow(input: { repo: string; workflow: string; ref: string; inputs?: Record<string, string> }): Promise<{ repo: string; workflow: string; ref: string; dispatched: true; quotaNote: string }> {
    if (!validateWorkflowId(input.workflow) || !validateBranchName(input.ref)) {
      throw new Error('workflow または ref が不正です');
    }
    if (input.inputs !== undefined && (typeof input.inputs !== 'object' || input.inputs === null || Array.isArray(input.inputs))) {
      throw new Error('inputs が不正です');
    }
    if (input.inputs !== undefined) {
      const entries = Object.entries(input.inputs);
      if (entries.length > 10 || entries.some(([key, value]) => !key || typeof value !== 'string')) {
        throw new Error('inputs が不正です');
      }
    }
    const token = this.requireToken();
    await this.apiJson(`/repos/${input.repo}/actions/workflows/${encodeURIComponent(input.workflow)}/dispatches`, token, 'POST', {
      ref: input.ref,
      ...(input.inputs === undefined ? {} : { inputs: input.inputs }),
    });
    return { repo: input.repo, workflow: input.workflow, ref: input.ref, dispatched: true, quotaNote: 'GitHub Actions の無料枠（月2,000分）を消費します。APKビルドは約8.5分/回です。' };
  }
}

/** BANTOH_GITHUB=0 で無効化。それ以外は常時有効（鍵が無ければ生成する） */
export function createGitHubFromEnv(): { store: GitHubStore; service: GitHubService } | undefined {
  if (process.env.BANTOH_GITHUB === '0') return undefined;
  const keyFile = process.env.BANTOH_GITHUB_KEY_FILE ?? './bantoh-github-key.txt';
  if (!existsSync(keyFile)) {
    writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600 });
    console.log(`bantoh github: generated a new key file at ${keyFile}`);
  }
  const store = new GitHubStore(
    process.env.BANTOH_GITHUB_DB ?? './bantoh-github.sqlite',
    loadKeyFile(keyFile),
  );
  console.log('bantoh github: enabled');
  return { store, service: new GitHubService(store) };
}
