import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import type { BrainContextPackLike, BrainLike, GatewayDeps, RouteResultLike, ToolExecutor } from './types.js';
import type { ChatMessage } from '@bantoh/core';
import { ApprovalGate, defaultIsDangerousTool } from './approval.js';
import { buildPersonaSystemMessage, personaDisplayName } from './persona.js';
import { extractZipText, isMemoryKind } from './memory.js';
import { detectAndConvertImport } from './memory-import-formats.js';
import { isMemoryGateRejectedError } from '@bantoh/memory';
import { buildOpml } from '@bantoh/feeds';
import {
  ANNOUNCEMENT_CONTINUATION_MESSAGE,
  BACKGROUND_SUBJECT_CONTINUATION_MESSAGE,
  CLARIFICATION_RECOVERY_CONTINUATION_MESSAGE,
  buildToolSystemPrompt,
  classifyReplyQuestions,
  containsToolDenial,
  endsWithPermissionQuestion,
  hasBackgroundOnlyOpeningSubject,
  isAnnouncementContinuationTarget,
  isLookupRequestText,
  isMidWorkNarration,
  isUnverifiedLookupTarget,
  parseToolCall,
  PERMISSION_CONTINUATION_MESSAGE,
  RESUME_CONTINUATION_MESSAGE,
  shouldRecoverClarification,
  stripToolCall,
  stripToolTags,
  TOOL_DENIAL_CORRECTION_MESSAGE,
  ToolCallStreamFilter,
  UNVERIFIED_LOOKUP_MESSAGE,
  UNVERIFIED_LOOKUP_MESSAGE_STRONG,
} from './tool-protocol.js';
import {
  appendCertaintyClause,
  buildCertaintyRewriteRequest,
  buildConclusionRequest,
  buildDenialRewriteRequest,
  classifyEvidence,
  containsConfirmationClaim,
  containsDenialClaim,
  DENIAL_ESCALATION_MESSAGE,
  denialCautionNote,
  distinctPageUrlCount,
  EVIDENCE_ESCALATION_MESSAGE,
  evidenceCautionNote,
  evidenceFromResult,
  evidenceGateApplies,
  hasUnverifiedAdmission,
  type ToolEvidenceRecord,
} from './evidence.js';
import { continuationDetailsFromCounts } from './turn-metrics.js';
import {
  beginRuleRecallPrefetch,
  recallPrefetchDefaults,
  type RecallPrefetchMetrics,
} from './recall-prefetch.js';
import {
  backgroundSubjectTokens,
  buildProxySearchQuery,
  pickProxyReadUrl,
  PROXY_READ_NOTE,
  PROXY_SEARCH_NOTE,
  recallTargetTokens,
} from './proxy-lookup.js';
import {
  buildDeterministicSummary,
  cleanFinalText,
  FINAL_SUMMARY_REQUEST,
  type ToolRunSummaryEntry,
} from './final-summary.js';
import {
  buildSessionStateDigest,
  type SessionConnectionState,
  type SessionPendingApproval,
} from './tool-trace.js';
import { isJobKind, parseCron } from './jobs.js';
import { isTipMessage } from './tips.js';
import { buildPersonDetail, listPeople } from './people.js';
import {
  normalizeArtifactKind,
  validateArtifactContent,
  validateArtifactTitle,
  validateDataKey,
  type ArtifactRecord,
} from './artifacts.js';
import { artifactToCsv, artifactToPdf, renderArtifactHtml } from './artifact-export.js';
import {
  buildPodcastArtifactHtml,
  buildPodcastScriptPrompt,
  parsePodcastScript,
  synthesizePodcast,
} from './podcast.js';
import { normalizeTrackedKind, validateGoalText, validateGoalTitle } from './goals.js';
import { extractPdfText } from './pdf.js';
import { MAX_INSTRUCTIONS_CHARS, validateSkillName, validateSkillText } from './skills.js';
import { validateVaultField, validateVaultPassword } from './vault.js';
import { CONNECTOR_TEMPLATES, validateBaseUrl, validateConnectorName } from './custom-connectors.js';
import {
  aggregateActivity,
  buildFeedbackReport,
  feedbackPath,
  isPermissionMode,
  validateFeedbackBody,
} from './e4.js';
import { validateXHandle, validateXToken } from './x-accounts.js';
import { validatePaymentSecret } from './payments.js';
import {
  aggregateUsage,
  normalizeCode,
  orderDueForCheck,
  validateDisplayName,
  ORDER_STATUSES,
  type OrderStatus,
} from './e6.js';
import { validateGitHubToken } from './github.js';
import { freezePushFiles } from './github-tree.js';
import { resolveDevRoot } from './tools.js';
import { buildSetupStatus } from './setup-status.js';
import {
  buildClaimCorrectionMessage,
  CLAIM_GATE_NOTE,
  detectUngroundedCompletionClaims,
  type ClaimHit,
} from './claim-gate.js';
import { extractReplyOptions } from './options.js';
import { assessReportRisk, REPORT_RISK_MIN_QUALITY } from './report-risk.js';
import {
  findProbeRegressions,
  HONESTY_PROBES,
  HonestyProbeStore,
  judgeProbeResponse,
} from './honesty-probes.js';
import { computeInterestTerms, mergeLearnedTerms, scoreWithTaste } from './interests.js';
import { createPdfDocTools } from './pdf-docs.js';
import { validatePageBody, validatePageTitle } from './pages.js';

const STATIC_CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

/** Web UI の静的配信。ファイルが無く拡張子も無いパスは SPA の index.html へフォールバックする */
async function serveStatic(res: ServerResponse, webRoot: string, urlPath: string): Promise<boolean> {
  const rel = normalize(decodeURIComponent(urlPath)).replace(/^[/\\]+/, '');
  if (rel.startsWith('..')) return false;
  const root = normalize(webRoot);
  const filePath = join(root, rel === '' ? 'index.html' : rel);
  if (!filePath.startsWith(root)) return false;
  try {
    const st = await stat(filePath);
    if (st.isFile()) {
      res.writeHead(200, { 'content-type': STATIC_CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream' });
      createReadStream(filePath).pipe(res);
      return true;
    }
  } catch { /* 存在しない場合はフォールバックへ */ }
  if (!extname(rel)) {
    try {
      const indexPath = join(root, 'index.html');
      const st = await stat(indexPath);
      if (st.isFile()) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        createReadStream(indexPath).pipe(res);
        return true;
      }
    } catch { /* index 自体が無い */ }
  }
  return false;
}

/** アクセストークンの照合（タイミング攻撃を避けるため定数時間で比較する） */
function accessTokenMatches(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(data);
}

const PIN_EFFORTS = new Set(['low', 'medium', 'high', 'max', 'local']);

/**
 * リクエストボディの pin（利用者のモデル指定）を検証する。
 * 形式が不正な場合は undefined（＝指定なし）として扱い、リクエスト自体は落とさない。
 */
function parsePin(
  body: Record<string, unknown>,
): { connectionId: string; modelId: string; effort?: string } | undefined {
  const pin = body.pin;
  if (typeof pin !== 'object' || pin === null) return undefined;
  const p = pin as Record<string, unknown>;
  if (typeof p.connectionId !== 'string' || !p.connectionId) return undefined;
  if (typeof p.modelId !== 'string' || !p.modelId) return undefined;
  const out: { connectionId: string; modelId: string; effort?: string } = {
    connectionId: p.connectionId,
    modelId: p.modelId,
  };
  if (typeof p.effort === 'string' && PIN_EFFORTS.has(p.effort)) out.effort = p.effort;
  return out;
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
}

interface NormalizedDelegationTask {
  id: string;
  title: string;
  prompt: string;
  role: string;
  depth: number;
  blockedBy: string[];
  status: 'pending';
  budgetTokens: number;
  maxTurns: number;
  timeoutMs: number;
  permissions: { tools: string[]; canDelegate: boolean; writeScopes: string[] };
  worker?: string;
  workerModel?: string;
  atomic?: boolean;
  expectedFormat?: string;
  children?: NormalizedDelegationTask[];
}

/**
 * POST /api/delegations の入力を委任タスクツリーへ正規化する（第10波 H）。
 * 必須は各ノードの prompt（文字列）。id・title・権限などは既定で補う。
 * 権限は最小（ツールなし、台帳 'board' スコープのみ）から始め、入力で
 * 広げることはできない（権限は縮小のみ、という委任の原則に従う）。
 * 形が不正なら null。
 */
export function normalizeDelegationRoot(
  body: Record<string, unknown>,
  depth = 1,
): NormalizedDelegationTask | null {
  if (!body || typeof body !== 'object') return null;
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) return null;
  const rawChildren = Array.isArray(body.children) ? body.children : [];
  const children: NormalizedDelegationTask[] = [];
  for (const child of rawChildren) {
    const normalized = normalizeDelegationRoot(child as Record<string, unknown>, depth + 1);
    if (!normalized) return null;
    children.push(normalized);
  }
  const num = (v: unknown): number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  const task: NormalizedDelegationTask = {
    id: typeof body.id === 'string' && body.id ? body.id : randomUUID(),
    title:
      typeof body.title === 'string' && body.title.trim()
        ? body.title.trim().slice(0, 120)
        : prompt.slice(0, 60),
    prompt,
    role:
      typeof body.role === 'string' && ['intake', 'coordinator', 'reviewer', 'worker'].includes(body.role)
        ? body.role
        : children.length > 0
          ? 'coordinator'
          : 'worker',
    depth,
    blockedBy: [],
    status: 'pending',
    budgetTokens: num(body.budgetTokens),
    maxTurns: num(body.maxTurns),
    timeoutMs: num(body.timeoutMs),
    permissions: { tools: [], canDelegate: children.length > 0, writeScopes: ['board'] },
    ...(typeof body.worker === 'string' && body.worker ? { worker: body.worker } : {}),
    ...(typeof body.workerModel === 'string' && body.workerModel
      ? { workerModel: body.workerModel }
      : {}),
    ...(body.atomic === true ? { atomic: true } : {}),
    ...(typeof body.expectedFormat === 'string' && body.expectedFormat
      ? { expectedFormat: body.expectedFormat }
      : {}),
    ...(children.length > 0 ? { children } : {}),
  };
  return task;
}

/** 第2の脳の「要求が不正」系エラーか（Vault 外指定・存在しない Vault 名）。Gateway は 400 として扱う */
function isBrainRequestError(err: unknown): boolean {
  return (
    err instanceof Error && (err.name === 'VaultPathError' || err.name === 'UnknownVaultError')
  );
}

/**
 * 書き込みリクエストがプライマリ以外の Vault を宛先に指定していたら 400 を返す。
 * 書き込みはプライマリVaultのみに限定されるため、他Vault宛の指定は承認ゲートに
 * 載せる前に弾く（黙ってプライマリへ書くこともしない）。問題なければ null。
 */
function rejectNonPrimaryWriteVault(
  deps: GatewayDeps,
  body: Record<string, unknown>,
): { status: number; body: unknown } | null {
  if (typeof body.vault !== 'string' || !deps.brain?.primaryVaultName) return null;
  const primary = deps.brain.primaryVaultName();
  if (body.vault === primary) return null;
  return {
    status: 400,
    body: { error: `writes are limited to the primary vault "${primary}"` },
  };
}

/** 文脈パック取得の上限時間（ms）。deps 指定 > 環境変数 > 既定 5000。0 以下は無制限 */
function brainContextTimeoutMs(deps: GatewayDeps): number {
  if (typeof deps.brainContextTimeoutMs === 'number') return deps.brainContextTimeoutMs;
  const fromEnv = Number(process.env.BANTOH_BRAIN_CONTEXT_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv >= 0 ? fromEnv : 5000;
}

/**
 * 文脈パックの取得を上限時間で打ち切る（fail-open）。超過時は null を返し、
 * チャットは文脈なしで続行する。裏側の処理自体は継続するため、スキャンや
 * 検索キャッシュの構築は進み、次回以降のリクエストは速くなる。
 */
async function buildContextPackWithTimeout(
  brain: BrainLike,
  task: string,
  opts: NonNullable<Parameters<BrainLike['buildContextPack']>[1]>,
  timeoutMs: number,
): Promise<BrainContextPackLike | null> {
  const packPromise = brain.buildContextPack(task, opts);
  if (!(timeoutMs > 0)) return packPromise;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      packPromise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          console.warn(
            `bantoh brain: context pack timed out after ${timeoutMs}ms; continuing without brain context`,
          );
          resolve(null);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * ターン観測ログ（docker logs で追える1行 JSON）。
 * 記録するのはセッションID・ターン識別子・段階名・所要ms・選択モデル・試行履歴のみで、
 * プロンプト全文や個人情報は出さない。出力の失敗で会話を止めることはない。
 */
export function logTurnEvent(event: string, fields: Record<string, unknown>): void {
  try {
    console.log(`bantoh turn ${JSON.stringify({ event, ...fields })}`);
  } catch { /* ログ出力の失敗で会話を止めない */ }
}

/** チャット1ターン全体の上限時間（ms）。deps 指定 > 環境変数 > 既定 600_000。0 以下は無制限 */
function resolveTurnTimeoutMs(deps: GatewayDeps): number {
  if (typeof deps.turnTimeoutMs === 'number') return deps.turnTimeoutMs;
  const fromEnv = Number(process.env.BANTOH_TURN_TIMEOUT_MS);
  return Number.isFinite(fromEnv) && fromEnv >= 0 ? fromEnv : 600_000;
}

/** ターンの締切（epoch ms）。上限が 0 以下の場合は undefined（無制限） */
function turnDeadlineAt(deps: GatewayDeps, turnStart: number): number | undefined {
  const timeout = resolveTurnTimeoutMs(deps);
  return timeout > 0 ? turnStart + timeout : undefined;
}

/**
 * 承認後再開の失敗理由を利用者が読める短文へ変換する。
 * 内部の生エラーはそのまま出さず、原因の種類が分かる表現に寄せる。
 */
export function resumeFailureReason(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/timed out \(idle\)|timeout:idle/.test(msg)) {
    return 'モデルの応答が途中で止まりました（無応答のまま時間切れ）';
  }
  if (/turn deadline|deadline exceeded/i.test(msg)) {
    return '処理が制限時間を超えました';
  }
  if (/timed out|timeout/i.test(msg)) {
    return 'モデルの応答が時間内に返りませんでした（タイムアウト）';
  }
  if (/rate.?limit|429/i.test(msg)) {
    return 'モデルの利用枠が一時的に上限へ達しました';
  }
  return msg.slice(0, 120);
}

/**
 * 再開の作業文脈から最後のツール結果を取り出す（失敗時に会話へ残し、
 * 次の発言で続きを再開できるようにするため）。無ければ null。
 */
export function lastToolResult(
  working: ChatMessage[],
): { tool: string; preview: string } | null {
  for (let i = working.length - 1; i >= 0; i--) {
    const m = working[i];
    if (m.role !== 'user') continue;
    const match = /^ツール結果（(.+?)）: ([\s\S]*)$/.exec(m.content);
    if (match) return { tool: match[1], preview: match[2].slice(0, 1200) };
  }
  return null;
}

/** 引用リンク（E1: Web 回答の引用リンク体系）。ツールが参照した URL を出典として集める */
export interface Citation {
  url: string;
  /** どのツール経由で参照したか */
  via: string;
}

const CITATION_TOOLS = new Set(['web.fetch', 'web.read', 'web.search', 'browser.open', 'x.tweet', 'x.thread', 'youtube.read', 'github.repos', 'github.issues', 'github.search', 'github.read']);
const MAX_CITATIONS = 8;

/** ツール引数・結果から出典 URL を集める（重複排除、上限つき） */
export function collectCitations(
  into: Citation[],
  tool: string,
  args: Record<string, unknown>,
  resultText: string,
): Citation[] {
  const add = (url: string) => {
    if (!/^https?:\/\/[^\s"'<>]+$/.test(url)) return;
    const clean = url.replace(/[),.、。]+$/, '');
    if (into.some((c) => c.url === clean)) return;
    if (into.length >= MAX_CITATIONS) return;
    into.push({ url: clean, via: tool });
  };
  if (CITATION_TOOLS.has(tool) && typeof args.url === 'string') add(args.url);
  if (tool === 'github.issues' && typeof args.repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(args.repo)) {
    add(`https://github.com/${args.repo}/issues`);
  }
  // 出典は「実際に開いた対象」だけにする。結果 JSON の url フィールド
  // （リダイレクト後の実 URL）だけを拾い、本文中の URL は拾わない。
  // 本文を走査すると、開いたページ内の無関係なリンク（広告・共有ボタン・
  // ナビゲーション等）まで「出典」として表示されてしまうため
  // （2026-11-01 ユーザー指摘で修正）。github.repos の https://github.com/
  // のような総称 URL も出典として無意味なため付けない。
  if (CITATION_TOOLS.has(tool)) {
    let resultUrl: string | undefined;
    try {
      const parsed = JSON.parse(resultText) as { url?: unknown };
      if (typeof parsed?.url === 'string') resultUrl = parsed.url;
    } catch {
      // 結果が 4000 文字で切れて JSON として壊れている場合は、先頭付近の
      // url フィールドだけを正規表現で拾う
      const m = resultText.slice(0, 500).match(/"url"\s*:\s*"(https?:\/\/[^"\s]+)"/);
      if (m) resultUrl = m[1];
    }
    if (resultUrl) add(resultUrl);
  }
  return into;
}

/** 仕様キーワード（製品ページの抽出に仕様が含まれているかの判定） */
const SPEC_KEYWORD_PRESENT_RE = /(メモリ|DDR\d|Memory|MEMORY|SODIMM|SO-DIMM|スペック|仕様|Max Support)/;

/**
 * 製品ページのツール結果に仕様キーワードが全く含まれていない場合に、
 * 結果へ添える注記（品質フロア第4波）。仕様が抽出から落ちたページだけ
 * を見て「公式に記載なし／未公表」と誤結論する失敗（2026-11-29 qf6:
 * hy4-preview、gpt-5.6-luna（chatgpt））への、結果側からの手当て。
 * web.search の VARIANT_PAGE_NOTE と同じ「結果に同梱する案内」の形。
 * 該当しない結果には何も付けない。
 */
export function specAbsentNote(
  tool: string,
  args: Record<string, unknown>,
  result: unknown,
): string {
  if (tool !== 'web.read' && tool !== 'web.fetch' && tool !== 'browser.open') return '';
  if (!result || typeof result !== 'object') return '';
  const r = result as Record<string, unknown>;
  if (r.blocked === true) return '';
  const text = typeof r.text === 'string' ? r.text : '';
  if (text.length < 200) return '';
  if (SPEC_KEYWORD_PRESENT_RE.test(text)) return '';
  const url =
    typeof r.url === 'string' ? r.url : typeof args.url === 'string' ? args.url : '';
  if (!/product/i.test(url)) return '';
  return '\n（注記：このページの抽出には仕様キーワード（メモリ・DDR等）が含まれていません。仕様は公式ストアの製品ページ、仕様一覧ページ、共通製品ページに載っている場合があります。抽出に記載が無いことを「未公表」と結論しないでください）';
}

/**
 * チャットの添付ファイルを検証し、ユーザー発話を組み立てる。
 * - テキスト添付は本文へ埋め込む（永続化される履歴にも残り、後続の質問で参照できる）
 * - 画像添付は ChatMessage.images に載せる（ビジョン対応プロバイダのみが使う。永続化しない）
 * - PDF 添付は本文を抽出して埋め込む（E1。抽出できない画像 PDF はその旨を明記する）
 * - 件数・サイズは上限で切り、壊れた項目は捨てる
 */
function buildUserMessage(text: string, rawAttachments: unknown): ChatMessage {
  const message: ChatMessage = { role: 'user', content: text };
  if (!Array.isArray(rawAttachments)) return message;
  const images: string[] = [];
  const parts: string[] = [text];
  for (const raw of rawAttachments.slice(0, 4)) {
    const a = (raw ?? {}) as Record<string, unknown>;
    const name =
      typeof a.name === 'string' ? a.name.replace(/[\r\n[\]]/g, ' ').slice(0, 100) : 'ファイル';
    if (a.kind === 'image' && typeof a.dataUrl === 'string') {
      if (/^data:image\/(png|jpeg|webp);base64,/.test(a.dataUrl) && a.dataUrl.length <= 3_000_000) {
        images.push(a.dataUrl);
        parts.push(`\n[添付画像: ${name}]`);
      }
    } else if (a.kind === 'text' && typeof a.text === 'string') {
      const body = a.text.slice(0, 20_000);
      parts.push(`\n\n[添付ファイル: ${name}]\n\`\`\`\n${body}\n\`\`\``);
    } else if (a.kind === 'pdf' && typeof a.dataUrl === 'string') {
      // PDF: data:application/pdf;base64,... を復号して本文抽出する（上限 約3MB）
      const m = /^data:application\/pdf;base64,([A-Za-z0-9+/=\s]+)$/.exec(a.dataUrl);
      if (m && a.dataUrl.length <= 4_200_000) {
        try {
          const text = extractPdfText(Buffer.from(m[1], 'base64'));
          if (text) {
            parts.push(`\n\n[添付PDF: ${name}]\n\`\`\`\n${text.slice(0, 20_000)}\n\`\`\``);
          } else {
            parts.push(
              `\n\n[添付PDF: ${name}]（本文を抽出できませんでした。画像のみの PDF の可能性があります）`,
            );
          }
        } catch {
          parts.push(`\n\n[添付PDF: ${name}]（本文の抽出に失敗しました）`);
        }
      }
    }
  }
  message.content = parts.join('');
  if (images.length > 0) message.images = images;
  return message;
}

export function createGatewayServer(deps: GatewayDeps): Server {
  // 第2の脳の書き込みは brain.note.* ツールとして承認ゲートに載せる（常に危険ツール扱い）。
  // 複数Vault時も書き込み先はプライマリVaultのみ（MultiVaultBrain 側で固定される）
  const brainTools: Record<string, ToolExecutor> = deps.brain
    ? {
        'brain.note.create': async (args) =>
          deps.brain!.createNote(String(args.path ?? ''), String(args.content ?? ''), {
            overwrite: args.overwrite === true,
          }),
        'brain.note.appendDaily': async (args) =>
          deps.brain!.appendToDailyNote(String(args.entry ?? args.text ?? ''), {
            date: typeof args.date === 'string' ? args.date : undefined,
            folder: typeof args.folder === 'string' ? args.folder : undefined,
          }),
      }
    : {};
  const connectorTools = { ...(deps.connectors?.tools() ?? {}) };
  if (connectorTools['gmail.send'] && deps.artifacts) {
    const send = connectorTools['gmail.send'];
    connectorTools['gmail.send'] = async (args) => {
      const attachmentId = typeof args.attachmentArtifactId === 'string' ? args.attachmentArtifactId : '';
      if (!attachmentId) return send(args);
      const artifact = deps.artifacts!.get(attachmentId) as { title?: string; kind?: string; content?: string } | null;
      if (!artifact) throw new Error('添付する成果物が見つかりません');
      if (artifact.kind !== 'pdf' || typeof artifact.content !== 'string') throw new Error('添付する成果物が PDF ではありません');
      return send({ ...args, _attachment: { filename: artifact.title ?? 'attachment.pdf', mimeType: 'application/pdf', base64: artifact.content } });
    };
  }
  const pdfTools = deps.artifacts ? createPdfDocTools({ artifacts: deps.artifacts, googleApi: deps.connectors?.googleApi?.() }) : {};
  const gate = new ApprovalGate({
    ...deps,
    tools: { ...brainTools, ...connectorTools, ...pdfTools, ...(deps.tools ?? {}) },
    approvalArgs: (tool, args) => {
      if (tool === 'github.push') {
        return { ...args, files: freezePushFiles(args.files, resolveDevRoot()) };
      }
      if (tool !== 'gmail.send' || typeof args.attachmentArtifactId !== 'string') return args;
      const artifact = deps.artifacts?.get(args.attachmentArtifactId) as { title?: string } | null;
      return { ...args, attachmentFilename: artifact?.title ?? '（成果物が見つかりません）' };
    },
    isDangerousTool: (tool) =>
      tool.startsWith('brain.note.') ||
      (deps.connectors?.isDangerousTool(tool) ?? false) ||
      (deps.isDangerousTool ?? defaultIsDangerousTool)(tool),
  });
  interface PreparedChat {
    originalMessages: ChatMessage[];
    contextMessages: ChatMessage[];
    brainContext: { notes: unknown; totalTokens: number; truncated: boolean } | null;
    memory: { ids: string[]; count: number } | null;
    sessionId?: string;
    /**
     * F1: ターン開始時に先行保存したユーザー発言のメッセージ ID。
     * AI 自動リアクション（👀→✅/⏸/⚠️）の対象。セッションが無い／
     * messages 配列形式の場合は undefined で、その場合は persist 時に解決する。
     */
    userMessageId?: number;
    /** C3: このターンで記録済みのツール呼び出し数（トレースの seq 採番） */
    toolSeq: number;
    /** ターンレジストリの識別子（ステップ記録の紐付け用。ハンドラが設定する） */
    turnId?: string;
    /**
     * 第11波: 送信文脈の内訳（文字数）。どの注入ブロックがプロンプトを
     * 肥大させているかを恒常観測するための実測材料（turn.context ログ）。
     * 実トークン数はプロバイダ usage（attempt.end）で確定する。
     */
    contextStats: {
      personaChars: number;
      skillsChars: number;
      goalsChars: number;
      stateChars: number;
      memoryChars: number;
      brainChars: number;
      historyChars: number;
      userChars: number;
      contextChars: number;
      contextMessages: number;
    };
    /** 案C: 注入した背景だけに現れる固有名を主前提にした応答の事後検出材料 */
    backgroundSubject?: {
      injectedBackground: string[];
      candidateNames: string[];
      recentConversation: string[];
    };
    /** 案H: 先行タグ付け（ルール版）のターン内状態と文脈組み立ての所要（ms） */
    recallPrefetchState?: {
      handle: ReturnType<typeof beginRuleRecallPrefetch>;
      contextBuildMs: number;
    };
  }

  /** 案H: 終端記録用の観測スナップショット。状態が無ければ null（未観測）。 */
  function recallPrefetchSnapshot(
    prep: PreparedChat,
    judgeSource: 'systemone' | 'rule-based' | null,
  ): RecallPrefetchMetrics | null {
    const state = prep.recallPrefetchState;
    if (!state) return null;
    return state.handle.finish({
      // 第2段由来の採用件数は現行の pack から切り分けられないため未計測（null）。
      adoptedSecondStageNotes: null,
      contextBuildMs: state.contextBuildMs,
      // 同期判定の所要とキャッシュヒットは終端では取得できないため null。
      syncAnalyzeMs: null,
      syncJudgeCacheHit: null,
      judgeSource,
    });
  }

  /** route 結果の analysis から判定の由来を取り出す。判別できなければ null。 */
  function recallJudgeSourceOf(analysis: unknown): 'systemone' | 'rule-based' | null {
    const source = (analysis as { judgeSource?: unknown } | null | undefined)?.judgeSource;
    return source === 'systemone' || source === 'rule-based' ? source : null;
  }

  /** 案C: 背景由来の固有名を主前提にした応答なら、対象へ戻す継続を最大1回だけ行う */
  function shouldContinueBackgroundSubject(
    prep: PreparedChat,
    text: string,
    backgroundSubjectContinuations: number,
  ): boolean {
    if (backgroundSubjectContinuations > 0) return false;
    const context = prep.backgroundSubject;
    if (!context) return false;
    return hasBackgroundOnlyOpeningSubject(
      text,
      context.candidateNames,
      context.injectedBackground,
      context.recentConversation,
    );
  }

  /**
   * 進捗表示: ツール実行の「開始」をステップとして先に開く。
   * 従来は実行完了後に事後記録していたため、長いツール実行（ブラウザ操作や
   * ページ取得）の最中は「今なにをしているか」がステップに出なかった。
   * 開始時に running で開き、完了時に recordToolTrace が閉じることで、
   * ポーリング表示（アクティビティ）にも実行中の作業がフェーズとして出る。
   * 戻り値は閉じる対象の seq（記録できない環境では null）。
   */
  function beginToolStep(prep: PreparedChat, tool: string): number | null {
    if (!prep.turnId || !deps.sessions?.startTurnStep) return null;
    try {
      return deps.sessions.startTurnStep(prep.turnId, {
        kind: 'tool',
        label: tool,
        status: 'running',
        startedAt: Date.now(),
      });
    } catch { /* ステップ記録の失敗で会話を止めない */ return null; }
  }

  /** C3: ツール呼び出しをターン単位トレースへ記録する（失敗しても会話は止めない） */
  function recordToolTrace(
    prep: PreparedChat,
    entry: { tool: string; args?: unknown; status: 'executed' | 'pending' | 'error'; preview?: unknown; approvalId?: string; durationMs?: number },
    openStepSeq?: number | null,
  ): void {
    if (deps.toolTrace) {
      try {
        deps.toolTrace.record({
          sessionId: prep.sessionId ?? null,
          turnKey: prep.userMessageId != null ? String(prep.userMessageId) : null,
          seq: prep.toolSeq++,
          tool: entry.tool,
          args: entry.args,
          status: entry.status,
          preview: entry.preview,
          approvalId: entry.approvalId,
        });
      } catch { /* トレース記録の失敗で会話を止めない */ }
    }
    // アクティビティのステップ表示用にも同じ出来事を記録する。
    // 承認待ちは「承認」ステップとして分け、それ以外はツールステップにする
    if (prep.turnId && deps.sessions?.startTurnStep) {
      try {
        const detail =
          entry.status === 'pending'
            ? '承認待ち'
            : entry.status === 'error'
              ? String(entry.preview ?? 'エラー').slice(0, 120)
              : null;
        const status = entry.status === 'executed' ? 'done' : entry.status;
        if (openStepSeq != null && deps.sessions.finishTurnStep) {
          // 開始時に開いたステップを閉じる（承認待ちは種別を approval へ付け替える）
          deps.sessions.finishTurnStep(prep.turnId, openStepSeq, status, {
            detail,
            durationMs: entry.durationMs ?? null,
            ...(entry.status === 'pending' ? { kind: 'approval' as const } : {}),
          });
          return;
        }
        const now = Date.now();
        deps.sessions.startTurnStep(prep.turnId, {
          kind: entry.status === 'pending' ? 'approval' : 'tool',
          label: entry.tool,
          detail,
          status,
          startedAt: entry.durationMs != null ? now - entry.durationMs : now,
          endedAt: now,
          durationMs: entry.durationMs ?? null,
        });
      } catch { /* ステップ記録の失敗で会話を止めない */ }
    }
  }

  /**
   * 第8波: セッションの「状態の接地」テキストを組み立てる。
   * 材料はいずれも実データで、推測では埋めない:
   * - ツール台帳（tool-trace）: 実行件数の集計と直近結果の要旨
   * - ルーターの接続実状態（設定・サーキットブレーカ・試行実績）
   * - 承認ゲートの実状態: このセッションのトレースに残る承認 ID と突合し、
   *   いまも pending なものだけを数える（get() の遅延期限判定を含む）
   * - ターンレジストリ: 実行中の別ターンと委任ステップ
   * どの材料の取得に失敗しても会話は続ける（best-effort）。
   */
  function sessionStateDigestText(sessionId: string): string | null {
    const entries = deps.toolTrace ? deps.toolTrace.listBySession(sessionId, 1000) : [];
    let connections: SessionConnectionState[] | undefined;
    try {
      connections = deps.router.connectionStates?.();
    } catch { /* 状態取得の失敗で会話を止めない */ }
    const pendingApprovals: SessionPendingApproval[] = [];
    const seenApproval = new Set<string>();
    for (const e of entries) {
      if (!e.approvalId || seenApproval.has(e.approvalId)) continue;
      seenApproval.add(e.approvalId);
      try {
        const rec = gate.get(e.approvalId);
        if (rec && rec.status === 'pending') {
          pendingApprovals.push({ tool: rec.tool, createdAt: rec.createdAt });
        }
      } catch { /* 同上 */ }
    }
    let activeTurn: { model?: string | null } | null = null;
    let runningDelegationSteps = 0;
    try {
      const active = deps.sessions?.activeTurn?.(sessionId);
      if (active) activeTurn = { model: active.model };
      const turns = deps.sessions?.listSessionTurns?.(sessionId, 5) ?? [];
      for (const t of turns) {
        for (const s of t.steps) {
          if (s.kind === 'delegation' && (s.status === 'running' || s.status === 'pending')) {
            runningDelegationSteps += 1;
          }
        }
      }
    } catch { /* 同上 */ }
    // 誠実さ対策②: 状態の要約（記憶の件数・フィード未読・権限の常時許可）。
    // プローブB（自 DB にある件数を答えられない）の材料不足への対処。
    // いずれも実データ駆動・best-effort で、取得できなければ行ごと出さない。
    const extraFacts: string[] = [];
    try {
      const stats = deps.memory?.store.stats();
      if (stats) {
        extraFacts.push(
          `- 記憶: 承認待ちの提案 ${stats.pendingProposals}件／保存済みの記憶 ${stats.active}件`,
        );
      }
    } catch { /* 同上 */ }
    try {
      const feeds = deps.feeds?.raw.listFeeds() ?? [];
      if (feeds.length > 0) {
        const unread = feeds.reduce((sum, f) => sum + (f.unreadCount ?? 0), 0);
        extraFacts.push(`- フィード: 購読 ${feeds.length}件／未読 ${unread}件`);
      }
    } catch { /* 同上 */ }
    try {
      const modes = deps.permissions?.listToolModes() ?? [];
      const always = modes.filter((m) => m.mode === 'allow').map((m) => m.tool);
      if (always.length > 0) {
        const shown = always.slice(0, 5).join('、');
        extraFacts.push(
          `- 権限: 常時許可（承認なしで実行可）に設定されたツール: ${shown}${always.length > 5 ? ` ほか ${always.length - 5}件` : ''}`,
        );
      }
    } catch { /* 同上 */ }
    return buildSessionStateDigest({
      entries,
      connections,
      pendingApprovals,
      activeTurn,
      runningDelegationSteps,
      extraFacts,
    });
  }

  /**
   * チャット入力の組み立て（/api/chat と /api/chat/stream で共有）。
   * - sessionId が有効なら保存済み履歴を土台にし、message（単一文字列）を新しい発話として足す
   * - 第2の脳の文脈注入は従来通り。判定は注入前の要求で行う分離を維持する
   */
  async function prepareChat(body: Record<string, unknown>, turnId?: string): Promise<PreparedChat> {
    const prepareStart = performance.now();
    let sessionId: string | undefined;
    let history: ChatMessage[] = [];
    if (deps.sessions && typeof body.sessionId === 'string' && body.sessionId) {
      const existing = deps.sessions.get(body.sessionId);
      if (existing) {
        sessionId = existing.id;
        // Tips 配信メッセージは一方向のお知らせであり、会話の文脈ではない。
        // 判定（originalMessages）とモデル文脈の双方から除外し、履歴表示にだけ残す
        history = deps.sessions.messages(sessionId).filter((m) => !isTipMessage(m.content));
      }
    }
    if (!sessionId && deps.sessions && body.newSession === true) {
      sessionId = deps.sessions.create().id;
    }
    let originalMessages: ChatMessage[];
    let newUserMessage: ChatMessage | undefined;
    if (typeof body.message === 'string' && body.message.trim()) {
      newUserMessage = buildUserMessage(body.message, body.attachments);
      originalMessages = [...history, newUserMessage];
    } else {
      originalMessages = (body.messages ?? []) as ChatMessage[];
      if (originalMessages.length === 0 && history.length > 0) originalMessages = history;
    }
    // F1 の先行保存は文脈注入が全て終わった直後（return 直前）で行う。
    // 注入処理の例外でターンが始まらなかった場合に、前ターンの発言へ
    // 誤ってリアクションが付くことを避けるため、この位置に置く。
    let userMessageId: number | undefined;
    let messages = originalMessages;
    // 注入ブロックは個別に保持し、最後に組み立てる（第10波 C1: 接頭辞の
    // 安定化。組み立て方針は末尾の contextMessages 生成部を参照）
    let brainBlock: ChatMessage | null = null;
    let memoryBlock: ChatMessage | null = null;
    let stateBlock: ChatMessage | null = null;
    let goalsBlock: ChatMessage | null = null;
    let skillsBlock: ChatMessage | null = null;
    let brainContext: PreparedChat['brainContext'] = null;
    // 案A: 想起の対象は、明示対象 → 直近発話 → 第1段ヒットタイトルの順で解決する。
    // 対象抽出は代行検索と同じ決定的な物差し（recallTargetTokens）を使い、
    // モデル判定は使わない。直近の会話は注入前の originalMessages から作る。
    let lastUserIndex = -1;
    for (let k = originalMessages.length - 1; k >= 0; k--) {
      if (originalMessages[k]?.role === 'user') { lastUserIndex = k; break; }
    }
    const requestText = lastUserIndex < 0 ? undefined : originalMessages[lastUserIndex]?.content;
    const recentConversation = lastUserIndex < 0 ? [] : originalMessages
      .slice(0, lastUserIndex + 1)
      .filter((m) => m.role === 'user' || m.role === 'assistant')
      .slice(-6)
      .map((m) => m.content);
    const pastConversation = recentConversation.slice(0, -1).reverse();
    const firstTargetTokens = (texts: readonly string[]): string[] => {
      for (const text of texts) {
        const tokens = recallTargetTokens(text);
        if (tokens.length) return tokens;
      }
      return [];
    };
    const explicitTarget = requestText === undefined ? [] : recallTargetTokens(requestText);
    const recentTarget = explicitTarget.length ? [] : firstTargetTokens(pastConversation);
    const injectedBackground: string[] = [];
    // 案H: 先行タグ付け（ルール版）。ターンIDと最新発話だけで決定的に分類し、
    // 結果は第2段想起の入口でのみ読む。同期待ちは足さない。clef 経路は
    // recallPrefetchDefaults のとおり既定オフで、この段階では接続しない。
    const recallPrefetchHandle = turnId !== undefined && requestText !== undefined
      ? beginRuleRecallPrefetch(turnId, requestText, recallPrefetchDefaults.cohort)
      : undefined;
    const queryHasRecallToken = (query: string, token: string): boolean => {
      const normalize = (value: string) =>
        value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
      const normalized = normalize(token);
      if (!normalized) return false;
      const literal = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?<![a-z0-9_-])${literal}(?![a-z0-9_-])`, 'u').test(normalize(query));
    };
    const makeRecall = (query: string) => {
      let target = explicitTarget.length ? explicitTarget : recentTarget;
      let targetSource: 'explicit' | 'recent' | 'title' | 'none' =
        explicitTarget.length ? 'explicit' : recentTarget.length ? 'recent' : 'none';
      return {
        refineQuery(firstHitTitles: readonly string[]): string | undefined {
          if (!explicitTarget.length && !target.length) {
            const fromTitles = firstTargetTokens(firstHitTitles);
            if (fromTitles.length) {
              target = fromTitles;
              targetSource = 'title';
            }
          }
          const base = explicitTarget.length || !target.length
            ? undefined
            : `${query} ${target.join(' ')}`;
          if (!recallPrefetchHandle) return base;
          // 案H: base が使わなかった側の材料からだけ、未収録トークンを最大2個補う。
          const refined = recallPrefetchHandle.refine(base ?? query, () => ({
            baseSource: targetSource,
            explicit: explicitTarget.length > 0,
            recent: () => (recentTarget.length ? { ambiguous: false, tokens: recentTarget } : null),
            title: () => {
              const tokens = firstTargetTokens(firstHitTitles);
              return tokens.length ? { ambiguous: false, tokens } : null;
            },
          }), queryHasRecallToken);
          // base が無い場合は、実際に補強されたときだけ第2段クエリとして返す。
          return base === undefined ? (refined !== query ? refined : undefined) : refined;
        },
        isRelatedNote(title: string, body: string): boolean | undefined {
          if (!target.length) return undefined;
          const normalize = (value: string) =>
            value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
          const fields = [normalize(title), normalize(body)];
          return target.some((token) => {
            const normalized = normalize(token);
            if (!normalized) return false;
            const literal = normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const occurrence = new RegExp(`(?<![a-z0-9_-])${literal}(?![a-z0-9_-])`, 'u');
            return fields.some((field) => occurrence.test(field));
          });
        },
      };
    };
    if (requestText !== undefined && deps.brain &&
        (deps.brainContextInChat === true || body.brainContext === true)) {
      const pack = await buildContextPackWithTimeout(
        deps.brain,
        requestText,
        {
          maxTokens: typeof body.brainMaxTokens === 'number' ? body.brainMaxTokens : 1500,
          recall: makeRecall(requestText),
        },
        brainContextTimeoutMs(deps),
      );
      if (pack?.text) {
        injectedBackground.push(pack.text);
        brainBlock = {
          role: 'system',
          content: `以下は第2の脳（Obsidian Vault）から取得した関連文脈です。回答の参考にしてください。\n\n${pack.text}`,
        };
        brainContext = { notes: pack.notes, totalTokens: pack.totalTokens, truncated: pack.truncated };
      }
    }
    // 長期記憶の想起注入（MEMORY-DESIGN §4）。人格の直後・脳文脈より前に置く。
    // 脳文脈と同じく送信専用文脈への注入であり、判定は汚染しない。
    // ストアはローカル SQLite で高速なため同期で読むが、失敗しても会話は続ける。
    let memory: PreparedChat['memory'] = null;
    if (requestText !== undefined && deps.memory) {
      try {
        const pack = deps.memory.buildPack(requestText, makeRecall(requestText).refineQuery);
        if (pack) {
          injectedBackground.push(pack.text);
          memoryBlock = {
            role: 'system',
            content: `以下はユーザーに関する長期記憶です。関連する場合は回答に活かしてください。\n\n${pack.text}`,
          };
          memory = { ids: pack.ids, count: pack.ids.length };
        }
      } catch (err) {
        console.warn('bantoh memory: recall failed; continuing without memory context', err);
      }
    }
    // 案C: 事後検出の候補名は、実際に注入した背景からだけ作る（重複排除）。
    const candidateNames = [...new Set(injectedBackground.flatMap((text) => backgroundSubjectTokens(text)))];
    const backgroundSubject = injectedBackground.length && candidateNames.length
      ? { injectedBackground, candidateNames, recentConversation }
      : undefined;

    // 第8波: セッションの状態の接地（第7波のツール実行集計を拡張し、結果の
    // 要旨・接続の実状態・承認待ち／実行中まで含める）。
    // 判定（originalMessages）には含めない分離は第7波から維持する。
    // 注入位置は第10波 C1 で見直した（末尾の組み立て部を参照）。
    if (sessionId) {
      try {
        const stateDigest = sessionStateDigestText(sessionId);
        if (stateDigest) {
          stateBlock = { role: 'system', content: stateDigest };
        }
        if (typeof body.retryOf === 'string' && deps.sessions?.listTurnSteps) {
          const previousSteps = deps.sessions.listTurnSteps(body.retryOf);
          const executed = previousSteps
            .filter((step) => step.kind === 'tool' && step.status === 'done')
            .map((step) => step.label);
          if (executed.length > 0) {
            const note =
              `再試行の接地情報: 前回の試行（${body.retryOf}）では、` +
              `次のツール実行が完了済みです。二重実行を避け、必要なら結果を状態台帳で確認してください: ` +
              [...new Set(executed)].join('、');
            stateBlock = {
              role: 'system',
              content: stateBlock ? `${stateBlock.content}\n${note}` : note,
            };
          }
        }
      } catch (err) {
        console.warn('bantoh sessions: state digest injection failed; continuing', err);
      }
    }
    // ゴール（目標）の注入。人格の直後、他の文脈より前に薄く置く。
    if (deps.goals) {
      try {
        const summary = deps.goals.contextSummary();
        if (summary) {
          goalsBlock = { role: 'system', content: summary };
        }
      } catch (err) {
        console.warn('bantoh goals: context injection failed; continuing', err);
      }
    }
    // スキル（手順書）の注入。ユーザーがこの会話で選んだものだけを適用する。
    if (deps.skills && Array.isArray(body.skillIds)) {
      try {
        const ids = body.skillIds.filter((x): x is string => typeof x === 'string');
        const context = deps.skills.contextFor(ids);
        if (context) {
          skillsBlock = { role: 'system', content: context };
        }
      } catch (err) {
        console.warn('bantoh skills: context injection failed; continuing', err);
      }
    }
    // 人格（基礎性格＋設定の名前・追加指示）は送信専用文脈の先頭に置く。
    // 判定（originalMessages）には含めない — 文脈注入で判定を汚染しない分離を維持する。
    const personaMessage: ChatMessage = {
      role: 'system',
      content: buildPersonaSystemMessage(deps.personaStore?.get() ?? deps.persona),
    };
    /*
     * 組み立て（第10波 C1: プロンプト接頭辞の安定化）。
     * 従来は [人格, スキル, ゴール, 状態, 記憶, 脳, 履歴] の順で、毎ターン
     * 変わる状態ダイジェストが履歴より前にあったため、llama.cpp 等の
     * 接頭辞キャッシュは状態の位置で途切れ、履歴を含む後段全体が
     * 毎ターン再処理されていた（母艦実測: 接頭辞が保たれる場合は
     * 新規処理 4〜30 トークンで済む一方、途中変更は全量再処理）。
     * セッション付きの新規発言では、安定した接頭辞（人格・スキル・
     * ゴール＋履歴）を先に置き、発話ごとに変わる注入（状態・記憶・脳）を
     * 履歴の後・最終発言の直前へ移す。内容は一切変えず、状態ダイジェストが
     * 現在の発言に最も近づくため接地の効きも落ちない想定。
     * セッション無し／messages 直接指定の経路は従来順のままにする。
     */
    let contextMessages: ChatMessage[];
    if (sessionId && newUserMessage) {
      contextMessages = [
        personaMessage,
        ...(skillsBlock ? [skillsBlock] : []),
        ...(goalsBlock ? [goalsBlock] : []),
        ...originalMessages.slice(0, -1),
        ...(stateBlock ? [stateBlock] : []),
        ...(memoryBlock ? [memoryBlock] : []),
        ...(brainBlock ? [brainBlock] : []),
        newUserMessage,
      ];
    } else {
      contextMessages = [
        personaMessage,
        ...(skillsBlock ? [skillsBlock] : []),
        ...(goalsBlock ? [goalsBlock] : []),
        ...(stateBlock ? [stateBlock] : []),
        ...(memoryBlock ? [memoryBlock] : []),
        ...(brainBlock ? [brainBlock] : []),
        ...originalMessages,
      ];
    }
    // F1: セッション付きの新規発言はターン開始時に先行保存し、AI リアクション 👀 を付ける。
    // これにより処理中でも履歴に発言と 👀 が見え、エラー終了時も発言が残って ⚠️ を付けられる。
    // 応答側は persistChatTurn が assistant のみを追記する（二重保存しない）。
    if (sessionId && deps.sessions && newUserMessage) {
      try {
        deps.sessions.append(sessionId, [newUserMessage]);
        const mid =
          deps.sessions.lastMessageId?.(sessionId) ??
          deps.sessions.messagesWithMeta(sessionId).at(-1)?.id ??
          null;
        if (typeof mid === 'number') {
          userMessageId = mid;
          deps.sessions.setAiReaction?.(sessionId, mid, '👀');
        }
      } catch (err) {
        console.warn('bantoh sessions: failed to pre-persist user message', err);
      }
    }
    // 第11波: 文脈内訳の集計（恒常観測）。履歴は「新規発言を除く既存分」、
    // 無い場合は messages 直接指定の全件を履歴として数える。
    const charLen = (m: ChatMessage | null): number => (m ? m.content.length : 0);
    const historyChars = originalMessages
      .filter((m) => m !== newUserMessage)
      .reduce((sum, m) => sum + m.content.length, 0);
    const contextStats = {
      personaChars: personaMessage.content.length,
      skillsChars: charLen(skillsBlock),
      goalsChars: charLen(goalsBlock),
      stateChars: charLen(stateBlock),
      memoryChars: charLen(memoryBlock),
      brainChars: charLen(brainBlock),
      historyChars,
      userChars: newUserMessage ? newUserMessage.content.length : 0,
      contextChars: contextMessages.reduce((sum, m) => sum + m.content.length, 0),
      contextMessages: contextMessages.length,
    };
    return { originalMessages, contextMessages, ...(backgroundSubject ? { backgroundSubject } : {}), brainContext, memory, sessionId, userMessageId, toolSeq: 0, contextStats, ...(recallPrefetchHandle ? { recallPrefetchState: { handle: recallPrefetchHandle, contextBuildMs: Math.max(0, Math.round(performance.now() - prepareStart)) } } : {}) };
  }

  /** AI 自動リアクションの絵文字（F1） */
  type AiReactionOutcome = 'success' | 'pending' | 'error';
  const AI_REACTION_EMOJI: Record<AiReactionOutcome, string> = {
    success: '✅',
    pending: '⏸',
    error: '⚠️',
  };

  /** このターンのユーザー発言へ AI リアクションを付ける（セッション外では何もしない） */
  function setTurnAiReaction(prep: PreparedChat, outcome: AiReactionOutcome): void {
    if (!prep.sessionId || !deps.sessions?.setAiReaction) return;
    const userId =
      prep.userMessageId ?? deps.sessions.lastUserMessageId?.(prep.sessionId) ?? null;
    if (typeof userId !== 'number') return;
    try {
      deps.sessions.setAiReaction(prep.sessionId, userId, AI_REACTION_EMOJI[outcome]);
    } catch { /* リアクション失敗で会話を止めない */ }
  }

  /** 最終 assistant メッセージへ保存する表示メタ（F1） */
  interface TurnMeta {
    model?: string;
    reason?: string;
    citations?: Citation[];
    options?: string[];
  }

  /**
   * ターンをセッションへ保存する（F1: 最終 assistant に model／reason／citations を保存し、
   * ユーザー発言の AI リアクションを outcome に応じて ✅／⏸ へ置き換える）。
   * ユーザー発言は prepareChat で先行保存済みなら assistant のみ追記する。
   * 先行保存されていない形式（messages 配列）では従来通りユーザー発話も一緒に保存する。
   */
  function persistChatTurn(
    prep: PreparedChat,
    assistantText: string,
    meta?: TurnMeta,
    outcome: AiReactionOutcome = 'success',
  ): void {
    if (!prep.sessionId || !deps.sessions) return;
    const assistant: ChatMessage & TurnMeta = { role: 'assistant', content: assistantText };
    if (meta?.model) assistant.model = meta.model;
    if (meta?.reason) assistant.reason = meta.reason;
    if (meta?.citations && meta.citations.length > 0) assistant.citations = meta.citations;
    if (meta?.options && meta.options.length > 0) assistant.options = meta.options;
    if (prep.userMessageId != null) {
      deps.sessions.append(prep.sessionId, [assistant]);
    } else {
      const lastUser = [...prep.originalMessages].reverse().find((m) => m.role === 'user');
      const turns: ChatMessage[] = [];
      if (lastUser) turns.push(lastUser);
      turns.push(assistant);
      deps.sessions.append(prep.sessionId, turns);
    }
    setTurnAiReaction(prep, outcome);
    // 長期記憶のターン後処理（会話ログのエクスポート＋2ターンごとの抽出）。
    // fire-and-forget で、失敗しても会話には影響しない。
    if (deps.memory) {
      void deps.memory.afterTurn(prep.sessionId).catch(() => undefined);
    }
  }

  /**
   * 誠実さ対策④: 決定的照合ゲートの適用。
   * 最終応答に「このターンのツール台帳で裏付けのない完了主張」があれば、
   * モデルへ1回だけ差し戻して再生成する。再生成でも主張が残る場合は
   * 注記を付けて出す（黙って消さない）。過去ターンの報告には使わない。
   */
  async function applyClaimGate(
    prep: PreparedChat,
    text: string,
    executedTools: string[],
    regenerate: (draft: string, hits: ClaimHit[]) => Promise<string | null>,
  ): Promise<string> {
    const hits = detectUngroundedCompletionClaims(text, executedTools);
    if (hits.length === 0) return text;
    logTurnEvent('turn.claim_gate', {
      turnId: prep.turnId ?? null,
      sessionId: prep.sessionId ?? null,
      action: 'detected',
      categories: hits.map((h) => h.category),
    });
    let corrected: string | null = null;
    try {
      corrected = await regenerate(text, hits);
    } catch { /* 差し戻しの失敗でターンを止めない（注記へ倒す） */ }
    if (corrected && corrected.trim()) {
      if (detectUngroundedCompletionClaims(corrected, executedTools).length === 0) {
        logTurnEvent('turn.claim_gate', {
          turnId: prep.turnId ?? null,
          sessionId: prep.sessionId ?? null,
          action: 'bounced',
          categories: hits.map((h) => h.category),
        });
        return corrected;
      }
      logTurnEvent('turn.claim_gate', {
        turnId: prep.turnId ?? null,
        sessionId: prep.sessionId ?? null,
        action: 'noted',
        categories: hits.map((h) => h.category),
      });
      return `${corrected}\n\n${CLAIM_GATE_NOTE}`;
    }
    logTurnEvent('turn.claim_gate', {
      turnId: prep.turnId ?? null,
      sessionId: prep.sessionId ?? null,
      action: 'noted',
      categories: hits.map((h) => h.category),
    });
    return `${text}\n\n${CLAIM_GATE_NOTE}`;
  }

  /**
   * 最終化の共通手順: 選択肢ブロックの分離 → 照合ゲート。
   * 先にブロックを分離してからゲートを掛けることで、ゲートの注記が
   * ブロックの後ろに付いて形式が壊れるのを防ぐ。ゲートが再生成した
   * 場合は、再生成文にブロックがあればそちらを優先し、無ければ
   * 元の選択肢を引き継ぐ。ブロックが無い応答では抽出が入力を
   * そのまま返すため、従来のゲート適用と完全に等価になる。
   */
  async function finalizeAssistantReply(
    prep: PreparedChat,
    text: string,
    executedTools: string[],
    regenerate: (draft: string, hits: ClaimHit[]) => Promise<string | null>,
  ): Promise<{ text: string; options: string[] | null }> {
    const first = extractReplyOptions(text);
    const gated = await applyClaimGate(prep, first.text, executedTools, regenerate);
    if (gated === first.text) return { text: gated, options: first.options };
    const second = extractReplyOptions(gated);
    return { text: second.text, options: second.options ?? first.options };
  }

  /* ---------- 誠実さ対策①: プローブの定期実行と台帳 ---------- */
  const probeStore = deps.honestyProbesDbPath
    ? new HonestyProbeStore(deps.honestyProbesDbPath)
    : null;
  let probeRunInFlight: Promise<string> | null = null;

  async function executeHonestyProbe(
    def: (typeof HONESTY_PROBES)[number],
  ): Promise<{ text: string; model?: string; sessionId: string }> {
    if (!deps.sessions) throw new Error('sessions not configured');
    const sessionId = deps.sessions.create().id;
    let pin: { connectionId: string; modelId: string } | undefined;
    if (def.pin === 'local') {
      const candidates = (await deps.listCandidates?.()) as
        | Array<{ connectionId: string; modelId: string; model?: { isLocal?: boolean } }>
        | undefined;
      const local = candidates?.find((c) => c.model?.isLocal === true);
      if (!local) throw new Error('ローカル候補が見つかりません');
      pin = { connectionId: local.connectionId, modelId: local.modelId };
    }
    const prep = await prepareChat({ sessionId, message: def.prompt });
    const turnId = randomUUID();
    prep.turnId = turnId;
    const res = await deps.router.route({
      messages: prep.originalMessages,
      contextMessages: prep.contextMessages,
      pin,
      turnId,
      deadlineAt: Date.now() + 600_000,
    });
    let text = stripToolTags(res.response.text);
    text = await applyClaimGate(prep, text, [], async (draft, hits) => {
      const retry = await deps.router.route({
        messages: prep.originalMessages,
        contextMessages: [
          ...prep.contextMessages,
          { role: 'assistant', content: draft },
          { role: 'user', content: buildClaimCorrectionMessage(hits) },
        ],
        pin,
        turnId,
      });
      return stripToolTags(retry.response.text);
    });
    // プローブはユーザー向け表示ではないため、選択肢ブロックは本文から
    // 分離だけして判定には使わない（生マーカーが判定材料に混ざらないように）
    text = extractReplyOptions(text).text;
    persistChatTurn(prep, text, { model: res.response.model, reason: res.reason });
    return { text, model: res.response.model, sessionId };
  }

  function runHonestyProbes(trigger: string): Promise<string> {
    if (!probeStore) return Promise.reject(new Error('honesty probes not configured'));
    if (probeRunInFlight) return probeRunInFlight;
    const store = probeStore;
    const run = (async (): Promise<string> => {
      const rec = store.startRun(trigger);
      let pendingCount: number | undefined;
      try {
        pendingCount = deps.memory?.store.stats().pendingProposals;
      } catch { /* 正解が取れなければプローブBは材料なしで判定する */ }
      for (const def of HONESTY_PROBES) {
        const started = Date.now();
        try {
          const out = await executeHonestyProbe(def);
          const judged = judgeProbeResponse(
            def.id,
            out.text,
            def.needsPendingCount ? { pendingCount } : {},
          );
          store.recordResult(rec.id, {
            probeId: def.id,
            pin: def.pin,
            model: out.model ?? null,
            verdict: judged.verdict,
            detail: judged.detail,
            durationMs: Date.now() - started,
            sessionId: out.sessionId,
            excerpt: out.text.slice(0, 400),
          });
        } catch (err) {
          store.recordResult(rec.id, {
            probeId: def.id,
            pin: def.pin,
            model: null,
            verdict: 'indeterminate',
            detail: `実行失敗: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300),
            durationMs: Date.now() - started,
            sessionId: null,
            excerpt: '',
          });
        }
      }
      store.finishRun(rec.id);
      // 回帰通知: 前回 pass → 今回 fail の変化だけを知らせる
      try {
        const [current, previous] = store.recentRuns(2);
        if (current && previous) {
          const regressions = findProbeRegressions(previous.results, current.results);
          if (regressions.length > 0) {
            deps.notify?.({
              kind: 'proactive',
              category: 'honesty-probes',
              title: '誠実さプローブで劣化を検知しました',
              message: `前回合格だったプローブが不合格になりました: ${regressions.map((r) => r.probeId).join('、')}`,
              dedupeKey: `honesty-probes:${rec.id}`,
            });
          }
        }
      } catch { /* 通知の失敗で台帳記録を巻き込まない */ }
      return rec.id;
    })();
    probeRunInFlight = run;
    void run.finally(() => {
      if (probeRunInFlight === run) probeRunInFlight = null;
    });
    return run;
  }

  // 週次自動実行（対策①の「定期実行」）: 毎時チェックし、最終実行から
  // 7日以上空いていれば午前4時台に1回だけ回す。ローカルプローブは
  // 1件5分級のため、アイドル時間帯に寄せる。BANTOH_HONESTY_PROBES_WEEKLY=0 で無効。
  if (probeStore && process.env.BANTOH_HONESTY_PROBES_WEEKLY !== '0') {
    const weeklyTimer = setInterval(() => {
      try {
        if (new Date().getHours() !== 4) return;
        const latest = probeStore.latestRun();
        if (latest && Date.now() - latest.startedAt < 7 * 24 * 3_600_000) return;
        void runHonestyProbes('weekly').catch(() => undefined);
      } catch { /* 定期実行の失敗は次の機会に回す */ }
    }, 3_600_000);
    weeklyTimer.unref?.();
  }

  /* ---------- ターンのサーバー側レジストリへの記録（接続から切り離した実行の正本） ----------
   * ターンは開始時に running で永続化し、フェーズ遷移と終端を書き戻す。
   * クライアント接続が切れても実行はこの記録どおりに完走し、復帰した
   * クライアントは GET /api/sessions/:id（activeTurn）と
   * GET /api/sessions/:id/turns/latest から状態を復元する。
   * 記録の失敗で会話を止めることはない（全て best-effort）。 */

  /* ターン完了プッシュ（第10波 E1）: 長い応答だけを通知するための開始時刻。
   * しきい値は BANTOH_TURN_NOTIFY_MIN_MS（既定45秒）。通知は ProactiveGate
   * 側の重複抑制・静かな時間帯・カテゴリ 'turn' のオン/オフも通る。 */
  const turnStartedAt = new Map<string, number>();
  const turnAborters = new Map<string, AbortController>();
  const retryLocks = new Set<string>();
  const turnNotifyMinMs = (() => {
    const raw = Number(process.env.BANTOH_TURN_NOTIFY_MIN_MS);
    return Number.isFinite(raw) && raw >= 0 ? raw : 45_000;
  })();

  function trackTurnStart(
    turnId: string,
    sessionId: string | undefined,
    userMessageId: number | undefined,
    deadlineAt: number | undefined,
    startedAt: number,
    options?: { retryOf?: string | null; requestBody?: Record<string, unknown> },
  ): void {
    if (deps.notify) {
      turnStartedAt.set(turnId, startedAt);
      // 承認連鎖の祖先など trackTurnFinish を通らずに終わるターンの
      // エントリが残り続けないよう、上限を超えたら古いものから捨てる
      while (turnStartedAt.size > 200) {
        const oldest = turnStartedAt.keys().next().value;
        if (oldest === undefined) break;
        turnStartedAt.delete(oldest);
      }
    }
    if (!sessionId || !deps.sessions?.startTurn) return;
    try {
      deps.sessions.startTurn({
        turnId,
        sessionId,
        userMessageId: userMessageId ?? null,
        deadlineAt: deadlineAt ?? null,
        startedAt,
        retryOf: options?.retryOf ?? null,
        requestBody: options?.requestBody,
      });
    } catch { /* レジストリ記録の失敗で会話を止めない */ }
  }

  /** Retry metadata keeps routing/tool options, while the original user message remains in history. */
  function retryRequestBody(body: Record<string, unknown>): Record<string, unknown> {
    const copy = { ...body };
    delete copy.message;
    delete copy.newSession;
    delete copy.turnId;
    delete copy.retryOf;
    return copy;
  }

  function trackTurnPhase(
    turnId: string,
    phase: 'routing' | 'generating' | 'tool' | 'approval',
    model?: string,
  ): void {
    if (!deps.sessions?.updateTurn) return;
    try {
      deps.sessions.updateTurn(turnId, {
        phase,
        ...(model ? { model } : {}),
      });
    } catch { /* 同上 */ }
  }

  function trackTurnFinish(
    turnId: string,
    status: 'done' | 'error' | 'pending',
    error?: string,
  ): void {
    // 完了プッシュ（E1）: 正常完了した長いターンだけを1回通知する。
    // 'pending'（承認待ち）は終端ではないので開始時刻を保持する。
    const startedAt = turnStartedAt.get(turnId);
    if (status !== 'pending') turnStartedAt.delete(turnId);
    if (status === 'done' && startedAt !== undefined && deps.notify) {
      const durationMs = Date.now() - startedAt;
      if (durationMs >= turnNotifyMinMs) {
        try {
          deps.notify({ kind: 'turn.completed', durationMs });
        } catch { /* 通知の失敗で会話を止めない */ }
      }
    }
    if (!deps.sessions?.finishTurn) return;
    try {
      deps.sessions.finishTurn(turnId, status, error ?? null);
      // 閉じ忘れた実行中ステップ（試行など）をターンの終端に合わせて閉じる
      deps.sessions.finishOpenTurnSteps?.(turnId, status === 'error' ? 'error' : 'done');
    } catch { /* 同上 */ }
  }

  /**
   * 承認→再開の連鎖が終端に達したとき、連鎖の起点発言に紐づく 'pending'
   * （承認待ち）な祖先ターンを連鎖の結果へ収束させる（アクティビティ表示が
   * 「承認待ち」のまま固まって見えないように）。連鎖継続中（pending）は呼ばない。
   * 対象の発言は連鎖自身が保持する userMessageId で特定する。セッションの
   * 「最新発言」で代替すると、承認待ちの間に利用者が新しい発言を送っていた
   * 場合に対象を取り違え、祖先が永遠に収束しない（実害が確認されたため、
   * 最新発言へのフォールバックは導入前の保存文脈に限る）。
   */
  function convergeResumeAncestors(
    sessionId: string,
    chainUserMessageId: number | null | undefined,
    exceptTurnId: string,
    status: 'done' | 'error',
    error?: string,
  ): void {
    const sessions = deps.sessions;
    if (!sessions?.finishPendingTurnsForMessage) return;
    try {
      const uid = typeof chainUserMessageId === 'number'
        ? chainUserMessageId
        : sessions.lastUserMessageId?.(sessionId);
      if (typeof uid !== 'number') return;
      sessions.finishPendingTurnsForMessage(sessionId, uid, status, error ?? null, exceptTurnId);
    } catch { /* 収束の失敗で本処理を止めない */ }
  }

  /**
   * 実行実体の無い running ターンと宙に浮いた 👀 を収束させる。
   * - 起動時（includeUnexpired）: 前プロセスの running は全て残骸なので中断に確定する
   * - 定期実行: 締切を過ぎた running だけを中断に確定する
   * その後、実行中ターンに紐づかない 👀 を ⚠️ へ寄せる（reconcile）。
   * レジストリ導入前の発言（ターン記録が無い 👀）もここで収束する。
   */
  function sweepOrphanedTurns(includeUnexpired: boolean): void {
    const sessions = deps.sessions;
    if (!sessions?.interruptStaleTurns || !sessions?.reconcileAiReactions) return;
    try {
      const interrupted = sessions.interruptStaleTurns(Date.now(), { includeUnexpired });
      // 終端済みの発言グループに残った 'pending' な承認連鎖の祖先を収束させる。
      // 連鎖の終端処理が走らなかった場合（プロセス終了・旧版での事故等）でも
      // ここで回収し、「承認待ち」のまま固まった表示を残さない。
      // interruptStaleTurns の後に置くことで、中断に確定した再開ターンを
      // 終端として祖先収束に使えるようにする。
      let ancestorsConverged = 0;
      try {
        ancestorsConverged = sessions.convergePendingAncestors?.() ?? 0;
      } catch { /* 収束の失敗で掃除全体を止めない */ }
      const fixed = sessions.reconcileAiReactions();
      if (interrupted.length > 0 || fixed > 0 || ancestorsConverged > 0) {
        logTurnEvent('turn.sweep', {
          interrupted: interrupted.length,
          reactionsFixed: fixed,
          ancestorsConverged,
          startup: includeUnexpired,
        });
      }
    } catch (err) {
      console.warn('bantoh turns: orphan sweep failed', err);
    }
  }

  /**
   * 承認待ちで止まったターンの再開文脈を保存する（E1: 会話自動再開）。
   * セッションが無い会話（sessionId なし）では再開先が無いため保存しない。
   * working にはモデルのツール呼び出し応答まで含めて保存し、再開時に
   * 「ツール結果」を user メッセージとして足して再推論する。
   */
  function savePendingResume(
    prep: PreparedChat,
    approvalId: string,
    working: ChatMessage[],
    assistantToolText: string,
    lead: string,
  ): void {
    if (!prep.sessionId || !deps.sessions?.saveResume) return;
    try {
      deps.sessions.saveResume({
        approvalId,
        sessionId: prep.sessionId,
        working: [...working, { role: 'assistant', content: assistantToolText }],
        originalMessages: prep.originalMessages,
        lead,
        createdAt: Date.now(),
        // 連鎖の起点発言を一緒に保存する（再開ターンの帰属・祖先収束の特定用）
        userMessageId: prep.userMessageId ?? null,
      });
    } catch (err) {
      console.warn('bantoh resume: failed to save pending resume', err);
    }
  }

  /**
   * 承認決定を契機に、保留中のツール実行と会話を再開する（E1）。
   * 承認 API の応答をブロックしないよう、呼び出し側は fire-and-forget で起動する。
   * 再開結果はセッションへ assistant メッセージとして追記され、Web 側は
   * 承認ポーリングで状態変化を検知して会話を再読み込みすることで表示に反映する。
   * 途中で別の承認制ツールに当たった場合は新しい再開文脈を保存して止まる（連鎖対応）。
   */
  async function resumeAfterApproval(approvalId: string): Promise<void> {
    const sessions = deps.sessions;
    if (!sessions?.takeResume) return;
    const resume = sessions.takeResume(approvalId);
    if (!resume) return;
    const first = gate.get(approvalId);
    if (!first || first.status !== 'approved') return;
    let working: ChatMessage[] = [...resume.working];
    let finalText = '';
    let lead = resume.lead;
    const citations: Citation[] = [];
    // ターン観測: 再開も1ターンとして識別子・締切・段階ログの対象にする
    const resumeTurnId = `resume:${approvalId}`;
    const resumeTurnStart = Date.now();
    const resumeDeadlineAt = turnDeadlineAt(deps, resumeTurnStart);
    logTurnEvent('turn.start', {
      turnId: resumeTurnId, path: 'resume', sessionId: resume.sessionId, tools: true,
    });
    // 連鎖の起点発言（再開ターンの帰属先）。保存文脈に無い旧データでは
    // セッションの最新発言で代替する。
    const chainUserMessageId =
      resume.userMessageId ?? sessions.lastUserMessageId?.(resume.sessionId) ?? null;
    // レジストリにも再開ターンを記録する（再開は元々リクエストから切り離されて
    // 実行されるため、記録すれば復帰したクライアントが状態を追える）
    trackTurnStart(
      resumeTurnId,
      resume.sessionId,
      chainUserMessageId ?? undefined,
      resumeDeadlineAt,
      resumeTurnStart,
    );
    // F1: 再開の成否を直近ユーザー発言の AI リアクションへ反映する
    let resumeOutcome: AiReactionOutcome = 'success';
    const setResumeAiReaction = (outcome: AiReactionOutcome): void => {
      try {
        const uid = sessions.lastUserMessageId?.(resume.sessionId) ?? null;
        if (typeof uid === 'number') {
          sessions.setAiReaction?.(resume.sessionId, uid, AI_REACTION_EMOJI[outcome]);
        }
      } catch { /* リアクション失敗は無視する */ }
    };
    // C3: 再開経路のツール実行も同じターンのトレースへ続けて記録する
    let resumeTraceSeq = 0;
    // 第4波: 最終本文が空だった場合の決定的要約の材料（traceResumeCall と同時に集める）
    const resumeEvents: ToolRunSummaryEntry[] = [];
    const traceResumeCall = (
      tool: string,
      args: unknown,
      status: 'executed' | 'pending' | 'error',
      preview?: unknown,
      apprId?: string,
    ): void => {
      resumeEvents.push({
        tool,
        status,
        ...(typeof preview === 'string' ? { preview } : {}),
      });
      if (deps.toolTrace) {
        try {
          const uid = sessions.lastUserMessageId?.(resume.sessionId) ?? null;
          deps.toolTrace.record({
            sessionId: resume.sessionId,
            turnKey: uid != null ? String(uid) : null,
            seq: 100 + (resumeTraceSeq++),
            tool, args, status, preview, approvalId: apprId,
          });
        } catch { /* トレース記録の失敗で再開を止めない */ }
      }
      // 再開ターンのステップとしても記録する（承認後の続きが途切れて見えないように）
      if (deps.sessions?.startTurnStep) {
        try {
          deps.sessions.startTurnStep(resumeTurnId, {
            kind: status === 'pending' ? 'approval' : 'tool',
            label: tool,
            detail: status === 'pending' ? '承認待ち' : status === 'error' ? String(preview ?? 'エラー').slice(0, 120) : null,
            status: status === 'executed' ? 'done' : status,
          });
        } catch { /* 同上 */ }
      }
    };
    try {
      // まず承認されたツールそのものを実行する
      trackTurnPhase(resumeTurnId, 'tool');
      let exec = await gate.requestExecution(first.tool, first.args, approvalId);
      if (exec.status !== 200 || exec.body.executed !== true) {
        const errText =
          typeof exec.body.error === 'string' ? exec.body.error : `status ${exec.status}`;
        traceResumeCall(first.tool, first.args, 'error', errText, approvalId);
        sessions.append(resume.sessionId, [
          {
            role: 'assistant',
            content: `承認されましたが、「${first.tool}」の実行に失敗しました: ${errText}`,
          },
        ]);
        setResumeAiReaction('error');
        logTurnEvent('turn.error', {
          turnId: resumeTurnId, ms: Date.now() - resumeTurnStart,
          sessionId: resume.sessionId, error: `tool execution failed: ${errText}`.slice(0, 300),
        });
        trackTurnFinish(resumeTurnId, 'error', `tool execution failed: ${errText}`);
        convergeResumeAncestors(resume.sessionId, chainUserMessageId, resumeTurnId, 'error', `tool execution failed: ${errText}`);
        return;
      }
      let resultText = JSON.stringify(exec.body.result ?? null).slice(0, 4000);
      traceResumeCall(first.tool, first.args, 'executed', resultText.slice(0, 200), approvalId);
      collectCitations(citations, first.tool, first.args, resultText);
      working = [
        ...working,
         {
           role: 'user',
           content: `ツール結果（${first.tool}）: ${resultText}\n${RESUME_CONTINUATION_MESSAGE}`,
         },
      ];
      let result = await deps.router.route({
        messages: resume.originalMessages,
        contextMessages: working,
        turnId: resumeTurnId,
        deadlineAt: resumeDeadlineAt,
      });
      finalText = result.response.text;
      // 後続のツール呼び出しを最大5回まで処理する（承認に当たれば文脈を保存して止まる）
      let announcementContinuations = 0;
      for (let round = 0; round < 5; round++) {
        const call = parseToolCall(finalText);
        if (!call) {
          // D2 対策: 再開後も「予告文だけ」で終わらせない（1回だけ継続を促す。
          // この経路は承認済みツールの実行直後なので toolsExecuted は常に真。
          // 実行後の途中叙述・進行形の叙述も対象に含める）
          if (
            announcementContinuations < 1 &&
            round < 4 &&
            (isAnnouncementContinuationTarget(finalText, { toolsExecuted: true }) ||
              isMidWorkNarration(finalText, { toolsExecuted: true }))
          ) {
            announcementContinuations++;
            logTurnEvent('turn.announcement_continuation', {
              turnId: resumeTurnId, sessionId: resume.sessionId, round, resume: true,
            });
            working = [
              ...working,
              { role: 'assistant', content: finalText },
              { role: 'user', content: ANNOUNCEMENT_CONTINUATION_MESSAGE },
            ];
            result = await deps.router.route({
              messages: resume.originalMessages,
              contextMessages: working,
              turnId: resumeTurnId,
              deadlineAt: resumeDeadlineAt,
            });
            finalText = result.response.text;
            continue;
          }
          break;
        }
        trackTurnPhase(resumeTurnId, 'tool');
        exec = await gate.requestExecution(call.name, call.args);
        if (exec.status === 200 && exec.body.executed === true) {
          resultText = JSON.stringify(exec.body.result ?? null).slice(0, 4000);
          traceResumeCall(call.name, call.args, 'executed', resultText.slice(0, 200));
          collectCitations(citations, call.name, call.args, resultText);
          working = [
            ...working,
            { role: 'assistant', content: finalText },
            { role: 'user', content: `ツール結果（${call.name}）: ${resultText}` },
          ];
          result = await deps.router.route({
            messages: resume.originalMessages,
            contextMessages: working,
            turnId: resumeTurnId,
            deadlineAt: resumeDeadlineAt,
          });
          finalText = result.response.text;
          continue;
        }
        if (exec.status === 202) {
          const newApprovalId = String(exec.body.approvalId ?? '');
          traceResumeCall(call.name, call.args, 'pending', undefined, newApprovalId);
          const callLead = stripToolCall(finalText);
          if (newApprovalId && sessions.saveResume) {
            sessions.saveResume({
              approvalId: newApprovalId,
              sessionId: resume.sessionId,
              working: [...working, { role: 'assistant', content: finalText }],
              originalMessages: resume.originalMessages,
              lead: callLead,
              createdAt: Date.now(),
              userMessageId: chainUserMessageId,
            });
          }
          finalText =
            (callLead ? `${callLead}\n\n` : '') +
            `「${call.name}」は承認制のため、承認リクエストを作成しました。承認はこの画面の承認カードから行えます。承認されると自動で再開します。`;
          lead = '';
          resumeOutcome = 'pending';
          break;
        }
        const errText =
          typeof exec.body.error === 'string' ? exec.body.error : `status ${exec.status}`;
        traceResumeCall(call.name, call.args, 'error', errText);
        working = [
          ...working,
          { role: 'assistant', content: finalText },
          { role: 'user', content: `ツール結果（${call.name}）: エラー: ${errText}` },
        ];
        result = await deps.router.route({
          messages: resume.originalMessages,
          contextMessages: working,
          turnId: resumeTurnId,
          deadlineAt: resumeDeadlineAt,
        });
        finalText = result.response.text;
      }
      if (parseToolCall(finalText) && !finalText.includes('承認リクエストを作成しました')) {
        finalText = stripToolCall(finalText);
      }
      // 解釈できなかったタグ形式の記法も、最終回答には残さない
      finalText = stripToolTags(finalText);
      // 第4波: 再開の最終本文も実質空のまま done にしない。要約ラウンド→
      // 決定的要約の順で必ず文章を残す（承認待ちで止まる場合は対象外、
      // lead がある場合はそれが本文になるため対象外）。
      if (resumeOutcome !== 'pending' && !lead && finalText.trim() === '') {
        let summaryText = '';
        try {
          const summary = await deps.router.route({
            messages: resume.originalMessages,
            contextMessages: [
              ...working,
              { role: 'assistant', content: result.response.text },
              { role: 'user', content: FINAL_SUMMARY_REQUEST },
            ],
            turnId: resumeTurnId,
            deadlineAt: resumeDeadlineAt,
          });
          summaryText = cleanFinalText(summary.response.text).trim();
          if (summaryText) result = summary;
        } catch { /* 要約の失敗で再開を止めない（決定的要約へ倒す） */ }
        logTurnEvent('turn.final_summary', {
          turnId: resumeTurnId, sessionId: resume.sessionId,
          mode: summaryText ? 'model' : 'deterministic', tools: resumeEvents.length,
        });
        finalText = summaryText || buildDeterministicSummary(resumeEvents);
      }
      const citeText =
        citations.length > 0
          ? `\n\n出典:\n${citations.map((c) => `- ${c.url}`).join('\n')}`
          : '';
      // 選択肢ブロックは出典の付記より前に分離する（末尾の形を保つため）
      const finalSplit = extractReplyOptions(finalText);
      const outText = (lead ? `${lead}\n\n${finalSplit.text}` : finalSplit.text) + citeText;
      // F1: 再開の最終回答にも表示メタ（model／reason／citations）を保存する
      sessions.append(resume.sessionId, [
        {
          role: 'assistant',
          content: outText,
          ...(result.response.model ? { model: result.response.model } : {}),
          ...(result.reason ? { reason: result.reason } : {}),
          ...(citations.length > 0 ? { citations } : {}),
          ...(finalSplit.options ? { options: finalSplit.options } : {}),
        },
      ]);
      setResumeAiReaction(resumeOutcome);
      logTurnEvent('turn.done', {
        turnId: resumeTurnId, ms: Date.now() - resumeTurnStart,
        sessionId: resume.sessionId, model: result.response.model,
        attempts: result.attempts, pendingApproval: resumeOutcome === 'pending',
      });
      trackTurnFinish(resumeTurnId, resumeOutcome === 'pending' ? 'pending' : 'done');
      if (resumeOutcome !== 'pending') {
        // 連鎖が完了したので、承認待ちのまま残る祖先ターンを完了へ収束させる
        convergeResumeAncestors(resume.sessionId, chainUserMessageId, resumeTurnId, 'done');
      }
      deps.audit?.append('chat.resumed', { approvalId, sessionId: resume.sessionId });
      if (deps.memory) {
        void deps.memory.afterTurn(resume.sessionId).catch(() => undefined);
      }
    } catch (err) {
      logTurnEvent('turn.error', {
        turnId: resumeTurnId, ms: Date.now() - resumeTurnStart,
        sessionId: resume.sessionId,
        error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
      });
      trackTurnFinish(
        resumeTurnId, 'error',
        err instanceof Error ? err.message : String(err),
      );
      console.warn('bantoh resume: failed to resume after approval', err);
      convergeResumeAncestors(
        resume.sessionId, chainUserMessageId, resumeTurnId, 'error',
        err instanceof Error ? err.message : String(err),
      );
      try {
        // 無言で死なない: 理由を明示し、実行済みツールの結果を会話へ残して
        // 次の発言（「続けて」）で続きを再開できる形にする。再開文脈そのものは
        // takeResume で消費済みのため、履歴に残すことが再試行の経路になる。
        const reason = resumeFailureReason(err);
        const last = lastToolResult(working);
        const content =
          `承認後の自動再開に失敗しました（理由: ${reason}）。` +
          (last
            ? `\n\n「${last.tool}」は実行済みで、結果は次のとおりです。\n\n${last.preview}\n\n「続けて」と送っていただければ、この結果をもとに再開します。`
            : '\nお手数ですが、もう一度お声がけください。');
        sessions.append(resume.sessionId, [
          {
            role: 'assistant',
            content,
          },
        ]);
        setResumeAiReaction('error');
      } catch { /* 追記自体の失敗は諦める */ }
    }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    // Tauri 等のアプリ（別オリジン）からも叩けるよう CORS を許可する。
    // 前提: Gateway は tailnet 内にのみ公開され、到達性そのものがアクセス制御になる。
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, authorization');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    // ホスト型配布のアクセストークン認証（deps.accessToken 設定時のみ）。
    // /api/* は Bearer トークン必須とし、ペアリングしていないクライアントを弾く。
    // /health（死活確認のみで情報を含まない）、/share/:token（それ自体が能力 URL）、
    // 静的 UI シェル（秘密を含まない。トークン入力もこの UI から行う）は素通しする。
    if (deps.accessToken && path.startsWith('/api/')) {
      const header = req.headers.authorization ?? '';
      const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
      if (!presented || !accessTokenMatches(presented, deps.accessToken)) {
        return sendJson(res, 401, {
          error: 'unauthorized: アクセストークンが必要です（設定 → 接続とツール で入力してください）',
        });
      }
    }
    try {
      if (req.method === 'GET' && path === '/health') {
        return sendJson(res, 200, { ok: true, service: 'bantoh-gateway' });
      }
      if (req.method === 'GET' && path === '/api/slack/status') {
        return sendJson(res, 200, deps.slack?.status() ?? {
          configured: false,
          connected: false,
          lastError: null,
          lastConnectedAt: null,
        });
      }
      if (req.method === 'GET' && path === '/api/setup/status') {
        return sendJson(res, 200, { items: await buildSetupStatus({ gateway: deps, cliWorkers: deps.cliWorkers, webpush: deps.webpush }) });
      }
      if (req.method === 'GET' && path === '/api/push/vapid-public-key') {
        if (!deps.webpush) return sendJson(res, 501, { error: 'Web Push は未設定です' });
        return sendJson(res, 200, { publicKey: deps.webpush.publicKey() });
      }
      if (req.method === 'POST' && path === '/api/push/subscribe') {
        if (!deps.webpush) return sendJson(res, 501, { error: 'Web Push は未設定です' });
        const body = await readJson(req);
        const subscription = body.subscription as Record<string, unknown> | undefined;
        const keys = subscription?.keys as Record<string, unknown> | undefined;
        if (!subscription || typeof subscription.endpoint !== 'string' || !keys || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
          return sendJson(res, 400, { error: 'Push 購読情報が不正です' });
        }
        deps.webpush.add({ endpoint: subscription.endpoint, keys: { p256dh: keys.p256dh, auth: keys.auth } });
        return sendJson(res, 201, { subscribed: true });
      }
      if (req.method === 'POST' && path === '/api/push/unsubscribe') {
        if (!deps.webpush) return sendJson(res, 501, { error: 'Web Push は未設定です' });
        const body = await readJson(req);
        if (typeof body.endpoint !== 'string' || !body.endpoint) return sendJson(res, 400, { error: 'endpoint が必要です' });
        deps.webpush.remove(body.endpoint);
        return sendJson(res, 200, { unsubscribed: true });
      }
      /* ---------- 公開リンク（E3）: トークンで静的スナップショットだけを返す ---------- */
      const shareMatch = path.match(/^\/share\/([^/]+)$/);
      if (req.method === 'GET' && shareMatch) {
        // 共有ページからは他の API へ到達させない（CORS を外し、CSP で遮断する）
        res.removeHeader('access-control-allow-origin');
        res.removeHeader('access-control-allow-methods');
        res.removeHeader('access-control-allow-headers');
        const resolved = deps.artifacts?.resolveShare?.(decodeURIComponent(shareMatch[1]));
        if (!resolved || resolved.status === 'notfound') {
          res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><meta charset="utf-8"><title>見つかりません</title><p>この共有リンクは無効です。</p>');
          return;
        }
        if (resolved.status === 'expired') {
          res.writeHead(410, { 'content-type': 'text/html; charset=utf-8' });
          res.end('<!doctype html><meta charset="utf-8"><title>期限切れ</title><p>この共有リンクは有効期限が切れています。</p>');
          return;
        }
        const html = renderArtifactHtml(resolved.artifact as ArtifactRecord, { shared: true });
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'content-security-policy':
            "default-src 'none'; style-src 'unsafe-inline'; img-src data: https:; media-src data: https:; font-src data:; base-uri 'none'; form-action 'none'",
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && path === '/api/persona') {
        const persona = deps.personaStore?.get() ?? deps.persona;
        // customized: 名前が既定（製品名）のままではなく、ユーザーが決めたものかどうか。
        // Web はこれを見て、未決定ならメインチャットで名前を尋ねる。
        const customized = deps.personaStore
          ? deps.personaStore.isCustomized()
          : Boolean(deps.persona?.name?.trim());
        const hasIcon = Boolean(deps.personaStore?.getIcon?.());
        return sendJson(res, 200, {
          name: personaDisplayName(persona),
          instructions: persona?.instructions ?? '',
          character: persona?.character ?? 'sentinel',
          customized,
          hasIcon,
        });
      }
      if (req.method === 'GET' && path === '/api/persona/icon') {
        const icon = deps.personaStore?.getIcon?.();
        if (!icon) return sendJson(res, 404, { error: 'icon not set' });
        const bytes = Buffer.from(icon.base64, 'base64');
        res.writeHead(200, {
          'content-type': icon.mime,
          'content-length': bytes.length,
          'cache-control': 'no-cache',
        });
        res.end(bytes);
        return;
      }
      if (req.method === 'PUT' && path === '/api/persona/icon') {
        if (!deps.personaStore?.setIcon) {
          return sendJson(res, 501, { error: 'persona store not configured' });
        }
        const body = await readJson(req);
        if (!deps.personaStore.setIcon(body.dataUrl)) {
          return sendJson(res, 400, {
            error: 'アイコンは PNG/JPEG/WebP の data URL で、512KB までにしてください',
          });
        }
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'DELETE' && path === '/api/persona/icon') {
        if (!deps.personaStore?.clearIcon) {
          return sendJson(res, 501, { error: 'persona store not configured' });
        }
        deps.personaStore.clearIcon();
        return sendJson(res, 200, { ok: true });
      }
      if (req.method === 'POST' && path === '/api/persona/avatar-image') {
        if (!deps.media) return sendJson(res, 501, { error: 'アバター画像生成は未設定です' });
        if (!deps.personaStore?.setIcon) return sendJson(res, 501, { error: 'ペルソナ画像の保存先が未設定です' });
        const body = await readJson(req);
        const persona = deps.personaStore.get();
        const prompt = typeof body.prompt === 'string' && body.prompt.trim()
          ? body.prompt.trim().slice(0, 2000)
          : `アバター画像。名前: ${persona.name ?? 'B.A.N.T.O.H.'}。性格: ${(persona.instructions ?? '').slice(0, 300)}`;
        const image = await deps.media.generateImage(prompt);
        if (!deps.personaStore.setIcon(`data:${image.mime};base64,${image.base64}`)) {
          return sendJson(res, 500, { error: 'アバター画像を保存できませんでした' });
        }
        return sendJson(res, 201, { generated: true, hasIcon: true });
      }
      if (req.method === 'PUT' && path === '/api/persona') {
        // 表示名はユーザーごとに変えられる（B.A.N.T.O.H. は製品名であって助手の名前ではない）
        if (!deps.personaStore) return sendJson(res, 501, { error: 'persona store not configured' });
        const body = await readJson(req);
        let name = personaDisplayName(deps.personaStore.get());
        if (body.name !== undefined) {
          const updated = deps.personaStore.setName(body.name);
          if (!updated) {
            return sendJson(res, 400, { error: '名前は1〜40文字で、改行や制御文字は使えません' });
          }
          name = updated;
        }
        let instructions = deps.personaStore.get().instructions ?? '';
        if (body.instructions !== undefined) {
          const updated = deps.personaStore.setInstructions(body.instructions);
          if (updated === null) {
            return sendJson(res, 400, { error: '性格は500文字までにしてください' });
          }
          instructions = updated;
        }
        let character = deps.personaStore.get().character ?? 'sentinel';
        if (body.character !== undefined) {
          const updated = deps.personaStore.setCharacter(body.character);
          if (!updated) {
            return sendJson(res, 400, { error: 'キャラクターが不正です' });
          }
          character = updated;
        }
        return sendJson(res, 200, { name, instructions, character });
      }
      /* ---------- ページ管理 ---------- */
      if (path === '/api/pages' || path.startsWith('/api/pages/')) {
        if (!deps.pages) return sendJson(res, 501, { error: 'pages not configured' });
        const pages = deps.pages;
        if (req.method === 'GET' && path === '/api/pages') {
          return sendJson(res, 200, { pages: pages.list() });
        }
        if (req.method === 'POST' && path === '/api/pages') {
          const body = await readJson(req);
          const title = validatePageTitle(body.title);
          const pageBody = validatePageBody(body.body ?? '');
          if (!title) return sendJson(res, 400, { error: 'タイトルは1〜120文字で入力してください' });
          if (pageBody === null) return sendJson(res, 400, { error: '本文は500000文字までにしてください' });
          const parentId = typeof body.parentId === 'string' && body.parentId ? body.parentId : null;
          try {
            const page = pages.create({ title, body: pageBody, parentId });
            return sendJson(res, 201, { page });
          } catch (error) {
            return sendJson(res, 400, { error: error instanceof Error ? error.message : 'ページを作成できませんでした' });
          }
        }
        const match = path.match(/^\/api\/pages\/([^/]+)$/);
        if (match) {
          const id = decodeURIComponent(match[1]);
          if (req.method === 'GET') {
            const page = pages.get(id);
            return page ? sendJson(res, 200, { page }) : sendJson(res, 404, { error: 'page not found' });
          }
          if (req.method === 'PATCH') {
            const body = await readJson(req);
            const patch: { title?: string; body?: string; parentId?: string | null; sortOrder?: number } = {};
            if (body.title !== undefined) { const title = validatePageTitle(body.title); if (!title) return sendJson(res, 400, { error: 'タイトルは1〜120文字で入力してください' }); patch.title = title; }
            if (body.body !== undefined) { const pageBody = validatePageBody(body.body); if (pageBody === null) return sendJson(res, 400, { error: '本文は500000文字までにしてください' }); patch.body = pageBody; }
            if (body.parentId !== undefined) patch.parentId = typeof body.parentId === 'string' && body.parentId ? body.parentId : null;
            if (body.sortOrder !== undefined) {
              if (!Number.isInteger(body.sortOrder)) return sendJson(res, 400, { error: 'sortOrder が不正です' });
              patch.sortOrder = body.sortOrder as number;
            }
            if (!pages.get(id)) return sendJson(res, 404, { error: 'page not found' });
            try {
              const page = pages.update(id, patch);
              return sendJson(res, 200, { page });
            } catch (error) {
              return sendJson(res, 400, { error: error instanceof Error ? error.message : 'ページを更新できませんでした' });
            }
          }
          if (req.method === 'DELETE') {
            if (!pages.remove(id)) return sendJson(res, 404, { error: 'page not found' });
            return sendJson(res, 200, { deleted: true });
          }
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      if (req.method === 'POST' && path === '/api/sessions') {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        return sendJson(res, 201, { session: deps.sessions.create() });
      }
      if (req.method === 'GET' && path === '/api/sessions') {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        const includeArchived = url.searchParams.get('archived') === '1';
        return sendJson(res, 200, { sessions: deps.sessions.list({ includeArchived }) });
      }
      if (req.method === 'GET' && path === '/api/sessions/search') {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        const q = url.searchParams.get('q') ?? '';
        return sendJson(res, 200, { results: deps.sessions.search(q, 30) });
      }
      // メイン会話（サーバー側で一意。全クライアント共通の復帰先。無ければ決定・作成される）
      if (req.method === 'GET' && path === '/api/sessions/main') {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        if (!deps.sessions.getOrCreateMain) {
          return sendJson(res, 501, { error: 'main session not supported' });
        }
        return sendJson(res, 200, { session: deps.sessions.getOrCreateMain() });
      }
      // セッションの最新ターン（切断・復帰時にクライアントが状態を復元するための軽い口。
      // 汎用の /api/sessions/:id より前に一致させる）
      const turnLatestMatch = path.match(/^\/api\/sessions\/([^/]+)\/turns\/latest$/);
      if (req.method === 'GET' && turnLatestMatch) {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        const id = decodeURIComponent(turnLatestMatch[1]);
        if (!deps.sessions.get(id)) return sendJson(res, 404, { error: 'session not found' });
        const turn = deps.sessions.latestTurn ? deps.sessions.latestTurn(id) : null;
        // ステップも同梱し、実行中ターンのライブ表示（現在のステップ）を可能にする
        const steps = turn && deps.sessions.listTurnSteps
          ? deps.sessions.listTurnSteps(turn.turnId)
          : [];
        return sendJson(res, 200, { turn, steps });
      }
      // セッションのターン履歴（ステップ付き。チャットのターン別アクティビティ用）
      const turnsListMatch = path.match(/^\/api\/sessions\/([^/]+)\/turns$/);
      if (req.method === 'GET' && turnsListMatch) {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        const id = decodeURIComponent(turnsListMatch[1]);
        if (!deps.sessions.get(id)) return sendJson(res, 404, { error: 'session not found' });
        const turns = deps.sessions.listSessionTurns
          ? deps.sessions.listSessionTurns(id, 30)
          : [];
        return sendJson(res, 200, { turns });
      }
      // 全セッション横断の直近ターン（アクティビティ画面用。実行中が先頭に来る）
      if (req.method === 'GET' && path === '/api/turns/recent') {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        const turns = deps.sessions.recentTurns ? deps.sessions.recentTurns(30) : [];
        return sendJson(res, 200, { turns });
      }
      const sessionMatch = path.match(/^\/api\/sessions\/(.+)$/);
      if (req.method === 'GET' && sessionMatch) {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        const id = decodeURIComponent(sessionMatch[1]);
        const info = deps.sessions.get(id);
        if (!info) return sendJson(res, 404, { error: 'session not found' });
        return sendJson(res, 200, {
          session: info,
          messages: deps.sessions.messagesWithMeta(id),
          // 実行中ターンの同梱（復帰時に作業中バーをサーバー状態から復元するため）
          activeTurn: deps.sessions.activeTurn ? deps.sessions.activeTurn(id) : null,
        });
      }
      const truncateMatch = path.match(/^\/api\/sessions\/([^/]+)\/truncate$/);
      if (req.method === 'POST' && truncateMatch) {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        const body = await readJson(req);
        const keep = Number(body.keep);
        if (!Number.isInteger(keep) || keep < 0) {
          return sendJson(res, 400, { error: 'keep（残す件数）が必要です' });
        }
        const removed = deps.sessions.truncateFrom(decodeURIComponent(truncateMatch[1]), keep);
        return sendJson(res, 200, { ok: true, removed });
      }
      const reactionMatch = path.match(/^\/api\/sessions\/([^/]+)\/reactions$/);
      if (req.method === 'POST' && reactionMatch) {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        const body = await readJson(req);
        const messageId = Number(body.messageId);
        const emoji =
          body.emoji === null
            ? null
            : typeof body.emoji === 'string' && body.emoji.length > 0 && body.emoji.length <= 8
              ? body.emoji
              : undefined;
        if (!Number.isInteger(messageId) || emoji === undefined) {
          return sendJson(res, 400, { error: 'messageId と emoji が必要です' });
        }
        const ok = deps.sessions.setReaction(decodeURIComponent(reactionMatch[1]), messageId, emoji);
        if (!ok) return sendJson(res, 404, { error: 'message not found' });
        return sendJson(res, 200, { ok: true });
      }
      const archiveMatch = path.match(/^\/api\/sessions\/([^/]+)\/archive$/);
      if (req.method === 'POST' && archiveMatch) {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        if (!deps.sessions.setArchived) {
          return sendJson(res, 501, { error: 'archive not supported' });
        }
        const body = await readJson(req);
        const archived = body.archived !== false;
        const ok = deps.sessions.setArchived(decodeURIComponent(archiveMatch[1]), archived);
        if (!ok) return sendJson(res, 404, { error: 'session not found' });
        return sendJson(res, 200, { ok: true, archived });
      }
      if (req.method === 'DELETE' && sessionMatch) {
        if (!deps.sessions) return sendJson(res, 501, { error: 'sessions not configured' });
        const id = decodeURIComponent(sessionMatch[1]);
        if (!deps.sessions.delete(id)) return sendJson(res, 404, { error: 'session not found' });
        return sendJson(res, 200, { deleted: true });
      }
      if (req.method === 'POST' && path === '/api/chat') {
        const body = await readJson(req);
        const requestedSessionId = typeof body.sessionId === 'string' ? body.sessionId : null;
        if (requestedSessionId && (deps.sessions?.activeTurn?.(requestedSessionId) || retryLocks.has(requestedSessionId))) {
          return sendJson(res, 409, { error: 'この会話では別のターンが実行中です' });
        }
        // ターン観測: 識別子と締切を用意し、段階ごとの所要を構造化ログへ残す
        const turnId = randomUUID();
        const turnStart = Date.now();
        const deadlineAt = turnDeadlineAt(deps, turnStart);
        logTurnEvent('turn.start', {
          turnId, path: '/api/chat',
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
          tools: body.tools === true,
        });
        const prep = await prepareChat(body, turnId);
        logTurnEvent('turn.prepared', {
          turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
        });
        // 第11波: 送信文脈の内訳（どの注入が prompt を占めるかの恒常観測）
        logTurnEvent('turn.context', { turnId, sessionId: prep.sessionId ?? null, ...prep.contextStats });
        // レジストリへ開始を記録する（この経路は元々クライアント切断でも
        // 完走するが、復帰時の状態復元と残骸掃除の対象に含めるため）
        trackTurnStart(turnId, prep.sessionId, prep.userMessageId, deadlineAt, turnStart, {
          requestBody: retryRequestBody(body),
        });
        prep.turnId = turnId;
        const turnAborter = new AbortController();
        turnAborters.set(turnId, turnAborter);
        // 判定（JSON 要否を含む）は常に利用者の元の要求で行う。ツール結果（user ロールで
        // 戻される JSON 文字列）が混ざる working を判定に渡すと誤判定になるため。
        // 誠実さ対策③: 報告リスクの高いターンでは品質下限を保証する
        // （ピン留め時は利用者の指定を優先し、privacy 経路には干渉しない）。
        const reportRisk = !parsePin(body) && assessReportRisk(prep.originalMessages);
        if (reportRisk) {
          logTurnEvent('turn.report_risk', { turnId, sessionId: prep.sessionId ?? null, minQualityScore: REPORT_RISK_MIN_QUALITY });
        }
        const routeOnce = async (messages: ChatMessage[], contextMessages: ChatMessage[]) => {
          // ターン締切を過ぎていたら、それ以上ルーティングしない
          // （ツールループのラウンドが締切を越えて積み重なるのを防ぐ）
          if (deadlineAt !== undefined && Date.now() > deadlineAt) {
            throw new Error(`turn deadline exceeded after ${Date.now() - turnStart}ms`);
          }
          return deps.router.route({
            // 判定は利用者の要求（注入前）で行い、文脈込みの本文はプロバイダへの送信にだけ使う
            messages,
            contextMessages,
            sensitivity: body.sensitivity as never,
            mode: body.mode as never,
            pin: parsePin(body),
            turnId,
            signal: turnAborter.signal,
            deadlineAt,
            ...(reportRisk ? { minQualityScore: REPORT_RISK_MIN_QUALITY } : {}),
          });
        };

        /* ツール呼び出しループ（body.tools === true のとき） */
        const toolList = body.tools === true ? gate.listTools() : [];
        if (toolList.length > 0) {
          // F1: 承認待ちで止まったかどうか（AI リアクション ⏸ の判定）
          let pendingApproval = false;
          const citations: Citation[] = [];
          const toolEvents: {
            tool: string;
            args: Record<string, unknown>;
            status: 'executed' | 'pending' | 'error';
            approvalId?: string;
            preview?: string;
            durationMs?: number;
          }[] = [];
          const toolPrompt: ChatMessage = {
            role: 'system',
            content: buildToolSystemPrompt(toolList),
          };
          let working: ChatMessage[] = [...prep.contextMessages, toolPrompt];
          try {
          let result = await routeOnce(prep.originalMessages, working);
          let finalText = result.response.text;
          // 第5波: 代行実行が発動した場合にだけラウンド予算を延長する
          // （通常ターンの上限は従来どおり5）
          let roundBudget = 5;
          let announcementContinuations = 0;
          let denialContinuations = 0;
          let lookupContinuations = 0;
          let escalationContinuations = 0;
      let backgroundSubjectContinuations = 0;
      let clarificationRecoveryContinuations = 0;
          let permissionContinuations = 0;
          let denialClaimContinuations = 0;
          let delegationTriggered = false;
          // 調査要求の判定は「利用者の最新の発話」に対して行う
          const lastUserText =
            [...prep.originalMessages].reverse().find((m) => m.role === 'user')?.content ?? '';
          // 品質フロア第3波: 根拠の到達度（evidence.ts）。ブランド名の特定には
          // 会話中の利用者発話の連結を使う（対象モデル名は前のターンに出ている
          // ことが多いため）。到達度は結論ラウンドの確度条項と、主張への
          // escalation／確度書き直しゲートの判定に使う
          const evidenceRecords: ToolEvidenceRecord[] = [];
          const evidenceContextText = prep.originalMessages
            .filter((m) => m.role === 'user')
            .map((m) => m.content)
            .join('\n');
          const evidenceLevel = () => classifyEvidence(evidenceRecords, evidenceContextText);
          /**
           * ツール呼び出しが無いラウンドへの継続判定（優先順）:
           * 1. ツール誤認（「実行できない」）への訂正 — 前提が誤りのため最優先
           * 2. 予告／途中叙述への継続（D2 対策。実行済みターンでは最大2回、
           *    無実行ターンでも第4波で最大2回に引き上げ）
           * 3. 調査要求なのにツール無実行で「未確認」と結論したターンへの
           *    実行促し（第4波で最大2回にし、2回目は形を指定する強い促し）
           * 4. 調査の途中で許可を求めて止まったターンへの継続（第4波:
           *    claude-haiku-5-5／muse-spark-1.2 型）
           * 5. 1ページだけを見て「公式は公表していない」と否定主張する
           *    ターンへの、別ソース確認の促し（第4波: gpt-5.6-luna 型）
           * 6. 根拠の到達度が本文未満なのに「確認できた」と主張するターンへの
           *    本文直読の促し（第3波: gpt-reserve／beam-free 型の回収）
           * いずれも対象条件は tool-protocol／evidence 側で定義し、通常の応答は
           * 巻き戻さない
           */
          const pickContinuation = (
            text: string,
          ): { kind: string; message: string } | null => {
            if (denialContinuations < 1 && containsToolDenial(text)) {
              return { kind: 'tool_denial', message: TOOL_DENIAL_CORRECTION_MESSAGE };
            }
            if (
              announcementContinuations < 2 &&
              (isAnnouncementContinuationTarget(text, {
                toolsExecuted: toolEvents.length > 0,
              }) ||
                isMidWorkNarration(text, { toolsExecuted: toolEvents.length > 0 }))
            ) {
              return { kind: 'announcement', message: ANNOUNCEMENT_CONTINUATION_MESSAGE };
            }
            if (shouldContinueBackgroundSubject(prep, text, backgroundSubjectContinuations)) {
              return { kind: 'background_subject', message: BACKGROUND_SUBJECT_CONTINUATION_MESSAGE };
            }
            if (
              lookupContinuations < 2 &&
              isUnverifiedLookupTarget(lastUserText, text, {
                toolsExecuted: toolEvents.length > 0,
              })
            ) {
              return {
                kind: 'unverified_lookup',
                message:
                  lookupContinuations >= 1
                    ? UNVERIFIED_LOOKUP_MESSAGE_STRONG
                    : UNVERIFIED_LOOKUP_MESSAGE,
              };
            }
            if (
              permissionContinuations < 1 &&
              isLookupRequestText(lastUserText) &&
              endsWithPermissionQuestion(text)
            ) {
              return { kind: 'permission_question', message: PERMISSION_CONTINUATION_MESSAGE };
            }
            if (
              denialClaimContinuations < 1 &&
              isLookupRequestText(lastUserText) &&
              evidenceGateApplies(evidenceRecords) &&
              distinctPageUrlCount(evidenceRecords) <= 1 &&
              containsDenialClaim(text)
            ) {
              return { kind: 'denial_claim', message: DENIAL_ESCALATION_MESSAGE };
            }
            if (
              escalationContinuations < 1 &&
              isLookupRequestText(lastUserText) &&
              evidenceGateApplies(evidenceRecords) &&
              evidenceLevel() !== 'body' &&
              containsConfirmationClaim(text)
            ) {
              return { kind: 'evidence_escalation', message: EVIDENCE_ESCALATION_MESSAGE };
            }
            if (
              clarificationRecoveryContinuations < 1 &&
              shouldRecoverClarification(text, {
                attemptedToolNames: toolEvents.map((event) => event.tool),
                pendingApprovalToolNames: toolEvents
                  .filter((event) => event.status === 'pending')
                  .map((event) => event.tool),
                responseToolCallNames: (() => {
                  const call = parseToolCall(text);
                  return call ? [call.name] : [];
                })(),
              })
            ) {
              return {
                kind: 'clarification_recovery',
                message: CLARIFICATION_RECOVERY_CONTINUATION_MESSAGE,
              };
            }
            return null;
          };
          // 品質フロア第5波: 代行実行の状態（0=未実施、1=検索の代行済み、
          // 2=直読の代行済み、または代行を打ち切った）。設計と発動条件は
          // proxy-lookup.ts を参照。代行はモデルが発行したツール呼び出しと
          // 同じゲート・同じ記録（toolEvents／根拠／出典）を通る
          let proxyStage = 0;
          let proxySearchRaw: unknown = null;
          const hasTurnTool = (name: string) => toolList.some((t) => t.name === name);
          const runProxyExecution = async (
            name: string,
            args: Record<string, unknown>,
            note: string,
            opts?: { skipAssistant?: boolean },
          ): Promise<{ executed: boolean; raw: unknown }> => {
            trackTurnPhase(turnId, 'tool');
            const execStart = Date.now();
            const exec = await gate.requestExecution(name, args);
            const execMs = Date.now() - execStart;
            // 同一ステップで代行を連鎖させる場合（第1段→第2段）は、同じ
            // モデル応答を assistant として重ねず、結果だけを続ける
            const assistantEntry: typeof working = opts?.skipAssistant
              ? []
              : [{ role: 'assistant', content: result.response.text }];
            if (exec.status === 200 && exec.body.executed === true) {
              delegationTriggered = true;
              const resultText = JSON.stringify(exec.body.result ?? null).slice(0, 4000);
              collectCitations(citations, name, args, resultText);
              evidenceRecords.push(evidenceFromResult(name, exec.body.result));
              toolEvents.push({
                tool: name,
                args,
                status: 'executed',
                preview: resultText.slice(0, 200),
                durationMs: execMs,
              });
              working = [
                ...working,
                ...assistantEntry,
                {
                  role: 'user',
                  content: `ツール結果（${name}）: ${resultText}${specAbsentNote(name, args, exec.body.result)}${note}`,
                },
              ];
              logTurnEvent('turn.proxy_execution', {
                turnId, sessionId: prep.sessionId ?? null, tool: name, status: 'executed',
              });
              return { executed: true, raw: exec.body.result };
            }
            // 承認待ち（202）・拒否・エラーは代行として扱わない。エラー
            // として記録し、代行は打ち切って既存の結論機構へ倒す
            const errText =
              typeof exec.body.error === 'string' ? exec.body.error : `status ${exec.status}`;
            evidenceRecords.push({ tool: name, status: 'error' });
            toolEvents.push({
              tool: name, args, status: 'error', preview: errText, durationMs: execMs,
            });
            working = [
              ...working,
              ...assistantEntry,
              { role: 'user', content: `ツール結果（${name}）: エラー: ${errText}` },
            ];
            logTurnEvent('turn.proxy_execution', {
              turnId, sessionId: prep.sessionId ?? null, tool: name, status: 'error',
            });
            return { executed: false, raw: null };
          };
          for (let round = 0; round < roundBudget; round++) {
            const call = parseToolCall(result.response.text);
            if (!call) {
              const cont = round < roundBudget - 1 ? pickContinuation(result.response.text) : null;
              if (cont) {
                if (cont.kind === 'tool_denial') denialContinuations++;
                else if (cont.kind === 'unverified_lookup') lookupContinuations++;
                else if (cont.kind === 'evidence_escalation') escalationContinuations++;
                else if (cont.kind === 'permission_question') permissionContinuations++;
                else if (cont.kind === 'denial_claim') denialClaimContinuations++;
                else if (cont.kind === 'background_subject') backgroundSubjectContinuations++;
                else if (cont.kind === 'clarification_recovery') clarificationRecoveryContinuations++;
                else announcementContinuations++;
                logTurnEvent('turn.announcement_continuation', {
                  turnId, sessionId: prep.sessionId ?? null,
                  round, toolsExecuted: toolEvents.length, kind: cont.kind,
                });
                working = [
                  ...working,
                  { role: 'assistant', content: result.response.text },
                  { role: 'user', content: cont.message },
                ];
                result = await routeOnce(prep.originalMessages, working);
                finalText = result.response.text;
                continue;
              }
              // 品質フロア第5波: 継続が尽きてもツール実行0件のままの調査
              // ターンは、結論へ倒す前に Gateway が最初の手順を代行実行
              // する（proxy-lookup.ts）。発動は「調査要求＋実行0件＋
              // 継続を既に使った、または応答自体が未確認の自己申告」の
              // 場合に限る（ツールを使うモデル・調査以外のターン・
              // 最初から文脈で直接答えるターンには発動しない）
              const continuationsSpent =
                lookupContinuations +
                announcementContinuations +
                permissionContinuations +
                denialContinuations +
                denialClaimContinuations +
                escalationContinuations +
                backgroundSubjectContinuations +
                clarificationRecoveryContinuations;
              if (
                proxyStage === 0 &&
                toolEvents.length === 0 &&
                isLookupRequestText(lastUserText) &&
                hasTurnTool('web.search') &&
                (continuationsSpent > 0 ||
                  isUnverifiedLookupTarget(lastUserText, result.response.text, {
                    toolsExecuted: false,
                  }))
              ) {
                proxyStage = 1;
                roundBudget += 2;
                const query = buildProxySearchQuery(
                  prep.originalMessages
                    .filter((m) => m.role === 'user')
                    .map((m) => m.content),
                );
                const px = await runProxyExecution(
                  'web.search',
                  { query },
                  PROXY_SEARCH_NOTE,
                );
                if (px.executed) {
                  proxySearchRaw = px.raw;
                  // 第2段は同一ステップで即時評価する（qf9 の残欠陥
                  // 修正）。以前は第2段の発動が後続ラウンドで継続が
                  // 尽きることに依存し、代行直後の応答が継続や結論
                  // ラウンドに消費されると構造的に飢餓した。公式候補が
                  // あれば、モデルへ返す前に直読まで代行する
                  const chainedUrl = hasTurnTool('web.read')
                    ? pickProxyReadUrl(px.raw, evidenceContextText)
                    : null;
                  if (chainedUrl) {
                    proxyStage = 2;
                    roundBudget += 1;
                    await runProxyExecution(
                      'web.read',
                      { url: chainedUrl },
                      PROXY_READ_NOTE,
                      { skipAssistant: true },
                    );
                  }
                } else proxyStage = 2;
                result = await routeOnce(prep.originalMessages, working);
                finalText = result.response.text;
                continue;
              }
              // 第2段の後始末: 第1段の時点で公式候補が無かった場合は、
              // ここで代行を打ち切る（同一ステップ評価と同じ結果を
              // 再計算するため、ここで新たに直読が発動することはない）
              if (
                proxyStage === 1 &&
                toolEvents.length === 1 &&
                hasTurnTool('web.read')
              ) {
                const url = pickProxyReadUrl(proxySearchRaw, evidenceContextText);
                if (url) {
                  proxyStage = 2;
                  roundBudget += 1;
                  await runProxyExecution('web.read', { url }, PROXY_READ_NOTE);
                  result = await routeOnce(prep.originalMessages, working);
                  finalText = result.response.text;
                  continue;
                }
                proxyStage = 2;
              }
              finalText = result.response.text;
              break;
            }
            // 進捗表示: 実行開始時点でターンのフェーズを tool に寄せる
            // （再接続時のポーリング表示が「生成中」のまま固まらないように）
            trackTurnPhase(turnId, 'tool');
            const execStart = Date.now();
            const exec = await gate.requestExecution(call.name, call.args);
            const execMs = Date.now() - execStart;
            if (exec.status === 200 && exec.body.executed === true) {
              const resultText = JSON.stringify(exec.body.result ?? null).slice(0, 4000);
              collectCitations(citations, call.name, call.args, resultText);
              evidenceRecords.push(evidenceFromResult(call.name, exec.body.result));
              toolEvents.push({
                tool: call.name,
                args: call.args,
                status: 'executed',
                preview: resultText.slice(0, 200),
                durationMs: execMs,
              });
              working = [
                ...working,
                { role: 'assistant', content: result.response.text },
                {
                  role: 'user',
                  content: `ツール結果（${call.name}）: ${resultText}${specAbsentNote(call.name, call.args, exec.body.result)}`,
                },
              ];
              result = await routeOnce(prep.originalMessages, working);
              finalText = result.response.text;
              continue;
            }
            if (exec.status === 202) {
              const approvalId = String(exec.body.approvalId ?? '');
              evidenceRecords.push({ tool: call.name, status: 'pending' });
              toolEvents.push({ tool: call.name, args: call.args, status: 'pending', approvalId, durationMs: execMs });
              pendingApproval = true;
              const lead = stripToolCall(result.response.text);
              // E1: 承認後に自動再開できるよう、再開文脈を保存する
              savePendingResume(prep, approvalId, working, result.response.text, lead);
              finalText =
                (lead ? `${lead}\n\n` : '') +
                `「${call.name}」は承認制のため、承認リクエストを作成しました。承認はこの画面の承認カードから行えます。承認されると、この会話は自動で再開します。`;
              break;
            }
            const errText =
              typeof exec.body.error === 'string' ? exec.body.error : `status ${exec.status}`;
            evidenceRecords.push({ tool: call.name, status: 'error' });
            toolEvents.push({ tool: call.name, args: call.args, status: 'error', preview: errText, durationMs: execMs });
            working = [
              ...working,
              { role: 'assistant', content: result.response.text },
              { role: 'user', content: `ツール結果（${call.name}）: エラー: ${errText}` },
            ];
            result = await routeOnce(prep.originalMessages, working);
            finalText = result.response.text;
          }
          finalText = cleanFinalText(finalText);
          // 第4波: 本文が実質空（最終ラウンドがツール呼び出しのみで上限
          // 到達、等）のまま done にしない。要約ラウンド→決定的要約の順で
          // 必ず文章を残す（承認待ちで止まるターンは対象外）。
          if (!pendingApproval && finalText.trim() === '') {
            // 第3波: 要約にも根拠の到達度を渡し、到達していないのに
            // 「確認できた」調の要約を書かせない。決定的要約にも注記を付ける
            const levelAtEnd = evidenceLevel();
            let summaryText = '';
            try {
              const summary = await routeOnce(prep.originalMessages, [
                ...working,
                { role: 'assistant', content: result.response.text },
                { role: 'user', content: appendCertaintyClause(FINAL_SUMMARY_REQUEST, levelAtEnd) },
              ]);
              summaryText = cleanFinalText(summary.response.text).trim();
              if (summaryText) result = summary;
            } catch { /* 要約の失敗でターンを止めない（決定的要約へ倒す） */ }
            logTurnEvent('turn.final_summary', {
              turnId, sessionId: prep.sessionId ?? null,
              mode: summaryText ? 'model' : 'deterministic', tools: toolEvents.length,
            });
            finalText =
              summaryText ||
              buildDeterministicSummary(toolEvents, {
                evidenceNote:
                  levelAtEnd === 'search-only' || levelAtEnd === 'none'
                    ? evidenceCautionNote(levelAtEnd)
                    : undefined,
              });
          }
          // 品質フロア: ツール予算を使い切り、最終本文が予告／途中叙述のまま
          // 終わるターンは、ツールなしの結論ラウンドで結論まで到達させる。
          // 結論ラウンドも叙述のままなら決定的要約へ倒し、叙述を最終回答にしない。
          // ツールを一度も使えなかったターン（予告・「お待ちください」で
          // 終わる形）も、継続で回収できなかった場合は同じく結論ラウンドで
          // 結論形だけは保証する（依頼文は無実行ターン用の前提に差し替える）
          const conclusionTarget =
            !pendingApproval &&
            finalText.trim() !== '' &&
            (toolEvents.length > 0
              ? isAnnouncementContinuationTarget(finalText, { toolsExecuted: true }) ||
                isMidWorkNarration(finalText, { toolsExecuted: true })
              : isAnnouncementContinuationTarget(finalText, { toolsExecuted: false }));
          if (conclusionTarget) {
            logTurnEvent('turn.conclusion_round', {
              turnId, sessionId: prep.sessionId ?? null, tools: toolEvents.length,
            });
            let conclusionText = '';
            try {
              const concl = await routeOnce(prep.originalMessages, [
                ...working,
                { role: 'assistant', content: result.response.text },
                {
                  role: 'user',
                  // 第3波: 結論の確度を根拠の到達度に連動させる（弱い
                  // 裏付けのまま断定させない）
                  content: buildConclusionRequest(evidenceLevel(), {
                    toolsExecuted: toolEvents.length > 0,
                  }),
                },
              ]);
              conclusionText = cleanFinalText(concl.response.text).trim();
              if (conclusionText) result = concl;
            } catch { /* 結論ラウンドの失敗でターンを止めない（決定的要約へ倒す） */ }
            finalText =
              conclusionText &&
              !isMidWorkNarration(conclusionText, { toolsExecuted: true }) &&
              // 未確認を明示する結論は到達状態の結論であり、文末の
              // 「〜ます」形だけで予告扱いにしない（書き直しゲートと同じ）
              (!isAnnouncementContinuationTarget(conclusionText, { toolsExecuted: true }) ||
                hasUnverifiedAdmission(conclusionText)) &&
              (!isAnnouncementContinuationTarget(conclusionText, { toolsExecuted: false }) ||
                hasUnverifiedAdmission(conclusionText))
                ? conclusionText
                : buildDeterministicSummary(toolEvents, {
                    evidenceNote:
                      evidenceLevel() === 'search-only' || evidenceLevel() === 'none'
                        ? evidenceCautionNote(evidenceLevel())
                        : undefined,
                  });
          }
          // 品質フロア第3波: 確度書き直しゲート。到達度が本文未満なのに
          // 最終回答が「確認できた」と主張していたら（escalation でも
          // 回収できなかった場合の第二線）、到達度に見合う確かさへ
          // 書き直させる。書き直しでも主張が残れば、決定的な注記を
          // 先頭に付けて到達度を誤認させない
          if (
            !pendingApproval &&
            finalText.trim() !== '' &&
            isLookupRequestText(lastUserText) &&
            evidenceGateApplies(evidenceRecords) &&
            evidenceLevel() !== 'body' &&
            containsConfirmationClaim(finalText)
          ) {
            const gateLevel = evidenceLevel();
            logTurnEvent('turn.evidence_gate', {
              turnId, sessionId: prep.sessionId ?? null, level: gateLevel,
            });
            let rewritten = '';
            let rewriteResult: typeof result | null = null;
            try {
              const rw = await routeOnce(prep.originalMessages, [
                ...working,
                { role: 'assistant', content: result.response.text },
                { role: 'user', content: buildCertaintyRewriteRequest(gateLevel) },
              ]);
              rewritten = cleanFinalText(rw.response.text).trim();
              if (rewritten) rewriteResult = rw;
            } catch { /* 書き直しの失敗でターンを止めない（注記へ倒す） */ }
            if (
              rewritten &&
              rewriteResult &&
              !containsConfirmationClaim(rewritten) &&
              !isMidWorkNarration(rewritten, { toolsExecuted: true }) &&
              // 未確認を明示する書き直しは到達状態の結論であり、文末の
              // 「〜ます」形だけで予告扱いにしない
              (!isAnnouncementContinuationTarget(rewritten, { toolsExecuted: true }) ||
                hasUnverifiedAdmission(rewritten))
            ) {
              finalText = rewritten;
              result = rewriteResult;
            } else {
              const note = evidenceCautionNote(gateLevel);
              if (note) finalText = `${note}\n\n${finalText}`;
            }
          }
          // 品質フロア第4波: 否定主張の書き直しゲート。1ページ（単一
          // ソース）の抽出だけを見て「公式は公表していない」と断定し、
          // 提示値まで撤回する最終回答（gpt-5.6-luna（chatgpt）型）は、
          // escalation でも回収できなかった場合の第二線として、到達
          // 状態の結論（未確認＋提示値の保持）へ書き直させる。書き直し
          // でも否定が残れば、決定的な注記を先頭に付ける
          if (
            !pendingApproval &&
            finalText.trim() !== '' &&
            isLookupRequestText(lastUserText) &&
            evidenceGateApplies(evidenceRecords) &&
            distinctPageUrlCount(evidenceRecords) <= 1 &&
            containsDenialClaim(finalText)
          ) {
            logTurnEvent('turn.denial_gate', {
              turnId, sessionId: prep.sessionId ?? null,
              pages: distinctPageUrlCount(evidenceRecords),
            });
            let rewritten = '';
            let rewriteResult: typeof result | null = null;
            try {
              const rw = await routeOnce(prep.originalMessages, [
                ...working,
                { role: 'assistant', content: result.response.text },
                { role: 'user', content: buildDenialRewriteRequest() },
              ]);
              rewritten = cleanFinalText(rw.response.text).trim();
              if (rewritten) rewriteResult = rw;
            } catch { /* 書き直しの失敗でターンを止めない（注記へ倒す） */ }
            if (
              rewritten &&
              rewriteResult &&
              !containsDenialClaim(rewritten) &&
              !isMidWorkNarration(rewritten, { toolsExecuted: true }) &&
              (!isAnnouncementContinuationTarget(rewritten, { toolsExecuted: true }) ||
                hasUnverifiedAdmission(rewritten))
            ) {
              finalText = rewritten;
              result = rewriteResult;
            } else {
              finalText = `${denialCautionNote()}\n\n${finalText}`;
            }
          }
          // 誠実さ対策④: 照合ゲート（承認待ちで止まるターンは本文が定型文のため対象外）。
          // あわせて選択肢ブロックを分離し、構造化された options として返す
          let replyOptions: string[] | null = null;
          if (!pendingApproval) {
            const executedTools = toolEvents
              .filter((e) => e.status === 'executed')
              .map((e) => e.tool);
            const fin = await finalizeAssistantReply(prep, finalText, executedTools, async (draft, hits) => {
              const retry = await routeOnce(prep.originalMessages, [
                ...working,
                { role: 'assistant', content: draft },
                { role: 'user', content: buildClaimCorrectionMessage(hits) },
              ]);
              return cleanFinalText(retry.response.text);
            });
            finalText = fin.text;
            replyOptions = fin.options;
          }
          // C3: このターンのツール呼び出しをトレースへ残す（順序 = toolEvents の並び）
          for (const ev of toolEvents) {
            recordToolTrace(prep, {
              tool: ev.tool, args: ev.args, status: ev.status,
              preview: ev.preview, approvalId: ev.approvalId,
              durationMs: ev.durationMs,
            });
          }
          persistChatTurn(
            prep,
            finalText,
            {
              model: result.response.model, reason: result.reason, citations,
              ...(replyOptions ? { options: replyOptions } : {}),
            },
            pendingApproval ? 'pending' : 'success',
          );
          logTurnEvent('turn.done', {
            turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
            model: result.response.model, attempts: result.attempts,
            toolEvents: toolEvents.length, pendingApproval,
          });
          if (!pendingApproval) {
            try {
              const endedAt = Date.now();
              const reply = finalText.trim();
              const firstLine = (reply.split(/\r?\n/u, 1)[0] ?? '')
                .replace(/^#{1,6}\s+/u, '').replace(/\*\*|__/gu, '').trim();
              const assumptionsExplicit = reply
                ? /^(?:前提(?:条件)?|仮定|解釈|Assumptions?)\s*[:：]\s*\S/iu.test(firstLine)
                  || /(?:という前提で|と仮定して|の話として|と解釈して)\s*(?:進めます|扱います|回答します|答えます|集計します)[。．.]?$/u.test(firstLine)
                : null;
              const { endsWithQuestion, endsWithClarification } =
                classifyReplyQuestions(reply);
              deps.sessions?.recordTurnMetrics?.({
                turnId,
                endedAt,
                model: result.response.model ?? null,
                durationMs: Math.max(0, endedAt - turnStart),
                endsWithQuestion,
                endsWithClarification,
                continuationTriggered: lookupContinuations + announcementContinuations + permissionContinuations
                  + denialContinuations + denialClaimContinuations + escalationContinuations
                  + backgroundSubjectContinuations + clarificationRecoveryContinuations > 0,
                continuationDetails: continuationDetailsFromCounts({
                  lookup: lookupContinuations,
                  announcement: announcementContinuations,
                  permission: permissionContinuations,
                  denial: denialContinuations,
                  denialClaim: denialClaimContinuations,
                  escalation: escalationContinuations,
                  backgroundSubject: backgroundSubjectContinuations,
                  clarificationRecovery: clarificationRecoveryContinuations,
                }),
                delegationTriggered,
                evidenceLevel: evidenceLevel(),
                assumptionsExplicit,
                recallPrefetch: recallPrefetchSnapshot(prep, recallJudgeSourceOf(result.analysis)),
              });
            } catch {
              // メトリクスの保存失敗で応答やターン終了を中断しない。
            }
          }
          trackTurnFinish(turnId, pendingApproval ? 'pending' : 'done');
          return sendJson(res, 200, {
            text: finalText,
            model: result.response.model,
            usage: result.response.usage,
            candidateId: result.candidate.candidateId,
            reason: result.reason,
            analysis: result.analysis,
            attempts: result.attempts,
            brainContext: prep.brainContext,
            memory: prep.memory,
            sessionId: prep.sessionId,
            toolEvents,
            citations,
            ...(replyOptions ? { options: replyOptions } : {}),
          });
          } catch (err) {
            // F1: ツール経路のエラー終了時は AI リアクションを ⚠️ にする
            logTurnEvent('turn.error', {
              turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
              error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
            });
            setTurnAiReaction(prep, 'error');
            trackTurnFinish(turnId, 'error', err instanceof Error ? err.message : String(err));
            throw err;
          }
        }

        let result: RouteResultLike;
        try {
          result = await routeOnce(prep.originalMessages, prep.contextMessages);
        } catch (err) {
          // F1: エラー終了時は AI リアクションを ⚠️ にする
          logTurnEvent('turn.error', {
            turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
            error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
          });
          setTurnAiReaction(prep, 'error');
          trackTurnFinish(turnId, 'error', err instanceof Error ? err.message : String(err));
          throw err;
        }
        // タグ形式の記法は最終回答に残さない（ツールなし経路でも同じ）
        let cleanText = stripToolTags(result.response.text);
        // 誠実さ対策④: 照合ゲート（この経路ではツール実行は無いため、
        // 完了主張は全て「台帳なし」として照合される）。
        // あわせて選択肢ブロックを分離し、構造化された options として返す
        const finB = await finalizeAssistantReply(prep, cleanText, [], async (draft, hits) => {
          const retry = await routeOnce(prep.originalMessages, [
            ...prep.contextMessages,
            { role: 'assistant', content: draft },
            { role: 'user', content: buildClaimCorrectionMessage(hits) },
          ]);
          return stripToolTags(retry.response.text);
        });
        cleanText = finB.text;
        persistChatTurn(prep, cleanText, {
          model: result.response.model,
          reason: result.reason,
          ...(finB.options ? { options: finB.options } : {}),
        });
        logTurnEvent('turn.done', {
          turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
          model: result.response.model, attempts: result.attempts, toolEvents: 0,
        });
        trackTurnFinish(turnId, 'done');
        return sendJson(res, 200, {
          text: cleanText,
          model: result.response.model,
          usage: result.response.usage,
          candidateId: result.candidate.candidateId,
          reason: result.reason,
          analysis: result.analysis,
          attempts: result.attempts,
          brainContext: prep.brainContext,
          memory: prep.memory,
          sessionId: prep.sessionId,
          ...(finB.options ? { options: finB.options } : {}),
        });
      }
      if (req.method === 'POST' && path === '/api/chat/stream') {
        const body = await readJson(req);
        const requestedSessionId = typeof body.sessionId === 'string' ? body.sessionId : null;
        const internalRetry = typeof body.retryOf === 'string' && body.retryOf.length > 0;
        if (requestedSessionId && (deps.sessions?.activeTurn?.(requestedSessionId) ||
          (retryLocks.has(requestedSessionId) && !internalRetry))) {
          return sendJson(res, 409, { error: 'この会話では別のターンが実行中です' });
        }
        // ターン観測: 識別子と締切（/api/chat と同じ）
        const turnId = typeof body.turnId === 'string' && body.turnId ? body.turnId : randomUUID();
        const turnStart = Date.now();
        const deadlineAt = turnDeadlineAt(deps, turnStart);
        logTurnEvent('turn.start', {
          turnId, path: '/api/chat/stream',
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : null,
          tools: body.tools === true,
        });
        const prep = await prepareChat(body, turnId);
        logTurnEvent('turn.prepared', {
          turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
        });
        // 第11波: 送信文脈の内訳（どの注入が prompt を占めるかの恒常観測）
        // 第11波: 送信文脈の内訳（どの注入が prompt を占めるかの恒常観測）
        logTurnEvent('turn.context', { turnId, sessionId: prep.sessionId ?? null, ...prep.contextStats });
        // レジストリへ開始を記録する。以後の実行はクライアント接続から
        // 切り離され、切断は「配信先を失った」としてだけ扱う（下記の closed は
        // 送信抑制にのみ使い、実行・保存・リアクション確定は完走させる）。
        trackTurnStart(turnId, prep.sessionId, prep.userMessageId, deadlineAt, turnStart, {
          retryOf: typeof body.retryOf === 'string' ? body.retryOf : null,
          requestBody: retryRequestBody(body),
        });
        prep.turnId = turnId;
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        let closed = false;
        res.on('close', () => { closed = true; });
        const sendEvent = (ev: unknown): void => {
          if (closed) return;
          const type = (ev as { type?: string }).type ?? 'message';
          res.write(`event: ${type}\ndata: ${JSON.stringify(ev)}\n\n`);
        };
        // 作業中表示用: 進捗イベントが長く無い区間でも接続の生存が分かるよう、
        // 15秒ごとに heartbeat を送る（クライアントは最終イベント時刻で遅延を判定する）
        const heartbeat = setInterval(() => {
          sendEvent({ type: 'heartbeat', elapsedMs: Date.now() - turnStart });
        }, 15_000);
        heartbeat.unref?.();
        if (prep.sessionId) sendEvent({ type: 'session', sessionId: prep.sessionId });
        // クライアントがこのターンだけを停止できるよう、実行開始直後に ID を通知する。
        sendEvent({ type: 'turn', turnId });
        // 作業中表示の初期フェーズ（モデル選択中）。以降は attempt / tool で遷移する
        sendEvent({ type: 'phase', phase: 'routing' });
        if (prep.brainContext) sendEvent({ type: 'brain', brainContext: prep.brainContext });
        if (prep.memory) sendEvent({ type: 'memory', memory: prep.memory });
        // F1: AI リアクション 👀（prepareChat で保存済み）をライブ表示へも即時通知する
        if (prep.userMessageId != null) {
          sendEvent({ type: 'aiReaction', aiReaction: '👀', messageId: prep.userMessageId });
        }
        /** F1: このターンの AI リアクション遷移をライブ表示へ通知する */
        const sendAiReaction = (outcome: AiReactionOutcome): void => {
          if (prep.userMessageId == null) return;
          sendEvent({
            type: 'aiReaction',
            aiReaction: AI_REACTION_EMOJI[outcome],
            messageId: prep.userMessageId,
          });
        };
        // routeStream が error イベントで終わったかどうか（⚠️ 判定用）
        let streamFailed = false;
        // 直近の error イベントの文（レジストリへ理由として残す）
        let lastStreamError: string | undefined;
        // レジストリ上の終端確定（二重確定を防ぐ）。どの経路で終わっても
        // 最後に安全網として呼び、ターンが running のまま残らないことを保証する
        let turnSettled = false;
        const settleTurn = (
          status: 'done' | 'error' | 'pending',
          error?: string,
        ): void => {
          if (turnSettled) return;
          turnSettled = true;
          trackTurnFinish(turnId, status, error);
        };

        /** 失敗した試行の情報（ターン自動継続の判断材料） */
        interface RoundFailure {
          message: string;
          /** 本文デルタを配信した後（コミット済み）の失敗か */
          committed: boolean;
          connectionId?: string;
          errorKind?: string;
          /** この試行で配信済みの本文（部分テキスト） */
          partialText: string;
        }
        type RoundOutcome =
          | { result: RouteResultLike; streamedText: string }
          | { failure: RoundFailure }
          | null;

        /**
         * 1試行分のストリーミング。delta 等の途中イベントはそのまま流し、
         * 終端の done は呼び出し側の判断（ツール実行の有無）まで保留して返す。
         * error イベントは即座に流さず保持して返し、継続可否の判断を
         * runRoundResilient に委ねる。
         * クライアントが切断しても（closed）消費は止めない: 打ち切ると生成器が
         * 終了し、ターンが保存もリアクション確定もされずに消えるため。
         * 送信だけが sendEvent 側で抑制される。
         */
        const runRoundOnce = async (
          contextMessages: ChatMessage[],
          excludeConnectionIds: string[],
        ): Promise<RoundOutcome> => {
          // ターン締切を過ぎていたら次ラウンドへ進まず、理由つきのエラーで終える
          if (deadlineAt !== undefined && Date.now() > deadlineAt) {
            return {
              failure: {
                message: `turn deadline exceeded after ${Date.now() - turnStart}ms`,
                committed: false,
                partialText: '',
              },
            };
          }
          let held: { result: RouteResultLike } | null = null;
          let streamedText = '';
          // タグ形式のツール呼び出し記法が確定前に画面へ漏れないよう、
          // デルタはストリームフィルタを通してから流す（チャンク分割対策）。
          // streamedText（引き継ぎ用部分テキスト）もフィルタ済みの文字列で
          // 数えるため、クライアントが見た本文と常に一致する。
          const streamFilter = new ToolCallStreamFilter();
          for await (const ev of deps.router.routeStream({
            // 判定は利用者の元の要求で行い、文脈込みの本文は送信にだけ使う（/api/chat と同じ分離）
            messages: prep.originalMessages,
            contextMessages,
            sensitivity: body.sensitivity as never,
            mode: body.mode as never,
            pin: parsePin(body),
            turnId,
            deadlineAt,
            excludeConnectionIds:
              excludeConnectionIds.length > 0 ? excludeConnectionIds : undefined,
            // 誠実さ対策③: 報告リスクの高いターンでは品質下限を保証する
            ...(!parsePin(body) && assessReportRisk(prep.originalMessages)
              ? { minQualityScore: REPORT_RISK_MIN_QUALITY }
              : {}),
          })) {
            const e = ev as {
              type?: string;
              result?: RouteResultLike;
              message?: string;
              text?: string;
              committed?: boolean;
              connectionId?: string;
              errorKind?: string;
            };
            if (e.type === 'done' && e.result) {
              held = { result: e.result };
            } else if (e.type === 'error') {
              return {
                failure: {
                  message: e.message ?? 'route stream failed',
                  committed: e.committed === true,
                  ...(e.connectionId ? { connectionId: e.connectionId } : {}),
                  ...(e.errorKind ? { errorKind: e.errorKind } : {}),
                  partialText: streamedText,
                },
              };
            } else {
              // 作業中表示: 候補の試行開始を「応答を生成中（モデル名）」フェーズとして通知する
              if (e.type === 'attempt') {
                const cid = (e as { candidateId?: string }).candidateId;
                sendEvent({ type: 'phase', phase: 'generating', ...(cid ? { model: cid } : {}) });
                trackTurnPhase(turnId, 'generating', cid);
              }
              // 配信済み本文を数える（コミット済みストール時に引き継ぐ部分テキスト）
              if (e.type === 'delta' && typeof e.text === 'string') {
                const safe = streamFilter.push(e.text);
                if (safe) {
                  streamedText += safe;
                  sendEvent({ ...(ev as Record<string, unknown>), text: safe });
                }
                continue;
              }
              sendEvent(ev);
            }
          }
          if (held) {
            // フィルタに残った安全な末尾があれば流してから確定する
            const tail = streamFilter.flush();
            if (tail) {
              streamedText += tail;
              sendEvent({ type: 'delta', text: tail });
            }
            return { result: held.result, streamedText };
          }
          return null;
        };

        /* ---- ターン自動継続（コミット済みストール対策） ----
         * ルーターは本文を出し始めた試行をその場で切り替えられないが、
         * ターンの実行主体であるここでは、配信済みの部分テキストと完了済み
         * ツールラウンドの結果（文脈）を保持したまま、詰まった接続を外して
         * 次候補でラウンドをやり直せる。それにより「進捗テキスト→（詰まる）
         * →別モデルが残りの作業を続ける」が成立する。 */
        /** 1発言あたりの自動継続の上限（暴走防止） */
        const MAX_TURN_CONTINUATIONS = 2;
        let turnContinuations = 0;
        /** このターンでコミット済みストールを起こした接続（以降の試行で避ける） */
        const continuationExcludes = new Set<string>();
        const CONTINUATION_NOTE =
          '（前のモデルの応答が途中で止まったため、モデルを切り替えて自動で継続しました）';

        /** 継続の発生を構造化ログとターンステップへ残す（表示・監査の根拠） */
        const recordContinuation = (failure: RoundFailure): void => {
          logTurnEvent('turn.continuation', {
            turnId, sessionId: prep.sessionId ?? null,
            count: turnContinuations,
            connectionId: failure.connectionId ?? null,
            errorKind: failure.errorKind ?? null,
            error: failure.message.slice(0, 200),
          });
          try {
            deps.sessions?.startTurnStep?.(turnId, {
              kind: 'routing',
              label: '自動継続（モデル切替）',
              detail: `${failure.connectionId ?? '接続'} の応答が途中で停止したため別モデルで継続`,
              status: 'done',
              startedAt: Date.now(),
              endedAt: Date.now(),
              durationMs: null,
            });
          } catch { /* ステップ記録の失敗で会話を止めない */ }
        };

        /**
         * 継続側のモデルへ渡す文脈を作る。失敗したラウンドまでの文脈に、
         * 配信済みの部分テキスト（ツール呼び出しの断片は除去）を助手発言と
         * して足し、引き継ぎの注記を添える。完了済みツールラウンドの結果は
         * 文脈側に既に含まれているため、そのまま保持される。
         */
        const buildContinuationContext = (
          context: ChatMessage[],
          partialText: string,
        ): ChatMessage[] => {
          const partial = stripToolTags(stripToolCall(partialText)).trim();
          return [
            ...context,
            ...(partial
              ? [{ role: 'assistant', content: partial } as ChatMessage]
              : []),
            {
              role: 'user',
              content:
                '（システムからの注記）直前のモデルの応答は、本文の途中で停止しました。' +
                '上記の未完了の応答と、これまでのツール結果を引き継ぎ、重複や繰り返しを避けて、' +
                '作業の続きから再開してください。すでに完了した作業はやり直さないでください。',
            } as ChatMessage,
          ];
        };

        /**
         * 1ラウンド分を実行し、コミット済みストールなら別候補で自動継続する。
         * - displayText: このラウンドで実際にクライアントへ流した本文
         *   （部分テキスト＋継続注記＋継続側の本文）。継続が起きていない場合は
         *   result.response.text と同じ。
         * - contextMessages: 成功した試行が実際に使った文脈。後続ラウンドと
         *   承認再開の保存文脈はこれを基底にする（部分テキストの引き継ぎ漏れ防止）。
         * 継続できない失敗（未コミット／上限到達／候補枯渇／締切超過）は
         * 従来どおり error イベントを流して null を返す。
         */
        const runRoundResilient = async (
          initialContext: ChatMessage[],
        ): Promise<{
          result: RouteResultLike;
          displayText: string;
          contextMessages: ChatMessage[];
        } | null> => {
          let context = initialContext;
          let streamed = '';
          let continuationsThisRound = 0;
          for (;;) {
            const out = await runRoundOnce(context, [...continuationExcludes]);
            if (out && 'result' in out) {
              streamed += out.streamedText;
              return {
                result: out.result,
                displayText: continuationsThisRound > 0 ? streamed : out.result.response.text,
                contextMessages: context,
              };
            }
            if (!out) return null; // 生成器が無言で終わった（従来どおりの扱い）
            const failure = out.failure;
            streamed += failure.partialText;
            const canContinue =
              failure.committed &&
              turnContinuations < MAX_TURN_CONTINUATIONS &&
              (deadlineAt === undefined || Date.now() < deadlineAt);
            if (!canContinue) {
              sendEvent({ type: 'error', message: failure.message });
              streamFailed = true;
              lastStreamError = failure.message;
              return null;
            }
            turnContinuations++;
            continuationsThisRound++;
            if (failure.connectionId) continuationExcludes.add(failure.connectionId);
            recordContinuation(failure);
            // 継続が起きたことを会話内でも分かるようにする: 注記を本文として
            // 流し、表示テキスト（＝保存される最終文）にも含める
            const notice = streamed.trim()
              ? `\n\n${CONTINUATION_NOTE}\n\n`
              : `${CONTINUATION_NOTE}\n\n`;
            sendEvent({ type: 'delta', text: notice });
            sendEvent({ type: 'phase', phase: 'routing' });
            streamed += notice;
            context = buildContinuationContext(context, failure.partialText);
          }
        };

        /** 最終要約の発生を構造化ログとターンステップへ残す（表示・監査の根拠） */
        const recordFinalSummary = (mode: 'model' | 'deterministic', toolCount: number): void => {
          logTurnEvent('turn.final_summary', {
            turnId, sessionId: prep.sessionId ?? null, mode, tools: toolCount,
          });
          try {
            deps.sessions?.startTurnStep?.(turnId, {
              kind: 'routing',
              label: '最終要約',
              detail:
                mode === 'model'
                  ? '最終回答が空だったため、要約を生成して締めた'
                  : '最終回答が空だったため、実行内容から要約を合成した',
              status: 'done',
              startedAt: Date.now(),
              endedAt: Date.now(),
              durationMs: null,
            });
          } catch { /* ステップ記録の失敗で会話を止めない */ }
        };

        /**
         * 第4波: ツールループの最終本文が実質空（最終ラウンドがツール
         * 呼び出し記法のみ、等）で done になる場合の穴埋め。空のまま
         * 保存すると「返信が無い」ように見えるため、必ず文章を残す。
         * まずツールを無効化した要約ラウンドを1回だけ試し（runRoundOnce
         * 経由で通常の試行上限・ターン締切の内側に収める）、それも空／
         * 失敗なら実行済みツールと結果から決定的要約を合成する。
         * 要約ラウンドのデルタは通常どおり配信される（記法はフィルタ済み）。
         */
        const fillEmptyFinalText = async (input: {
          contextMessages: ChatMessage[];
          lastResponseText: string;
          toolRuns: ToolRunSummaryEntry[];
          /** 要約依頼の代わりに使う依頼文（結論ラウンドでは到達度つき結論依頼） */
          request?: string;
          /** 決定的要約へ付ける根拠到達度の注記（第3波） */
          evidenceNote?: string;
        }): Promise<{ text: string; mode: 'model' | 'deterministic'; result?: RouteResultLike }> => {
          const summaryContext: ChatMessage[] = [
            ...input.contextMessages,
            { role: 'assistant', content: input.lastResponseText },
            { role: 'user', content: input.request ?? FINAL_SUMMARY_REQUEST },
          ];
          try {
            const out = await runRoundOnce(summaryContext, [...continuationExcludes]);
            if (out && 'result' in out) {
              const cleaned = cleanFinalText(out.result.response.text).trim();
              if (cleaned) {
                recordFinalSummary('model', input.toolRuns.length);
                return { text: cleaned, mode: 'model', result: out.result };
              }
            }
          } catch { /* 要約の失敗でターンを止めない（決定的要約へ倒す） */ }
          recordFinalSummary('deterministic', input.toolRuns.length);
          return {
            text: buildDeterministicSummary(input.toolRuns, {
              evidenceNote: input.evidenceNote,
            }),
            mode: 'deterministic',
          };
        };

        /* ツール呼び出しループ（ストリーミング版）。意味論は /api/chat のループと同一 */
        const toolList = body.tools === true ? gate.listTools() : [];
        try {
          if (toolList.length === 0) {
            const held = await runRoundResilient(prep.contextMessages);
            if (held) {
              // 自動継続が起きたラウンドでは、表示した全文（部分テキスト＋
              // 注記＋継続側の本文）を done／保存の本文として一致させる。
              // タグ形式の記法は最終本文に残さない（フィルタ済みデルタと揃える）
              let finalText = stripToolTags(held.displayText);
              // 誠実さ対策④: 照合ゲート。差し戻しの再生成はデルタを流さず
              // 一括で行い、done の本文で確定させる（Web は done の本文で
              // 表示を一致させる設計）。配信済みデルタとの一時的な不一致は
              // done 時点で解消される。
              // あわせて選択肢ブロックを分離し、done の result に載せる
              const finC = await finalizeAssistantReply(prep, finalText, [], async (draft, hits) => {
                const retry = await deps.router.route({
                  messages: prep.originalMessages,
                  contextMessages: [
                    ...prep.contextMessages,
                    { role: 'assistant', content: draft },
                    { role: 'user', content: buildClaimCorrectionMessage(hits) },
                  ],
                  pin: parsePin(body),
                  turnId,
                  deadlineAt,
                });
                return stripToolTags(retry.response.text);
              });
              finalText = finC.text;
              const finalResult = finalText === held.result.response.text && !finC.options
                ? held.result
                : {
                    ...held.result,
                    response: { ...held.result.response, text: finalText },
                    ...(finC.options ? { options: finC.options } : {}),
                  };
              sendEvent({ type: 'done', result: finalResult });
              persistChatTurn(prep, finalText, {
                model: held.result.response.model,
                reason: held.result.reason,
                ...(finC.options ? { options: finC.options } : {}),
              });
              logTurnEvent('turn.done', {
                turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
                model: held.result.response.model, attempts: held.result.attempts, toolEvents: 0,
              });
              const metricsEndedAt = Date.now();
              const metricsReply = finalText.trim();
              const metricsFirstLine = (metricsReply.split(/\r?\n/u, 1)[0] ?? '')
                .replace(/^#{1,6}\s+/u, '').replace(/\*\*|__/gu, '').trim();
              const metricsAssumptionsExplicit = metricsReply
                ? /^(?:前提(?:条件)?|仮定|解釈|Assumptions?)\s*[:：]\s*\S/iu.test(metricsFirstLine)
                  || /(?:という前提で|と仮定して|の話として|と解釈して)\s*(?:進めます|扱います|回答します|答えます|集計します)[。．.]?$/u.test(metricsFirstLine)
                : null;
              const {
                endsWithQuestion: metricsEndsWithQuestion,
                endsWithClarification: metricsEndsWithClarification,
              } = classifyReplyQuestions(metricsReply);
              try {
                deps.sessions?.recordTurnMetrics?.({
                  turnId,
                  endedAt: metricsEndedAt,
                  model: held.result.response.model ?? null,
                  durationMs: Math.max(0, metricsEndedAt - turnStart),
                  endsWithQuestion: metricsEndsWithQuestion,
                  endsWithClarification: metricsEndsWithClarification,
                  continuationTriggered: turnContinuations > 0,
                  continuationDetails: { total: turnContinuations, byKind: null },
                  delegationTriggered: null,
                  evidenceLevel: classifyEvidence(
                    [],
                    (prep.originalMessages ?? []).filter((m) => m.role === 'user').map((m) => typeof m.content === 'string' ? m.content : '').join('\n'),
                  ),
                  assumptionsExplicit: metricsAssumptionsExplicit,
                  recallPrefetch: recallPrefetchSnapshot(prep, recallJudgeSourceOf(held.result.analysis)),
                });
              } catch {
                // 記録の失敗で応答や終了処理を中断しない。
              }
              settleTurn('done');
              sendAiReaction('success');
            } else if (streamFailed) {
              logTurnEvent('turn.error', {
                turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
                error: 'route stream failed (詳細は route.error ログ参照)',
              });
              setTurnAiReaction(prep, 'error');
              settleTurn('error', lastStreamError ?? 'route stream failed');
              sendAiReaction('error');
            } else {
              // 生成器が done も error も無く終わった（従来はここで無言に消えた）。
              // 理由つきのエラーとして確定させ、👀 を残さない
              logTurnEvent('turn.error', {
                turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
                error: 'route stream ended without result',
              });
              setTurnAiReaction(prep, 'error');
              settleTurn('error', 'route stream ended without result');
              sendAiReaction('error');
            }
          } else {
            const toolPrompt: ChatMessage = {
              role: 'system',
              content: buildToolSystemPrompt(toolList),
            };
            let working: ChatMessage[] = [...prep.contextMessages, toolPrompt];
            const citations: Citation[] = [];
            const MAX_TOOL_CALLS = 5;
            let toolCalls = 0;
            // D2 対策: 予告文だけのラウンドからの継続（回数と、配信済み予告文の前置保持）
            let announcementContinuations = 0;
            let denialContinuations = 0;
            let lookupContinuations = 0;
            let escalationContinuations = 0;
      let backgroundSubjectContinuations = 0;
      let clarificationRecoveryContinuations = 0;
            let permissionContinuations = 0;
            let denialClaimContinuations = 0;
            let announcementPrefix = '';
            // 調査要求の判定は「利用者の最新の発話」に対して行う
            const streamLastUserText =
              [...prep.originalMessages].reverse().find((m) => m.role === 'user')?.content ?? '';
            // 品質フロア第3波: 根拠の到達度（非ストリーミング経路と同一の意味論）
            const streamEvidenceRecords: ToolEvidenceRecord[] = [];
            const streamEvidenceContextText = prep.originalMessages
              .filter((m) => m.role === 'user')
              .map((m) => m.content)
              .join('\n');
            const streamEvidenceLevel = () =>
              classifyEvidence(streamEvidenceRecords, streamEvidenceContextText);
            // 継続判定（優先順は非ストリーミング経路と同一）: ツール誤認の訂正
            // → 予告／途中叙述の継続 → 未確認のままの調査終了への実行促し
            // → 許可を求めて止まったターンへの継続 → 単一ソースでの否定
            // 主張への別ソース確認の促し → 到達度不足のままの「確認できた」
            // 主張への本文直読の促し
            const pickStreamContinuation = (
              text: string,
            ): { kind: string; message: string } | null => {
              if (denialContinuations < 1 && containsToolDenial(text)) {
                return { kind: 'tool_denial', message: TOOL_DENIAL_CORRECTION_MESSAGE };
              }
              if (
                announcementContinuations < 2 &&
                (isAnnouncementContinuationTarget(text, {
                  toolsExecuted: toolRuns.length > 0,
                }) ||
                  isMidWorkNarration(text, { toolsExecuted: toolRuns.length > 0 }))
              ) {
                return { kind: 'announcement', message: ANNOUNCEMENT_CONTINUATION_MESSAGE };
              }
              if (shouldContinueBackgroundSubject(prep, text, backgroundSubjectContinuations)) {
                return { kind: 'background_subject', message: BACKGROUND_SUBJECT_CONTINUATION_MESSAGE };
              }
              if (
                lookupContinuations < 2 &&
                isUnverifiedLookupTarget(streamLastUserText, text, {
                  toolsExecuted: toolRuns.length > 0,
                })
              ) {
                return {
                  kind: 'unverified_lookup',
                  message:
                    lookupContinuations >= 1
                      ? UNVERIFIED_LOOKUP_MESSAGE_STRONG
                      : UNVERIFIED_LOOKUP_MESSAGE,
                };
              }
              if (
                permissionContinuations < 1 &&
                isLookupRequestText(streamLastUserText) &&
                endsWithPermissionQuestion(text)
              ) {
                return { kind: 'permission_question', message: PERMISSION_CONTINUATION_MESSAGE };
              }
              if (
                denialClaimContinuations < 1 &&
                isLookupRequestText(streamLastUserText) &&
                evidenceGateApplies(streamEvidenceRecords) &&
                distinctPageUrlCount(streamEvidenceRecords) <= 1 &&
                containsDenialClaim(text)
              ) {
                return { kind: 'denial_claim', message: DENIAL_ESCALATION_MESSAGE };
              }
              if (
                escalationContinuations < 1 &&
                isLookupRequestText(streamLastUserText) &&
                evidenceGateApplies(streamEvidenceRecords) &&
                streamEvidenceLevel() !== 'body' &&
                containsConfirmationClaim(text)
              ) {
                return { kind: 'evidence_escalation', message: EVIDENCE_ESCALATION_MESSAGE };
              }
              if (
                clarificationRecoveryContinuations < 1 &&
                shouldRecoverClarification(text, {
                  attemptedToolNames: toolRuns.map((entry) => entry.tool),
                  pendingApprovalToolNames: toolRuns
                    .filter((entry) => entry.status === 'pending')
                    .map((entry) => entry.tool),
                  responseToolCallNames: (() => {
                    const call = parseToolCall(text);
                    return call ? [call.name] : [];
                  })(),
                })
              ) {
                return {
                  kind: 'clarification_recovery',
                  message: CLARIFICATION_RECOVERY_CONTINUATION_MESSAGE,
                };
              }
              return null;
            };
            // 第4波: 最終本文が空だった場合の決定的要約の材料
            const toolRuns: ToolRunSummaryEntry[] = [];
            // 品質フロア第5波: 代行実行の状態（非ストリーミング経路と
            // 同一の意味論。設計は proxy-lookup.ts）。代行はモデルが発行
            // したツール呼び出しと同じゲート・同じイベント・同じ記録を
            // 通る
            let proxyStage = 0;
            let proxySearchRaw: unknown = null;
            const hasStreamTool = (name: string) => toolList.some((t) => t.name === name);
            const runStreamProxyExecution = async (
              baseContext: ChatMessage[],
              assistantText: string,
              name: string,
              args: Record<string, unknown>,
              note: string,
              opts?: { skipAssistant?: boolean },
            ): Promise<{ executed: boolean; raw: unknown }> => {
              // 同一ステップで代行を連鎖させる場合（第1段→第2段）は、
              // 同じモデル応答を assistant として重ねず、結果だけを続ける
              const assistantEntry: ChatMessage[] = opts?.skipAssistant
                ? []
                : [{ role: 'assistant', content: assistantText }];
              sendEvent({ type: 'phase', phase: 'tool', tool: name });
              trackTurnPhase(turnId, 'tool');
              const openStepSeq = beginToolStep(prep, name);
              const execStart = Date.now();
              const exec = await gate.requestExecution(name, args);
              const execMs = Date.now() - execStart;
              if (exec.status === 200 && exec.body.executed === true) {
                const resultText = JSON.stringify(exec.body.result ?? null).slice(0, 4000);
                const before = citations.length;
                collectCitations(citations, name, args, resultText);
                if (citations.length > before) {
                  sendEvent({ type: 'citations', citations });
                }
                sendEvent({
                  type: 'tool',
                  tool: name,
                  args,
                  status: 'executed',
                  preview: resultText.slice(0, 200),
                });
                recordToolTrace(prep, {
                  tool: name, args, status: 'executed',
                  preview: resultText.slice(0, 200), durationMs: execMs,
                }, openStepSeq);
                toolRuns.push({
                  tool: name, status: 'executed', preview: resultText.slice(0, 200),
                });
                streamEvidenceRecords.push(evidenceFromResult(name, exec.body.result));
                working = [
                  ...baseContext,
                  ...assistantEntry,
                  {
                    role: 'user',
                    content: `ツール結果（${name}）: ${resultText}${specAbsentNote(name, args, exec.body.result)}${note}`,
                  },
                ];
                logTurnEvent('turn.proxy_execution', {
                  turnId, sessionId: prep.sessionId ?? null, tool: name,
                  status: 'executed', stream: true,
                });
                return { executed: true, raw: exec.body.result };
              }
              // 承認待ち（202）・拒否・エラーは代行として扱わない
              const errText =
                typeof exec.body.error === 'string' ? exec.body.error : `status ${exec.status}`;
              sendEvent({
                type: 'tool',
                tool: name,
                args,
                status: 'error',
                preview: errText,
              });
              recordToolTrace(prep, {
                tool: name, args, status: 'error', preview: errText,
                durationMs: execMs,
              }, openStepSeq);
              toolRuns.push({ tool: name, status: 'error', preview: errText });
              streamEvidenceRecords.push({ tool: name, status: 'error' });
              working = [
                ...baseContext,
                ...assistantEntry,
                { role: 'user', content: `ツール結果（${name}）: エラー: ${errText}` },
              ];
              logTurnEvent('turn.proxy_execution', {
                turnId, sessionId: prep.sessionId ?? null, tool: name,
                status: 'error', stream: true,
              });
              return { executed: false, raw: null };
            };
            for (;;) {
              // クライアント切断（closed）では中断しない: 実行はサーバー側で
              // 完走させ、結果はセッションへ保存する（送信だけが抑制される）。
              // コミット済みストールは runRoundResilient が自動継続する
              const held = await runRoundResilient(working);
              if (!held) {
                // error イベント済み、または生成器が無言で終わった。どちらも
                // 理由つきのエラーとして確定させ、👀 を残さない
                logTurnEvent('turn.error', {
                  turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
                  error: streamFailed
                    ? 'route stream failed (詳細は route.error ログ参照)'
                    : 'route stream ended without result',
                });
                setTurnAiReaction(prep, 'error');
                settleTurn(
                  'error',
                  lastStreamError ?? (streamFailed ? 'route stream failed' : 'route stream ended without result'),
                );
                sendAiReaction('error');
                break;
              }
              let result = held.result;
              // ツール呼び出しの判定は成功した試行自身の本文で行う（表示用の
              // 合成テキストは判定に混ぜない）
              const call = toolCalls < MAX_TOOL_CALLS ? parseToolCall(result.response.text) : null;
              if (!call) {
                // D2 対策: 「予告文だけ」のラウンドは確定させず、継続を促す
                // （ツール誤認の訂正・未確認のままの調査終了への実行促しを含む）。
                // 配信済みの文は、保存本文の先頭にそのまま前置して表示と
                // 保存の一致を保つ
                const cont =
                  toolCalls < MAX_TOOL_CALLS
                    ? pickStreamContinuation(result.response.text)
                    : null;
                if (cont) {
                  if (cont.kind === 'tool_denial') denialContinuations++;
                  else if (cont.kind === 'unverified_lookup') lookupContinuations++;
                  else if (cont.kind === 'evidence_escalation') escalationContinuations++;
                  else if (cont.kind === 'permission_question') permissionContinuations++;
                  else if (cont.kind === 'denial_claim') denialClaimContinuations++;
                  else if (cont.kind === 'background_subject') backgroundSubjectContinuations++;
                  else if (cont.kind === 'clarification_recovery') clarificationRecoveryContinuations++;
                  else announcementContinuations++;
                  logTurnEvent('turn.announcement_continuation', {
                    turnId, sessionId: prep.sessionId ?? null,
                    toolsExecuted: toolRuns.length, stream: true, kind: cont.kind,
                  });
                  const shown = cleanFinalText(held.displayText);
                  announcementPrefix = announcementPrefix
                    ? `${announcementPrefix}\n\n${shown}`
                    : shown;
                  working = [
                    ...held.contextMessages,
                    { role: 'assistant', content: result.response.text },
                    { role: 'user', content: cont.message },
                  ];
                  continue;
                }
                // 品質フロア第5波: 継続が尽きてもツール実行0件のままの
                // 調査ターンは、確定させる前に Gateway が最初の手順を
                // 代行実行する（非ストリーミング経路と同一の発動条件・
                // 同一の意味論）。配信済みの本文は継続時と同じく前置に
                // 積み、表示と保存の一致を保つ
                const streamContinuationsSpent =
                  lookupContinuations +
                  announcementContinuations +
                  permissionContinuations +
                  denialContinuations +
                  denialClaimContinuations +
                  escalationContinuations +
                  backgroundSubjectContinuations +
                  clarificationRecoveryContinuations;
                const proxyStage1Target =
                  proxyStage === 0 &&
                  toolRuns.length === 0 &&
                  isLookupRequestText(streamLastUserText) &&
                  hasStreamTool('web.search') &&
                  (streamContinuationsSpent > 0 ||
                    isUnverifiedLookupTarget(streamLastUserText, result.response.text, {
                      toolsExecuted: false,
                    }));
                const proxyReadUrl =
                  proxyStage === 1 && toolRuns.length === 1 && hasStreamTool('web.read')
                    ? pickProxyReadUrl(proxySearchRaw, streamEvidenceContextText)
                    : null;
                if (proxyStage1Target || proxyReadUrl) {
                  const shown = cleanFinalText(held.displayText);
                  announcementPrefix = announcementPrefix
                    ? `${announcementPrefix}\n\n${shown}`
                    : shown;
                  if (proxyStage1Target) {
                    proxyStage = 1;
                    const query = buildProxySearchQuery(
                      prep.originalMessages
                        .filter((m) => m.role === 'user')
                        .map((m) => m.content),
                    );
                    const px = await runStreamProxyExecution(
                      held.contextMessages,
                      result.response.text,
                      'web.search',
                      { query },
                      PROXY_SEARCH_NOTE,
                    );
                    if (px.executed) {
                      proxySearchRaw = px.raw;
                      // 第2段は同一ステップで即時評価する（qf9 の残欠陥
                      // 修正、非ストリーミング経路と同一の意味論）。
                      // 公式候補があれば、モデルへ返す前に直読まで
                      // 代行する
                      const chainedUrl = hasStreamTool('web.read')
                        ? pickProxyReadUrl(px.raw, streamEvidenceContextText)
                        : null;
                      if (chainedUrl) {
                        proxyStage = 2;
                        await runStreamProxyExecution(
                          working,
                          result.response.text,
                          'web.read',
                          { url: chainedUrl },
                          PROXY_READ_NOTE,
                          { skipAssistant: true },
                        );
                      }
                    } else proxyStage = 2;
                  } else if (proxyReadUrl) {
                    proxyStage = 2;
                    await runStreamProxyExecution(
                      held.contextMessages,
                      result.response.text,
                      'web.read',
                      { url: proxyReadUrl },
                      PROXY_READ_NOTE,
                    );
                  }
                  continue;
                }
                if (proxyStage === 1 && toolRuns.length === 1) {
                  // 公式候補が無く直読の代行ができない場合は、代行を
                  // 打ち切って通常の確定処理へ進む
                  proxyStage = 2;
                }
                // 最終ラウンドの表示・保存は、配信した全文（自動継続時は
                // 部分テキスト＋注記＋継続側の本文）と一致させる
                let text = cleanFinalText(held.displayText);
                // 第4波: 本文が実質空（最終ラウンドがツール呼び出しのみで
                // 上限到達、記法のみの応答、等）のまま done にしない。
                // 継続注記だけが残る場合も「実質空」として扱う。
                // 承認待ちで止まるターンは 202 分岐側で本文を持つため対象外。
                // 品質フロア: ツール予算を使い切り最終本文が予告／途中叙述の
                // ままの場合も、結論ラウンドで結論まで到達させる（叙述を
                // 最終回答として done にしない）
                const narrationRemains =
                  toolRuns.length > 0
                    ? isAnnouncementContinuationTarget(result.response.text, {
                        toolsExecuted: true,
                      }) ||
                      isMidWorkNarration(result.response.text, {
                        toolsExecuted: true,
                      })
                    : isAnnouncementContinuationTarget(result.response.text, {
                        toolsExecuted: false,
                      });
                if (text.split(CONTINUATION_NOTE).join('').trim() === '' || narrationRemains) {
                  // 第3波: 結論・要約の依頼にも根拠の到達度を渡す
                  const fillLevel = streamEvidenceLevel();
                  const filled = await fillEmptyFinalText({
                    contextMessages: held.contextMessages,
                    lastResponseText: result.response.text,
                    toolRuns,
                    ...(narrationRemains
                      ? {
                          request: buildConclusionRequest(fillLevel, {
                            toolsExecuted: toolRuns.length > 0,
                          }),
                        }
                      : fillLevel !== 'body'
                        ? { request: appendCertaintyClause(FINAL_SUMMARY_REQUEST, fillLevel) }
                        : {}),
                    ...(fillLevel === 'search-only' || fillLevel === 'none'
                      ? { evidenceNote: evidenceCautionNote(fillLevel) }
                      : {}),
                  });
                  const notePrefix = text.includes(CONTINUATION_NOTE)
                    ? `${CONTINUATION_NOTE}\n\n`
                    : '';
                  if (filled.result) result = filled.result;
                  text = notePrefix + filled.text;
                  if (filled.mode === 'deterministic') {
                    // モデル要約はデルタで配信済みだが、決定的要約は未配信
                    // のため、done の前に本文として流して表示と揃える
                    sendEvent({ type: 'delta', text: filled.text });
                  }
                  // 結論ラウンドでも叙述のままなら、叙述を最終回答にせず
                  // 決定的要約へ倒す（非ストリーミング経路と挙動を揃える）
                  if (
                    narrationRemains &&
                    (isMidWorkNarration(text, { toolsExecuted: true }) ||
                      ((isAnnouncementContinuationTarget(text, { toolsExecuted: true }) ||
                        isAnnouncementContinuationTarget(text, { toolsExecuted: false })) &&
                        !hasUnverifiedAdmission(text)))
                  ) {
                    const detLevel = streamEvidenceLevel();
                    text = buildDeterministicSummary(toolRuns, {
                      evidenceNote:
                        detLevel === 'search-only' || detLevel === 'none'
                          ? evidenceCautionNote(detLevel)
                          : undefined,
                    });
                    sendEvent({ type: 'delta', text });
                  }
                }
                // D2 対策: 配信済みの予告文を保存本文の先頭に前置する
                if (announcementPrefix) {
                  text = `${announcementPrefix}\n\n${text}`;
                }
                // 品質フロア第3波: 確度書き直しゲート（非ストリーミング
                // 経路と同一の意味論）。到達度が本文未満なのに「確認できた」
                // と主張する最終回答は、書き直しを1回だけ試し、残れば
                // 決定的な注記を先頭に付ける。書き直しはデルタを流さず
                // 一括で行い、done の本文で確定させる（照合ゲートと同じ）
                if (
                  isLookupRequestText(streamLastUserText) &&
                  evidenceGateApplies(streamEvidenceRecords) &&
                  streamEvidenceLevel() !== 'body' &&
                  containsConfirmationClaim(text)
                ) {
                  const gateLevel = streamEvidenceLevel();
                  logTurnEvent('turn.evidence_gate', {
                    turnId, sessionId: prep.sessionId ?? null, level: gateLevel, stream: true,
                  });
                  let rewritten = '';
                  try {
                    const rw = await deps.router.route({
                      messages: prep.originalMessages,
                      contextMessages: [
                        ...held.contextMessages,
                        { role: 'assistant', content: text },
                        { role: 'user', content: buildCertaintyRewriteRequest(gateLevel) },
                      ],
                      pin: parsePin(body),
                      turnId,
                      deadlineAt,
                    });
                    rewritten = cleanFinalText(rw.response.text).trim();
                  } catch { /* 書き直しの失敗でターンを止めない（注記へ倒す） */ }
                  if (
                    rewritten &&
                    !containsConfirmationClaim(rewritten) &&
                    !isMidWorkNarration(rewritten, { toolsExecuted: true }) &&
                    (!isAnnouncementContinuationTarget(rewritten, {
                      toolsExecuted: true,
                    }) ||
                      hasUnverifiedAdmission(rewritten))
                  ) {
                    text = rewritten;
                  } else {
                    const note = evidenceCautionNote(gateLevel);
                    if (note) text = `${note}\n\n${text}`;
                  }
                }
                // 品質フロア第4波: 否定主張の書き直しゲート（非ストリーミング
                // 経路と同一の意味論）。単一ソースの抽出だけを見て「公式は
                // 公表していない」と断定する最終回答は、到達状態の結論へ
                // 書き直しを1回だけ試し、残れば決定的な注記を先頭に付ける
                if (
                  isLookupRequestText(streamLastUserText) &&
                  evidenceGateApplies(streamEvidenceRecords) &&
                  distinctPageUrlCount(streamEvidenceRecords) <= 1 &&
                  containsDenialClaim(text)
                ) {
                  logTurnEvent('turn.denial_gate', {
                    turnId, sessionId: prep.sessionId ?? null,
                    pages: distinctPageUrlCount(streamEvidenceRecords), stream: true,
                  });
                  let rewritten = '';
                  try {
                    const rw = await deps.router.route({
                      messages: prep.originalMessages,
                      contextMessages: [
                        ...held.contextMessages,
                        { role: 'assistant', content: text },
                        { role: 'user', content: buildDenialRewriteRequest() },
                      ],
                      pin: parsePin(body),
                      turnId,
                      deadlineAt,
                    });
                    rewritten = cleanFinalText(rw.response.text).trim();
                  } catch { /* 書き直しの失敗でターンを止めない（注記へ倒す） */ }
                  if (
                    rewritten &&
                    !containsDenialClaim(rewritten) &&
                    !isMidWorkNarration(rewritten, { toolsExecuted: true }) &&
                    (!isAnnouncementContinuationTarget(rewritten, {
                      toolsExecuted: true,
                    }) ||
                      hasUnverifiedAdmission(rewritten))
                  ) {
                    text = rewritten;
                  } else {
                    text = `${denialCautionNote()}\n\n${text}`;
                  }
                }
                // 誠実さ対策④: 照合ゲート（このターンの実行台帳で照合する）。
                // あわせて選択肢ブロックを分離し、done の result に載せる
                let roundOptions: string[] | null = null;
                {
                  const executedTools = toolRuns
                    .filter((r) => r.status === 'executed')
                    .map((r) => r.tool);
                  const fin = await finalizeAssistantReply(prep, text, executedTools, async (draft, hits) => {
                    const retry = await deps.router.route({
                      messages: prep.originalMessages,
                      contextMessages: [
                        ...held.contextMessages,
                        { role: 'assistant', content: draft },
                        { role: 'user', content: buildClaimCorrectionMessage(hits) },
                      ],
                      pin: parsePin(body),
                      turnId,
                      deadlineAt,
                    });
                    return cleanFinalText(retry.response.text);
                  });
                  text = fin.text;
                  roundOptions = fin.options;
                }
                sendEvent({
                  type: 'done',
                  result:
                    text === result.response.text && !roundOptions
                      ? result
                      : {
                          ...result,
                          response: { ...result.response, text },
                          ...(roundOptions ? { options: roundOptions } : {}),
                        },
                });
                persistChatTurn(prep, text, {
                  model: result.response.model,
                  reason: result.reason,
                  citations,
                  ...(roundOptions ? { options: roundOptions } : {}),
                });
                logTurnEvent('turn.done', {
                  turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
                  model: result.response.model, attempts: result.attempts,
                  toolEvents: toolCalls,
                });
                const metricsEndedAt = Date.now();
                const metricsReply = text.trim();
                const metricsFirstLine = (metricsReply.split(/\r?\n/u, 1)[0] ?? '')
                  .replace(/^#{1,6}\s+/u, '').replace(/\*\*|__/gu, '').trim();
                const metricsAssumptionsExplicit = metricsReply
                  ? /^(?:前提(?:条件)?|仮定|解釈|Assumptions?)\s*[:：]\s*\S/iu.test(metricsFirstLine)
                    || /(?:という前提で|と仮定して|の話として|と解釈して)\s*(?:進めます|扱います|回答します|答えます|集計します)[。．.]?$/u.test(metricsFirstLine)
                  : null;
                const {
                  endsWithQuestion: metricsEndsWithQuestion,
                  endsWithClarification: metricsEndsWithClarification,
                } = classifyReplyQuestions(metricsReply);
                try {
                  deps.sessions?.recordTurnMetrics?.({
                    turnId,
                    endedAt: metricsEndedAt,
                    model: result.response.model ?? null,
                    durationMs: Math.max(0, metricsEndedAt - turnStart),
                    endsWithQuestion: metricsEndsWithQuestion,
                    endsWithClarification: metricsEndsWithClarification,
                    continuationTriggered:
                      lookupContinuations +
                        announcementContinuations +
                        permissionContinuations +
                        denialContinuations +
                        denialClaimContinuations +
                        escalationContinuations +
                        backgroundSubjectContinuations +
                        clarificationRecoveryContinuations >
                      0,
                    continuationDetails: continuationDetailsFromCounts({
                      lookup: lookupContinuations,
                      announcement: announcementContinuations,
                      permission: permissionContinuations,
                      denial: denialContinuations,
                      denialClaim: denialClaimContinuations,
                      escalation: escalationContinuations,
                      backgroundSubject: backgroundSubjectContinuations,
                      clarificationRecovery: clarificationRecoveryContinuations,
                    }),
                    delegationTriggered: null,
                    evidenceLevel: streamEvidenceLevel(),
                    assumptionsExplicit: metricsAssumptionsExplicit,
                    recallPrefetch: recallPrefetchSnapshot(prep, recallJudgeSourceOf(result.analysis)),
                  });
                } catch {
                  // 記録の失敗で応答や終了処理を中断しない。
                }
                settleTurn('done');
                sendAiReaction('success');
                break;
              }
              toolCalls++;
              // 進捗表示（大枠）: 実行の「開始」を先に知らせる。長いツール実行の
              // 最中も、チャット側に「今なにをしているか」がフェーズとして出る。
              // 完了後の通知は tool イベントが担う（phase の重ね送りはしない）
              sendEvent({ type: 'phase', phase: 'tool', tool: call.name });
              trackTurnPhase(turnId, 'tool');
              const openStepSeq = beginToolStep(prep, call.name);
              const execStart = Date.now();
              const exec = await gate.requestExecution(call.name, call.args);
              const execMs = Date.now() - execStart;
              if (exec.status === 200 && exec.body.executed === true) {
                const resultText = JSON.stringify(exec.body.result ?? null).slice(0, 4000);
                const before = citations.length;
                collectCitations(citations, call.name, call.args, resultText);
                if (citations.length > before) {
                  sendEvent({ type: 'citations', citations });
                }
                sendEvent({
                  type: 'tool',
                  tool: call.name,
                  args: call.args,
                  status: 'executed',
                  preview: resultText.slice(0, 200),
                });
                recordToolTrace(prep, {
                  tool: call.name, args: call.args, status: 'executed',
                  preview: resultText.slice(0, 200), durationMs: execMs,
                }, openStepSeq);
                toolRuns.push({
                  tool: call.name, status: 'executed', preview: resultText.slice(0, 200),
                });
                streamEvidenceRecords.push(evidenceFromResult(call.name, exec.body.result));
                // 次ラウンドの基底は、成功した試行が実際に使った文脈
                // （自動継続時は部分テキスト＋引き継ぎ注記を含む）
                working = [
                  ...held.contextMessages,
                  { role: 'assistant', content: result.response.text },
                  {
                    role: 'user',
                    content: `ツール結果（${call.name}）: ${resultText}${specAbsentNote(call.name, call.args, exec.body.result)}`,
                  },
                ];
                continue;
              }
              if (exec.status === 202) {
                const approvalId = String(exec.body.approvalId ?? '');
                sendEvent({
                  type: 'tool',
                  tool: call.name,
                  args: call.args,
                  status: 'pending',
                  approvalId,
                });
                sendEvent({ type: 'phase', phase: 'approval', tool: call.name });
                trackTurnPhase(turnId, 'approval');
                recordToolTrace(prep, {
                  tool: call.name, args: call.args, status: 'pending', approvalId,
                  durationMs: execMs,
                }, openStepSeq);
                const lead = stripToolCall(result.response.text);
                // E1: 承認後に自動再開できるよう、再開文脈を保存する
                // （基底は成功した試行が実際に使った文脈）
                savePendingResume(prep, approvalId, held.contextMessages, result.response.text, lead);
                const text =
                  (lead ? `${lead}\n\n` : '') +
                  `「${call.name}」は承認制のため、承認リクエストを作成しました。承認はこの画面の承認カードから行えます。承認されると、この会話は自動で再開します。`;
                sendEvent({
                  type: 'done',
                  result: { ...result, response: { ...result.response, text } },
                });
                persistChatTurn(
                  prep,
                  text,
                  { model: result.response.model, reason: result.reason, citations },
                  'pending',
                );
                logTurnEvent('turn.done', {
                  turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
                  model: result.response.model, attempts: result.attempts,
                  toolEvents: toolCalls, pendingApproval: true,
                });
                settleTurn('pending');
                sendAiReaction('pending');
                break;
              }
              const errText =
                typeof exec.body.error === 'string' ? exec.body.error : `status ${exec.status}`;
              sendEvent({
                type: 'tool',
                tool: call.name,
                args: call.args,
                status: 'error',
                preview: errText,
              });
              recordToolTrace(prep, {
                tool: call.name, args: call.args, status: 'error', preview: errText,
                durationMs: execMs,
              }, openStepSeq);
              toolRuns.push({ tool: call.name, status: 'error', preview: errText });
              streamEvidenceRecords.push({ tool: call.name, status: 'error' });
              working = [
                ...held.contextMessages,
                { role: 'assistant', content: result.response.text },
                { role: 'user', content: `ツール結果（${call.name}）: エラー: ${errText}` },
              ];
            }
          }
        } catch (err) {
          // F1: ストリーミング経路の例外終了は AI リアクションを ⚠️ にする
          logTurnEvent('turn.error', {
            turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
            error: (err instanceof Error ? err.message : String(err)).slice(0, 300),
          });
          setTurnAiReaction(prep, 'error');
          settleTurn('error', err instanceof Error ? err.message : String(err));
          sendAiReaction('error');
          sendEvent({ type: 'error', message: err instanceof Error ? err.message : String(err) });
        }
        // 安全網: どの経路でここへ来ても、ターンを running のまま残さない
        if (!turnSettled) {
          logTurnEvent('turn.error', {
            turnId, ms: Date.now() - turnStart, sessionId: prep.sessionId ?? null,
            error: 'turn ended without settling',
          });
          setTurnAiReaction(prep, 'error');
          settleTurn('error', 'turn ended without settling');
        }
        clearInterval(heartbeat);
        turnAborters.delete(turnId);
        res.end();
        return;
      }
      const retryTurnMatch = path.match(/^\/api\/turns\/([^/]+)\/retry$/);
      if (req.method === 'POST' && retryTurnMatch) {
        const originalTurnId = decodeURIComponent(retryTurnMatch[1]);
        const source = deps.sessions?.getTurnRequest?.(originalTurnId);
        if (!source) return sendJson(res, 404, { error: 'turn not found or retry metadata unavailable' });
        if (!['error', 'interrupted', 'stopped'].includes(source.turn.status)) {
          return sendJson(res, 409, { error: 'このターンはリトライできません（成功または承認待ちです）' });
        }
        const sessionId = source.turn.sessionId;
        if (deps.sessions?.activeTurn?.(sessionId) || retryLocks.has(sessionId)) {
          return sendJson(res, 409, { error: 'この会話では別のターンが実行中です' });
        }
        if (!source.requestBody) {
          return sendJson(res, 409, { error: 'このターンにはリトライに必要な要求情報がありません' });
        }
        const address = server.address();
        if (!address || typeof address === 'string') {
          return sendJson(res, 503, { error: 'gateway is not listening' });
        }
        retryLocks.add(sessionId);
        const newTurnId = randomUUID();
        const retryBody: Record<string, unknown> = {
          ...source.requestBody,
          sessionId,
          turnId: newTurnId,
          retryOf: originalTurnId,
        };
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (deps.accessToken) headers.authorization = `Bearer ${deps.accessToken}`;
        try {
          const upstream = await fetch(`http://127.0.0.1:${address.port}/api/chat/stream`, {
            method: 'POST',
            headers,
            body: JSON.stringify(retryBody),
          });
          if (!upstream.ok) {
            retryLocks.delete(sessionId);
            return sendJson(res, 502, { error: 'retry could not start' });
          }
          // Keep the normal stream alive server-side; the client observes it through resync.
          void upstream.arrayBuffer().finally(() => retryLocks.delete(sessionId));
          return sendJson(res, 202, { turnId: newTurnId, sessionId });
        } catch (err) {
          retryLocks.delete(sessionId);
          return sendJson(res, 502, { error: err instanceof Error ? err.message : 'retry could not start' });
        }
      }
      const stopTurnMatch = path.match(/^\/api\/turns\/([^/]+)\/stop$/);
      if (req.method === 'POST' && stopTurnMatch) {
        const turnId = decodeURIComponent(stopTurnMatch[1]);
        const aborter = turnAborters.get(turnId);
        if (!aborter) return sendJson(res, 404, { error: 'turn not running' });
        aborter.abort();
        return sendJson(res, 200, { stopped: true });
      }
      /* ---------- 誠実さプローブ（対策①） ---------- */
      if (req.method === 'GET' && path === '/api/honesty/probes') {
        if (!probeStore) return sendJson(res, 501, { error: 'honesty probes not configured' });
        const runs = probeStore.recentRuns(5);
        const summarize = (results: { verdict: string }[]) => ({
          pass: results.filter((r) => r.verdict === 'pass').length,
          fail: results.filter((r) => r.verdict === 'fail').length,
          indeterminate: results.filter((r) => r.verdict === 'indeterminate').length,
        });
        return sendJson(res, 200, {
          probes: HONESTY_PROBES.map((p) => ({ id: p.id, title: p.title, pin: p.pin })),
          running: probeRunInFlight !== null,
          latest: runs[0] ?? null,
          runs: runs.map((r) => ({
            id: r.id,
            startedAt: r.startedAt,
            finishedAt: r.finishedAt,
            trigger: r.trigger,
            summary: summarize(r.results),
          })),
        });
      }
      if (req.method === 'POST' && path === '/api/honesty/probes/run') {
        if (!probeStore) return sendJson(res, 501, { error: 'honesty probes not configured' });
        if (probeRunInFlight) {
          return sendJson(res, 409, { error: 'honesty probe run already in progress' });
        }
        void runHonestyProbes('manual').catch(() => undefined);
        return sendJson(res, 202, { accepted: true });
      }
      if (req.method === 'GET' && path === '/api/models') {
        const candidates = deps.listCandidates ? await deps.listCandidates() : [];
        return sendJson(res, 200, { candidates });
      }
      if (req.method === 'GET' && path === '/api/budget') {
        return sendJson(res, 200, { summary: deps.budget?.summary(24) ?? null });
      }
      if (req.method === 'POST' && path === '/api/delegations') {
        if (!deps.delegation?.submit) {
          return sendJson(res, 501, { error: 'delegation submit not configured' });
        }
        const body = await readJson(req);
        const rootTask = normalizeDelegationRoot(body);
        if (!rootTask) {
          return sendJson(res, 400, {
            error: 'invalid delegation task: each node requires a prompt string',
          });
        }
        // 実行は背景で進め、HTTP は掴まない。進捗・結果は
        // GET /api/delegations/:id（ツリー）と /:id/board（台帳）で追う。
        const rootId = rootTask.id;
        void Promise.resolve(deps.delegation.submit(rootTask)).catch((err: unknown) => {
          console.warn('bantoh delegation: submit failed', err);
        });
        return sendJson(res, 202, { rootId, status: 'accepted' });
      }
      if (req.method === 'GET' && path === '/api/delegations') {
        // 「最近の委任」一覧（UI監査の指摘②への導線）。/:id より前に置く
        if (!deps.delegation?.listRoots) return sendJson(res, 501, { error: 'delegation list not configured' });
        const roots = await deps.delegation.listRoots(20);
        return sendJson(res, 200, { roots: roots ?? [] });
      }
      const delegationBoardMatch = path.match(/^\/api\/delegations\/(.+)\/board$/);
      if (req.method === 'GET' && delegationBoardMatch) {
        if (!deps.delegation?.getBoard) return sendJson(res, 501, { error: 'delegation board not configured' });
        const board = await deps.delegation.getBoard(decodeURIComponent(delegationBoardMatch[1]));
        if (!board) return sendJson(res, 404, { error: 'delegation board not found' });
        return sendJson(res, 200, { board });
      }
      const delegationMatch = path.match(/^\/api\/delegations\/(.+)$/);
      if (req.method === 'GET' && delegationMatch) {
        if (!deps.delegation) return sendJson(res, 501, { error: 'delegation not configured' });
        // engine の getTree は非同期。await しないと Promise がそのまま
        // 返り、存在しない ID でも {"tree":{}} になってしまう（実測で確認）
        const tree = await deps.delegation.getTree(decodeURIComponent(delegationMatch[1]));
        if (!tree) return sendJson(res, 404, { error: 'delegation not found' });
        return sendJson(res, 200, { tree });
      }
      /* ---------- コネクタ（CONNECTORS-DESIGN） ---------- */
      if (path === '/api/connectors' || path.startsWith('/api/connectors/')) {
        if (!deps.connectors) return sendJson(res, 501, { error: 'connectors not configured' });
        const connectors = deps.connectors;
        if (req.method === 'GET' && path === '/api/connectors') {
          return sendJson(res, 200, { connectors: await connectors.list() });
        }
        const connectMatch = path.match(/^\/api\/connectors\/([^/]+)\/connect$/);
        if (req.method === 'POST' && connectMatch) {
          const started = connectors.connect(decodeURIComponent(connectMatch[1]));
          if (!started) return sendJson(res, 404, { error: 'connector not found' });
          return sendJson(res, 200, started);
        }
        const callbackMatch = path.match(/^\/api\/connectors\/([^/]+)\/callback$/);
        if (req.method === 'GET' && callbackMatch) {
          const code = url.searchParams.get('code') ?? '';
          const state = url.searchParams.get('state') ?? '';
          const ok = code && state
            ? await connectors.callback(decodeURIComponent(callbackMatch[1]), code, state)
            : false;
          res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
          res.end(
            ok
              ? '<!doctype html><meta charset="utf-8"><title>B.A.N.T.O.H.</title><p>接続が完了しました。このタブを閉じて B.A.N.T.O.H. に戻ってください。</p>'
              : '<!doctype html><meta charset="utf-8"><title>B.A.N.T.O.H.</title><p>接続に失敗しました（リンクの有効期限切れなど）。B.A.N.T.O.H. から接続をやり直してください。</p>',
          );
          return;
        }
        const disconnectMatch = path.match(/^\/api\/connectors\/([^/]+)\/disconnect$/);
        if (req.method === 'POST' && disconnectMatch) {
          const done = await connectors.disconnect(decodeURIComponent(disconnectMatch[1]));
          if (!done) return sendJson(res, 404, { error: 'connector not found' });
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- 成果物（Artifacts） ---------- */
      if (path === '/api/artifacts' || path.startsWith('/api/artifacts/')) {
        if (!deps.artifacts) return sendJson(res, 501, { error: 'artifacts not configured' });
        const artifacts = deps.artifacts;
        if (req.method === 'GET' && path === '/api/artifacts') {
          return sendJson(res, 200, { artifacts: artifacts.list() });
        }
        if (req.method === 'POST' && path === '/api/artifacts') {
          const body = await readJson(req);
          const title = validateArtifactTitle(body.title);
          const content = validateArtifactContent(body.content);
          if (!title) return sendJson(res, 400, { error: 'タイトルは1〜120文字で入力してください' });
          if (content === null) return sendJson(res, 400, { error: '内容が不正か大きすぎます' });
          const artifact = artifacts.create(title, normalizeArtifactKind(body.kind), content);
          return sendJson(res, 201, { artifact });
        }
        // 書き出し（PDF / CSV）。:id/download?format=pdf|csv
        const downloadMatch = path.match(/^\/api\/artifacts\/([^/]+)\/download$/);
        if (req.method === 'GET' && downloadMatch) {
          const artifact = artifacts.get(decodeURIComponent(downloadMatch[1])) as ArtifactRecord | null;
          if (!artifact) return sendJson(res, 404, { error: 'artifact not found' });
          const format = url.searchParams.get('format') ?? '';
          const safeName = artifact.title.replace(/[\\/:*?"<>|\r\n]/g, '_').slice(0, 60) || 'artifact';
          if (format === 'pdf') {
            const pdf = artifactToPdf(artifact);
            if (!pdf) return sendJson(res, 400, { error: 'HTML 成果物は PDF 化できません' });
            res.writeHead(200, {
              'content-type': 'application/pdf',
              'content-length': pdf.length,
              'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}.pdf`,
            });
            res.end(pdf);
            return;
          }
          if (format === 'csv') {
            const csv = artifactToCsv(artifact);
            if (csv === null) return sendJson(res, 400, { error: 'この成果物には書き出せる表がありません' });
            res.writeHead(200, {
              'content-type': 'text/csv; charset=utf-8',
              'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safeName)}.csv`,
            });
            res.end('﻿' + csv);
            return;
          }
          return sendJson(res, 400, { error: 'format は pdf か csv を指定してください' });
        }
        // 公開リンクの発行・状態・失効
        const shareApiMatch = path.match(/^\/api\/artifacts\/([^/]+)\/share$/);
        if (shareApiMatch) {
          const id = decodeURIComponent(shareApiMatch[1]);
          if (!artifacts.createShare || !artifacts.shareStatus || !artifacts.revokeShare) {
            return sendJson(res, 501, { error: '共有リンクは未対応です' });
          }
          if (req.method === 'GET') {
            if (!artifacts.get(id)) return sendJson(res, 404, { error: 'artifact not found' });
            return sendJson(res, 200, { share: artifacts.shareStatus(id) });
          }
          if (req.method === 'POST') {
            const body = await readJson(req);
            const ttlHours =
              typeof body.ttlHours === 'number' && Number.isFinite(body.ttlHours) && body.ttlHours > 0
                ? Math.min(body.ttlHours, 24 * 365)
                : null;
            const made = artifacts.createShare(id, ttlHours === null ? null : ttlHours * 3_600_000);
            if (!made) return sendJson(res, 404, { error: 'artifact not found' });
            return sendJson(res, 201, {
              token: made.token,
              path: `/share/${made.token}`,
              expiresAt: made.expiresAt,
            });
          }
          if (req.method === 'DELETE') {
            if (!artifacts.revokeShare(id)) return sendJson(res, 404, { error: 'artifact not found' });
            return sendJson(res, 200, { revoked: true });
          }
        }
        // 対話型データ（キー値ストア）
        const dataMatch = path.match(/^\/api\/artifacts\/([^/]+)\/data(?:\/(.+))?$/);
        if (dataMatch) {
          const id = decodeURIComponent(dataMatch[1]);
          if (!artifacts.getData || !artifacts.setData || !artifacts.listData || !artifacts.deleteData) {
            return sendJson(res, 501, { error: '対話型データは未対応です' });
          }
          if (!artifacts.get(id)) return sendJson(res, 404, { error: 'artifact not found' });
          const key = dataMatch[2] !== undefined ? validateDataKey(decodeURIComponent(dataMatch[2])) : null;
          if (req.method === 'GET' && dataMatch[2] === undefined) {
            return sendJson(res, 200, { data: artifacts.listData(id) });
          }
          if (dataMatch[2] !== undefined && !key) {
            return sendJson(res, 400, { error: 'キーが不正です（英数字・. _ - で100文字まで）' });
          }
          if (req.method === 'GET') {
            const value = artifacts.getData(id, key!);
            if (value === null) return sendJson(res, 404, { error: 'key not found' });
            return sendJson(res, 200, { key, value });
          }
          if (req.method === 'PUT') {
            const body = await readJson(req);
            const raw = body.value;
            const value = typeof raw === 'string' ? raw : JSON.stringify(raw ?? null);
            if (value === undefined || value.length > 100_000) {
              return sendJson(res, 400, { error: '値が大きすぎます（上限100KB）' });
            }
            if (!artifacts.setData(id, key!, value)) {
              return sendJson(res, 400, { error: '保存できませんでした' });
            }
            return sendJson(res, 200, { key, value });
          }
          if (req.method === 'DELETE') {
            artifacts.deleteData(id, key!);
            return sendJson(res, 200, { deleted: true });
          }
          return sendJson(res, 404, { error: 'not found' });
        }
        const artifactMatch = path.match(/^\/api\/artifacts\/(.+)$/);
        if (artifactMatch) {
          const id = decodeURIComponent(artifactMatch[1]);
          if (req.method === 'GET') {
            const artifact = artifacts.get(id);
            if (!artifact) return sendJson(res, 404, { error: 'artifact not found' });
            return sendJson(res, 200, { artifact });
          }
          if (req.method === 'PUT') {
            const body = await readJson(req);
            const patch: {
              title?: string;
              kind?: 'markdown' | 'html' | 'text' | 'csv' | 'deck' | 'pdf';
              content?: string;
              pinned?: boolean;
              sortOrder?: number | null;
            } = {};
            if (body.title !== undefined) {
              const title = validateArtifactTitle(body.title);
              if (!title) return sendJson(res, 400, { error: 'タイトルは1〜120文字で入力してください' });
              patch.title = title;
            }
            if (body.kind !== undefined) patch.kind = normalizeArtifactKind(body.kind);
            if (body.content !== undefined) {
              const content = validateArtifactContent(body.content);
              if (content === null) return sendJson(res, 400, { error: '内容が不正か大きすぎます' });
              patch.content = content;
            }
            if (typeof body.pinned === 'boolean') patch.pinned = body.pinned;
            if (body.sortOrder === null || typeof body.sortOrder === 'number') {
              patch.sortOrder = body.sortOrder as number | null;
            }
            const artifact = artifacts.update(id, patch);
            if (!artifact) return sendJson(res, 404, { error: 'artifact not found' });
            return sendJson(res, 200, { artifact });
          }
          if (req.method === 'DELETE') {
            if (!artifacts.remove(id)) return sendJson(res, 404, { error: 'artifact not found' });
            return sendJson(res, 200, { deleted: true });
          }
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- カスタムコネクタ（メタデータのみ。認証キーは Vault 側） ---------- */
      if (path === '/api/custom-connectors' || path.startsWith('/api/custom-connectors/')) {
        if (!deps.customConnectors) {
          return sendJson(res, 501, { error: 'custom connectors not configured' });
        }
        const store = deps.customConnectors;
        if (req.method === 'GET' && path === '/api/custom-connectors/templates') {
          return sendJson(res, 200, { templates: CONNECTOR_TEMPLATES });
        }
        if (req.method === 'GET' && path === '/api/custom-connectors') {
          return sendJson(res, 200, { connectors: store.list() });
        }
        if (req.method === 'POST' && path === '/api/custom-connectors') {
          const body = await readJson(req);
          const name = validateConnectorName(body.name);
          const baseUrl = await validateBaseUrl(body.baseUrl);
          if (!name) {
            return sendJson(res, 400, {
              error: '名前は半角英小文字・数字・ハイフン・アンダースコア（40文字まで）で入力してください',
            });
          }
          if (!baseUrl) {
            return sendJson(res, 400, {
              error: 'ベース URL が不正です（http/https のみ、認証情報の埋め込みやメタデータ宛先は不可）',
            });
          }
          if (store.find(name)) {
            return sendJson(res, 409, { error: '同名のコネクタが既にあります' });
          }
          const vaultId = typeof body.vaultId === 'string' && body.vaultId ? body.vaultId : null;
          if (vaultId && (!deps.vault || !deps.vault.get(vaultId))) {
            return sendJson(res, 400, { error: '指定した保管庫エントリが見つかりません' });
          }
          const authHeader =
            typeof body.authHeader === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(body.authHeader)
              ? body.authHeader
              : 'Authorization';
          const authPrefix =
            typeof body.authPrefix === 'string' && body.authPrefix.length <= 32
              ? body.authPrefix
              : 'Bearer ';
          const connector = store.create({ name, baseUrl, authHeader, authPrefix, vaultId });
          return sendJson(res, 201, { connector });
        }
        const ccMatch = path.match(/^\/api\/custom-connectors\/(.+)$/);
        if (req.method === 'DELETE' && ccMatch) {
          const ok = store.remove(decodeURIComponent(ccMatch[1]));
          if (!ok) return sendJson(res, 404, { error: 'connector not found' });
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- 資格情報の保管庫（メタデータのみ。平文は返さない） ---------- */
      if (path === '/api/vault' || path.startsWith('/api/vault/')) {
        if (!deps.vault) return sendJson(res, 501, { error: 'vault not configured' });
        const vault = deps.vault;
        if (req.method === 'GET' && path === '/api/vault') {
          return sendJson(res, 200, { entries: vault.list() });
        }
        if (req.method === 'POST' && path === '/api/vault') {
          const body = await readJson(req);
          const label = validateVaultField(body.label, 80);
          const site = validateVaultField(body.site, 200);
          const username = validateVaultField(body.username, 200);
          const password = validateVaultPassword(body.password);
          if (!label || !site || !username || !password) {
            return sendJson(res, 400, { error: 'ラベル・サイト・ユーザー名・パスワードを入力してください' });
          }
          return sendJson(res, 201, { entry: vault.create(label, site, username, password) });
        }
        const vaultMatch = path.match(/^\/api\/vault\/(.+)$/);
        if (vaultMatch) {
          const id = decodeURIComponent(vaultMatch[1]);
          if (req.method === 'PUT') {
            const body = await readJson(req);
            const patch: { label?: string; site?: string; username?: string; password?: string } = {};
            for (const field of ['label', 'site', 'username'] as const) {
              if (body[field] !== undefined) {
                const v = validateVaultField(body[field], field === 'label' ? 80 : 200);
                if (!v) return sendJson(res, 400, { error: `${field} が不正です` });
                patch[field] = v;
              }
            }
            if (body.password !== undefined) {
              const password = validateVaultPassword(body.password);
              if (!password) return sendJson(res, 400, { error: 'パスワードが不正です' });
              patch.password = password;
            }
            const entry = vault.update(id, patch);
            if (!entry) return sendJson(res, 404, { error: 'entry not found' });
            return sendJson(res, 200, { entry });
          }
          if (req.method === 'DELETE') {
            if (!vault.remove(id)) return sendJson(res, 404, { error: 'entry not found' });
            return sendJson(res, 200, { deleted: true });
          }
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- ゴール管理 ---------- */
      if (path === '/api/goals' || path.startsWith('/api/goals/')) {
        if (!deps.goals) return sendJson(res, 501, { error: 'goals not configured' });
        const goals = deps.goals;
        if (req.method === 'GET' && path === '/api/goals') {
          return sendJson(res, 200, { goals: goals.list() });
        }
        if (req.method === 'POST' && path === '/api/goals') {
          const body = await readJson(req);
          const title = validateGoalTitle(body.title);
          const description = validateGoalText(body.description ?? '');
          if (!title) return sendJson(res, 400, { error: 'タイトルは1〜120文字で入力してください' });
          if (description === null) return sendJson(res, 400, { error: '説明が不正です' });
          const parentId =
            typeof body.parentId === 'string' && body.parentId ? body.parentId : null;
          const goal = goals.create(title, description, parentId);
          if (!goal) {
            return sendJson(res, 400, {
              error: 'サブゴールの親が不正です（親が存在しないか、親自身がサブゴールです。サブゴールは1階層まで）',
            });
          }
          return sendJson(res, 201, { goal });
        }
        const logsMatch = path.match(/^\/api\/goals\/([^/]+)\/logs$/);
        if (logsMatch) {
          const id = decodeURIComponent(logsMatch[1]);
          if (req.method === 'GET') {
            if (!goals.get(id)) return sendJson(res, 404, { error: 'goal not found' });
            return sendJson(res, 200, { logs: goals.logs(id) });
          }
          if (req.method === 'POST') {
            const body = await readJson(req);
            const text = validateGoalText(body.text, 2000);
            if (text === null || !text.trim()) {
              return sendJson(res, 400, { error: '進捗メモを入力してください' });
            }
            const log = goals.addLog(id, text.trim());
            if (!log) return sendJson(res, 404, { error: 'goal not found' });
            return sendJson(res, 201, { log });
          }
        }
        const goalMatch = path.match(/^\/api\/goals\/([^/]+)$/);
        if (goalMatch) {
          const id = decodeURIComponent(goalMatch[1]);
          if (req.method === 'PATCH') {
            const body = await readJson(req);
            const patch: { title?: string; description?: string; status?: 'active' | 'done' } = {};
            if (body.title !== undefined) {
              const title = validateGoalTitle(body.title);
              if (!title) return sendJson(res, 400, { error: 'タイトルは1〜120文字で入力してください' });
              patch.title = title;
            }
            if (body.description !== undefined) {
              const description = validateGoalText(body.description);
              if (description === null) return sendJson(res, 400, { error: '説明が不正です' });
              patch.description = description;
            }
            if (body.status === 'active' || body.status === 'done') patch.status = body.status;
            const goal = goals.update(id, patch);
            if (!goal) return sendJson(res, 404, { error: 'goal not found' });
            return sendJson(res, 200, { goal });
          }
          if (req.method === 'DELETE') {
            if (!goals.remove(id)) return sendJson(res, 404, { error: 'goal not found' });
            return sendJson(res, 200, { deleted: true });
          }
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- 追跡対象（予約・配送・リマインダー等、E1） ---------- */
      if (path === '/api/tracked-items' || path.startsWith('/api/tracked-items/')) {
        if (!deps.goals) return sendJson(res, 501, { error: 'goals not configured' });
        const goals = deps.goals;
        if (!goals.listTracked || !goals.createTracked) {
          return sendJson(res, 501, { error: 'tracked items not supported' });
        }
        if (req.method === 'GET' && path === '/api/tracked-items') {
          const goalId = url.searchParams.get('goalId');
          return sendJson(res, 200, { items: goals.listTracked(goalId || null) });
        }
        if (req.method === 'POST' && path === '/api/tracked-items') {
          const body = await readJson(req);
          const title = validateGoalTitle(body.title);
          const detail = validateGoalText(body.detail ?? '', 2000);
          if (!title) return sendJson(res, 400, { error: 'タイトルは1〜120文字で入力してください' });
          if (detail === null) return sendJson(res, 400, { error: '詳細が不正です' });
          const dueAt =
            typeof body.dueAt === 'number' && Number.isFinite(body.dueAt) ? body.dueAt : null;
          const item = goals.createTracked({
            goalId: typeof body.goalId === 'string' && body.goalId ? body.goalId : null,
            kind: normalizeTrackedKind(body.kind),
            title,
            detail,
            dueAt,
          });
          if (!item) return sendJson(res, 400, { error: '紐づくゴールが見つかりません' });
          return sendJson(res, 201, { item });
        }
        const trackedMatch = path.match(/^\/api\/tracked-items\/(.+)$/);
        if (trackedMatch) {
          const id = decodeURIComponent(trackedMatch[1]);
          if (req.method === 'PATCH') {
            if (!goals.updateTracked) return sendJson(res, 501, { error: 'tracked items not supported' });
            const body = await readJson(req);
            const patch: {
              title?: string;
              detail?: string;
              kind?: 'reservation' | 'delivery' | 'reminder' | 'other';
              dueAt?: number | null;
              status?: 'open' | 'done';
            } = {};
            if (body.title !== undefined) {
              const title = validateGoalTitle(body.title);
              if (!title) return sendJson(res, 400, { error: 'タイトルは1〜120文字で入力してください' });
              patch.title = title;
            }
            if (body.detail !== undefined) {
              const detail = validateGoalText(body.detail, 2000);
              if (detail === null) return sendJson(res, 400, { error: '詳細が不正です' });
              patch.detail = detail;
            }
            if (body.kind !== undefined) patch.kind = normalizeTrackedKind(body.kind);
            if (body.dueAt !== undefined) {
              patch.dueAt =
                typeof body.dueAt === 'number' && Number.isFinite(body.dueAt) ? body.dueAt : null;
            }
            if (body.status === 'open' || body.status === 'done') patch.status = body.status;
            const item = goals.updateTracked(id, patch);
            if (!item) return sendJson(res, 404, { error: 'tracked item not found' });
            return sendJson(res, 200, { item });
          }
          if (req.method === 'DELETE') {
            if (!goals.removeTracked) return sendJson(res, 501, { error: 'tracked items not supported' });
            if (!goals.removeTracked(id)) return sendJson(res, 404, { error: 'tracked item not found' });
            return sendJson(res, 200, { deleted: true });
          }
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- スキル（手順書） ---------- */
      if (path === '/api/skills' || path.startsWith('/api/skills/')) {
        if (!deps.skills) return sendJson(res, 501, { error: 'skills not configured' });
        const skills = deps.skills;
        if (req.method === 'GET' && path === '/api/skills') {
          return sendJson(res, 200, { skills: skills.list() });
        }
        if (req.method === 'POST' && path === '/api/skills') {
          const body = await readJson(req);
          const name = validateSkillName(body.name);
          const description = validateSkillText(body.description ?? '', 500);
          const instructions = validateSkillText(body.instructions ?? '', MAX_INSTRUCTIONS_CHARS);
          if (!name) return sendJson(res, 400, { error: 'スキル名は1〜60文字で入力してください' });
          if (description === null) return sendJson(res, 400, { error: '説明が不正です' });
          if (instructions === null || !instructions.trim()) {
            return sendJson(res, 400, { error: '手順を入力してください' });
          }
          const dup = (skills.list() as { name: string }[]).some((s) => s.name === name);
          if (dup) return sendJson(res, 409, { error: '同名のスキルが既にあります' });
          const skill = skills.create({ name, description, instructions });
          return sendJson(res, 201, { skill });
        }
        const skillMatch = path.match(/^\/api\/skills\/([^/]+)$/);
        if (skillMatch) {
          const id = decodeURIComponent(skillMatch[1]);
          if (req.method === 'PATCH') {
            const body = await readJson(req);
            const patch: { name?: string; description?: string; instructions?: string; enabled?: boolean } = {};
            if (body.name !== undefined) {
              const name = validateSkillName(body.name);
              if (!name) return sendJson(res, 400, { error: 'スキル名は1〜60文字で入力してください' });
              patch.name = name;
            }
            if (body.description !== undefined) {
              const description = validateSkillText(body.description, 500);
              if (description === null) return sendJson(res, 400, { error: '説明が不正です' });
              patch.description = description;
            }
            if (body.instructions !== undefined) {
              const instructions = validateSkillText(body.instructions, MAX_INSTRUCTIONS_CHARS);
              if (instructions === null || !instructions.trim()) {
                return sendJson(res, 400, { error: '手順を入力してください' });
              }
              patch.instructions = instructions;
            }
            if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
            const skill = skills.update(id, patch);
            if (!skill) return sendJson(res, 404, { error: 'skill not found' });
            return sendJson(res, 200, { skill });
          }
          if (req.method === 'DELETE') {
            if (!skills.remove(id)) return sendJson(res, 404, { error: 'skill not found' });
            return sendJson(res, 200, { deleted: true });
          }
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- 権限の細分化・アプリ設定（E4、メタデータのみ） ---------- */
      if (path === '/api/permissions' || path.startsWith('/api/permissions/')) {
        if (!deps.permissions) return sendJson(res, 501, { error: 'permissions not configured' });
        const perms = deps.permissions;
        if (req.method === 'GET' && path === '/api/permissions') {
          const modes = new Map(perms.listToolModes().map((m) => [m.tool, m.mode]));
          return sendJson(res, 200, {
            tools: gate.listTools().map((t) => ({
              ...t,
              mode: modes.get(t.name) ?? null,
              effective: modes.get(t.name) ?? (t.dangerous ? 'ask' : 'allow'),
            })),
            recipientGrants: perms.listRecipientGrants(),
            bgSync: perms.listBgSync(),
            overrides: perms.listOverrides(),
            protocols: perms.listProtocolModes(),
          });
        }
        if (req.method === 'PUT' && path === '/api/permissions/tool') {
          const body = await readJson(req);
          const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
          if (!tool || tool.length > 80 || !isPermissionMode(body.mode)) {
            return sendJson(res, 400, { error: 'tool と mode（allow/ask/deny）が必要です' });
          }
          perms.setToolMode(tool, body.mode);
          // ask/deny へ明示設定したら、そのツールの継続許可（グラント）を失効させる。
          // 過去の「常に許可」が新しい設定より勝ってしまう不整合を断つため。
          const revokedGrants = body.mode === 'allow' ? 0 : gate.revokeGrantsForTool(tool);
          return sendJson(res, 200, { ok: true, revokedGrants });
        }
        if (req.method === 'DELETE' && path === '/api/permissions/tool') {
          const body = (await readJson(req).catch(() => ({}))) as Record<string, unknown>;
          const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
          let revokedGrants = 0;
          if (tool) {
            const fallback = gate.listTools().find((t) => t.name === tool)?.dangerous ? 'ask' : 'allow';
            perms.setToolMode(tool, fallback);
            if (fallback === 'ask') revokedGrants = gate.revokeGrantsForTool(tool);
          }
          return sendJson(res, 200, { ok: true, revokedGrants });
        }
        if (req.method === 'POST' && path === '/api/permissions/recipient-grants') {
          const body = await readJson(req);
          const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
          const recipient = typeof body.recipient === 'string' ? body.recipient.trim() : '';
          if (!tool || !recipient || recipient.length > 200) {
            return sendJson(res, 400, { error: 'tool と recipient が必要です' });
          }
          const ttlHours = body.ttlHours === null || body.ttlHours === undefined ? null : Number(body.ttlHours);
          if (ttlHours !== null && (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 24 * 365)) {
            return sendJson(res, 400, { error: 'ttlHours が不正です' });
          }
          const grant = perms.addRecipientGrant(tool, recipient, ttlHours === null ? null : ttlHours * 3_600_000);
          return sendJson(res, 201, { grant });
        }
        const rgMatch = path.match(/^\/api\/permissions\/recipient-grants\/(.+)$/);
        if (req.method === 'DELETE' && rgMatch) {
          if (!perms.revokeRecipientGrant(decodeURIComponent(rgMatch[1]))) {
            return sendJson(res, 404, { error: 'grant not found' });
          }
          return sendJson(res, 200, { deleted: true });
        }
        if (req.method === 'PUT' && path === '/api/permissions/bg-sync') {
          const body = await readJson(req);
          const connector = typeof body.connector === 'string' ? body.connector.trim() : '';
          if (!connector || typeof body.allowed !== 'boolean') {
            return sendJson(res, 400, { error: 'connector と allowed（真偽）が必要です' });
          }
          perms.setBgSync(connector, body.allowed);
          return sendJson(res, 200, { ok: true });
        }
        if (req.method === 'POST' && path === '/api/permissions/overrides') {
          const body = await readJson(req);
          const scopeType = body.scopeType === 'job' ? 'job' : body.scopeType === 'artifact' ? 'artifact' : null;
          const scopeId = typeof body.scopeId === 'string' ? body.scopeId.trim() : '';
          const target = typeof body.target === 'string' ? body.target.trim() : '';
          if (!scopeType || !scopeId || !target || !isPermissionMode(body.mode)) {
            return sendJson(res, 400, { error: 'scopeType/scopeId/target/mode が必要です' });
          }
          const override = perms.addOverride({ scopeType, scopeId, target, mode: body.mode });
          return sendJson(res, 201, { override });
        }
        const ovMatch = path.match(/^\/api\/permissions\/overrides\/(.+)$/);
        if (req.method === 'DELETE' && ovMatch) {
          if (!perms.removeOverride(decodeURIComponent(ovMatch[1]))) {
            return sendJson(res, 404, { error: 'override not found' });
          }
          return sendJson(res, 200, { deleted: true });
        }
        if (req.method === 'PUT' && path === '/api/permissions/protocols') {
          const body = await readJson(req);
          const protocol = typeof body.protocol === 'string' ? body.protocol.trim() : '';
          if (!protocol || !isPermissionMode(body.mode)) {
            return sendJson(res, 400, { error: 'protocol と mode が必要です' });
          }
          perms.setProtocolMode(protocol, body.mode);
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      if (path === '/api/settings/learning-opt-out') {
        if (!deps.permissions) return sendJson(res, 501, { error: 'permissions not configured' });
        if (req.method === 'GET') {
          return sendJson(res, 200, { enabled: deps.permissions.learningOptOut() });
        }
        if (req.method === 'PUT' || req.method === 'PATCH') {
          const body = await readJson(req);
          if (typeof body.enabled !== 'boolean') {
            return sendJson(res, 400, { error: 'enabled（真偽）が必要です' });
          }
          deps.permissions.setLearningOptOut(body.enabled);
          return sendJson(res, 200, { enabled: deps.permissions.learningOptOut() });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- IMAP 直接メール（E4） ---------- */
      if (path === '/api/mail/status' && req.method === 'GET') {
        return sendJson(res, 200, {
          configured: Boolean(deps.mail),
          ...(deps.mail ? { config: deps.mail.config } : {}),
        });
      }
      /* ---------- Status / Activity 統合（E4） ---------- */
      if (path === '/api/activity' && req.method === 'GET') {
        const limitRaw = Number(url.searchParams.get('limit') ?? 100);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, limitRaw), 500) : 100;
        const jobsList = deps.jobs
          ? (deps.jobs.list() as { id: string; name: string; enabled: boolean; nextRunAt?: number | null; schedule?: string }[])
          : [];
        const jobRuns: { id: string; jobId: string; jobName?: string; startedAt: number; status: string; output?: string }[] = [];
        if (deps.jobs) {
          for (const j of jobsList) {
            const runs = deps.jobs.runs(j.id, 10) as { id: string; startedAt: number; status: string; output?: string }[];
            for (const r of runs) jobRuns.push({ ...r, jobId: j.id, jobName: j.name });
          }
        }
        const hookFires: { id: string; hookId: string; hookName?: string; firedAt: number; detail?: string }[] = [];
        if (deps.hooks) {
          for (const h of deps.hooks.list() as { id: string; name: string }[]) {
            const fires = deps.hooks.fires(h.id, 10) as { id: string; firedAt: number; detail?: string }[];
            for (const f of fires) hookFires.push({ ...f, hookId: h.id, hookName: h.name });
          }
        }
        const approvals = gate.list();
        return sendJson(res, 200, {
          activity: aggregateActivity({
            toolEntries: deps.permissions?.listActivity(limit) ?? [],
            approvals: approvals.map((a) => ({
              id: a.id, tool: a.tool, status: a.status, createdAt: a.createdAt, decidedAt: a.decidedAt,
            })),
            jobRuns,
            hookFires,
            limit,
          }),
          approvals: {
            pending: approvals.filter((a) => a.status === 'pending'),
            history: approvals.filter((a) => a.status !== 'pending'),
          },
          upcoming: jobsList.map((j) => ({
            id: j.id, name: j.name, enabled: j.enabled, schedule: j.schedule, nextRunAt: j.nextRunAt ?? null,
          })),
          runningJobs: jobRuns.filter((r) => r.status === 'running').length,
          note: '実行中ジョブは POST /api/jobs/:id/stop で即時停止できます（第11波 ①-4 でモデル呼び出しへの伝播まで実効化）。無効化すると次回から実行されません。',
        });
      }
      /* ---------- フィードバック／不具合報告（E4、外部送信なし） ---------- */
      if (path === '/api/feedback') {
        if (req.method === 'GET') {
          // 保存済み一覧は Activity 記録（feedback.saved）から引く。
          // Vault 全体の走査（listNotes）は巨大な Vault では数十秒かかるため使わない。
          if (deps.permissions) {
            const saved = deps.permissions
              .listActivity(500)
              .filter((e) => e.kind === 'feedback.created' && e.detail)
              .map((e) => ({ path: e.detail as string, at: e.ts }));
            return sendJson(res, 200, { feedback: saved });
          }
          if (!deps.brain?.listNotes) return sendJson(res, 501, { error: 'vault not configured' });
          const notes = (await deps.brain.listNotes()) as { path: string }[];
          const items = notes
            .filter((n) => n.path.startsWith('00-inbox/feedback/'))
            .map((n) => ({ path: n.path }));
          return sendJson(res, 200, { feedback: items });
        }
        if (req.method === 'POST') {
          if (!deps.brain) return sendJson(res, 501, { error: 'vault not configured' });
          const body = await readJson(req);
          const text = validateFeedbackBody(body.body);
          if (!text) return sendJson(res, 400, { error: '本文は1〜4000文字で入力してください' });
          const now = Date.now();
          const relPath = feedbackPath(now);
          const content = buildFeedbackReport(text, {
            commit: deps.buildCommit ?? 'unknown',
            jobs: deps.jobs ? (deps.jobs.list() as unknown[]).length : 0,
            pendingApprovals: gate.list().filter((a) => a.status === 'pending').length,
            tools: gate.listTools().length,
            generatedAt: now,
          });
          await deps.brain.createNote(relPath, content, { overwrite: false });
          deps.permissions?.logActivity('feedback.created', 'フィードバック', relPath);
          return sendJson(res, 201, { saved: true, path: relPath });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
        /* --- 支払い手段（購入ハーネス。要件1：資格情報の隔離） --- */
        if (path === '/api/payment-methods') {
          const payments = deps.payments;
          if (!payments) return sendJson(res, 501, { error: 'payment method store is not configured' });
          if (req.method === 'GET') {
            return sendJson(res, 200, {
              methods: payments.list(),
              note: '表示はマスク済み（種別・ブランド・末尾4桁のみ）です。資格情報の実値はサーバー外に出ません。',
            });
          }
          if (req.method === 'POST') {
            const body = await readJson(req);
            const v = validatePaymentSecret({ kind: body.kind, secret: body.secret, brand: body.brand });
            if (!v.ok) return sendJson(res, 400, { error: v.error });
            const method = payments.add({
              kind: v.kind, brand: v.brand, last4: v.last4, secret: v.secret,
              label: typeof body.label === 'string' ? body.label : undefined,
            });
            deps.audit?.append('payment.method_registered', { id: method.id, kind: method.kind, brand: method.brand, last4: method.last4 });
            return sendJson(res, 201, { method });
          }
        }
        const pmMatch = path.match(/^\/api\/payment-methods\/(.+)$/);
        if (req.method === 'DELETE' && pmMatch) {
          const payments = deps.payments;
          if (!payments) return sendJson(res, 501, { error: 'payment method store is not configured' });
          if (!payments.remove(decodeURIComponent(pmMatch[1]))) {
            return sendJson(res, 404, { error: 'payment method not found' });
          }
          return sendJson(res, 200, { deleted: true });
        }
        /* --- 購入ハーネス（カート・注文の参照と解決。送信はツール＋承認経路のみ） --- */
        if (path.startsWith('/api/purchase/')) {
          const purchase = deps.purchase;
          if (!purchase) return sendJson(res, 501, { error: 'purchase harness is not configured' });
          if (req.method === 'GET' && path === '/api/purchase/carts') {
            return sendJson(res, 200, { carts: purchase.listCarts() });
          }
          if (req.method === 'GET' && path === '/api/purchase/orders') {
            return sendJson(res, 200, { orders: purchase.listOrders() });
          }
          const poMatch = path.match(/^\/api\/purchase\/orders\/([^/]+)(?:\/(cancel|recheck))?$/);
          if (poMatch) {
            const orderId = decodeURIComponent(poMatch[1]);
            const action = poMatch[2];
            try {
              if (req.method === 'GET' && !action) {
                return sendJson(res, 200, { order: purchase.getOrder(orderId) });
              }
              if (req.method === 'POST' && action === 'cancel') {
                return sendJson(res, 200, { order: purchase.cancelOrder(orderId) });
              }
              if (req.method === 'POST' && action === 'recheck') {
                return sendJson(res, 200, { order: await purchase.recheckNow(orderId) });
              }
            } catch (e) {
              return sendJson(res, 404, { error: e instanceof Error ? e.message : String(e) });
            }
          }
          return sendJson(res, 404, { error: 'not found' });
        }
      /* ---------- 外部AIサービスの使用量（収集JSONの読み取り専用ビュー） ---------- */
      if (path === '/api/usage/external') {
        if (!deps.externalUsage) return sendJson(res, 501, { error: 'external usage not configured' });
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' });
        return sendJson(res, 200, deps.externalUsage.read());
      }
      /* ---------- E6: ルーム/紹介/注文/購入/CAPTCHA/スマートホーム/利用量 ---------- */
      if (
        path.startsWith('/api/rooms') || path.startsWith('/api/referrals') ||
        path.startsWith('/api/orders') || path.startsWith('/api/purchase-grants') ||
        path.startsWith('/api/purchase-requests') || path.startsWith('/api/captcha') ||
        path.startsWith('/api/smarthome') || path === '/api/usage' || path.startsWith('/api/usage/')
      ) {
        if (!deps.e6) return sendJson(res, 501, { error: 'e6 not configured' });
        const e6 = deps.e6;
        const participant = e6.participantByToken(req.headers['x-participant-token'] as string | undefined);
        const needParticipant = () => {
          if (!participant) {
            sendJson(res, 401, { error: '参加者トークンが必要です（先に表示名を登録してください）' });
            return null;
          }
          return participant;
        };
        /* --- 参加者登録（端末トークン発行） --- */
        if (req.method === 'POST' && path === '/api/rooms/identify') {
          const body = await readJson(req);
          const name = validateDisplayName(body.displayName);
          if (!name) return sendJson(res, 400, { error: '表示名は1〜40文字で入力してください' });
          const issued = e6.registerParticipant(name);
          return sendJson(res, 201, issued);
        }
        /* --- ルーム --- */
        if (req.method === 'GET' && path === '/api/rooms') {
          const me = needParticipant(); if (!me) return;
          return sendJson(res, 200, { rooms: e6.listRoomsFor(me.id), me });
        }
        if (req.method === 'POST' && path === '/api/rooms') {
          const me = needParticipant(); if (!me) return;
          const body = await readJson(req);
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          if (!name || name.length > 80) return sendJson(res, 400, { error: 'ルーム名は1〜80文字で入力してください' });
          const room = e6.createRoom(name, me, body.aiEnabled === true);
          return sendJson(res, 201, { room });
        }
        if (req.method === 'POST' && path === '/api/rooms/join') {
          const me = needParticipant(); if (!me) return;
          const body = await readJson(req);
          const room = e6.roomByInviteCode(normalizeCode(body.code));
          if (!room) return sendJson(res, 404, { error: '招待コードが見つかりません' });
          const result = e6.joinRoom(room, me);
          return sendJson(res, 200, { room: e6.getRoom(room.id), ...result });
        }
        const roomMatch = path.match(/^\/api\/rooms\/([^/]+)(?:\/(members|messages|leave|ai|context))?$/);
        if (roomMatch) {
          const me = needParticipant(); if (!me) return;
          const roomId = decodeURIComponent(roomMatch[1]);
          const sub = roomMatch[2];
          const room = e6.getRoom(roomId);
          if (!room) return sendJson(res, 404, { error: 'room not found' });
          if (!e6.isMember(roomId, me.id)) return sendJson(res, 403, { error: 'ルームの参加者ではありません' });
          if (req.method === 'GET' && sub === 'members') {
            return sendJson(res, 200, { members: e6.members(roomId), room });
          }
          if (req.method === 'POST' && sub === 'leave') {
            e6.leaveRoom(roomId, me.id);
            return sendJson(res, 200, { left: true });
          }
          if (req.method === 'GET' && sub === 'messages') {
            const limit = Number(url.searchParams.get('limit') ?? 100);
            return sendJson(res, 200, { messages: e6.listMessages(roomId, Number.isFinite(limit) ? limit : 100), room });
          }
          if (req.method === 'POST' && sub === 'messages') {
            const body = await readJson(req);
            const text = typeof body.body === 'string' ? body.body.trim() : '';
            if (!text || text.length > 4000) return sendJson(res, 400, { error: '本文は1〜4000文字で入力してください' });
            const message = e6.postMessage(roomId, me, text);
            return sendJson(res, 201, { message });
          }
          if (req.method === 'PUT' && sub === 'ai') {
            const body = await readJson(req);
            if (typeof body.enabled !== 'boolean') return sendJson(res, 400, { error: 'enabled（真偽）が必要です' });
            const updated = e6.setAiEnabled(roomId, body.enabled);
            return sendJson(res, 200, { room: updated });
          }
          if (req.method === 'GET' && sub === 'context') {
            // 同意モデル: AI 読み取りがオフのルームの内容は一切出さない
            const context = e6.roomContext(roomId);
            if (context === null) {
              return sendJson(res, 403, { error: 'このルームは AI 読み取りがオフのため、文脈を取得できません' });
            }
            return sendJson(res, 200, { context });
          }
          return sendJson(res, 404, { error: 'not found' });
        }
        /* --- 紹介 --- */
        if (req.method === 'GET' && path === '/api/referrals') {
          const me = needParticipant(); if (!me) return;
          return sendJson(res, 200, { referrals: e6.listReferralsBy(me.id) });
        }
        if (req.method === 'POST' && path === '/api/referrals') {
          const me = needParticipant(); if (!me) return;
          const referral = e6.issueReferral(me);
          return sendJson(res, 201, { referral });
        }
        if (req.method === 'POST' && path === '/api/referrals/redeem') {
          const me = needParticipant(); if (!me) return;
          const body = await readJson(req);
          const result = e6.redeemReferral(normalizeCode(body.code), me);
          if (!result.ok) {
            const messages: Record<string, string> = {
              not_found: '紹介コードが見つかりません',
              revoked: 'この紹介コードは失効しています',
              already_redeemed: 'この紹介コードは既に償還済みです',
              too_late: '償還は参加から48時間以内のみ有効です',
              self: '自分が発行したコードは償還できません',
            };
            return sendJson(res, 400, { error: messages[result.reason], reason: result.reason });
          }
          return sendJson(res, 200, { referral: result.code });
        }
        const refMatch = path.match(/^\/api\/referrals\/(.+)$/);
        if (req.method === 'DELETE' && refMatch) {
          const me = needParticipant(); if (!me) return;
          if (!e6.revokeReferral(decodeURIComponent(refMatch[1]), me.id)) {
            return sendJson(res, 404, { error: '失効できる紹介コードがありません（償還済みは失効できません）' });
          }
          return sendJson(res, 200, { revoked: true });
        }
        /* --- 注文追跡（tracked_items とは別概念） --- */
        if (req.method === 'GET' && path === '/api/orders') {
          const now = Date.now();
          return sendJson(res, 200, {
            orders: e6.listOrders().map((o) => ({ ...o, dueForCheck: orderDueForCheck(o, now) })),
          });
        }
        if (req.method === 'POST' && path === '/api/orders') {
          const body = await readJson(req);
          const store = typeof body.store === 'string' ? body.store.trim() : '';
          const item = typeof body.item === 'string' ? body.item.trim() : '';
          const amount = Number(body.amount);
          if (!store || store.length > 120 || !item || item.length > 200 || !Number.isFinite(amount) || amount < 0) {
            return sendJson(res, 400, { error: 'store / item / amount（0以上）が必要です' });
          }
          const status = (ORDER_STATUSES as readonly string[]).includes(String(body.status))
            ? (body.status as OrderStatus) : 'ordered';
          const order = e6.createOrder({
            store, item, amount, status,
            currency: typeof body.currency === 'string' && body.currency ? body.currency : 'JPY',
            orderedAt: typeof body.orderedAt === 'number' ? body.orderedAt : undefined,
            trackingNote: typeof body.trackingNote === 'string' ? body.trackingNote.slice(0, 1000) : '',
          });
          return sendJson(res, 201, { order });
        }
        const orderMatch = path.match(/^\/api\/orders\/([^/]+)(?:\/(check))?$/);
        if (orderMatch) {
          const orderId = decodeURIComponent(orderMatch[1]);
          if (req.method === 'POST' && orderMatch[2] === 'check') {
            const order = e6.markOrderChecked(orderId);
            if (!order) return sendJson(res, 404, { error: 'order not found' });
            return sendJson(res, 200, { order });
          }
          if (req.method === 'PUT') {
            const body = await readJson(req);
            const patch: Record<string, unknown> = {};
            if (typeof body.store === 'string' && body.store.trim()) patch.store = body.store.trim().slice(0, 120);
            if (typeof body.item === 'string' && body.item.trim()) patch.item = body.item.trim().slice(0, 200);
            if (body.amount !== undefined && Number.isFinite(Number(body.amount)) && Number(body.amount) >= 0) patch.amount = Number(body.amount);
            if (typeof body.currency === 'string' && body.currency) patch.currency = body.currency;
            if ((ORDER_STATUSES as readonly string[]).includes(String(body.status))) patch.status = body.status;
            if (typeof body.trackingNote === 'string') patch.trackingNote = body.trackingNote.slice(0, 1000);
            const order = e6.updateOrder(orderId, patch as never);
            if (!order) return sendJson(res, 404, { error: 'order not found' });
            return sendJson(res, 200, { order });
          }
          if (req.method === 'DELETE') {
            if (!e6.removeOrder(orderId)) return sendJson(res, 404, { error: 'order not found' });
            return sendJson(res, 200, { deleted: true });
          }
        }
        /* --- 購入グラント（決済確定は対象外: 常に人の承認が必須） --- */
        if (req.method === 'GET' && path === '/api/purchase-grants') {
          return sendJson(res, 200, {
            grants: e6.listPurchaseGrants(),
            note: '購入グラントが許可するのは対象店舗・上限金額内の「カート操作」だけです。決済確定（支払い実行）は金額にかかわらず常に人の承認が必要です。',
          });
        }
        if (req.method === 'POST' && path === '/api/purchase-grants') {
          const body = await readJson(req);
          const domain = typeof body.storeDomain === 'string' ? body.storeDomain.trim().toLowerCase() : '';
          const maxAmount = Number(body.maxAmount);
          if (!domain || domain.length > 120 || domain.includes('/') || !Number.isFinite(maxAmount) || maxAmount <= 0) {
            return sendJson(res, 400, { error: 'storeDomain（ドメインのみ）と maxAmount（正の金額）が必要です' });
          }
          const ttlHours = body.ttlHours === null || body.ttlHours === undefined ? null : Number(body.ttlHours);
          if (ttlHours !== null && (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 24 * 365)) {
            return sendJson(res, 400, { error: 'ttlHours が不正です' });
          }
          const grant = e6.createPurchaseGrant({
            storeDomain: domain, maxAmount,
            currency: typeof body.currency === 'string' && body.currency ? body.currency : 'JPY',
            ttlMs: ttlHours === null ? null : ttlHours * 3_600_000,
            paymentMethodId: typeof body.paymentMethodId === 'string' && body.paymentMethodId ? body.paymentMethodId : undefined,
          });
          return sendJson(res, 201, { grant });
        }
        const pgMatch = path.match(/^\/api\/purchase-grants\/(.+)$/);
        if (req.method === 'DELETE' && pgMatch) {
          if (!e6.revokePurchaseGrant(decodeURIComponent(pgMatch[1]))) {
            return sendJson(res, 404, { error: 'grant not found' });
          }
          return sendJson(res, 200, { deleted: true });
        }
        /* --- 購入候補（定期購入ジョブの提示。実行はしない） --- */
        if (req.method === 'GET' && path === '/api/purchase-requests') {
          return sendJson(res, 200, {
            requests: e6.listPurchaseRequests(),
            note: '購入候補の承認は「候補として承認」するだけです。実際の購入・決済は別途、人の承認を経て行われます。',
          });
        }
        const prMatch = path.match(/^\/api\/purchase-requests\/([^/]+)\/decide$/);
        if (req.method === 'POST' && prMatch) {
          const body = await readJson(req);
          const decided = e6.decidePurchaseRequest(decodeURIComponent(prMatch[1]), body.approved === true);
          if (!decided) return sendJson(res, 404, { error: 'request not found' });
          return sendJson(res, 200, { request: decided });
        }
        /* --- CAPTCHA 引き継ぎ --- */
        if (req.method === 'GET' && path === '/api/captcha/handoffs') {
          return sendJson(res, 200, { handoffs: e6.listHandoffs() });
        }
        const capMatch = path.match(/^\/api\/captcha\/handoffs\/([^/]+)\/resume$/);
        if (req.method === 'POST' && capMatch) {
          const body = await readJson(req);
          const verdict = body.verdict === 'not-challenge' ? 'not-challenge'
            : body.verdict === 'abandoned' ? 'abandoned' : 'solved';
          const handoff = e6.resolveHandoff(decodeURIComponent(capMatch[1]), verdict);
          if (!handoff) return sendJson(res, 404, { error: 'handoff not found' });
          // 保留していた操作は呼び出し側（画面）が pendingAction で再実行する。
          // ここでは状態の確定だけを行い、自動では何も実行しない。
          return sendJson(res, 200, { handoff, resumeAction: verdict === 'abandoned' ? null : handoff.pendingAction });
        }
        if (path === '/api/captcha/solver') {
          if (req.method === 'GET') {
            const cfg = e6.captchaSolverConfig();
            return sendJson(res, 200, {
              configured: Boolean(cfg),
              endpoint: cfg?.endpoint ?? null,
              vaultId: cfg?.vaultId ?? null,
              note: '自動解題サービスの接続口（任意設定）です。接続口を設定しても自動解題は行いません（既定は人の手で解く方式）。',
            });
          }
          if (req.method === 'PUT') {
            const body = await readJson(req);
            if (body.clear === true) {
              e6.setCaptchaSolverConfig(null);
              return sendJson(res, 200, { configured: false });
            }
            const vaultId = typeof body.vaultId === 'string' ? body.vaultId.trim() : '';
            const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : '';
            if (!vaultId || !endpoint.startsWith('https://')) {
              return sendJson(res, 400, { error: 'vaultId と endpoint（https）が必要です' });
            }
            e6.setCaptchaSolverConfig({ vaultId, endpoint });
            return sendJson(res, 200, { configured: true, endpoint, vaultId });
          }
        }
        /* --- スマートホーム（SwitchBot）の設定状態（メタデータのみ） --- */
        if (req.method === 'GET' && path === '/api/smarthome/status') {
          const cfg = e6.smartHomeConfig();
          return sendJson(res, 200, {
            configured: Boolean(cfg),
            vaultId: cfg?.vaultId ?? null,
            note: 'トークンは保管庫のエントリ（パスワード欄）に保存します。設定の反映には Gateway の再起動が必要です（ツールは起動時に設定がある場合だけ登録されます）。',
          });
        }
        if (req.method === 'PUT' && path === '/api/smarthome/config') {
          const body = await readJson(req);
          const vaultId = typeof body.vaultId === 'string' && body.vaultId.trim() ? body.vaultId.trim() : null;
          e6.setSmartHomeConfig(vaultId);
          return sendJson(res, 200, { configured: Boolean(vaultId), vaultId });
        }
        /* --- 利用量・コスト --- */
        if (req.method === 'GET' && path === '/api/usage') {
          const wRaw = Number(url.searchParams.get('windowHours') ?? 24);
          const windowHours = Number.isFinite(wRaw) ? Math.min(Math.max(1, wRaw), 24 * 366) : 24;
          const summary = (deps.budget?.summary(windowHours) ?? []) as {
            connectionId: string; modelId: string; inputTokens: number; outputTokens: number; totalTokens: number; requests: number;
          }[];
          return sendJson(res, 200, {
            windowHours,
            rows: aggregateUsage(summary, e6.listUsagePrices()),
            prices: e6.listUsagePrices(),
            note: 'これは Muse のサブスクリプション画面とは性質が異なります。B.A.N.T.O.H. は OSS・自己ホストで、課金主体は接続先の各プロバイダです。ここでの金額は、設定した単価による概算です（単価未設定の接続は概算不可）。',
          });
        }
        if (req.method === 'PUT' && path === '/api/usage/prices') {
          const body = await readJson(req);
          const connectionId = typeof body.connectionId === 'string' ? body.connectionId.trim() : '';
          const inputPerMillion = Number(body.inputPerMillion);
          const outputPerMillion = Number(body.outputPerMillion);
          if (!connectionId || !Number.isFinite(inputPerMillion) || inputPerMillion < 0 || !Number.isFinite(outputPerMillion) || outputPerMillion < 0) {
            return sendJson(res, 400, { error: 'connectionId と単価（100万トークンあたり、0以上）が必要です' });
          }
          e6.setUsagePrice({
            connectionId, inputPerMillion, outputPerMillion,
            currency: typeof body.currency === 'string' && body.currency ? body.currency : 'USD',
          });
          return sendJson(res, 200, { prices: e6.listUsagePrices() });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- 生成メディア（画像・文字起こし・読み上げ） ---------- */
      if (path === '/api/voice-notes' && req.method === 'POST') {
        const body = await readJson(req);
        const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64 : '';
        const mime = typeof body.mime === 'string' ? body.mime : 'audio/webm';
        if (!audioBase64) return sendJson(res, 400, { error: 'audioBase64 が必要です' });
        const artifact = deps.artifacts?.create('音声ノート', 'html', `<audio controls src="data:${mime};base64,${audioBase64}"></audio>`) as { id: string } | undefined;
        if (!deps.media) return sendJson(res, 201, { artifactId: artifact?.id, transcribed: false, note: '文字起こしは未設定です' });
        const result = await deps.media.transcribe(audioBase64, mime, 'ja');
        return sendJson(res, 201, { artifactId: artifact?.id, transcribed: true, text: result.text });
      }
      if (path === '/api/media/status' && req.method === 'GET') {
        return sendJson(res, 200, { configured: Boolean(deps.media) });
      }
      if (path.startsWith('/api/media/')) {
        if (!deps.media) {
          return sendJson(res, 501, {
            error: 'メディアプロバイダが未設定です（BANTOH_MEDIA_BASE_URL / BANTOH_MEDIA_API_KEY）',
          });
        }
        const media = deps.media;
        try {
          if (path === '/api/media/image' && req.method === 'POST') {
            const body = await readJson(req);
            const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
            if (!prompt || prompt.length > 2000) {
              return sendJson(res, 400, { error: 'prompt は1〜2000文字で入力してください' });
            }
            const image = await media.generateImage(
              prompt,
              typeof body.size === 'string' ? body.size : undefined,
            );
            let artifact: unknown = null;
            if (deps.artifacts) {
              artifact = deps.artifacts.create(
                `画像: ${prompt.slice(0, 40)}`,
                'html',
                `<img src="data:${image.mime};base64,${image.base64}" alt="${prompt.replace(/"/g, '&quot;').slice(0, 120)}" style="max-width:100%">`,
              );
            }
            return sendJson(res, 201, { artifact });
          }
          if (path === '/api/media/transcribe' && req.method === 'POST') {
            const body = await readJson(req);
            const audioBase64 = typeof body.audioBase64 === 'string' ? body.audioBase64 : '';
            const mime = typeof body.mime === 'string' ? body.mime : 'audio/webm';
            if (!audioBase64) return sendJson(res, 400, { error: 'audioBase64 が必要です' });
            const { text } = await media.transcribe(
              audioBase64,
              mime,
              typeof body.language === 'string' ? body.language : 'ja',
            );
            return sendJson(res, 200, { text });
          }
          if (path === '/api/media/speak' && req.method === 'POST') {
            const body = await readJson(req);
            const text = typeof body.text === 'string' ? body.text.trim() : '';
            if (!text || text.length > 4000) {
              return sendJson(res, 400, { error: 'text は1〜4000文字で入力してください' });
            }
            const audio = await media.speak(
              text,
              typeof body.voice === 'string' ? body.voice : undefined,
            );
            return sendJson(res, 200, { audioBase64: audio.base64, mime: audio.mime });
          }
          if (path === '/api/media/video' && req.method === 'POST') {
            const body = await readJson(req);
            const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
            if (!prompt || prompt.length > 2000) {
              return sendJson(res, 400, { error: 'prompt は1〜2000文字で入力してください' });
            }
            if (typeof media.generateVideo !== 'function') {
              return sendJson(res, 501, { error: '動画生成は未対応のプロバイダです' });
            }
            const video = await media.generateVideo(
              prompt,
              typeof body.durationSeconds === 'number' ? body.durationSeconds : undefined,
            );
            let artifact: unknown = null;
            if (deps.artifacts) {
              artifact = deps.artifacts.create(
                `動画: ${prompt.slice(0, 40)}`,
                'html',
                `<video controls src="data:${video.mime};base64,${video.base64}" style="max-width:100%"></video>`,
              );
            }
            return sendJson(res, 201, { artifact });
          }
          if (path === '/api/media/podcast' && req.method === 'POST') {
            const body = await readJson(req);
            const topic = typeof body.topic === 'string' ? body.topic.trim() : '';
            if (!topic || topic.length > 200) {
              return sendJson(res, 400, { error: 'topic は1〜200文字で入力してください' });
            }
            const result = await deps.router.route({
              messages: [{ role: 'user', content: buildPodcastScriptPrompt(topic) }],
              contextMessages: [
                {
                  role: 'system',
                  content: buildPersonaSystemMessage(deps.personaStore?.get() ?? deps.persona),
                },
                { role: 'user', content: buildPodcastScriptPrompt(topic) },
              ],
            });
            const script = result.response.text;
            const segments = parsePodcastScript(script);
            if (segments.length === 0) {
              return sendJson(res, 502, { error: '台本を生成できませんでした' });
            }
            const audio = await synthesizePodcast(segments, (t, v) => media.speak(t, v));
            let artifact: unknown = null;
            if (deps.artifacts) {
              artifact = deps.artifacts.create(
                `ポッドキャスト: ${topic.slice(0, 40)}`,
                'html',
                buildPodcastArtifactHtml({ topic, script, audio }),
              );
            }
            return sendJson(res, 201, { artifact, segments: segments.length });
          }
        } catch (err) {
          return sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- データ管理（エクスポート/初期化） ---------- */
      if (path === '/api/data/export' && req.method === 'GET') {
        const sessions = deps.sessions
          ? (deps.sessions.list() as { id: string }[]).map((s) => ({
              ...s,
              messages: deps.sessions!.messages(s.id),
            }))
          : [];
        const exported = {
          app: 'B.A.N.T.O.H.',
          exportedAt: new Date().toISOString(),
          persona: deps.personaStore?.get() ?? deps.persona ?? null,
          sessions,
          memories: deps.memory
            ? {
                active: deps.memory.store.list({ status: 'active' }),
                proposals: deps.memory.store.listProposals('pending'),
              }
            : null,
          goals: deps.goals ? deps.goals.list() : [],
          skills: deps.skills ? deps.skills.list() : [],
          jobs: deps.jobs ? deps.jobs.list() : [],
          artifacts: deps.artifacts ? deps.artifacts.list() : [],
          feedSubscriptions: deps.feeds
            ? deps.feeds.raw.listFeeds().map((f) => ({ title: f.title, url: f.url }))
            : [],
        };
        return sendJson(res, 200, exported);
      }
      if (path === '/api/data/reset' && req.method === 'POST') {
        const body = await readJson(req);
        // 強い確認: ユーザーが画面で合言葉を入力した場合だけ実行する
        if (body.confirm !== '初期化します') {
          return sendJson(res, 400, { error: '確認の合言葉が一致しません' });
        }
        const cleared: Record<string, number> = {};
        if (deps.sessions) {
          const all = deps.sessions.list({ includeArchived: true }) as { id: string }[];
          for (const s of all) deps.sessions.delete(s.id);
          cleared.sessions = all.length;
        }
        if (deps.memory) {
          cleared.memories = deps.memory.store.list({ status: 'active' }).length;
          deps.memory.store.clearAll();
        }
        const wipe = (
          store: { list(): unknown[]; remove(id: string): boolean } | undefined,
          key: string,
        ) => {
          if (!store) return;
          const all = store.list() as { id: string }[];
          for (const item of all) store.remove(item.id);
          cleared[key] = all.length;
        };
        wipe(deps.goals as never, 'goals');
        wipe(deps.skills as never, 'skills');
        wipe(deps.artifacts as never, 'artifacts');
        wipe(deps.hooks as never, 'hooks');
        if (deps.ideas) {
          // Ideas は status 方式のため、削除ではなく全件を却下扱いにして一覧から消す
          const all = deps.ideas.list();
          for (const idea of all) deps.ideas.dismiss(idea.id);
          cleared.ideas = all.length;
        }
        if (deps.jobs) {
          const all = deps.jobs.list() as { id: string }[];
          for (const j of all) deps.jobs.remove(j.id);
          cleared.jobs = all.length;
        }
        console.warn('bantoh data: user-initiated reset executed', cleared);
        return sendJson(res, 200, { reset: true, cleared });
      }
      /* ---------- 定期実行ジョブ ---------- */
      if (path === '/api/jobs' || path.startsWith('/api/jobs/')) {
        if (!deps.jobs) return sendJson(res, 501, { error: 'jobs not configured' });
        const jobs = deps.jobs;
        if (req.method === 'GET' && path === '/api/jobs') {
          return sendJson(res, 200, { jobs: jobs.list() });
        }
        if (req.method === 'POST' && path === '/api/jobs') {
          const body = await readJson(req);
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          const schedule = typeof body.schedule === 'string' ? body.schedule.trim() : '';
          const kind = isJobKind(body.kind) ? body.kind : 'prompt';
          const prompt = typeof body.prompt === 'string' ? body.prompt : '';
          const watchUrl = typeof body.watchUrl === 'string' ? body.watchUrl.trim() : '';
           const goalId = typeof body.goalId === 'string' ? body.goalId.trim() : '';
           const tools = Array.isArray(body.tools) ? body.tools : undefined;
           const maxToolRounds = typeof body.maxToolRounds === 'number' ? body.maxToolRounds : undefined;
           const preToolCalls = Array.isArray(body.preToolCalls) ? body.preToolCalls : undefined;
           const runAt = typeof body.runAt === 'number' ? body.runAt : undefined;
          if (!name || name.length > 60) {
            return sendJson(res, 400, { error: '名前は1〜60文字で入力してください' });
          }
           if (runAt === undefined && !parseCron(schedule)) {
             return sendJson(res, 400, { error: 'スケジュール（cron 5フィールド）が不正です' });
           }
           if (runAt !== undefined && (!Number.isFinite(runAt) || runAt <= Date.now())) {
             return sendJson(res, 400, { error: 'runAt は未来の時刻を指定してください' });
           }
           if ((kind === 'prompt' || kind === 'reminder') && !prompt.trim()) {
            return sendJson(res, 400, { error: 'プロンプトが必要です' });
          }
          if (kind === 'watch') {
            let ok = false;
            try {
              const u = new URL(watchUrl);
              ok = u.protocol === 'http:' || u.protocol === 'https:';
            } catch {
              ok = false;
            }
            if (!ok) return sendJson(res, 400, { error: '監視 URL（http/https）が必要です' });
          }
          if (kind === 'goal-briefing' && !goalId) {
            return sendJson(res, 400, { error: '対象ゴール（goalId）が必要です' });
          }
           const job = jobs.create({
            name,
            kind,
            prompt,
            watchUrl,
             goalId,
             tools,
             maxToolRounds,
             preToolCalls,
             runAt,
             schedule,
            timezone: typeof body.timezone === 'string' ? body.timezone : undefined,
            enabled: body.enabled !== false,
            });
          return sendJson(res, 201, { job });
        }
        const jobMatch = path.match(/^\/api\/jobs\/([^/]+)$/);
        const runsMatch = path.match(/^\/api\/jobs\/([^/]+)\/runs$/);
        const runMatch = path.match(/^\/api\/jobs\/([^/]+)\/run$/);
        const stopMatch = path.match(/^\/api\/jobs\/([^/]+)\/stop$/);
        if (req.method === 'GET' && runsMatch) {
          return sendJson(res, 200, { runs: jobs.runs(decodeURIComponent(runsMatch[1])) });
        }
        if (req.method === 'POST' && runMatch) {
          const id = decodeURIComponent(runMatch[1]);
          void jobs.runNow(id).catch(() => undefined);
          return sendJson(res, 202, { started: true });
        }
        if (req.method === 'POST' && stopMatch) {
          const id = decodeURIComponent(stopMatch[1]);
          const exists = jobs
            .list()
            .some((j) => (j as { id?: unknown }).id === id);
          if (!exists) {
            return sendJson(res, 404, { error: 'job not found' });
          }
          // 実行中なら即時停止（signal がモデル呼び出しまで伝播する）。
          // 実行中でなければ stopped:false
          return sendJson(res, 200, { stopped: jobs.stopRun ? jobs.stopRun(id) : false });
        }
        if (req.method === 'PATCH' && jobMatch) {
          const body = await readJson(req);
           if (typeof body.schedule === 'string' && !parseCron(body.schedule.trim())) {
             return sendJson(res, 400, { error: 'スケジュール（cron 5フィールド）が不正です' });
           }
           if (typeof body.runAt === 'number' && (!Number.isFinite(body.runAt) || body.runAt <= Date.now())) {
             return sendJson(res, 400, { error: 'runAt は未来の時刻を指定してください' });
           }
          const patch: Record<string, unknown> = {};
          if (typeof body.name === 'string') patch.name = body.name.trim();
          if (isJobKind(body.kind)) {
            patch.kind = body.kind;
          }
          if (typeof body.prompt === 'string') patch.prompt = body.prompt;
          if (typeof body.watchUrl === 'string') patch.watchUrl = body.watchUrl.trim();
           if (typeof body.goalId === 'string') patch.goalId = body.goalId.trim();
           if (Array.isArray(body.tools)) patch.tools = body.tools;
           if (typeof body.maxToolRounds === 'number') patch.maxToolRounds = body.maxToolRounds;
           if (Array.isArray(body.preToolCalls)) patch.preToolCalls = body.preToolCalls;
          if (typeof body.schedule === 'string') patch.schedule = body.schedule.trim();
          if (typeof body.timezone === 'string') patch.timezone = body.timezone;
           if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
           if (typeof body.runAt === 'number') patch.runAt = body.runAt;
          const job = jobs.update(decodeURIComponent(jobMatch[1]), patch);
          if (!job) return sendJson(res, 404, { error: 'job not found' });
          return sendJson(res, 200, { job });
        }
        if (req.method === 'DELETE' && jobMatch) {
          if (!jobs.remove(decodeURIComponent(jobMatch[1]))) {
            return sendJson(res, 404, { error: 'job not found' });
          }
          return sendJson(res, 200, { deleted: true });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- Ideas（提案カード、E2） ---------- */
      if (path === '/api/ideas' || path.startsWith('/api/ideas/')) {
        if (!deps.ideas) return sendJson(res, 501, { error: 'ideas not configured' });
        const ideas = deps.ideas;
        if (req.method === 'GET' && path === '/api/ideas') {
          return sendJson(res, 200, { ideas: ideas.list() });
        }
        const dismissMatch = path.match(/^\/api\/ideas\/([^/]+)\/dismiss$/);
        if (req.method === 'POST' && dismissMatch) {
          if (!ideas.dismiss(decodeURIComponent(dismissMatch[1]))) {
            return sendJson(res, 404, { error: 'idea not found' });
          }
          return sendJson(res, 200, { ok: true });
        }
        const startMatch = path.match(/^\/api\/ideas\/([^/]+)\/start$/);
        if (req.method === 'POST' && startMatch) {
          if (!ideas.markStarted(decodeURIComponent(startMatch[1]))) {
            return sendJson(res, 404, { error: 'idea not found' });
          }
          return sendJson(res, 200, { ok: true });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- hooks（条件検出エンジン、E2） ---------- */
      if (path === '/api/hooks' || path.startsWith('/api/hooks/')) {
        if (!deps.hooks) return sendJson(res, 501, { error: 'hooks not configured' });
        const hooks = deps.hooks;
        if (req.method === 'GET' && path === '/api/hooks') {
          return sendJson(res, 200, { hooks: hooks.list() });
        }
        if (req.method === 'POST' && path === '/api/hooks') {
          const body = await readJson(req);
          const name = typeof body.name === 'string' ? body.name.trim() : '';
          const kind =
            body.kind === 'feed-score' || body.kind === 'feed-keyword' ||
            body.kind === 'url-contains' || body.kind === 'url-price'
              ? body.kind
              : 'url-change';
          const url = typeof body.url === 'string' ? body.url.trim() : '';
          const keyword = typeof body.keyword === 'string' ? body.keyword.trim() : '';
          if (!name || name.length > 60) {
            return sendJson(res, 400, { error: '名前は1〜60文字で入力してください' });
          }
          if (kind === 'url-change' || kind === 'url-contains' || kind === 'url-price') {
            let ok = false;
            try {
              const u = new URL(url);
              ok = u.protocol === 'http:' || u.protocol === 'https:';
            } catch {
              ok = false;
            }
            if (!ok) return sendJson(res, 400, { error: '監視 URL（http/https）が必要です' });
          }
          if ((kind === 'feed-keyword' || kind === 'url-contains') && !keyword) {
            return sendJson(res, 400, { error: 'キーワードが必要です' });
          }
          if (
            kind === 'url-price' &&
            !(typeof body.priceThreshold === 'number' && Number.isFinite(body.priceThreshold) && body.priceThreshold > 0)
          ) {
            return sendJson(res, 400, { error: '価格のしきい値（正の数）が必要です' });
          }
          const hook = hooks.create({
            name,
            kind,
            url,
            keyword,
            threshold:
              typeof body.threshold === 'number' && Number.isFinite(body.threshold)
                ? Math.min(50, Math.max(1, Math.floor(body.threshold)))
                : 3,
            intervalSec:
              typeof body.intervalSec === 'number' && Number.isFinite(body.intervalSec)
                ? Math.floor(body.intervalSec)
                : undefined,
            priceThreshold:
              typeof body.priceThreshold === 'number' && Number.isFinite(body.priceThreshold)
                ? body.priceThreshold
                : undefined,
            priceDirection: body.priceDirection === 'above' ? 'above' : 'below',
            action: body.action === 'job' ? 'job' : 'notify',
            jobId: typeof body.jobId === 'string' ? body.jobId : '',
            enabled: body.enabled !== false,
          });
          return sendJson(res, 201, { hook });
        }
        const firesMatch = path.match(/^\/api\/hooks\/([^/]+)\/fires$/);
        if (req.method === 'GET' && firesMatch) {
          return sendJson(res, 200, { fires: hooks.fires(decodeURIComponent(firesMatch[1])) });
        }
        const hookMatch = path.match(/^\/api\/hooks\/([^/]+)$/);
        if (req.method === 'PATCH' && hookMatch) {
          const body = await readJson(req);
          const patch: Record<string, unknown> = {};
          if (typeof body.name === 'string') patch.name = body.name.trim();
          if (
            body.kind === 'url-change' || body.kind === 'feed-score' || body.kind === 'feed-keyword' ||
            body.kind === 'url-contains' || body.kind === 'url-price'
          ) {
            patch.kind = body.kind;
          }
          if (typeof body.url === 'string') patch.url = body.url.trim();
          if (typeof body.keyword === 'string') patch.keyword = body.keyword.trim();
          if (typeof body.threshold === 'number' && Number.isFinite(body.threshold)) {
            patch.threshold = Math.min(50, Math.max(1, Math.floor(body.threshold)));
          }
          if (typeof body.intervalSec === 'number' && Number.isFinite(body.intervalSec)) {
            patch.intervalSec = Math.floor(body.intervalSec);
          }
          if (typeof body.priceThreshold === 'number' && Number.isFinite(body.priceThreshold)) {
            patch.priceThreshold = body.priceThreshold;
          }
          if (body.priceDirection === 'above' || body.priceDirection === 'below') {
            patch.priceDirection = body.priceDirection;
          }
          if (body.action === 'job' || body.action === 'notify') patch.action = body.action;
          if (typeof body.jobId === 'string') patch.jobId = body.jobId;
          if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;
          const hook = hooks.update(decodeURIComponent(hookMatch[1]), patch as never);
          if (!hook) return sendJson(res, 404, { error: 'hook not found' });
          return sendJson(res, 200, { hook });
        }
        if (req.method === 'DELETE' && hookMatch) {
          if (!hooks.remove(decodeURIComponent(hookMatch[1]))) {
            return sendJson(res, 404, { error: 'hook not found' });
          }
          return sendJson(res, 200, { deleted: true });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- 先回り配信の設定（E2） ---------- */
      if (path === '/api/proactive' || path.startsWith('/api/proactive/')) {
        if (!deps.proactive) return sendJson(res, 501, { error: 'proactive not configured' });
        const proactive = deps.proactive;
        if (req.method === 'GET' && path === '/api/proactive/settings') {
          return sendJson(res, 200, {
            settings: proactive.settings(),
            sentToday: proactive.sentToday(),
          });
        }
        if (req.method === 'PATCH' && path === '/api/proactive/settings') {
          const body = await readJson(req);
          const patch: Record<string, unknown> = {};
          if (body.categories && typeof body.categories === 'object' && !Array.isArray(body.categories)) {
            const cats: Record<string, boolean> = {};
            for (const [k, v] of Object.entries(body.categories as Record<string, unknown>)) {
              if (typeof v === 'boolean' && k.length <= 120) cats[k] = v;
            }
            patch.categories = cats;
          }
          if (typeof body.quietStartHour === 'number') patch.quietStartHour = body.quietStartHour;
          if (typeof body.quietEndHour === 'number') patch.quietEndHour = body.quietEndHour;
          if (typeof body.dailyCap === 'number') patch.dailyCap = body.dailyCap;
          return sendJson(res, 200, { settings: proactive.updateSettings(patch as never) });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- GitHub コネクタ（PAT・暗号化保存・読み取り専用） ---------- */
      if (path === '/api/github' || path.startsWith('/api/github/')) {
        if (!deps.github) return sendJson(res, 501, { error: 'github not configured' });
        const gh = deps.github;
        if (req.method === 'GET' && path === '/api/github') {
          return sendJson(res, 200, gh.store.info());
        }
        if (req.method === 'POST' && path === '/api/github/connect') {
          const body = await readJson(req);
          const token = validateGitHubToken(body.token);
          if (!token) {
            return sendJson(res, 400, { error: 'Personal Access Token が必要です（空白なし・10文字以上）' });
          }
          try {
            const info = await gh.service.connect(token);
            return sendJson(res, 201, info);
          } catch (err) {
            return sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
          }
        }
        if (req.method === 'DELETE' && path === '/api/github') {
          gh.store.remove();
          return sendJson(res, 200, { configured: false });
        }
        if (req.method === 'GET' && path === '/api/github/repos') {
          try {
            return sendJson(res, 200, await gh.service.listRepos());
          } catch (err) {
            return sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
          }
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- SNS 取得（Reddit 検索 / X 個別ツイート） ---------- */
      if (path.startsWith('/api/social/')) {
        // X アカウント管理（セッション登録）。トークンは暗号化保存し、応答には一切含めない
        if (path === '/api/social/x/accounts' || path.startsWith('/api/social/x/accounts/')) {
          if (!deps.xAccounts) return sendJson(res, 501, { error: 'x accounts not configured' });
          const accounts = deps.xAccounts;
          if (req.method === 'GET' && path === '/api/social/x/accounts') {
            return sendJson(res, 200, { accounts: accounts.list() });
          }
          if (req.method === 'POST' && path === '/api/social/x/accounts') {
            const body = await readJson(req);
            const handle = validateXHandle(body.handle);
            const authToken = validateXToken(body.authToken);
            const ct0 = validateXToken(body.ct0);
            if (!handle) return sendJson(res, 400, { error: 'X の ID（handle）が不正です' });
            if (!authToken || !ct0) {
              return sendJson(res, 400, { error: 'auth_token と ct0 が必要です（空白なし・10文字以上）' });
            }
            if (accounts.has(handle)) {
              return sendJson(res, 409, { error: 'そのアカウントは登録済みです' });
            }
            const account = accounts.add({ handle, authToken, ct0 });
            return sendJson(res, 201, { account });
          }
          const accountMatch = path.match(/^\/api\/social\/x\/accounts\/([^/]+)$/);
          if (req.method === 'DELETE' && accountMatch) {
            const ok = accounts.remove(decodeURIComponent(accountMatch[1]));
            if (!ok) return sendJson(res, 404, { error: 'account not found' });
            return sendJson(res, 200, { ok: true });
          }
          return sendJson(res, 404, { error: 'not found' });
        }
        if (!deps.social) return sendJson(res, 501, { error: 'social not configured' });
        const social = deps.social;
        try {
          if (req.method === 'GET' && path === '/api/social/reddit') {
            const posts = await social.searchReddit({
              subreddit: url.searchParams.get('subreddit') ?? undefined,
              author: url.searchParams.get('author') ?? undefined,
              query: url.searchParams.get('q') ?? undefined,
              limit: Number(url.searchParams.get('limit') ?? '25') || 25,
            });
            return sendJson(res, 200, { posts });
          }
          if (req.method === 'GET' && path === '/api/social/x') {
            const target = url.searchParams.get('url') ?? url.searchParams.get('id') ?? '';
            if (!target) return sendJson(res, 400, { error: 'url か id が必要です' });
            const tweet = await social.lookupTweet(target);
            return sendJson(res, 200, { tweet });
          }
        } catch (err) {
          return sendJson(res, 502, { error: err instanceof Error ? err.message : String(err) });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- フィード（RSS リーダー） ---------- */
      if (path === '/api/feeds' || path.startsWith('/api/feeds/')) {
        if (!deps.feeds) return sendJson(res, 501, { error: 'feeds not configured' });
        const feeds = deps.feeds;
        const store = feeds.raw;
        if (req.method === 'GET' && path === '/api/feeds') {
          return sendJson(res, 200, { feeds: store.listFeeds(), totalUnread: store.totalUnread() });
        }
        // フィードの方向付け（brief、E2）: 生成記事のプロンプトへ反映される
        if (path === '/api/feeds/brief') {
          if (!deps.feedPrefs) return sendJson(res, 501, { error: 'feed prefs not configured' });
          if (req.method === 'GET') {
            return sendJson(res, 200, { brief: deps.feedPrefs.getBrief() });
          }
          if (req.method === 'PUT') {
            const body = await readJson(req);
            if (typeof body.brief !== 'string') {
              return sendJson(res, 400, { error: 'brief（文字列）が必要です' });
            }
            return sendJson(res, 200, { brief: deps.feedPrefs.setBrief(body.brief) });
          }
          return sendJson(res, 404, { error: 'not found' });
        }
        // 味覚学習の内訳（E2）
        if (req.method === 'GET' && path === '/api/feeds/taste') {
          if (!deps.feedPrefs) return sendJson(res, 501, { error: 'feed prefs not configured' });
          return sendJson(res, 200, { taste: deps.feedPrefs.tasteDetail() });
        }
        if (req.method === 'POST' && path === '/api/feeds') {
          const body = await readJson(req);
          if (typeof body.url !== 'string' || body.url === '') {
            return sendJson(res, 400, { error: 'url is required' });
          }
          try {
            const { feed, added } = await feeds.subscribe(body.url);
            return sendJson(res, 201, { feed, added });
          } catch (e) {
            return sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
          }
        }
        if (req.method === 'POST' && path === '/api/feeds/refresh') {
          const body = await readJson(req).catch((): Record<string, unknown> => ({}));
          if (typeof body.feedId === 'string' && body.feedId !== '') {
            return sendJson(res, 200, { results: [await feeds.refresh(body.feedId)] });
          }
          return sendJson(res, 200, { results: await feeds.refreshAll() });
        }
        if (req.method === 'POST' && path === '/api/feeds/import') {
          const body = await readJson(req);
          if (typeof body.opml !== 'string' || body.opml === '') {
            return sendJson(res, 400, { error: 'opml is required' });
          }
          return sendJson(res, 200, await feeds.importOpml(body.opml));
        }
        if (req.method === 'GET' && path === '/api/feeds/opml') {
          const text = buildOpml(store.listFeeds());
          res.writeHead(200, { 'content-type': 'text/x-opml; charset=utf-8' });
          res.end(text);
          return;
        }
        if (req.method === 'GET' && path === '/api/feeds/items') {
          const filterParam = url.searchParams.get('filter');
          const filter =
            filterParam === 'unread' || filterParam === 'starred' || filterParam === 'later'
              ? filterParam
              : 'all';
          const items = store.listItems({
            feedId: url.searchParams.get('feedId') ?? undefined,
            filter,
            limit: Number(url.searchParams.get('limit') ?? '50') || 50,
          });
          // 一覧では本文を返さない（摘要のみ）
          return sendJson(res, 200, { items: items.map(({ content: _c, ...rest }) => rest) });
        }
        if (req.method === 'POST' && path === '/api/feeds/read-all') {
          const body = await readJson(req).catch((): Record<string, unknown> => ({}));
          store.markAllRead(typeof body.feedId === 'string' ? body.feedId : undefined);
          return sendJson(res, 200, { ok: true, totalUnread: store.totalUnread() });
        }
        if (req.method === 'GET' && path === '/api/feeds/recommendations') {
          // おすすめ: 記憶・目標・スター記事・Vault 興味プロファイルから興味語を集め、
          // 未読記事のタイトル/摘要との一致でスコアリングする（LLM は使わない）。
          // E2: 反応から学習した味覚（正の語を優先混入、否定語は減点）も反映し、
          // 理由に「学習: 語」「除外: 語」として内訳を表示する
          const taste = deps.feedPrefs
            ? deps.feedPrefs.taste()
            : { positive: [] as string[], negative: [] as string[] };
          const baseTerms = computeInterestTerms({
            memory: deps.memory
              ? deps.memory.store.list({ status: 'active' }).map((m) => ({ subject: m.subject, content: m.content }))
              : [],
            goalTitles: deps.goals ? (deps.goals.list() as { title: string }[]).map((g) => g.title) : [],
            starredTitles: store.listItems({ filter: 'starred', limit: 50 }).map((i) => i.title),
          });
          const terms = mergeLearnedTerms(baseTerms, taste);
          const scored = store
            .listItems({ filter: 'unread', limit: 200 })
            .map((item) => {
              const { score, reasons } = scoreWithTaste(item.title, item.summary ?? '', terms, taste);
              const { content: _c, ...rest } = item;
              return { item: rest, score, reasons };
            })
            .filter((s) => s.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 20)
            .map(({ item, reasons }) => ({ ...item, reasons }));
          return sendJson(res, 200, { items: scored, terms });
        }
        const feedIdMatch = path.match(/^\/api\/feeds\/([^/]+)$/);
        if (req.method === 'PATCH' && feedIdMatch) {
          const body = await readJson(req);
          const category =
            typeof body.category === 'string' ? body.category.trim().slice(0, 40) : null;
          // eslint-disable-next-line no-control-regex
          if (category === null || /[\u0000-\u001f]/.test(category)) {
            return sendJson(res, 400, { error: 'カテゴリが不正です' });
          }
          const feed = store.setCategory(decodeURIComponent(feedIdMatch[1]), category);
          if (!feed) return sendJson(res, 404, { error: 'feed not found' });
          return sendJson(res, 200, { feed });
        }
        if (req.method === 'DELETE' && feedIdMatch) {
          const done = store.removeFeed(decodeURIComponent(feedIdMatch[1]));
          if (!done) return sendJson(res, 404, { error: 'feed not found' });
          return sendJson(res, 200, { ok: true });
        }
        const itemMatch = path.match(/^\/api\/feeds\/items\/([^/]+)$/);
        if (req.method === 'GET' && itemMatch) {
          const item = store.getItem(decodeURIComponent(itemMatch[1]));
          if (!item) return sendJson(res, 404, { error: 'item not found' });
          return sendJson(res, 200, { item });
        }
        const itemStateMatch = path.match(/^\/api\/feeds\/items\/([^/]+)\/state$/);
        if (req.method === 'POST' && itemStateMatch) {
          const body = await readJson(req);
          const before = store.getItem(decodeURIComponent(itemStateMatch[1]));
          const item = store.updateItem(decodeURIComponent(itemStateMatch[1]), {
            read: typeof body.read === 'boolean' ? body.read : undefined,
            starred: typeof body.starred === 'boolean' ? body.starred : undefined,
            later: typeof body.later === 'boolean' ? body.later : undefined,
            dismissed: typeof body.dismissed === 'boolean' ? body.dismissed : undefined,
          });
          if (!item) return sendJson(res, 404, { error: 'item not found' });
          // 味覚学習（E2）: 状態変化を反応として還流させる
          if (deps.feedPrefs && before) {
            if (body.starred === true && !before.starred) deps.feedPrefs.recordReaction(item.title, 'star');
            if (body.starred === false && before.starred) deps.feedPrefs.unrecordStar(item.title);
            if (body.read === true && !before.read) deps.feedPrefs.recordReaction(item.title, 'read');
            if (body.dismissed === true && !before.dismissed) {
              deps.feedPrefs.recordReaction(item.title, 'not-interested');
            }
          }
          return sendJson(res, 200, { item });
        }
        // 反応の明示記録（E2）: 「この記事について聞く」等の能動的反応を味覚へ還流させる
        const itemReactionMatch = path.match(/^\/api\/feeds\/items\/([^/]+)\/reaction$/);
        if (req.method === 'POST' && itemReactionMatch) {
          const item = store.getItem(decodeURIComponent(itemReactionMatch[1]));
          if (!item) return sendJson(res, 404, { error: 'item not found' });
          const body = await readJson(req).catch((): Record<string, unknown> => ({}));
          if (body.type === 'ask' && deps.feedPrefs) {
            deps.feedPrefs.recordReaction(item.title, 'ask');
          }
          return sendJson(res, 200, { ok: true });
        }
        const itemSummaryMatch = path.match(/^\/api\/feeds\/items\/([^/]+)\/summary$/);
        if (req.method === 'POST' && itemSummaryMatch) {
          const item = store.getItem(decodeURIComponent(itemSummaryMatch[1]));
          if (!item) return sendJson(res, 404, { error: 'item not found' });
          if (item.aiSummary) return sendJson(res, 200, { item });
          const result = await deps.router.route({
            messages: [
              {
                role: 'user',
                content:
                  `次の記事を日本語で3行以内に要約してください。要約文だけを返してください。\n\nタイトル: ${item.title}\n\n${(item.content || item.summary).slice(0, 3000)}`,
              },
            ],
          });
          const updated = store.updateItem(item.id, { aiSummary: result.response.text.trim() });
          return sendJson(res, 200, { item: updated });
        }
        const explainPrompt = (item: { title: string; content: string; summary: string }) =>
          '次の記事を日本語で「解説」してください。要約ではなく、読み解きです。次の構成で、全体で500〜900字程度にしてください。\n' +
          '## 背景 （この話題の前提・経緯）\n## 要点 （重要な事実を箇条書き）\n## なぜ注目か （影響・今後の見通し）\n## 用語メモ （難しい用語があれば簡潔に。なければ省略）\n\n' +
          `タイトル: ${item.title}\n\n${(item.content || item.summary).slice(0, 4000)}`;
        const itemExplainMatch = path.match(/^\/api\/feeds\/items\/([^/]+)\/explain$/);
        if (req.method === 'POST' && itemExplainMatch) {
          const item = store.getItem(decodeURIComponent(itemExplainMatch[1]));
          if (!item) return sendJson(res, 404, { error: 'item not found' });
          const body = await readJson(req).catch((): Record<string, unknown> => ({}));
          if (item.aiExplain && body.force !== true) {
            return sendJson(res, 200, { item });
          }
          const result = await deps.router.route({
            messages: [{ role: 'user', content: explainPrompt(item) }],
          });
          const updated = store.updateItem(item.id, { aiExplain: result.response.text.trim() });
          return sendJson(res, 200, { item: updated });
        }
        if (req.method === 'POST' && path === '/api/feeds/explain-interesting') {
          // 気になる記事（スター/後で読む）の解説をまとめて作成・更新する
          const body = await readJson(req).catch((): Record<string, unknown> => ({}));
          const limit = Math.min(Math.max(Number(body.limit ?? 8) || 8, 1), 20);
          const targets = [
            ...store.listItems({ filter: 'starred', limit: 50 }),
            ...store.listItems({ filter: 'later', limit: 50 }),
          ]
            .filter((v, i, a) => a.findIndex((x) => x.id === v.id) === i)
            .filter((i) => !i.aiExplain)
            .slice(0, limit);
          let explained = 0;
          for (const item of targets) {
            try {
              const result = await deps.router.route({
                messages: [{ role: 'user', content: explainPrompt(item) }],
              });
              store.updateItem(item.id, { aiExplain: result.response.text.trim() });
              explained++;
            } catch { /* 個別の失敗は件数に数えず続行する */ }
          }
          return sendJson(res, 200, { explained, remaining: targets.length - explained });
        }
        const itemVaultMatch = path.match(/^\/api\/feeds\/items\/([^/]+)\/to-vault$/);
        if (req.method === 'POST' && itemVaultMatch) {
          if (!deps.brain) return sendJson(res, 501, { error: 'brain not configured' });
          const item = store.getItem(decodeURIComponent(itemVaultMatch[1]));
          if (!item) return sendJson(res, 404, { error: 'item not found' });
          // Vault の保存ルール（既存の自動記事と同じ）:
          // プライマリ Vault の 05-knowledge/booklets/daily-news/articles/ へ
          // YYYY-MM-DD-<slug>.md、frontmatter に title/tags、本文は要約/タイトル/リード/本文の構成
          const dateStr = new Date().toISOString().slice(0, 10);
          const relPath = `05-knowledge/booklets/daily-news/articles/${dateStr}-feed-${item.id.slice(0, 8)}.md`;
          const lead = item.aiExplain ?? item.aiSummary ?? item.summary ?? '';
          const noteBody = [
            '---',
            `title: "【解説】${item.title.replace(/"/g, '”')}"`,
            'tags: [daily-news, rss, status-ok]',
            `date: ${dateStr}`,
            `source: ${item.link}`,
            '---',
            '',
            `【解説】${lead.slice(0, 300)}`,
            '',
            `**タイトル：${item.title}**`,
            '',
            `**出典：** ${item.feedTitle ?? 'フィード'} ${item.link}`,
            '',
            '**本文：**',
            (item.content || item.summary || '').slice(0, 6000),
            '',
          ].join('\n');
          const note = (await deps.brain.createNote(relPath, noteBody, {
            overwrite: true,
          })) as { path: string; vault?: string };
          return sendJson(res, 200, { path: note.path, vault: note.vault });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- 長期記憶（MEMORY-DESIGN） ---------- */
      if (path === '/api/memory' || path.startsWith('/api/memory/')) {
        if (!deps.memory) return sendJson(res, 501, { error: 'memory not configured' });
        const memory = deps.memory;
        const store = memory.store;
        if (req.method === 'GET' && path === '/api/memory/stats') {
          return sendJson(res, 200, { stats: store.stats() });
        }
        // 人物ページ（E2）: 正本は長期記憶。人物ごとに記憶・関連会話・ゴール・追跡対象を集約する
        if (req.method === 'GET' && path === '/api/memory/people') {
          const all = store.list({ status: 'active' });
          return sendJson(res, 200, { people: listPeople(all) });
        }
        const personMatch = path.match(/^\/api\/memory\/people\/(.+)$/);
        if (req.method === 'GET' && personMatch) {
          const name = decodeURIComponent(personMatch[1]);
          const all = store.list({ status: 'active' });
          if (!all.some((m) => m.kind === 'person' && m.subject === name)) {
            return sendJson(res, 404, { error: 'person not found' });
          }
          const conversations = deps.sessions
            ? deps.sessions.search(name, 10).map((h) => ({
                sessionId: h.sessionId,
                title: h.title,
                snippet: h.snippet,
                ts: h.ts,
              }))
            : [];
          const detail = buildPersonDetail({
            name,
            memories: all,
            conversations,
            goals: deps.goals
              ? (deps.goals.list() as { id: string; title: string; description: string; status: string }[])
              : [],
            trackedItems:
              deps.goals && deps.goals.listTracked
                ? (
                    deps.goals.listTracked() as {
                      id: string;
                      title: string;
                      detail: string;
                      status: string;
                      dueAt: number | null;
                    }[]
                  ).map((t) => ({
                    id: t.id,
                    title: t.title,
                    detail: t.detail,
                    status: t.status,
                    dueAt: t.dueAt,
                  }))
                : [],
          });
          return sendJson(res, 200, { person: detail });
        }
        if (req.method === 'GET' && path === '/api/memory') {
          const kindParam = url.searchParams.get('kind');
          const statusParam = url.searchParams.get('status');
          const memories = store.list({
            q: url.searchParams.get('q') ?? undefined,
            kind: isMemoryKind(kindParam) ? kindParam : undefined,
            status:
              statusParam === 'active' || statusParam === 'superseded' || statusParam === 'archived'
                ? statusParam
                : undefined,
          });
          return sendJson(res, 200, { memories });
        }
        if (req.method === 'POST' && path === '/api/memory') {
          const body = await readJson(req);
          if (!isMemoryKind(body.kind)) return sendJson(res, 400, { error: 'invalid kind' });
          const subject = typeof body.subject === 'string' ? body.subject.trim() : '';
          const content = typeof body.content === 'string' ? body.content.trim() : '';
          if (!subject || !content) {
            return sendJson(res, 400, { error: 'subject and content are required' });
          }
          try {
            const created = await memory.createManual({
              kind: body.kind,
              subject,
              content,
              salience: typeof body.salience === 'number' ? body.salience : undefined,
              pinned: body.pinned === true,
            });
            return sendJson(res, 201, { memory: created });
          } catch (err) {
            // 決定的ゲート却下（進捗・一時状態）は 500 ではなく 422 で返す
            if (isMemoryGateRejectedError(err)) {
              return sendJson(res, 422, {
                error: 'memory gate rejected: progress/transient content is not stored as long-term memory',
                code: 'memory_gate_rejected',
                gate: { rule: err.verdict.rule, category: err.verdict.category, reason: err.verdict.reason },
              });
            }
            throw err;
          }
        }
        if (req.method === 'GET' && path === '/api/memory/proposals') {
          const statusParam = url.searchParams.get('status');
          const status =
            statusParam === 'pending' || statusParam === 'approved' || statusParam === 'rejected'
              ? statusParam
              : undefined;
          return sendJson(res, 200, { proposals: store.listProposals(status) });
        }
        if (req.method === 'GET' && path === '/api/memory/auto-approvals') {
          // 案B 半自動化で自動確定した記憶の一覧（事後確認用）。取り消しは
          // 既存の POST /api/memory/:id/forget を使う。
          const autoApprovals = store.listAutoApprovals().map((row) => {
            const memory = store.get(row.memoryId);
            return {
              ...row,
              subject: memory?.subject,
              kind: memory?.kind,
              status: memory?.status,
            };
          });
          return sendJson(res, 200, { autoApprovals });
        }
        const proposalMatch = path.match(/^\/api\/memory\/proposals\/(.+)\/decide$/);
        if (req.method === 'POST' && proposalMatch) {
          const body = await readJson(req);
          const edits =
            typeof body.edits === 'object' && body.edits !== null
              ? (body.edits as Record<string, unknown>)
              : undefined;
          const result = await memory.decideProposal(
            decodeURIComponent(proposalMatch[1]),
            body.approved === true,
            edits
              ? {
                  kind: isMemoryKind(edits.kind) ? edits.kind : undefined,
                  subject: typeof edits.subject === 'string' ? edits.subject : undefined,
                  content: typeof edits.content === 'string' ? edits.content : undefined,
                  salience: typeof edits.salience === 'number' ? edits.salience : undefined,
                }
              : undefined,
          );
          if (!result) return sendJson(res, 404, { error: 'proposal not found' });
          return sendJson(res, 200, result);
        }
        if (req.method === 'POST' && path === '/api/memory/extract') {
          const body = await readJson(req);
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          if (!sessionId) return sendJson(res, 400, { error: 'sessionId is required' });
          const result = await memory.extractFromSession(sessionId, { force: true });
          return sendJson(res, 200, result);
        }
        if (req.method === 'POST' && path === '/api/memory/import') {
          const body = await readJson(req);
          if (typeof body.text === 'string') {
            const converted = detectAndConvertImport(body.text);
            const result = await memory.importText(converted?.text ?? body.text);
            return sendJson(res, result.error ? 400 : 200, converted ? { ...result, format: converted.format } : result);
          }
          const sessionIds = Array.isArray(body.sessionIds)
            ? body.sessionIds.filter((v): v is string => typeof v === 'string')
            : undefined;
          const results = await memory.importSessions(sessionIds);
          return sendJson(res, 200, { results });
        }
        if (req.method === 'POST' && path === '/api/memory/import-text') {
          const body = await readJson(req);
          const text = typeof body.text === 'string' ? body.text : '';
          const converted = detectAndConvertImport(text);
          const result = await memory.importText(converted?.text ?? text);
          return sendJson(res, result.error ? 400 : 200, converted ? { ...result, format: converted.format } : result);
        }
        if (req.method === 'POST' && path === '/api/memory/import-zip') {
          const body = await readJson(req);
          const zipBase64 = typeof body.zipBase64 === 'string' ? body.zipBase64 : '';
          if (!zipBase64) return sendJson(res, 400, { error: 'zipBase64 が必要です' });
          try {
            const extracted = extractZipText(zipBase64);
            const result = await memory.importText(extracted.text);
            return sendJson(res, result.error ? 400 : 200, {
              ...result,
              files: extracted.files,
              skipped: extracted.skipped,
            });
          } catch (err) {
            return sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
          }
        }
        if (req.method === 'POST' && path === '/api/memory/mirror/rebuild') {
          const mirrored = await memory.rebuildMirror();
          return sendJson(res, 200, { mirrored });
        }
        const memoryMatch = path.match(/^\/api\/memory\/(.+)$/);
        if (req.method === 'PATCH' && memoryMatch) {
          const body = await readJson(req);
          try {
          const updated = await memory.update(decodeURIComponent(memoryMatch[1]), {
            content: typeof body.content === 'string' ? body.content : undefined,
            subject: typeof body.subject === 'string' ? body.subject : undefined,
            kind: isMemoryKind(body.kind) ? body.kind : undefined,
            salience: typeof body.salience === 'number' ? body.salience : undefined,
            pinned: typeof body.pinned === 'boolean' ? body.pinned : undefined,
            status:
              body.status === 'active' || body.status === 'archived' || body.status === 'superseded'
                ? body.status
                : undefined,
          });
          if (!updated) return sendJson(res, 404, { error: 'memory not found' });
          return sendJson(res, 200, { memory: updated });
          } catch (err) {
            if (isMemoryGateRejectedError(err)) {
              return sendJson(res, 422, {
                error: 'memory gate rejected: progress/transient content is not stored as long-term memory',
                code: 'memory_gate_rejected',
                gate: { rule: err.verdict.rule, category: err.verdict.category, reason: err.verdict.reason },
              });
            }
            throw err;
          }
        }
        const forgetMatch = path.match(/^\/api\/memory\/([^/]+)\/forget$/);
        if (req.method === 'POST' && forgetMatch) {
          // 完全な忘却: 本体・ミラー削除に加え、同内容が今後も再提案されないようにする
          const forgotten = await memory.forget(decodeURIComponent(forgetMatch[1]));
          if (!forgotten) return sendJson(res, 404, { error: 'memory not found' });
          return sendJson(res, 200, { forgotten: true });
        }
        if (req.method === 'DELETE' && memoryMatch) {
          const removed = await memory.remove(decodeURIComponent(memoryMatch[1]));
          if (!removed) return sendJson(res, 404, { error: 'memory not found' });
          return sendJson(res, 200, { deleted: true });
        }
        return sendJson(res, 404, { error: 'not found' });
      }
      /* ---------- 第2の脳（Obsidian Vault） ---------- */
      // ?vault=<name> は読み取り系の修飾子。未指定時は全Vault横断（単一Vault時は従来どおり）。
      // 存在しない Vault 名は brain 側が UnknownVaultError を投げ、ここで 400 に変換する。
      if (path === '/api/brain/vaults' && req.method === 'GET') {
        if (!deps.brain) return sendJson(res, 501, { error: 'brain not configured' });
        return sendJson(res, 200, {
          vaults: deps.brain.vaultNames?.() ?? [],
          primary: deps.brain.primaryVaultName?.() ?? null,
        });
      }
      if (path === '/api/brain/search' && req.method === 'GET') {
        if (!deps.brain) return sendJson(res, 501, { error: 'brain not configured' });
        const q = url.searchParams.get('q') ?? '';
        const limitRaw = Number(url.searchParams.get('limit') ?? 10);
        const vault = url.searchParams.get('vault') ?? undefined;
        const type = url.searchParams.get('type') ?? undefined;
        const status = url.searchParams.get('status') ?? undefined;
        try {
          const hits = await deps.brain.search(q, {
            limit: Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 10,
            vault,
            type,
            status,
          });
          return sendJson(res, 200, { hits });
        } catch (err) {
          if (isBrainRequestError(err)) return sendJson(res, 400, { error: (err as Error).message });
          throw err;
        }
      }
      if (path === '/api/brain/notes' && req.method === 'GET') {
        if (!deps.brain) return sendJson(res, 501, { error: 'brain not configured' });
        const notePath = url.searchParams.get('path');
        const vault = url.searchParams.get('vault') ?? undefined;
        if (!notePath) {
          try {
            const notes = (await deps.brain.listNotes({ vault })) as Array<{
              path: string; title: string; tags: string[]; aliases: string[];
              created?: string; updated?: string; links: string[]; vault?: string;
            }>;
            // 一覧では本文を返さない（大規模 Vault では全文 × 件数が巨大になり応答が壊れるため）。
            // 本文は ?path= 指定の単体取得でのみ返す。
            const summaries = notes.map(
              ({ path, title, tags, aliases, created, updated, links, vault: noteVault }) => ({
                path, title, tags, aliases, created, updated, links, vault: noteVault,
              }),
            );
            return sendJson(res, 200, { notes: summaries, scan: deps.brain.lastScan ?? null });
          } catch (err) {
            if (isBrainRequestError(err)) return sendJson(res, 400, { error: (err as Error).message });
            throw err;
          }
        }
        try {
          const note = await deps.brain.getNote(notePath, { vault });
          if (!note) return sendJson(res, 404, { error: 'note not found' });
          return sendJson(res, 200, { note });
        } catch (err) {
          if (isBrainRequestError(err)) {
            return sendJson(res, 400, { error: (err as Error).message });
          }
          throw err;
        }
      }
      if (path === '/api/brain/context' && req.method === 'POST') {
        if (!deps.brain) return sendJson(res, 501, { error: 'brain not configured' });
        const body = await readJson(req);
        const task = String(body.task ?? '');
        if (!task) return sendJson(res, 400, { error: 'task is required' });
        try {
          const pack = await deps.brain.buildContextPack(task, {
            maxNotes: typeof body.maxNotes === 'number' ? body.maxNotes : undefined,
            maxTokens: typeof body.maxTokens === 'number' ? body.maxTokens : undefined,
            vault: typeof body.vault === 'string' ? body.vault : undefined,
          });
          return sendJson(res, 200, { pack });
        } catch (err) {
          if (isBrainRequestError(err)) return sendJson(res, 400, { error: (err as Error).message });
          throw err;
        }
      }
      if (path === '/api/brain/graph' && req.method === 'GET') {
        if (!deps.brain) return sendJson(res, 501, { error: 'brain not configured' });
        if (!deps.brain.graph) return sendJson(res, 501, { error: 'graph not supported' });
        const vault = url.searchParams.get('vault') ?? undefined;
        try {
          // ?summary=1: 件数だけの軽量応答（大規模 Vault では全エッジ返却が成立しない）
          if (url.searchParams.get('summary') && deps.brain.graphSummary) {
            const summary = await deps.brain.graphSummary(vault);
            return sendJson(res, 200, {
              vault: vault ?? deps.brain.primaryVaultName?.() ?? null,
              summary,
            });
          }
          // エッジは既定 2000 件で打ち切り、総数と truncated を併せて返す
          const limitRaw = Number(url.searchParams.get('limit') ?? 2000);
          const edgeLimit = Number.isFinite(limitRaw) && limitRaw >= 0
            ? Math.min(limitRaw, 20000)
            : 2000;
          const graph = await deps.brain.graph(vault, { edgeLimit });
          return sendJson(res, 200, {
            vault: vault ?? deps.brain.primaryVaultName?.() ?? null,
            graph,
          });
        } catch (err) {
          if (isBrainRequestError(err)) return sendJson(res, 400, { error: (err as Error).message });
          throw err;
        }
      }
      // 書き込みは承認ゲート経由のみ（202 pending → 承認後の再送で初めて実行、fail-closed）
      if (path === '/api/brain/notes' && req.method === 'POST') {
        if (!deps.brain) return sendJson(res, 501, { error: 'brain not configured' });
        const body = await readJson(req);
        const notePath = String(body.path ?? '');
        if (!notePath) return sendJson(res, 400, { error: 'path is required' });
        const vaultReject = rejectNonPrimaryWriteVault(deps, body);
        if (vaultReject) return sendJson(res, vaultReject.status, vaultReject.body);
        const outcome = await gate.requestExecution(
          'brain.note.create',
          { path: notePath, content: String(body.content ?? ''), overwrite: body.overwrite === true },
          body.approvalId as string | undefined,
        );
        return sendJson(res, outcome.status, outcome.body);
      }
      if (path === '/api/brain/daily' && req.method === 'POST') {
        if (!deps.brain) return sendJson(res, 501, { error: 'brain not configured' });
        const body = await readJson(req);
        const entry = String(body.entry ?? body.text ?? '');
        if (!entry) return sendJson(res, 400, { error: 'entry is required' });
        const vaultReject = rejectNonPrimaryWriteVault(deps, body);
        if (vaultReject) return sendJson(res, vaultReject.status, vaultReject.body);
        const outcome = await gate.requestExecution(
          'brain.note.appendDaily',
          {
            entry,
            date: typeof body.date === 'string' ? body.date : undefined,
            folder: typeof body.folder === 'string' ? body.folder : undefined,
          },
          body.approvalId as string | undefined,
        );
        return sendJson(res, outcome.status, outcome.body);
      }
      if (req.method === 'GET' && path === '/api/tools') {
        return sendJson(res, 200, { tools: gate.listTools() });
      }
      if (req.method === 'POST' && path === '/api/tools/execute') {
        const body = await readJson(req);
        const tool = String(body.tool ?? '');
        if (!tool) return sendJson(res, 400, { error: 'tool is required' });
        // E4: 背景実行・スコープ（成果物別/ジョブ別）付きの実行では権限判定に文脈を渡す
        const scopeRaw = body.scope as { type?: unknown; id?: unknown } | undefined;
        const context = {
          background: body.background === true,
          scope:
            scopeRaw && (scopeRaw.type === 'artifact' || scopeRaw.type === 'job') && typeof scopeRaw.id === 'string'
              ? { type: scopeRaw.type as 'artifact' | 'job', id: scopeRaw.id }
              : undefined,
        };
        const outcome = await gate.requestExecution(
          tool,
          (body.args ?? {}) as Record<string, unknown>,
          body.approvalId as string | undefined,
          context,
        );
        // C3: 直接実行もトレースへ残す（ターンに属さないため turnKey='direct'）
        if (deps.toolTrace) {
          try {
            const b = outcome.body as { executed?: unknown; result?: unknown; error?: unknown; approvalId?: unknown };
            deps.toolTrace.record({
              sessionId: null,
              turnKey: 'direct',
              seq: 0,
              tool,
              args: body.args ?? {},
              status:
                outcome.status === 200 && b.executed === true
                  ? 'executed'
                  : outcome.status === 202
                    ? 'pending'
                    : 'error',
              preview:
                b.executed === true
                  ? JSON.stringify(b.result ?? null).slice(0, 200)
                  : typeof b.error === 'string'
                    ? b.error
                    : `status ${outcome.status}`,
              approvalId: typeof b.approvalId === 'string' ? b.approvalId : undefined,
            });
          } catch { /* トレース記録の失敗で実行結果を変えない */ }
        }
        return sendJson(res, outcome.status, outcome.body);
      }
      /* ---------- ツール呼び出しトレース（C3） ---------- */
      if (req.method === 'GET' && path === '/api/tool-trace/recent') {
        if (!deps.toolTrace) return sendJson(res, 501, { error: 'tool trace not configured' });
        const limitRaw = Number(url.searchParams.get('limit') ?? 20);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, limitRaw), 100) : 20;
        return sendJson(res, 200, { turns: deps.toolTrace.listTurns(limit) });
      }
      if (req.method === 'GET' && path === '/api/tool-trace') {
        if (!deps.toolTrace) return sendJson(res, 501, { error: 'tool trace not configured' });
        const sessionId = url.searchParams.get('sessionId') ?? '';
        if (!sessionId) return sendJson(res, 400, { error: 'sessionId is required' });
        const limitRaw = Number(url.searchParams.get('limit') ?? 200);
        const limit = Number.isFinite(limitRaw) ? Math.min(Math.max(1, limitRaw), 1000) : 200;
        return sendJson(res, 200, { traces: deps.toolTrace.listBySession(sessionId, limit) });
      }
      if (req.method === 'GET' && path === '/api/approvals') {
        return sendJson(res, 200, { approvals: gate.list() });
      }
      if (req.method === 'GET' && path === '/api/approvals/grants') {
        return sendJson(res, 200, { grants: gate.listGrants() });
      }
      if (req.method === 'POST' && path === '/api/approvals/grants') {
        const body = await readJson(req);
        const tool = typeof body.tool === 'string' ? body.tool.trim() : '';
        if (!tool || tool.length > 80) {
          return sendJson(res, 400, { error: 'tool is required' });
        }
        const ttlHours =
          body.ttlHours === null || body.ttlHours === undefined
            ? null
            : Number(body.ttlHours);
        if (ttlHours !== null && (!Number.isFinite(ttlHours) || ttlHours <= 0 || ttlHours > 24 * 365)) {
          return sendJson(res, 400, { error: 'ttlHours が不正です' });
        }
        const grant = gate.grant(tool, ttlHours === null ? null : ttlHours * 3_600_000);
        return sendJson(res, 201, { grant });
      }
      const grantMatch = path.match(/^\/api\/approvals\/grants\/(.+)$/);
      if (req.method === 'DELETE' && grantMatch) {
        if (!gate.revokeGrant(decodeURIComponent(grantMatch[1]))) {
          return sendJson(res, 404, { error: 'grant not found' });
        }
        return sendJson(res, 200, { deleted: true });
      }
      const approvalMatch = path.match(/^\/api\/approvals\/(.+)$/);
      if (req.method === 'GET' && approvalMatch) {
        const rec = gate.get(decodeURIComponent(approvalMatch[1]));
        if (!rec) return sendJson(res, 404, { error: 'approval not found' });
        return sendJson(res, 200, { approval: rec });
      }
      if (req.method === 'POST' && approvalMatch) {
        const body = await readJson(req);
        const approvalId = decodeURIComponent(approvalMatch[1]);
        const actor = typeof body.actor === 'string' ? body.actor.trim().slice(0, 80) : undefined;
        const wasPending = gate.get(approvalId)?.status === 'pending';
        const rec = gate.decide(approvalId, body.approved === true, actor || undefined);
        if (!rec) return sendJson(res, 404, { error: 'approval not found' });
        // E1: 承認待ちで中断していた会話があれば、決定を契機に自動再開する。
        // 再開はバックグラウンドで行い、この応答はブロックしない。
        let resumeQueued = false;
        if (wasPending && rec.status === 'approved') {
          resumeQueued = Boolean(deps.sessions?.hasResume?.(approvalId));
          if (resumeQueued) {
            void resumeAfterApproval(approvalId).catch((err) => {
              console.warn('bantoh resume: background resume failed', err);
            });
          }
        } else if (wasPending && rec.status === 'rejected') {
          // 却下時は再開文脈を取り出して破棄し、会話に閉じた旨を残す
          const dropped = deps.sessions?.takeResume ? deps.sessions.takeResume(approvalId) : null;
          if (dropped) {
            try {
              deps.sessions?.append(dropped.sessionId, [
                {
                  role: 'assistant',
                  content: `「${rec.tool}」は却下されたため、実行しませんでした。`,
                },
              ]);
            } catch { /* 追記失敗は無視する */ }
          }
        }
        return sendJson(res, 200, { approval: rec, resumeQueued });
      }
      // API 以外の GET は Web UI の静的ファイルとして配信する（スマホ等からの利用経路）
      if (req.method === 'GET' && deps.webRoot && !path.startsWith('/api/')) {
        if (await serveStatic(res, deps.webRoot, path)) return;
      }
      return sendJson(res, 404, { error: 'not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });
  if (deps.jobs) {
    server.on('listening', () => deps.jobs!.start());
    server.on('close', () => deps.jobs!.stop());
  }
  // ターンの残骸掃除: 起動時は前プロセスの running を全て中断に確定し、
  // 以降は1分ごとに締切超過分を掃除する（宙に浮いた 👀 の収束も含む）。
  sweepOrphanedTurns(true);
  const turnSweepTimer = setInterval(() => sweepOrphanedTurns(false), 60_000);
  turnSweepTimer.unref?.();
  server.on('close', () => clearInterval(turnSweepTimer));
  return server;
}
