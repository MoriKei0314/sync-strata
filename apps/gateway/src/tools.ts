import { existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { createBuiltinTools, reaToolsFromEnv, xpostToolsFromEnv, type ToolRoot } from '@bantoh/tools';
import type { BrainLike, ToolExecutor } from './types.js';

/**
 * 実ツール群（ファイル・シェル・Web）の Gateway 配線。
 * BANTOH_TOOLS=1 で有効化する。
 * ルート: プライマリ Vault（あれば 'vault'）＋ 作業用ディレクトリ（'work'、
 * BANTOH_TOOLS_WORKDIR、既定 ./tools-workspace）＋ dev（本番ではリポジトリルート /app、
 * work はスクラッチ、dev はリポジトリ自身）。BANTOH_TOOLS_ROOTS（JSON 配列）
 * で丸ごと上書きもできる。
 * 危険度の仕分けはツールの名前規約で承認ゲートが行う
 * （file.write / file.delete / shell.* は承認制、それ以外は即実行）。
 */
/**
 * リポジトリルートの探索: 起動時の cwd は npm workspace の都合で
 * apps/gateway になるため、process.cwd() をそのまま dev ルートにすると
 * /app/apps/gateway を指してしまう（本番実証で判明）。apps/gateway と
 * packages/tools の両方を持つ最寄りの祖先をリポジトリルートとする。
 * 見つからなければ cwd にフォールバックする。
 */
export function findRepoRoot(startDir: string): string {
  let dir = path.resolve(startDir);
  for (;;) {
    if (existsSync(path.join(dir, 'apps', 'gateway')) && existsSync(path.join(dir, 'packages', 'tools'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return path.resolve(startDir);
    dir = parent;
  }
}

export function resolveDevRoot(): string {
  const rawRoots = process.env.BANTOH_TOOLS_ROOTS;
  if (rawRoots) {
    let parsed: ToolRoot[] | null = null;
    try {
      parsed = JSON.parse(rawRoots) as ToolRoot[];
    } catch {
      parsed = null;
    }
    if (Array.isArray(parsed)) {
      const dev = parsed.find((r) => r && r.name === 'dev' && typeof r.path === 'string');
      if (!dev) throw new Error('BANTOH_TOOLS_ROOTS に dev ルートがありません');
      return dev.path;
    }
  }
  return process.env.BANTOH_TOOLS_DEVDIR ?? findRepoRoot(process.cwd());
}

export function createBuiltinToolsFromEnv(
  brain?: BrainLike,
): Record<string, ToolExecutor> | undefined {
  // REA ツールは BANTOH_REA=1 で独立に有効化できる（BANTOH_TOOLS と直交）。
  // REA は MCP クライアント経由の専用経路で、shell.run の制約を受けない。
  const reaTools = reaToolsFromEnv();
  const xpostTools = xpostToolsFromEnv();
  const mcpTools: Record<string, ToolExecutor> = { ...reaTools, ...xpostTools };
  if (process.env.BANTOH_TOOLS !== '1') {
    return Object.keys(mcpTools).length > 0 ? mcpTools : undefined;
  }
  let roots: ToolRoot[] = [];
  const rawRoots = process.env.BANTOH_TOOLS_ROOTS;
  if (rawRoots) {
    try {
      const parsed = JSON.parse(rawRoots) as ToolRoot[];
      roots = parsed.filter((r) => r && typeof r.name === 'string' && typeof r.path === 'string');
    } catch {
      console.warn('bantoh tools: BANTOH_TOOLS_ROOTS is not valid JSON; ignoring');
    }
  }
  if (roots.length === 0) {
    const vaultRoot = brain?.primaryVaultRoot?.();
    if (vaultRoot) roots.push({ name: 'vault', path: vaultRoot });
    const workdir = process.env.BANTOH_TOOLS_WORKDIR ?? './tools-workspace';
    if (!existsSync(workdir)) mkdirSync(workdir, { recursive: true });
    roots.push({ name: 'work', path: workdir });
    roots.push({ name: 'dev', path: resolveDevRoot() });
  }
  const { tools } = createBuiltinTools({ roots });
  console.log(`bantoh tools: enabled (roots: ${roots.map((r) => r.name).join(', ')})`);
  return { ...tools, ...mcpTools };
}
