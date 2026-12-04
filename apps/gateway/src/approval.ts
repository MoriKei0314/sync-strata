import { randomUUID } from 'node:crypto';
import { openSqlite, type SqliteDb } from '@bantoh/budget';
import type { ApprovalRecord, GatewayDeps } from './types.js';
import { decidePermission, type PermissionContext } from './e4.js';

interface ApprovalRow {
  id: string;
  tool: string;
  args_json: string;
  status: string;
  created_at: number;
  decided_at: number | null;
  result_json: string | null;
}

/** 継続許可（グラント）: 指定ツールの実行を期限まで事前承認する。いつでも取消し可能 */
export interface ApprovalGrant {
  id: string;
  tool: string;
  createdAt: number;
  /** null は無期限 */
  expiresAt: number | null;
}

interface GrantRow {
  id: string;
  tool: string;
  created_at: number;
  expires_at: number | null;
}

const DEFAULT_DANGEROUS_PREFIXES = ['shell.', 'file.write', 'file.delete', 'browser.', 'rea.', 'xpost.'];

/** rea. は全件承認制: REA 自体に呼び出しごとの承認機構が無く、承認はホスト側の
 * 責務と REA のスキル文書に明記されているため、接頭辞で一括して危険扱いにする
 * （rea.result_view のようなローカル読み取りも含め、初期は一律ゲートする）。 */

/** ブラウザ系のうち読み取り専用のものは承認不要にする（操作系 browser.act のみ承認制） */
const SAFE_BROWSER_TOOLS = new Set(['browser.open', 'browser.screenshot', 'browser.close']);

/** browser.act のうちページを変更しない読み取り系アクション */
export const SAFE_BROWSER_ACT_ACTIONS = new Set(['wait', 'text', 'scroll', 'find', 'goto', 'outline', 'blocks', 'prices', 'forms']);

export function isSafeBrowserAct(args: Record<string, unknown>): boolean {
  return typeof args.action === 'string' && SAFE_BROWSER_ACT_ACTIONS.has(args.action);
}

/** 常に承認を要するツール（外部 API 呼び出し等、接頭辞規則に当てはまらないもの） */
const ALWAYS_GATED_TOOLS = new Set([
  'api.call',
  'memory.forget',
  'skill.create',
  'media.image',
  'media.transcribe',
  'media.speak',
  'media.video',
  'media.podcast',
  'mail.send',
  'gmail.send',
  'smarthome.control',
  // 購入ハーネスの送信（決定的な決済確定）。承認はカート内容ハッシュに紐づき、
  // 実行時に purchase.ts が現在ハッシュと照合する（不一致は失効として拒否）。
  'purchase.submit',
  // OpenMuse/OpenDots 取り込み: 永続的な自動化の作成・削除と、既存成果物の
  // 内容差し替えは常時ゲート（内容は承認レコードの args に固定される）。
  'hook.create',
  'hook.delete',
  'artifact.update',
  'page.create',
  'page.update',
  'page.delete',
  // セッションの状態を変更・削除するため、実行前にユーザーの承認を要する。
  'session.archive',
  'session.delete',
  // リマインドの作成・削除は永続的なジョブ状態を変更するため常時承認制。
  'job.create',
  'job.delete',
  // 実行系のため常時承認。dev. 接頭辞を名前規則で危険化はしない。
  'dev.test',
  // ホスト連携（Wave E）は再起動・Sync の状態変更を常時承認制にする。
  'host.restart_gateway',
  'host.sync_start',
  'host.sync_stop',
  // GitHub の書き込み・Actions 実行・ブランチ削除は常時承認制。
  'github.push',
  'github.dispatch',
  'github.branch_delete',
]);

export function defaultIsDangerousTool(tool: string): boolean {
  if (SAFE_BROWSER_TOOLS.has(tool)) return false;
  if (ALWAYS_GATED_TOOLS.has(tool)) return true;
  return DEFAULT_DANGEROUS_PREFIXES.some((p) => tool.startsWith(p));
}

/** 承認の有効期限（ms）を環境変数から読む。BANTOH_APPROVAL_TTL_MS、既定10分 */
export function approvalTtlFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.BANTOH_APPROVAL_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 600_000;
}

/**
 * 承認ゲート。危険ツールは承認レコードなしに実行されない。
 * fail-closed: 未応答・期限切れ・却下はいずれも実行拒否。
 */
export class ApprovalGate {
  private records = new Map<string, ApprovalRecord>();
  private grants = new Map<string, ApprovalGrant>();
  private readonly ttlMs: number;
  private readonly isDangerous: (tool: string) => boolean;
  private readonly db?: SqliteDb;

  constructor(private deps: Pick<GatewayDeps, 'tools' | 'isDangerousTool' | 'approvalTtlMs' | 'audit' | 'notify' | 'approvalsDbPath' | 'permissions' | 'purchaseGrantCheck' | 'approvalArgs'>) {
    // 既定は10分。通知を受けて人がスマホで承認する現実の所要時間に合わせる
    // （60秒では通知→アプリ起動→承認が間に合わず、フローが事実上使えなかった）。
    // 期限切れは従来どおり実行拒否（fail-closed）
    this.ttlMs = deps.approvalTtlMs ?? 600_000;
    this.isDangerous = deps.isDangerousTool ?? defaultIsDangerousTool;
    // 永続化: BANTOH_APPROVALS_DB 指定時は SQLite に保存し、再起動後も
    // 承認待ち・承認済み・履歴が残る（従来はインメモリで再起動により消失した）。
    if (deps.approvalsDbPath) {
      this.db = openSqlite(deps.approvalsDbPath);
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS approvals (
           id TEXT PRIMARY KEY, tool TEXT NOT NULL, args_json TEXT NOT NULL,
           status TEXT NOT NULL, created_at INTEGER NOT NULL,
           decided_at INTEGER, result_json TEXT
         )`,
      );
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS approval_grants (
           id TEXT PRIMARY KEY, tool TEXT NOT NULL,
           created_at INTEGER NOT NULL, expires_at INTEGER
         )`,
      );
      const grantRows = this.db.all<GrantRow>('SELECT * FROM approval_grants');
      for (const row of grantRows) {
        if (row.expires_at !== null && row.expires_at <= Date.now()) {
          this.db.run('DELETE FROM approval_grants WHERE id = ?', row.id);
          continue;
        }
        this.grants.set(row.id, {
          id: row.id,
          tool: row.tool,
          createdAt: row.created_at,
          expiresAt: row.expires_at,
        });
      }
      const rows = this.db.all<ApprovalRow>('SELECT * FROM approvals');
      for (const row of rows) {
        this.records.set(row.id, {
          id: row.id,
          tool: row.tool,
          args: JSON.parse(row.args_json) as Record<string, unknown>,
          status: row.status as ApprovalRecord['status'],
          createdAt: row.created_at,
          decidedAt: row.decided_at ?? undefined,
          result: row.result_json ? JSON.parse(row.result_json) : undefined,
        });
      }
    }
  }

  /** 状態変化を永続化する（DB 未使用時は無処理） */
  private save(rec: ApprovalRecord): void {
    this.db?.run(
      `INSERT INTO approvals (id, tool, args_json, status, created_at, decided_at, result_json)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status,
         decided_at = excluded.decided_at, result_json = excluded.result_json`,
      rec.id,
      rec.tool,
      JSON.stringify(rec.args),
      rec.status,
      rec.createdAt,
      rec.decidedAt ?? null,
      rec.result === undefined ? null : JSON.stringify(rec.result),
    );
  }

  /* ---------- 継続許可（グラント） ---------- */

  /** ツールへの継続許可を発行する。ttlMs が null なら無期限 */
  grant(tool: string, ttlMs: number | null): ApprovalGrant {
    const grant: ApprovalGrant = {
      id: randomUUID(),
      tool,
      createdAt: Date.now(),
      expiresAt: ttlMs === null ? null : Date.now() + ttlMs,
    };
    this.grants.set(grant.id, grant);
    this.db?.run(
      'INSERT INTO approval_grants (id, tool, created_at, expires_at) VALUES (?, ?, ?, ?)',
      grant.id, grant.tool, grant.createdAt, grant.expiresAt,
    );
    this.deps.audit?.append('approval.grant.created', { id: grant.id, tool, expiresAt: grant.expiresAt });
    return grant;
  }

  /** 有効なグラントの一覧（期限切れは掃除する） */
  listGrants(): ApprovalGrant[] {
    const now = Date.now();
    for (const grant of [...this.grants.values()]) {
      if (grant.expiresAt !== null && grant.expiresAt <= now) {
        this.grants.delete(grant.id);
        this.db?.run('DELETE FROM approval_grants WHERE id = ?', grant.id);
      }
    }
    return [...this.grants.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  revokeGrant(id: string): boolean {
    const grant = this.grants.get(id);
    if (!grant) return false;
    this.grants.delete(id);
    this.db?.run('DELETE FROM approval_grants WHERE id = ?', id);
    this.deps.audit?.append('approval.grant.revoked', { id, tool: grant.tool });
    return true;
  }

  /**
   * そのツールの有効なグラントを全て失効させる（失効件数を返す）。
   * 権限モードを ask/deny へ明示設定したときに、過去の「常に許可」が
   * 設定より勝ってしまう不整合を断つために使う。
   */
  revokeGrantsForTool(tool: string): number {
    let count = 0;
    for (const grant of this.listGrants()) {
      if (grant.tool === tool && this.revokeGrant(grant.id)) count++;
    }
    if (count > 0) {
      this.deps.audit?.append('approval.grants.revoked_for_tool', { tool, count });
    }
    return count;
  }

  /** そのツールに有効なグラントがあれば返す */
  activeGrant(tool: string): ApprovalGrant | undefined {
    const now = Date.now();
    return this.listGrants().find(
      (g) => g.tool === tool && (g.expiresAt === null || g.expiresAt > now),
    );
  }

  /** 登録済みツールの一覧（名前と危険度）。UI のツール選択用 */
  listTools(): { name: string; dangerous: boolean }[] {
    return Object.keys(this.deps.tools ?? {})
      .sort()
      .map((name) => ({ name, dangerous: this.isDangerous(name) }));
  }

  list(): ApprovalRecord[] {
    return [...this.records.values()];
  }

  get(id: string): ApprovalRecord | undefined {
    const rec = this.records.get(id);
    if (rec && rec.status === 'pending' && Date.now() - rec.createdAt > this.ttlMs) {
      rec.status = 'expired';
      this.save(rec);
      this.deps.audit?.append('approval.expired', { id, tool: rec.tool });
    }
    return rec;
  }

  /** 危険ツールは承認待ちレコードを作って返す。安全ツールは即時実行する */
  async requestExecution(
    tool: string,
    args: Record<string, unknown>,
    approvalId?: string,
    context?: PermissionContext,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    // E4: 権限判定（アクション単位 Allow/Ask/Deny、宛先グラント、背景同期、
    // スコープ上書き、プロトコル上限）を承認フローの前段で効かせる。
    // 設定が無ければ従来挙動（危険=承認、安全=即時）と一致する。
    const dangerousForExecution =
      tool === 'browser.act' ? !isSafeBrowserAct(args) : this.isDangerous(tool);
    const perm = this.deps.permissions
      ? decidePermission(this.deps.permissions, {
          tool,
          args,
          isDangerous: dangerousForExecution,
          context,
        })
      : null;
    if (perm?.decision === 'deny') {
      this.deps.audit?.append('permission.denied', { tool, reason: perm.reason });
      this.deps.permissions?.logActivity('permission.denied', tool, perm.reason);
      return { status: 403, body: { error: `permission denied: ${perm.reason}`, denied: true } };
    }
    if (!approvalId && perm?.decision === 'allow') {
      const run = await this.runTool(tool, args);
      if (!run.ok) return run.response;
      this.deps.permissions?.logActivity('tool.executed', tool, perm.reason);
      return { status: 200, body: { executed: true, result: run.result, viaPermission: perm.reason } };
    }
    const needsAsk = perm ? perm.decision === 'ask' : dangerousForExecution;
    if (!needsAsk) {
      const run = await this.runTool(tool, args);
      if (!run.ok) return run.response;
      this.deps.permissions?.logActivity('tool.executed', tool, '既定（安全ツール）');
      return { status: 200, body: { executed: true, result: run.result } };
    }
    if (approvalId) {
      const rec = this.get(approvalId);
      if (!rec) return { status: 404, body: { error: 'approval not found' } };
      if (rec.tool !== tool) return { status: 400, body: { error: 'approval tool mismatch' } };
      if (rec.status === 'approved') {
        const run = await this.runTool(tool, rec.args);
        // 実行が例外で失敗した場合は executed にせず approved のまま残す
        // （再送で再実行できる。成功として記録してしまうと結果が失われる）
        if (!run.ok) return run.response;
        rec.status = 'executed';
        rec.result = run.result;
        this.save(rec);
        this.deps.audit?.append('tool.executed', { tool, approvalId });
        this.deps.permissions?.logActivity('tool.executed', tool, '承認を経て実行');
        return { status: 200, body: { executed: true, result: run.result } };
      }
      if (rec.status === 'executed') {
        return { status: 200, body: { executed: true, result: rec.result, cached: true } };
      }
      // pending / rejected / expired はいずれも実行しない（fail-closed）
      return { status: 403, body: { error: `approval ${rec.status}`, approvalId } };
    }
    // 継続許可（グラント）があれば、承認レコードを作らず即時実行する。
    // 発行・取消しは監査ログに残り、ユーザーは承認画面からいつでも取り消せる。
    // ただし権限設定が明示的に ask（ツールモード・上書き・プロトコル設定）の
    // ときは設定が常に勝ち、グラントでは実行しない（既定の ask は対象外で、
    // 従来どおりグラントが効く）。設定変更時にはグラント自体も失効させる
    // （revokeGrantsForTool）が、既に発行済みのグラントを取りこぼさない二重防御。
    const explicitAsk = perm?.decision === 'ask' && perm.explicit;
    // 購入グラント（E6）: browser.act のカート操作で、上限内・対象店舗・期限内の
    // ときだけ事前許可で実行する。browser 経由の決済確定は purchaseGrantCheck が
    // 常に false を返すため、ここには決して到達しない。購入ハーネスの
    // purchase.submit は、手段バインド付きグラントの範囲内（同一店舗・同一手段・
    // 同一通貨・上限内・照合済み・ハッシュ一致）の場合に限り判定側が true を返す。
    if (!explicitAsk && this.deps.purchaseGrantCheck?.(tool, args)) {
      const run = await this.runTool(tool, args);
      if (!run.ok) return run.response;
      this.deps.audit?.append('tool.executed', { tool, via: 'purchase-grant' });
      this.deps.permissions?.logActivity('tool.executed', tool, '購入グラント（上限内・カート操作）で実行');
      return { status: 200, body: { executed: true, result: run.result, viaPurchaseGrant: true } };
    }
    const grant = explicitAsk ? undefined : this.activeGrant(tool);
    if (grant) {
      const run = await this.runTool(tool, args);
      if (!run.ok) return run.response;
      this.deps.audit?.append('tool.executed', { tool, grantId: grant.id, via: 'grant' });
      this.deps.permissions?.logActivity('tool.executed', tool, '継続許可（グラント）で実行');
      return { status: 200, body: { executed: true, result: run.result, viaGrant: true } };
    }
    const rec: ApprovalRecord = {
      id: randomUUID(),
      tool,
      args: this.deps.approvalArgs?.(tool, args) ?? args,
      status: 'pending',
      createdAt: Date.now(),
    };
    this.records.set(rec.id, rec);
    this.save(rec);
    this.deps.audit?.append('approval.created', { id: rec.id, tool, args });
    // 通知は利便性のための付随動作。失敗しても承認フローは止めない（fail-closed は機構側で担保）
    try {
      this.deps.notify?.({ kind: 'approval.created', record: rec });
    } catch { /* 通知器の例外は無視する */ }
    return { status: 202, body: { executed: false, approvalId: rec.id, status: 'pending' } };
  }

  decide(id: string, approved: boolean, actor?: string): ApprovalRecord | undefined {
    const rec = this.get(id);
    if (!rec) return undefined;
    if (rec.status !== 'pending') return rec;
    rec.status = approved ? 'approved' : 'rejected';
    rec.decidedAt = Date.now();
    this.save(rec);
    this.deps.audit?.append(approved ? 'approval.approved' : 'approval.rejected', {
      id,
      tool: rec.tool,
      ...(actor ? { actor } : {}),
    });
    return rec;
  }

  /**
   * ツール実行の例外を、ターンを落とさない構造化エラー応答へ変換する。
   * DNS 失敗（ENOTFOUND）等の実行時例外が requestExecution を素通りすると、
   * チャットのターン全体が HTTP 500 で落ちてしまう（2026-11-28 の実障害）。
   * ここで捕捉して status/body として返せば、呼び出し側のツールループが
   * 「ツールエラー」としてモデルへ渡し、ターンは継続できる。
   */
  private async runTool(
    tool: string,
    args: Record<string, unknown>,
  ): Promise<
    | { ok: true; result: unknown }
    | { ok: false; response: { status: number; body: Record<string, unknown> } }
  > {
    try {
      return { ok: true, result: await this.execute(tool, args) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.audit?.append('tool.error', { tool, error: message });
      return {
        ok: false,
        response: { status: 500, body: { executed: false, error: message, toolError: true } },
      };
    }
  }

  private async execute(tool: string, args: Record<string, unknown>): Promise<unknown> {
    const executor = this.deps.tools?.[tool];
    if (executor) return executor(args);
    // 既定の安全なデモツールのみ内蔵する。危険ツールの実執行器は既定では存在しない
    if (tool === 'echo') return { echo: args };
    if (tool === 'time.now') return { now: new Date().toISOString() };
    throw new Error(`no executor registered for tool: ${tool}`);
  }
}
