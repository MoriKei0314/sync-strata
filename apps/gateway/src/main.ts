import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildCandidates, HashChainAuditLog, loadConfig, type ProviderAdapter } from '@bantoh/core';
import { createProvider } from '@bantoh/providers';
import { TokenBudgetManager } from '@bantoh/budget';
import { Router, RuleBasedJudge } from '@bantoh/router';
import {
  DelegationEngine, SqliteBoardStore, SqliteTaskQueue,
  type BoardSnapshot, type TaskQueue,
} from '@bantoh/delegation';
import { createBrainFromEnv } from '@bantoh/second-brain';
import { MemoryStore, isMemoryGateRejectedError } from '@bantoh/memory';
import { createMemoryTools, MemoryService } from './memory.js';
import { createConnectorServiceFromEnv } from './connectors.js';
import { createBuiltinToolsFromEnv, resolveDevRoot } from './tools.js';
import { resolveApprovedPushFiles } from './github-tree.js';
import { createFeedServiceFromEnv, createFeedTools } from './feeds.js';
import { createExternalUsageFromEnv, createRouterQuotaProvider, createUsageTools } from './usage.js';
import { GENERATED_FEED_URL, REDDIT_MIXED_FEED_URL, X_MIXED_FEED_URL } from '@bantoh/feeds';
import { readWeb } from '@bantoh/tools';
import { computeInterestTerms, mergeLearnedTerms, scoreWithTaste } from './interests.js';
import { IdeaStore } from './ideas.js';
import { HookService, HookStore } from './hooks.js';
import { ProactiveGate, wrapProactiveNotifier } from './proactive.js';
import { FeedPrefsStore } from './taste.js';
import { CliWorkerRunner, cliWorkerConfigFromEnv, parseCliWorker } from './cli-workers.js';

/**
 * 共有台帳（ブラックボード）のスナップショットを、ワーカーのプロンプトへ
 * 注入する短いダイジェストへ整形する。自分のタスク分は除き、長さも制限する。
 */
export function formatBoardDigest(board: BoardSnapshot, selfTaskId: string): string {
  const facts = board.facts.filter((f) => f.sourceTaskId !== selfTaskId).slice(-12);
  const openTodos = board.todos.filter((t) => t.status !== 'done').slice(0, 12);
  if (facts.length === 0 && openTodos.length === 0) return '';
  // 第7波（P1-1）: 台帳の「事実」は他ワーカーの成果テキストそのものであり、
  // 検証済みとは限らない。「事実」と明記して渡すと、受け取ったワーカーが
  // 未検証の進捗報告を既成事実として扱い、虚偽の連鎖を生む（Hermes の
  // 非同期返却文言が捏造を誘発した教訓）。「報告」と明示し、注意を添える。
  const lines: string[] = ['[共有台帳] 同じ委任ツリーの途中経過（他ワーカーの報告）:'];
  for (const f of facts) {
    lines.push(`- 報告（${f.sourceTaskId} / ${f.sourceRole}）: ${f.statement.slice(0, 300)}`);
  }
  for (const t of openTodos) {
    lines.push(`- 共有ToDo[${t.status}] ${t.title}（担当: ${t.assigneeTaskId ?? '未定'}）`);
  }
  lines.push(
    '上記は他ワーカーの報告であり、検証済みの事実とは限りません。鵜呑みにせず、自分の担当分は実状態を確認してから進め、報告と実状態が矛盾する場合は実状態を優先してください。',
  );
  return lines.join('\n').slice(0, 2000);
}

/**
 * 統合ステップ（F1 修正）: engine が子の成果を構造化ペイロード
 * （task.integration）として渡してきた場合に、元のタスク指示へ付ける
 * 統合指示の節を組み立てる。子の成果が統合入力の正であり、台帳ダイジェストは
 * 補助。ペイロードが無ければ空文字（初回実行と等価）。
 */
export function formatIntegrationSection(task: import('@bantoh/delegation').DelegationTask): string {
  const integration = task.integration;
  if (!integration || integration.children.length === 0) return '';
  const lines: string[] = [
    '[統合ステップ] あなたは上記のタスクの担当者です。配下の子タスクは全て終了しました。',
    '最初の実行であなたが出した文章は下書きです。以下に示す子タスクの成果を統合し、元のタスクに対する最終成果を出力してください。',
    '- 子の成果に書かれていない事実を捏造しないこと。',
    '- 失敗した子タスクについては、最終成果の中でその旨と理由を明記すること。',
    '',
    '## 子タスクの成果',
  ];
  for (const child of integration.children) {
    lines.push(`### ${child.title}（状態: ${child.status}）`);
    if (child.result) {
      lines.push(child.result);
    } else if (child.error) {
      lines.push(`（成果なし。理由: ${child.error}）`);
    } else {
      lines.push('（成果テキストなし）');
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}

/** タイトルが英語主体かどうか（翻訳対象の判定）。日本語が少しでも多ければ対象外 */
function looksEnglishTitle(title: string): boolean {
  const letters = (title.match(/[A-Za-z]/g) ?? []).length;
  const japanese = (title.match(/[\u3040-\u30ff\u4e00-\u9faf]/g) ?? []).length;
  return letters >= 8 && japanese <= 2;
}
import { createGatewayServer, logTurnEvent } from './server.js';
import { ToolTraceStore } from './tool-trace.js';
import { createJudgeFromEnv, startJudgeWarmup } from './judge.js';
import { SessionStore } from './sessions.js';
import { createTurnStepRecorder } from './turn-steps.js';
import { createNotifier } from './notify.js';
import { createWebPushService } from './webpush.js';
import { approvalTtlFromEnv, defaultIsDangerousTool } from './approval.js';
import { buildPersonaSystemMessage, PersonaStore } from './persona.js';
import { fetchWeb } from '@bantoh/tools';
import { JobService, JobStore } from './jobs.js';
import { composeEdition } from './edition.js';
import { maintainPersonPages } from './person-pages.js';
import { deliverNextTip } from './tips.js';
import {
  ArtifactStore,
  normalizeArtifactKind,
  validateArtifactContent,
  validateArtifactTitle,
} from './artifacts.js';
import type { ToolExecutor } from './types.js';
import { GoalStore } from './goals.js';
import { MAX_INSTRUCTIONS_CHARS, SkillStore, validateSkillName } from './skills.js';
import { createMediaService } from './media.js';
import {
  buildPodcastArtifactHtml,
  buildPodcastScriptPrompt,
  parsePodcastScript,
  synthesizePodcast,
} from './podcast.js';
import {
  createSocialService,
  createXLikesService,
  externalLinks,
  parseTweetId,
  parseXSession,
  X_SESSION_DEFAULT_PATH,
  type XSessionConfig,
} from './social.js';
import { createXAccountStoreFromEnv } from './x-accounts.js';
import {
  createGitHubFromEnv,
  validateBranchName,
  validateCommitMessage,
  validateGitHubQuery,
  validateRepoPath,
  validateRepoSlug,
  validateWorkflowId,
} from './github.js';
import { createYouTubeFromEnv } from './youtube.js';
import { readFileSync } from 'node:fs';
import { createBrowserToolsFromEnv, currentBrowserPagePort, resolveBrowserExecutable } from './browser.js';
import { createBrowserSubmitter } from './purchase-submitter.js';
import { createVaultStoreFromEnv } from './vault.js';
import { createCustomConnectorTools, CustomConnectorStore } from './custom-connectors.js';
import { E4Store, isContributorModel, isNonConversationalModel } from './e4.js';
import { E6Store, createSmartHomeTools } from './e6.js';
import { createPaymentMethodStoreFromEnv } from './payments.js';
import {
  PurchaseService, PurchaseStore, createPurchaseTools, recheckDelaysFromEnv,
} from './purchase.js';
import { createMailServiceFromEnv, createMailTools } from './mail.js';
import { createPageTools, PageStore } from './pages.js';
import { SlackService } from './slack.js';
import { createSessionTools } from './session-tools.js';
import { createJobAdminTools } from './job-admin-tools.js';
import { createHostToolsFromEnv } from './host-executor.js';
import { createDbToolsFromEnv } from './db-query.js';

/**
 * 実運用エントリポイント。設定ファイル（BANTOH_CONFIG、既定 ./bantoh.config.json）から
 * 接続を読み、ルーター・台帳・委任を配線して HTTP サーバーを起動する。
 * APIキーは環境変数からのみ読む（設定ファイル・ログに残さない）。
 */
/** 2つの記憶本文を文単位で統合する（base に無い文だけを extra から足す） */
function mergeMemoryContents(base: string, extra: string): string {
  const sentences = extra
    .split(/(?<=[。．.!?！？])/)
    .map((s) => s.trim())
    .filter(Boolean);
  let out = base;
  for (const s of sentences) {
    if (!out.includes(s)) out += s;
  }
  return out;
}

/** 生成テキストの1行目（# 見出し）をタイトルとして分離する */
function splitTitleBody(text: string): { title: string; body: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const lines = trimmed.split('\n');
  const first = lines[0].replace(/^#+\s*/, '').trim();
  // 1行目が「〜します」「〜まとめます」のような作業宣言の文ならタイトルとして扱わない
  // （モデルが前置きを書いたケース。呼び出し側が元のタイトルへフォールバックする）
  const looksLikeSentence =
    first.length > 60 || /(ます|です|します|でしょう)。?$/.test(first);
  if (first && !looksLikeSentence && lines.length > 1) {
    return { title: first.slice(0, 120), body: lines.slice(1).join('\n').trim() || trimmed };
  }
  if (first && !looksLikeSentence) {
    return { title: first.slice(0, 120), body: trimmed };
  }
  return null;
}

/**
 * ルーターの時間管理（試行上限・無音上限・候補取得上限・route 上限）と
 * ローカル候補の短縮予算・出力上限、サーキットブレーカの環境変数上書き。
 * BANTOH_ATTEMPT_TIMEOUT_MS / BANTOH_FIRST_EVENT_TIMEOUT_MS / BANTOH_STREAM_IDLE_TIMEOUT_MS /
 * BANTOH_LIST_MODELS_TIMEOUT_MS / BANTOH_ROUTE_TIMEOUT_MS /
 * BANTOH_LOCAL_ATTEMPT_TIMEOUT_MS / BANTOH_LOCAL_FIRST_EVENT_TIMEOUT_MS /
 * BANTOH_LOCAL_SOLO_FIRST_EVENT_TIMEOUT_MS / BANTOH_LOCAL_SOLO_RETRY_DELAY_MS /
 * BANTOH_PIN_FIRST_EVENT_TIMEOUT_MS /
 * BANTOH_PIN_ATTEMPT_TIMEOUT_MS / BANTOH_PIN_ROUTE_TIMEOUT_MS /
 * BANTOH_LOCAL_MAX_OUTPUT_TOKENS / BANTOH_LOCAL_LIGHT_MAX_OUTPUT_TOKENS /
 * BANTOH_CODEX_ATTEMPT_TIMEOUT_MS / BANTOH_CODEX_FIRST_EVENT_TIMEOUT_MS /
 * BANTOH_CODEX_IDLE_TIMEOUT_MS /
 * BANTOH_CIRCUIT_FAILURE_THRESHOLD / BANTOH_CIRCUIT_COOLDOWN_MS。
 * 未設定・不正値（数値でない・0以下）のキーは含めない（設定ファイル／既定値が効く）。
 */
export function routerTimeoutOverridesFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, number> {
  const entries: [string, string][] = [
    ['attemptTimeoutMs', 'BANTOH_ATTEMPT_TIMEOUT_MS'],
    ['firstEventTimeoutMs', 'BANTOH_FIRST_EVENT_TIMEOUT_MS'],
    ['streamIdleTimeoutMs', 'BANTOH_STREAM_IDLE_TIMEOUT_MS'],
    ['listModelsTimeoutMs', 'BANTOH_LIST_MODELS_TIMEOUT_MS'],
    ['routeTimeoutMs', 'BANTOH_ROUTE_TIMEOUT_MS'],
    ['localAttemptTimeoutMs', 'BANTOH_LOCAL_ATTEMPT_TIMEOUT_MS'],
    ['localFirstEventTimeoutMs', 'BANTOH_LOCAL_FIRST_EVENT_TIMEOUT_MS'],
    ['localSoloFirstEventTimeoutMs', 'BANTOH_LOCAL_SOLO_FIRST_EVENT_TIMEOUT_MS'],
    ['localSoloRetryDelayMs', 'BANTOH_LOCAL_SOLO_RETRY_DELAY_MS'],
    ['pinFirstEventTimeoutMs', 'BANTOH_PIN_FIRST_EVENT_TIMEOUT_MS'],
    ['pinAttemptTimeoutMs', 'BANTOH_PIN_ATTEMPT_TIMEOUT_MS'],
    ['pinRouteTimeoutMs', 'BANTOH_PIN_ROUTE_TIMEOUT_MS'],
    ['localMaxOutputTokens', 'BANTOH_LOCAL_MAX_OUTPUT_TOKENS'],
    ['localLightMaxOutputTokens', 'BANTOH_LOCAL_LIGHT_MAX_OUTPUT_TOKENS'],
    ['codexAttemptTimeoutMs', 'BANTOH_CODEX_ATTEMPT_TIMEOUT_MS'],
    ['codexFirstEventTimeoutMs', 'BANTOH_CODEX_FIRST_EVENT_TIMEOUT_MS'],
    ['codexIdleTimeoutMs', 'BANTOH_CODEX_IDLE_TIMEOUT_MS'],
    ['circuitBreakerThreshold', 'BANTOH_CIRCUIT_FAILURE_THRESHOLD'],
    ['circuitBreakerCooldownMs', 'BANTOH_CIRCUIT_COOLDOWN_MS'],
  ];
  const out: Record<string, number> = {};
  for (const [key, envName] of entries) {
    const raw = env[envName];
    if (raw === undefined) continue;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) out[key] = Math.floor(n);
  }
  return out;
}

export function buildGatewayFromConfig(
  configPath = process.env.BANTOH_CONFIG ?? './bantoh.config.json',
  delegationQueue?: TaskQueue,
) {
  const config = loadConfig(configPath);
  const audit = new HashChainAuditLog();
  const providers = new Map<string, ProviderAdapter>();
  for (const conn of config.connections) {
    if (!conn.enabled) continue;
    providers.set(conn.id, createProvider(conn));
  }
  const budget = new TokenBudgetManager(process.env.BANTOH_BUDGET_DB ?? ':memory:');
  for (const conn of config.connections) {
    if (conn.quota?.tokenLimit) {
      budget.setWindowLimit(conn.id, null, conn.quota.windowHours, conn.quota.tokenLimit);
    }
  }
  // 判定層: BANTOH_JUDGE_URL があれば SystemOne（clef-flash）、無ければルールベース
  const judgeUrl = process.env.BANTOH_JUDGE_URL?.trim();
  console.log(
    judgeUrl
      ? `bantoh judge: systemone (model ${process.env.BANTOH_JUDGE_MODEL?.trim() || 'clef-flash'}) via ${judgeUrl}`
      : 'bantoh judge: rule-based',
  );
  const judge = createJudgeFromEnv();
  // ターンステップ記録（ルーターの段階トレース→ステップ変換）。
  // SessionStore の生成後に実体を差し込む遅延束縛の受け口
  let turnStepRecorder: ((event: string, fields: Record<string, unknown>) => void) | undefined;
  // 権限の細分化・アプリ設定（E4）: 学習オプトアウトはルーターの候補除外に直結させる
  const e4Store = new E4Store(process.env.BANTOH_PERMISSIONS_DB ?? './bantoh-permissions.sqlite');
  // E6（ルーム/紹介/注文/購入グラント/CAPTCHA/スマートホーム設定/単価）
  const e6Store = new E6Store(process.env.BANTOH_E6_DB ?? './bantoh-e6.sqlite');
  // 外部AIサービスの残量（クォータ）をルーターへ供給する。収集ファイルが
  // 無い・古い環境では quotaProvider は undefined を返し続け、ルーティングは
  // 従来どおり（残量要素は中立）動く。externalUsage は後段の usage.read
  // ツールと共用する。
  const externalUsage = createExternalUsageFromEnv();
  const quotaProvider = createRouterQuotaProvider(externalUsage, config.connections);
  console.log('bantoh router: quota-aware scoring wired (codex->chatgpt, opencode->go; neutral when usage data is missing/stale)');
  const router = new Router({
    providers,
    budget,
    judge,
    // 第11波: ローカル専用経路（ピン留め先ローカル／privacy）では決定的な
    // 判定を使い、SystemOne 判定モデルの GPU（再）ロードによるローカル
    // 推論との VRAM 競合を避ける（router.ts の judge 選択部を参照）。
    localJudge: new RuleBasedJudge(),
    audit,
    // 試行実績の永続化（第10波 D2）: 接続別の成功/失敗集計を JSON へ
    // 残し、再起動後も connectionStates が「未確認」に戻らないようにする。
    // 書き込みは一時ファイル＋rename で原子的。失敗しても会話は止めない。
    historyPersistence: (() => {
      const file =
        process.env.BANTOH_ROUTER_HISTORY_FILE ?? './bantoh-router-history.json';
      return {
        load() {
          try {
            if (!existsSync(file)) return undefined;
            const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
              history?: Record<string, { successes: number; failures: number }>;
            };
            return parsed.history;
          } catch {
            return undefined;
          }
        },
        save(snapshot: Record<string, { successes: number; failures: number }>) {
          const tmp = `${file}.tmp`;
          writeFileSync(tmp, JSON.stringify({ history: snapshot }), 'utf8');
          renameSync(tmp, file);
        },
      };
    })(),
    // 接続種別（codex-cli 等）をルーターへ渡す。Codex 候補の短縮予算の判定に使う
    connections: config.connections,
    // 試行の時間管理は環境変数でも調整できる（未設定・不正値は RouterConfig／既定値が効く）
    config: { ...config.router, ...routerTimeoutOverridesFromEnv() },
    // 会話プロトコル不適合モデルは常時除外。contributor 系は学習オプトアウト時のみ除外
    excludeModel: (modelId) =>
      isNonConversationalModel(modelId) ||
      (e4Store.learningOptOut() && isContributorModel(modelId)),
    // 残量連動: 外部サービスの残量を効用スコアへ（データが無い接続は中立）
    quotaProvider,
    // 段階ログ（judge.done / attempt.start / attempt.end / route.done 等）を
    // ターン観測ログと同じ形式で docker logs へ出す。あわせて、同じ実測を
    // ターンのステップ記録（アクティビティ表示用）へも変換する。
    // レコーダーは SessionStore の生成後に差し込む（生成順の都合で遅延束縛）。
    log: (event, fields) => {
      logTurnEvent(event, fields);
      turnStepRecorder?.(event, fields);
    },
  });
  // CLI ワーカー（第10波 H）: 委任専用の外部 CLI 実行器。
  // BANTOH_CLI_WORKERS で有効化した CLI だけが使える（未設定なら無効）。
  // チャット推論経路・ルーターには接続しない（線引きは cli-workers.ts 参照）。
  const cliWorkerCfg = cliWorkerConfigFromEnv();
  const cliWorkers = cliWorkerCfg.enabled.size > 0 ? new CliWorkerRunner(cliWorkerCfg) : undefined;
  if (cliWorkers) {
    console.log(
      `bantoh cli-workers: enabled for delegation only (${[...cliWorkerCfg.enabled].join(', ')})`,
    );
    // 導入状態を起動ログへ（使えない CLI を「使える」と誤認させないための接地。
    // claude は認証状態まで確認し、利用できない場合は理由も出す）
    for (const kind of cliWorkerCfg.enabled) {
      void cliWorkers.status(kind).then((st) => {
        console.log(
          `bantoh cli-workers: ${kind} ${st.available ? 'available' : `NOT available (${st.reason})`}`,
        );
      });
    }
  }
  const delegation = new DelegationEngine({
    // 既定は SQLite 永続キュー（再起動で委任ツリーが消えない）。
    // BANTOH_REDIS_URL 指定時は起動側が Redis/BullMQ キューを差し込む。
    queue: delegationQueue
      ?? new SqliteTaskQueue(process.env.BANTOH_DELEGATION_DB ?? ':memory:'),
    // 共有台帳（ブラックボード）も同じ DB ファイルに永続化する（テーブルは分離）
    boardStore: new SqliteBoardStore(process.env.BANTOH_DELEGATION_DB ?? ':memory:'),
    config: config.delegation,
    audit,
    executor: async (task, ctx) => {
      // 共有台帳の現状（先行ワーカーの事実・未完了の共有 ToDo）をプロンプトへ
      // 注入し、この委任ツリーの中で途中成果が実際に共有されるようにする。
      // 台帳の読み取り失敗で委任そのものを止めない。
      let boardDigest = '';
      try {
        boardDigest = formatBoardDigest(await ctx.board.snapshot(), task.id);
      } catch { /* 台帳が読めなくても委任は続行する */ }
      // 統合ステップ（F1 修正）: engine が子の成果ペイロードを付けていたら、
      // 元の指示へ統合の節を足したものを実効プロンプトとする（router／CLI 共通）。
      const integrationSection = formatIntegrationSection(task);
      const basePrompt = integrationSection
        ? `${task.prompt}\n\n${integrationSection}`
        : task.prompt;
      // ワーカー振り分け（第10波 H）: task.worker が 'cli:<kind>' の場合は
      // 外部 CLI を子ワーカーとして起動する。未知の worker 値は fail-closed。
      const cliKind = parseCliWorker(task.worker);
      if (task.worker && task.worker !== 'router' && !cliKind) {
        throw new Error(`unknown worker: ${task.worker} (fail-closed: not executed)`);
      }
      if (cliKind) {
        if (!cliWorkers) {
          throw new Error(
            `cli worker ${cliKind} requested but CLI workers are not enabled (BANTOH_CLI_WORKERS)`,
          );
        }
        const prompt = boardDigest ? `${basePrompt}\n\n${boardDigest}` : basePrompt;
        const cliResult = await cliWorkers.run(cliKind, {
          prompt,
          model: task.workerModel,
          timeoutMs: task.timeoutMs,
          scratchId: task.id,
        });
        // 監査へ構造化記録（CLI 名・所要・終了状態・使用量。不明は不明と明記）
        audit.append('delegation.cli_worker', {
          taskId: task.id,
          cli: cliKind,
          durationMs: cliResult.durationMs,
          exitCode: cliResult.exitCode,
          timedOut: cliResult.timedOut,
          truncated: cliResult.truncated,
          usage: cliResult.usage ?? null,
          usageKnown: cliResult.usage !== undefined,
        });
        // 共有台帳へも同じメタデータ付きで残す（表示側で「誰が・どう
        // 終わったか」が追えるように。成果本文は抜粋）
        const usageText = cliResult.usage
          ? `tokens ${cliResult.usage.totalTokens ?? '?'} (in ${cliResult.usage.inputTokens ?? '?'}/out ${cliResult.usage.outputTokens ?? '?'})`
          : 'tokens unknown';
        try {
          await ctx.board.addFact(
            `[cli-worker ${cliKind}] ${(cliResult.durationMs / 1000).toFixed(1)}s, exit ${cliResult.exitCode}, ${usageText}\n${cliResult.text.slice(0, 380)}`,
            `result:${task.id}`,
          );
        } catch { /* スコープ未付与なら台帳へは書かない */ }
        if (cliResult.timedOut) {
          // engine 側の規約: 'timeout after' で始まる例外は partial として扱われる
          throw new Error(
            `timeout after ${task.timeoutMs && task.timeoutMs > 0 ? task.timeoutMs : cliWorkerCfg.timeoutMs}ms: cli worker ${cliKind} was killed at the deadline`,
          );
        }
        return {
          text: cliResult.text,
          tokensUsed: cliResult.usage?.totalTokens ?? 0,
        };
      }
      const result = await router.route({
        messages: [{
          role: 'user',
          content: boardDigest ? `${basePrompt}\n\n${boardDigest}` : basePrompt,
        }],
      });
      const text = result.response.text;
      // 自分の成果を出典付きの事実として台帳へ残す（'board' スコープが
      // 付与されたタスクのみ。拒否されても委任結果には影響させない）。
      try {
        await ctx.board.addFact(text.slice(0, 500), `result:${task.id}`);
      } catch { /* スコープ未付与なら台帳へは書かない */ }
      return {
        text,
        tokensUsed: result.response.usage.inputTokens + result.response.usage.outputTokens,
      };
    },
  });
  // 第2の脳: BANTOH_OBSIDIAN_VAULTS（複数）または BANTOH_OBSIDIAN_VAULT（単一・従来）
  // が指定された場合のみ接続する。
  // チャットへの文脈注入は BANTOH_BRAIN_CONTEXT=1 で有効化（既定オフ）
  const brain = createBrainFromEnv();
  if (brain) {
    // 起動直後に全Vaultの走査を先行させる。初回チャットに走査が乗ると
    // スマホ側の接続が切れて「接続できませんでした」になるため、待ちを起動時へ移す。
    // 前回のスナップショットがあれば先に復元する（大規模 Vault では全走査が
    // 数分級になるため、復元で応答可能までの時間を短縮する）。復元した
    // Vault は背景で再検証され、scanAll は復元済み Vault には即時で返り、
    // 未復元の Vault だけが全走査になる。
    void brain
      .primeFromSnapshot()
      .then(() => brain.scanAll())
      .then((scans) => {
        for (const s of scans) {
          console.log(`bantoh brain: pre-scanned ${s.count} notes in vault "${s.name}"`);
        }
      })
      .catch((err: unknown) => console.warn('bantoh brain: pre-scan failed', err));
  }
  const sessions = new SessionStore(process.env.BANTOH_SESSIONS_DB ?? ':memory:');
  turnStepRecorder = createTurnStepRecorder(sessions);
  // 先回り配信の統合層（E2）: 承認以外の通知はゲート（重複抑制・静かな時間帯・
  // 頻度上限・種類別オン/オフ）を通してから基底 notifier へ渡す。承認は素通し
  const proactiveGate = new ProactiveGate(
    process.env.BANTOH_PROACTIVE_DB ?? './bantoh-proactive.sqlite',
  );
  const rawNotifier = createNotifier();
  const gatedNotifier = wrapProactiveNotifier(rawNotifier, proactiveGate) ?? rawNotifier;
  const webpush = createWebPushService();
  const notifier = (event: Parameters<NonNullable<typeof gatedNotifier>>[0]) => {
    gatedNotifier?.(event);
    const title = event.kind === 'approval.created'
      ? '承認リクエスト'
      : event.kind === 'job.completed'
        ? 'ジョブ完了'
        : '新しい通知';
    for (const subscription of webpush.list()) {
      void webpush.sendPushNotification(subscription, title).catch(() => undefined);
    }
  };
  // フィードの brief と味覚学習（E2）
  const feedPrefs = new FeedPrefsStore(process.env.BANTOH_FEEDPREFS_DB ?? './bantoh-feedprefs.sqlite');
  // Ideas（提案カード、E2）
  const ideaStore = new IdeaStore(process.env.BANTOH_IDEAS_DB ?? './bantoh-ideas.sqlite');
  // 長期記憶: BANTOH_MEMORY=1 で有効化（MEMORY-DESIGN）。正本は SQLite、
  // 承認済みは Vault へミラーし、会話ログは raw/chats/ へエクスポートする。
  const memory = process.env.BANTOH_MEMORY === '1'
    ? new MemoryService({
        store: new MemoryStore(process.env.BANTOH_MEMORY_DB ?? './bantoh-memory.sqlite'),
        router,
        sessions,
        brain: brain ?? undefined,
        notify: notifier,
        audit,
        vaultDir: process.env.BANTOH_MEMORY_VAULT_DIR,
        exportChats: process.env.BANTOH_MEMORY_EXPORT_CHATS !== '0',
        packBudgetTokens: Number(process.env.BANTOH_MEMORY_PACK_TOKENS) || 800,
      })
    : undefined;
  if (memory) console.log('bantoh memory: long-term memory enabled');
  // コネクタ: BANTOH_CONNECTORS=1 + Google OAuth 資格情報ファイルがある場合のみ有効
  const connectors = createConnectorServiceFromEnv();
  // 実ツール群: BANTOH_TOOLS=1 で有効化（ファイル・シェル・Web。危険ツールは承認制）
  const builtinTools = createBuiltinToolsFromEnv(brain ?? undefined);
  // X アカウントのセッション保管（複数アカウント、暗号化保存）。フィードの X 取得にも使う
  const xAccounts = createXAccountStoreFromEnv();
  // 購入ハーネス（支払い手段の隔離／カート照合／承認バインド／注文状態機械）。
  // 送信器は既定の「記録のみ」で実店舗へは何も送らない。注文は E6 台帳へミラーする。
  const paymentMethods = createPaymentMethodStoreFromEnv();
  const purchaseDelays = recheckDelaysFromEnv();
  const purchaseService = new PurchaseService({
    store: new PurchaseStore(process.env.BANTOH_PURCHASE_DB ?? './bantoh-purchase.sqlite'),
    payments: paymentMethods,
    submitter: process.env.BANTOH_PURCHASE_SUBMITTER === 'browser' && process.env.BANTOH_BROWSER === '1' && resolveBrowserExecutable()
      ? async (ctx) => {
          const port = currentBrowserPagePort();
          return port
            ? createBrowserSubmitter(port)(ctx)
            : { kind: 'failed', reason: 'ブラウザページが利用できません' };
        }
      : undefined,
    grants: () => e6Store.listPurchaseGrants(),
    audit,
    notify: notifier,
    mirror: {
      create: (input) => e6Store.createOrder({
        store: input.store, item: input.item, amount: input.amount, currency: input.currency,
        trackingNote: '購入ハーネス経由',
      }).id,
      cancel: (id, note) => { e6Store.updateOrder(id, { status: 'cancelled', trackingNote: note }); },
    },
    firstRecheckMs: purchaseDelays.firstMs,
    finalRecheckMs: purchaseDelays.finalMs,
  });
  if (process.env.BANTOH_PURCHASE_SUBMITTER === 'browser' && !currentBrowserPagePort()) {
    console.log('bantoh purchase: browser submitter requested; will fall back to recording until a browser page is available');
  }
  // GitHub コネクタ（PAT・暗号化保存・読み取り専用ツール）
  const github = createGitHubFromEnv();
  // フィード（RSS）: BANTOH_FEEDS=1 で有効化
  const feeds = createFeedServiceFromEnv(() => xAccounts?.sessions() ?? []);
  // Reddit / X 混ぜ込みフィード（AI・ガジェット）を初回だけ自動で用意する
  if (feeds && !feeds.raw.listFeeds().some((f) => f.url === REDDIT_MIXED_FEED_URL)) {
    const mixed = feeds.raw.addFeed(REDDIT_MIXED_FEED_URL, 'Reddit（AI・ガジェット）', 'https://www.reddit.com/');
    feeds.raw.setCategory(mixed.id, 'AI・ガジェット');
    console.log('bantoh feeds: seeded Reddit mixed feed (AI/gadgets)');
    void feeds.refresh(mixed.id).catch(() => {});
  }
  if (feeds && !feeds.raw.listFeeds().some((f) => f.url === X_MIXED_FEED_URL)) {
    const mixed = feeds.raw.addFeed(X_MIXED_FEED_URL, 'X（AIアカウント）', 'https://x.com/');
    feeds.raw.setCategory(mixed.id, 'AI・ガジェット');
    console.log('bantoh feeds: seeded X mixed feed (watched accounts)');
    void feeds.refresh(mixed.id).catch(() => {});
  }
  // 生成記事フィード（X いいね記事化・RSS 自動記事化の投稿先）を用意する
  let generatedFeedId: string | undefined;
  if (feeds) {
    const existing = feeds.raw.listFeeds().find((f) => f.url === GENERATED_FEED_URL);
    if (existing) {
      generatedFeedId = existing.id;
    } else {
      const gen = feeds.raw.addFeed(GENERATED_FEED_URL, 'AI 生成記事', '');
      feeds.raw.setCategory(gen.id, '生成記事');
      generatedFeedId = gen.id;
      console.log('bantoh feeds: seeded generated-articles feed');
    }
  }
  // 英語記事の翻訳パス: 未翻訳の英語タイトルを定期的に日本語化する（表示用）
  if (feeds) {
    let translating = false;
    const translatePending = async () => {
      if (translating) return;
      translating = true;
      try {
        const store = feeds.raw;
        const candidates = store
          .listItems({ filter: 'all', limit: 150 })
          .filter((i) => !i.titleJa && looksEnglishTitle(i.title))
          .slice(0, 12);
        for (const item of candidates) {
          try {
            const full = store.getItem(item.id);
            const summary = (full?.summary ?? item.summary).slice(0, 300);
            const result = await router.route({
              messages: [{ role: 'user', content: '次の英語の記事タイトルと摘要を日本語に翻訳してください' }],
              contextMessages: [
                {
                  role: 'user',
                  content:
                    '次の英語の記事タイトルと摘要を自然な日本語に翻訳し、JSON だけを返してください。\n' +
                    '形式: {"title": "訳したタイトル", "summary": "訳した摘要"}\n' +
                    '固有名詞・製品名・モデル名は無理に訳さず原語のまま残してください。\n\n' +
                    `タイトル: ${item.title}\n摘要: ${summary}`,
                },
              ],
            });
            const m = result.response.text.match(/\{[\s\S]*\}/);
            if (!m) continue;
            const parsed = JSON.parse(m[0]) as { title?: unknown; summary?: unknown };
            if (typeof parsed.title === 'string' && parsed.title.trim()) {
              store.setTranslation(
                item.id,
                parsed.title.trim(),
                typeof parsed.summary === 'string' ? parsed.summary.trim() : '',
              );
            }
          } catch { /* 1件の失敗で全体を止めない */ }
        }
      } finally {
        translating = false;
      }
    };
    const firstTimer = setTimeout(() => { void translatePending(); }, 90_000);
    firstTimer.unref?.();
    const timer = setInterval(() => { void translatePending(); }, 5 * 60 * 1000);
    timer.unref?.();
    console.log('bantoh feeds: translation pass enabled (English -> Japanese)');
  }
  // 表示名ストア（設定画面・初回オンボーディングから変更でき、ファイルへ永続化する）
  const personaStore = new PersonaStore(
    process.env.BANTOH_PERSONA_FILE ?? './bantoh-persona.json',
    config.persona,
  );
  const jobToolRegistry: { current: Record<string, ToolExecutor> } = { current: {} };
  // 定期実行ジョブ: BANTOH_JOBS=0 で無効化。それ以外は常時有効
  const jobs =
    process.env.BANTOH_JOBS !== '0'
      ? new JobService(new JobStore(process.env.BANTOH_JOBS_DB ?? './bantoh-jobs.sqlite'), {
          router,
          notify: notifier,
           persona: () => personaStore.get(),
           toolRegistry: () => jobToolRegistry.current,
           isDangerousTool: (tool) => tool.startsWith('brain.note.') || (connectors?.isDangerousTool(tool) ?? false) || defaultIsDangerousTool(tool),
           permissions: e4Store,
          briefing: async (signal) => {
            const dateStr = new Intl.DateTimeFormat('ja-JP', {
              timeZone: 'Asia/Tokyo',
              dateStyle: 'full',
            }).format(new Date());
            const lines = [`${dateStr}のブリーフィングです。`];
            if (feeds) {
              const store = feeds.raw;
              const total = store.totalUnread();
              lines.push(`フィードの未読は ${total} 件です。`);
              for (const f of store.listFeeds()) {
                if ((f.unreadCount ?? 0) > 0) lines.push(`- ${f.title}: 未読 ${f.unreadCount} 件`);
              }
              const latest = store.listItems({ filter: 'unread', limit: 5 });
              if (latest.length > 0) {
                lines.push('最新の未読:');
                for (const item of latest) lines.push(`- ${item.title}`);
              }
            }
            // 接続済みアカウントの情報も取り込む（未接続・未設定なら静かに省く）
            // E4: 背景同期がオフのコネクタは背景実行（このブリーフィング）では使わない
            if (connectors && !e4Store.bgSyncAllowed('google')) {
              lines.push('Google 連携は背景同期がオフのため、予定・メールの取り込みを省略しました。');
            } else if (connectors) {
              try {
                const tools = connectors.tools();
                const calendarList = tools['calendar.list'];
                if (calendarList) {
                  const events = (await calendarList({ maxResults: 10 })) as {
                    events?: { summary?: string; start?: string }[];
                  };
                  if (events.events && events.events.length > 0) {
                    lines.push('今日以降の予定:');
                    for (const e of events.events.slice(0, 5)) {
                      lines.push(`- ${e.start ?? ''} ${e.summary ?? ''}`);
                    }
                  }
                }
                const gmailSearch = tools['gmail.search'];
                if (gmailSearch) {
                  const mail = (await gmailSearch({ q: 'newer_than:1d', maxResults: 5 })) as {
                    messages?: { from?: string; subject?: string }[];
                  };
                  if (mail.messages && mail.messages.length > 0) {
                    lines.push('新着メール:');
                    for (const m of mail.messages.slice(0, 5)) {
                      lines.push(`- ${m.from ?? ''}: ${m.subject ?? ''}`);
                    }
                  }
                }
              } catch { /* 未接続時はブリーフィング本体だけを送る */ }
            }
            // コネクタ取得は signal 未対応のため、完了後に停止を確認して
            // 結果を破棄する（ジョブ側でも二重に確認される）
            if (signal?.aborted) throw new Error('__job_stopped__');
            return lines.join('\n');
          },
          // ウォッチ: web.fetch と同じ SSRF ガード付き取得で本文テキストを返す
          // 第11波 ①-4: ジョブ停止の signal を取得 fetch へそのまま渡す
          fetchWatch: async (url, signal) => {
            const result = (await fetchWeb({ url }, { signal })) as { text?: string };
            return result.text ?? '';
          },
          // AI 記事: 未読フィードを材料に、ルーターで短い記事を書く
          composeArticle: async (signal) => {
            if (!feeds) return null;
            const items = feeds.raw.listItems({ filter: 'unread', limit: 12 });
            if (items.length === 0) return null;
            const material = items
              .map((i) => `- [${i.feedTitle ?? 'フィード'}] ${i.title}${i.summary ? `: ${i.summary.slice(0, 160)}` : ''}`)
              .join('\n');
            const brief = feedPrefs.getBrief();
            const result = await router.route({
              messages: [{ role: 'user', content: '今朝の記事を書いてください' }],
              contextMessages: [
                { role: 'system', content: buildPersonaSystemMessage(personaStore.get()) },
                {
                  role: 'user',
                  content:
                    '次の未読フィード一覧を材料に、ユーザー本人のための短い読み物記事を日本語で書いてください。' +
                    '1行目に「# 記事タイトル」、続けて本文（Markdown、400〜700字程度）。話題の要約だけでなく、なぜ重要か・次に何ができるかまで含めてください。\n' +
                    (brief ? `フィードの方向付け（brief）: ${brief}\nこの方向付けに沿って話題を選んでください。\n` : '') +
                    '\n' +
                    material,
                },
              ],
              signal,
            });
            return splitTitleBody(result.response.text);
          },
          // アイデア: 目標・記憶・未読から「作れるもの」を3件提案する
          composeIdeas: async (signal) => {
            const goalLines = goals
              ? goals.list().filter((g) => g.status === 'active').map((g) => `- 目標: ${g.title}`)
              : [];
            const memoryLines = memory
              ? memory.store.list({ status: 'active' }).slice(0, 10).map((m) => `- 記憶: ${m.subject}`)
              : [];
            const feedLines = feeds
              ? feeds.raw.listItems({ filter: 'unread', limit: 5 }).map((i) => `- 未読: ${i.title}`)
              : [];
            const material = [...goalLines, ...memoryLines, ...feedLines].join('\n');
            if (!material) return null;
            // 根拠（出典）: 材料の内訳。0件の分類は省く
            const sourceParts: string[] = [];
            if (goalLines.length > 0) sourceParts.push(`目標${goalLines.length}件`);
            if (memoryLines.length > 0) sourceParts.push(`記憶${memoryLines.length}件`);
            if (feedLines.length > 0) sourceParts.push(`未読フィード${feedLines.length}件`);
            const source = sourceParts.length > 0 ? `${sourceParts.join('・')}から生成` : '';
            // 既出タイトル（却下・実行済みを含む）をプロンプトへ渡して回避させる
            let knownTitles: string[] = [];
            try {
              knownTitles = typeof ideaStore?.knownTitles === 'function' ? ideaStore.knownTitles() : [];
            } catch { knownTitles = []; }
            const knownSection = knownTitles.length > 0
              ? '\n\n次のタイトルは既出（却下・実行済みを含む）なので避けてください:\n' +
                knownTitles.map((t) => `- ${t}`).join('\n')
              : '';
            const result = await router.route({
              messages: [{ role: 'user', content: '今週のアイデアを提案してください' }],
              contextMessages: [
                { role: 'system', content: buildPersonaSystemMessage(personaStore.get()) },
                {
                  role: 'user',
                  content:
                    '次の文脈から、このユーザーのために「助手が作れる・手伝えるもの」のアイデアを3件提案してください。' +
                    '1行目に「# 今週のアイデア提案」、各アイデアは「## アイデア名」の見出し＋2〜3行の説明＋最初の一歩、の形で。実現可能性を重視してください。\n\n' +
                    material +
                    knownSection,
                },
              ],
              signal,
            });
            // 停止後に届いた応答では提案カードを登録しない
            if (signal?.aborted) throw new Error('__job_stopped__');
            // 提案は Ideas タブのカードとしても登録する（E2）。根拠も一緒に保存する
            ideaStore.addFromText(result.response.text, source);
            return splitTitleBody(result.response.text);
          },
          // 自己改善（夜間）: 重複した記憶の統合を「提案」として登録し、レポートを残す。
          // 記憶を自動で書き換えることはせず、承認はユーザーが記憶タブで行う。
          composeDream: async () => {
            if (!memory) return null;
            const store = memory.store;
            const active = store.list({ status: 'active' });
            const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
            const groups = new Map<string, typeof active>();
            for (const m of active) {
              const key = `${m.kind}:${norm(m.subject)}`;
              groups.set(key, [...(groups.get(key) ?? []), m]);
            }
            const pending = store.listProposals('pending');
            const lines: string[] = [
              `有効な記憶は ${active.length} 件です。`,
            ];
            let proposed = 0;
            for (const group of groups.values()) {
              if (group.length < 2) continue;
              const sorted = [...group].sort((a, b) => b.content.length - a.content.length);
              let merged = sorted[0]!.content;
              for (const other of sorted.slice(1)) {
                merged = mergeMemoryContents(merged, other.content);
              }
              const shortest = sorted[sorted.length - 1]!;
              // 同じ統合提案が既に保留中なら二重登録しない
              if (pending.some((p) => p.payload.supersedesId === shortest.id && p.payload.content === merged)) {
                continue;
              }
              try {
                store.addProposal(
                  {
                    kind: sorted[0]!.kind,
                    subject: sorted[0]!.subject,
                    content: merged,
                    supersedesId: shortest.id,
                    sourceExcerpt: '夜間の自己改善ループによる重複統合の提案',
                  },
                  'dream',
                );
              } catch (err) {
                // 決定的ゲート却下（統合文が進捗・一時状態と判定された）場合は
                // その統合提案だけを静かに飛ばす。それ以外は従来どおり伝える。
                if (!isMemoryGateRejectedError(err)) throw err;
                continue;
              }
              proposed++;
              lines.push(
                `- 「${sorted[0]!.subject}」: ${group.length} 件の重複を検出し、統合文を提案しました`,
              );
            }
            if (proposed === 0) return null;
            lines.push('統合提案は記憶タブで承認できます。承認すると統合文が新しい記憶になり、最も短い重複が置き換わります。');
            return { title: '自己改善レポート（記憶の整理）', body: lines.join('\n') };
          },
          // 夜間の振り返り（E2）: 直近24時間の会話と記憶の変化を要約したレポート。
          // 記憶や会話を書き換えることはせず、レポート成果物だけを残す
          composeReview: async (signal) => {
            const since = Date.now() - 24 * 3600 * 1000;
            const recentSessions = sessions
              .list({ includeArchived: true })
              .filter((s) => s.updatedAt >= since)
              .slice(0, 10);
            const recentMemories = memory
              ? memory.store
                  .list({ status: 'active' })
                  .filter((m) => m.updatedAt >= since)
                  .slice(0, 10)
              : [];
            if (recentSessions.length === 0 && recentMemories.length === 0) return null;
            const material = [
              ...recentSessions.map((s) => `- 会話: ${s.title}（${s.messageCount} 件）`),
              ...recentMemories.map((m) => `- 記憶の変化: [${m.kind}] ${m.subject}: ${m.content.slice(0, 120)}`),
            ].join('\n');
            const result = await router.route({
              messages: [{ role: 'user', content: '今日の振り返りを書いてください' }],
              contextMessages: [
                { role: 'system', content: buildPersonaSystemMessage(personaStore.get()) },
                {
                  role: 'user',
                  content:
                    '次の「直近24時間の動き」を材料に、夜の振り返りレポートを日本語で書いてください。' +
                    '1行目に「# 夜間の振り返り」、続けて（1）何が進んだか（2）記憶に残った変化（3）明日の最初の一手、の構成で400字程度。材料に無いことは書かないでください。\n\n' +
                    material,
                },
              ],
              signal,
            });
            return splitTitleBody(result.response.text) ?? { title: '夜間の振り返り', body: result.response.text };
          },
          // スキル審査（E2）: 重複の疑いと作成から長期間たったスキルを「退役・統合の提案」
          // として報告するだけにし、スキル自体は自動で変更しない
          composeSkillReview: async () => {
            if (!skills) return null;
            const all = skills.list();
            if (all.length === 0) return null;
            const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
            const findings: string[] = [];
            for (let i = 0; i < all.length; i++) {
              for (let j = i + 1; j < all.length; j++) {
                const a = all[i]!;
                const b = all[j]!;
                if (norm(a.name) === norm(b.name)) {
                  findings.push(`- 重複の疑い: 「${a.name}」と「${b.name}」は名前が同一です。統合を提案します`);
                } else if (norm(a.instructions).slice(0, 200) === norm(b.instructions).slice(0, 200) && norm(a.instructions).length >= 40) {
                  findings.push(`- 重複の疑い: 「${a.name}」と「${b.name}」は手順の冒頭が同一です。統合を提案します`);
                }
              }
            }
            const staleBefore = Date.now() - 60 * 24 * 3600 * 1000;
            for (const s of all) {
              if (s.createdAt < staleBefore) {
                findings.push(
                  `- 長期経過: 「${s.name}」は作成から60日以上たっています。使っていなければ退役を提案します（使用記録が無いため最終判断はユーザー側です）`,
                );
              }
            }
            if (findings.length === 0) return null;
            return {
              title: 'スキル審査レポート（提案）',
              body: [
                `登録スキル ${all.length} 件を審査しました。これは提案です。スキルが自動で変更されることはありません。`,
                '',
                ...findings,
              ].join('\n'),
            };
          },
          // ゴール単位ブリーフィング（E2）: 対象ゴールの進捗・関連記憶・関連フィードから
          // レター形式（タイトル＋本文）の成果物を作る
          composeGoalBriefing: async (job, signal) => {
            if (!goals || !job.goalId) return null;
            const goal = goals.get(job.goalId) as
              | { id: string; title: string; description: string; status: string }
              | null;
            if (!goal) return null;
            const logs = goals.logs(goal.id, 10) as { text: string; createdAt: number }[];
            const terms = computeInterestTerms({
              memory: [],
              goalTitles: [goal.title],
              starredTitles: [],
            });
            const taste = feedPrefs.taste();
            const relatedMemories = memory
              ? memory.store
                  .list({ status: 'active' })
                  .filter((m) => m.subject.includes(goal.title) || m.content.includes(goal.title))
                  .slice(0, 5)
              : [];
            const relatedFeed = feeds
              ? feeds.raw
                  .listItems({ filter: 'unread', limit: 100 })
                  .map((i) => ({ item: i, ...scoreWithTaste(i.title, i.summary ?? '', terms, taste) }))
                  .filter((c) => c.score >= 3)
                  .slice(0, 5)
              : [];
            const tracked = goals.listTracked
              ? (goals.listTracked(goal.id) as { title: string; status: string; dueAt: number | null }[])
              : [];
            const material = [
              `ゴール: ${goal.title}`,
              goal.description ? `説明: ${goal.description}` : '',
              logs.length ? `進捗ログ:\n${logs.map((l) => `- ${l.text}`).join('\n')}` : '進捗ログ: まだありません',
              relatedMemories.length
                ? `関連する記憶:\n${relatedMemories.map((m) => `- ${m.subject}: ${m.content.slice(0, 120)}`).join('\n')}`
                : '',
              relatedFeed.length
                ? `関連する未読記事:\n${relatedFeed.map((c) => `- ${c.item.title}`).join('\n')}`
                : '',
              tracked.length
                ? `追跡対象:\n${tracked.map((t) => `- ${t.title}（${t.status}）`).join('\n')}`
                : '',
            ]
              .filter(Boolean)
              .join('\n');
            const result = await router.route({
              messages: [{ role: 'user', content: `ゴール「${goal.title}」のブリーフィングを書いてください` }],
              contextMessages: [
                { role: 'system', content: buildPersonaSystemMessage(personaStore.get()) },
                {
                  role: 'user',
                  content:
                    '次の材料から、ゴールについての手紙形式のブリーフィングを日本語で書いてください。' +
                    '1行目に「# ゴールブリーフィング: ゴール名」、続けて挨拶から始まる本文（進捗の要約、関連情報、次の一手の提案）で500字程度。材料に無いことは書かないでください。\n\n' +
                    material,
                },
              ],
              signal,
            });
            return (
              splitTitleBody(result.response.text) ?? {
                title: `ゴールブリーフィング: ${goal.title}`,
                body: result.response.text,
              }
            );
          },
          // ポッドキャスト（E3）: 台本を生成し、メディア設定時は話者ごとに音声化して
          // 音声成果物を保存する。未設定時は台本のみを成果物にし、その旨を本文に明記する。
          // （media / artifacts は後段で初期化されるため、実行時に参照する）
          composePodcast: async (job, signal) => {
            const topic = (job.prompt || job.name).trim();
            if (!topic) return null;
            const result = await router.route({
              messages: [{ role: 'user', content: buildPodcastScriptPrompt(topic) }],
              contextMessages: [
                { role: 'system', content: buildPersonaSystemMessage(personaStore.get()) },
                { role: 'user', content: buildPodcastScriptPrompt(topic) },
              ],
              signal,
            });
            // 停止後に届いた台本では音声化・成果物保存へ進まない
            if (signal?.aborted) throw new Error('__job_stopped__');
            const script = result.response.text;
            const segments = parsePodcastScript(script);
            if (segments.length === 0) return null;
            let note = '音声は未生成です（メディアプロバイダ未設定のため、台本のみ保存しました）。';
            if (media) {
              const audio = await synthesizePodcast(segments, (t, v) => media.speak(t, v));
              artifacts?.create(
                `ポッドキャスト: ${topic.slice(0, 40)}`,
                'html',
                buildPodcastArtifactHtml({ topic, script, audio }),
              );
              note = `音声を生成しました（発話 ${segments.length} 件）。音声成果物「ポッドキャスト: ${topic.slice(0, 40)}」で再生できます。`;
            }
            return {
              title: `ポッドキャスト台本: ${topic.slice(0, 40)}`,
              body: `${note}\n\n${script}`,
            };
          },
          // 定期購入（E6）: プロンプトの各行を購入候補として提示し、承認待ち
          // （購入候補レコード）を作る。実際の購入・決済は行わない。
          // 行の形式: 商品名 | 店舗ドメイン | 金額（| 以降は省略可）
           composePurchasePlan: async (job) => {
            const lines = (job.prompt ?? '').split('\n').map((l) => l.trim()).filter(Boolean);
            if (lines.length === 0) return null;
            const made: string[] = [];
            for (const line of lines) {
              const [title, domain, amountRaw] = line.split('|').map((x) => x.trim());
              if (!title) continue;
              const amount = amountRaw ? Number(amountRaw.replace(/[^0-9.]/g, '')) : NaN;
              const rec = e6Store.createPurchaseRequest({
                title,
                storeDomain: domain ?? '',
                amount: Number.isFinite(amount) ? amount : null,
                note: `定期購入ジョブ「${job.name}」からの候補です。承認しても購入は実行されません（購入・決済は別途、人の承認を経て行われます）。`,
              });
              made.push(`- ${rec.title}${rec.storeDomain ? `（${rec.storeDomain}）` : ''}${rec.amount !== null ? ` 約${rec.amount}` : ''}`);
            }
            if (made.length === 0) return null;
            return {
              title: `購入候補: ${job.name}`,
              body: `次の購入候補を作成しました（承認待ち）。承認は「候補として承認」するだけで、購入は実行されません。\n\n${made.join('\n')}`,
             };
           },
           composeEdition: async (signal) => {
             if (signal?.aborted) throw new Error('__job_stopped__');
             return composeEdition({
               goals: goals?.active().map((g) => ({ id: g.id, title: g.title, latestLog: g.latestLog })),
               memories: memory?.store.list({ status: 'active' }).map((m) => ({ id: m.id, subject: m.subject, content: m.content, createdAt: m.createdAt })),
               trackedItems: goals?.listTracked?.() as { id: string; title: string; detail: string; status: string; dueAt: number | null }[] | undefined,
               feeds: feeds?.raw.listItems({ filter: 'unread', limit: 10 }).map((i) => ({ id: i.id, title: i.title, summary: i.summary, publishedAt: i.publishedAt })),
             });
           },
           onDreamCompleted: async () => {
             if (!artifacts || !memory) return;
             maintainPersonPages({
               memories: memory.store.list({ status: 'active' }),
               conversations: [],
               goals: goals?.list() as { id: string; title: string; description: string; status: string }[] | undefined,
               trackedItems: goals?.listTracked?.() as { id: string; title: string; detail: string; status: string; dueAt: number | null }[] | undefined,
               artifacts,
             });
           },
          // X いいね記事化: 本人の「いいね」を取得し、解説記事にして Vault へ保存する。
          // セッションは母艦のファイル（BANTOH_X_SESSION_FILE、既定 ./bantoh-x-session.json）から毎回読む。
          // いいね解除は BANTOH_X_UNLIKE=1 のときだけ（記事化が成功したものに限る）。
          composeXLikes: async (signal) => {
            if (!brain) {
              return {
                title: 'X いいね記事化（保存先なし）',
                body: 'Vault（第2の脳）が未設定のため、記事を保存できませんでした。',
              };
            }
            // 登録済みアカウント（Web 設定から登録、暗号化保存）＋旧ファイル方式の後方互換
            const sessions: XSessionConfig[] = xAccounts ? xAccounts.sessions() : [];
            try {
              const sessionPath = process.env.BANTOH_X_SESSION_FILE ?? X_SESSION_DEFAULT_PATH;
              const fileSession = parseXSession(readFileSync(sessionPath, 'utf8'));
              if (fileSession && !sessions.some((s) => s.handle === fileSession.handle)) {
                sessions.push(fileSession);
              }
            } catch { /* ファイルが無ければ登録済みアカウントだけを使う */ }
            if (sessions.length === 0) return null;
            const allowUnlike = process.env.BANTOH_X_UNLIKE === '1';
            const dateStr = new Intl.DateTimeFormat('en-CA', {
              timeZone: 'Asia/Tokyo',
              year: 'numeric',
              month: '2-digit',
              day: '2-digit',
            }).format(new Date());
            const lines: string[] = [];
            let totalMade = 0;
            let totalUnliked = 0;
            let totalSkipped = 0;
            let anyFailure = false;
            for (const session of sessions) {
              // ステップ間でも停止を確認する（第11波 ①-4）
              if (signal?.aborted) throw new Error('__job_stopped__');
              const svc = createXLikesService(session);
              let likes;
              try {
                likes = await svc.fetchLikes(10);
              } catch (e) {
                anyFailure = true;
                lines.push(`- @${session.handle}: 取得に失敗しました（${e instanceof Error ? e.message : String(e)}）`);
                continue;
              }
              if (likes.length === 0) continue;
              lines.push(`@${session.handle}: いいね ${likes.length} 件を処理`);
              for (const tweet of likes) {
                if (signal?.aborted) throw new Error('__job_stopped__');
                const relPath = `05-knowledge/booklets/daily-news/articles/${dateStr}-x-likes-${session.handle}-${tweet.id}.md`;
                let exists = false;
                try {
                  exists = Boolean(await brain.getNote(relPath));
                } catch { exists = false; }
                if (!exists) {
                  const full = tweet;
                  // ツイート内のリンクはリンク先の記事まで追い、その内容を中心に記事化する
                  const links = externalLinks(tweet);
                  let linkedText = '';
                  let linkedTitle = '';
                  if (links[0]) {
                    try {
                      const page = (await readWeb({ url: links[0] }, { signal })) as { title?: string; text?: string };
                      linkedTitle = page.title ?? '';
                      linkedText = (page.text ?? '').slice(0, 6000);
                    } catch { /* リンク先が読めなければツイートだけで記事化する */ }
                  }
                  const result = await router.route({
                    messages: [{ role: 'user', content: 'このツイートを解説して記事にしてください' }],
                    contextMessages: [
                      { role: 'system', content: buildPersonaSystemMessage(personaStore.get()) },
                      {
                        role: 'user',
                        content:
                          '次の X（Twitter）のツイートを題材に、ユーザー本人のための解説記事を日本語で書いてください。前置きや作業宣言は書かず、必ず1行目を「# タイトル」で始めてください。\n' +
                          '1行目に「# 記事タイトル」、続けて **リード文：**（2〜3行）、**本文：**（背景・要点・なぜ注目かを含む400〜800字）。\n' +
                          (linkedText
                            ? 'リンク先の記事本文が付いている場合は、その内容を中心に記事化し、ツイートは紹介の文脈として扱ってください。\n'
                            : '') +
                          `\n投稿者: ${full.authorName}（@${full.authorHandle}）\nURL: ${full.url}\n本文: ${full.text}` +
                          (linkedText
                            ? `\n\nリンク先: ${links[0]}\nリンク先タイトル: ${linkedTitle}\nリンク先本文:\n${linkedText}`
                            : ''),
                      },
                    ],
                    signal,
                  });
                  if (signal?.aborted) throw new Error('__job_stopped__');
                  const parts = splitTitleBody(result.response.text);
                  const title = parts?.title ?? 'X いいね解説';
                  const body = parts?.body ?? result.response.text;
                  const noteBody = [
                    '---',
                    `title: "【解説】${title.replace(/"/g, '”')}"`,
                    'tags: [daily-news, x-likes, status-ok]',
                    `date: ${dateStr}`,
                    `source: ${full.url}`,
                    '---',
                    '',
                    `【解説】${title}`,
                    '',
                    `**タイトル：${title}**`,
                    '',
                    `**元ツイート：** ${full.authorName}（@${full.authorHandle}） ${full.url}`,
                    '',
                    body,
                    '',
                  ].join('\n');
                  await brain.createNote(relPath, noteBody, { overwrite: false });
                  // 生成した記事はフィード（AI 生成記事）にも流す
                  if (generatedFeedId && feeds) {
                    feeds.raw.upsertItems(generatedFeedId, [{
                      guid: `gen-xlikes-${tweet.id}`,
                      title,
                      link: links[0] ?? full.url,
                      summary: body.replace(/[#*]/g, '').replace(/\s+/g, ' ').slice(0, 200),
                      content: body,
                      author: `@${session.handle} のいいねから`,
                      publishedAt: Date.now(),
                    }]);
                  }
                  totalMade++;
                  lines.push(`- 記事化: ${title}（@${full.authorHandle}）${links[0] ? ' ※リンク先記事を追跡' : ''}`);
                } else {
                  totalSkipped++;
                }
                if (allowUnlike) {
                  try {
                    await svc.unlike(tweet.id);
                    totalUnliked++;
                  } catch (e) {
                    lines.push(`- いいね解除に失敗: ${tweet.id}（${e instanceof Error ? e.message : String(e)}）`);
                  }
                }
              }
            }
            if (totalMade === 0 && totalUnliked === 0 && !anyFailure) return null;
            lines.push(
              `保存先: Vault の 05-knowledge/booklets/daily-news/articles/（新規 ${totalMade} 件、既存 ${totalSkipped} 件）`,
            );
            lines.push(
              allowUnlike
                ? `いいね解除: ${totalUnliked} 件`
                : 'いいね解除は無効です（有効化は母艦の BANTOH_X_UNLIKE=1）',
            );
            return { title: `X いいね記事化レポート（${dateStr}）`, body: lines.join('\n') };
          },
          // 生成物は成果物（ライブラリ）に保存する（artifacts は後段で初期化されるため実行時に参照）
          saveGenerated: (title, body) => {
            artifacts?.create(title, 'markdown', body);
          },
          ...(sessions ? {
            composeWeeklyTurnMetrics: () => sessions.buildWeeklyTurnMetricsReport(),
          } : {}),
          ...(memory ? {
            runMemoryAutoApproval: () => memory.runAutoApprovals(),
          } : {}),
          // Tips 定期配信: カタログから未配信の1件をメイン会話へ投稿する（完走時は null）
          deliverTip: async () => deliverNextTip(sessions),
        })
      : undefined;
  jobs?.seedDefaults();
  jobs?.seedSystemJobs();
  jobs?.seedTipsJob();
  jobs?.seedIdeasJob();
  jobs?.seedEditionJob();
  jobs?.seedWeeklyTurnMetricsJob();
  jobs?.seedMemoryAutoApprovalJob();
  if (jobs) console.log('bantoh jobs: scheduler enabled');
  // 成果物（Artifacts）: BANTOH_ARTIFACTS=0 で無効化。それ以外は常時有効。
  // 会話から作れるよう、安全なツール artifact.create としても公開する
  const artifacts =
    process.env.BANTOH_ARTIFACTS !== '0'
      ? new ArtifactStore(process.env.BANTOH_ARTIFACTS_DB ?? './bantoh-artifacts.sqlite')
      : undefined;
  // 対話型サンプル（E3）: データ API を使うメモ帳を初回だけ種まきする。
  // 成果物 ID を埋め込むため、作成後に ID で本文を組み立て直す
  if (artifacts && !artifacts.list().some((a) => (a as { title: string }).title.startsWith('対話型サンプル'))) {
    const seed = artifacts.create('対話型サンプル: メモ帳', 'html', 'seed');
    const html =
      '<h1>メモ帳（対話型サンプル）</h1>' +
      '<p>このメモは成果物ごとのデータ保存（/api/artifacts/' + seed.id + '/data）を使います。再表示しても残ります。</p>' +
      '<textarea id="memo" rows="6" style="width:100%"></textarea>' +
      '<div style="margin-top:8px"><button id="save">保存</button> ' +
      '<button id="count">開いた回数を数える</button> <span id="state"></span></div>' +
      '<script>' +
      'const base = "/api/artifacts/' + seed.id + '/data";' +
      'async function load(){' +
      '  const r = await fetch(base + "/memo");' +
      '  if (r.ok) { const d = await r.json(); document.getElementById("memo").value = JSON.parse(d.value); }' +
      '  const c = await fetch(base + "/opens");' +
      '  if (c.ok) { const d = await c.json(); document.getElementById("state").textContent = "開いた回数: " + JSON.parse(d.value); }' +
      '}' +
      'document.getElementById("save").onclick = async () => {' +
      '  await fetch(base + "/memo", { method: "PUT", headers: {"content-type":"application/json"}, body: JSON.stringify({ value: document.getElementById("memo").value }) });' +
      '  document.getElementById("state").textContent = "保存しました";' +
      '};' +
      'document.getElementById("count").onclick = async () => {' +
      '  const c = await fetch(base + "/opens"); let n = 0;' +
      '  if (c.ok) { n = JSON.parse((await c.json()).value) || 0; }' +
      '  n++;' +
      '  await fetch(base + "/opens", { method: "PUT", headers: {"content-type":"application/json"}, body: JSON.stringify({ value: n }) });' +
      '  document.getElementById("state").textContent = "開いた回数: " + n;' +
      '};' +
      'load();' +
      '</' + 'script>';
    artifacts.update(seed.id, { content: html });
    console.log('bantoh artifacts: seeded interactive sample');
  }
  const artifactTools: Record<string, ToolExecutor> = artifacts
    ? {
        'artifact.create': async (args) => {
          const title = validateArtifactTitle(args.title);
          const content = validateArtifactContent(args.content);
          if (!title) throw new Error('title は1〜120文字で指定してください');
          if (content === null) throw new Error('content が不正か大きすぎます');
          const rec = artifacts.create(title, normalizeArtifactKind(args.kind), content);
          return { id: rec.id, title: rec.title, kind: rec.kind };
        },
        // OpenDots 取り込み（Spaces の切り出し）: 作成済み成果物を会話から読み、
        // 指示で改訂できるようにする。update は承認制で、差し替え内容は承認
        // レコードの args に固定される（承認後に内容が変われば実行できない）。
        'artifact.read': async (args) => {
          const id = typeof args.id === 'string' ? args.id : '';
          const rec = id ? artifacts.get(id) : null;
          if (!rec) throw new Error('成果物が見つかりません（id を確認してください）');
          return { id: rec.id, title: rec.title, kind: rec.kind, content: rec.content, updatedAt: rec.updatedAt };
        },
        'artifact.update': async (args) => {
          const id = typeof args.id === 'string' ? args.id : '';
          if (!id || !artifacts.get(id)) throw new Error('成果物が見つかりません（id を確認してください）');
          const patch: { title?: string; content?: string } = {};
          if (args.content !== undefined) {
            const content = validateArtifactContent(args.content);
            if (content === null) throw new Error('content が不正か大きすぎます');
            patch.content = content;
          }
          if (args.title !== undefined) {
            const title = validateArtifactTitle(args.title);
            if (!title) throw new Error('title は1〜120文字で指定してください');
            patch.title = title;
          }
          if (patch.content === undefined && patch.title === undefined) {
            throw new Error('content か title のどちらかを指定してください');
          }
          const rec = artifacts.update(id, patch);
          if (!rec) throw new Error('成果物を更新できませんでした');
          return { id: rec.id, title: rec.title, kind: rec.kind, updatedAt: rec.updatedAt };
        },
      }
    : {};
  // 資格情報の保管庫: BANTOH_VAULT=1 で有効（鍵と DB は /secrets 側）
  const vault = createVaultStoreFromEnv();
  const vaultTools: Record<string, ToolExecutor> = vault
    ? { 'vault.list': async () => ({ entries: vault.list() }) }
    : {};
  // IMAP 直接メール（E4）: BANTOH_MAIL_IMAP_HOST + BANTOH_MAIL_VAULT_ID + Vault が
  // 揃ったときだけ有効。資格情報は Vault からサーバー側でのみ読む
  const mail = createMailServiceFromEnv(process.env, vault ?? undefined);
  if (mail) console.log('bantoh mail: IMAP/SMTP enabled (credentials via vault)');
  const mailTools: Record<string, ToolExecutor> = mail ? createMailTools(mail) : {};
  // カスタムコネクタ: BANTOH_CUSTOM_CONNECTORS=0 で無効化。それ以外は常時有効。
  // 認証キーは保管庫からサーバー側で注入し、モデルには渡らない
  const customConnectors =
    process.env.BANTOH_CUSTOM_CONNECTORS !== '0'
      ? new CustomConnectorStore(
          process.env.BANTOH_CUSTOM_CONNECTORS_DB ?? './bantoh-custom-connectors.sqlite',
        )
      : undefined;
  const customTools = customConnectors
    ? createCustomConnectorTools({ store: customConnectors, vault: vault ?? undefined })
    : {};
  // 会話から記憶を操作するツール（記憶が有効なときだけ）
  const memoryTools = memory ? createMemoryTools(memory) : {};
  // スキル（手順書）: BANTOH_SKILLS=0 で無効化。それ以外は常時有効。
  // 一覧は安全ツール、作成は承認制（将来の会話への指示注入になるため）
  const skills =
    process.env.BANTOH_SKILLS !== '0'
      ? new SkillStore(process.env.BANTOH_SKILLS_DB ?? './bantoh-skills.sqlite')
      : undefined;
  // 組み込みスキル「深掘り調査」を初回だけ種まきする（Muse のディープリサーチ相当）
   if (skills && !skills.findByName('深掘り調査')) {
    skills.create({
      name: '深掘り調査',
      description: '出典を確認しながら多角的に調べ、根拠つきのレポートにまとめる',
      instructions:
        'この依頼は「深掘り調査」モードで遂行してください。手順:\n' +
        '1. 問いの論点を3〜6個に分解する\n' +
        '2. 論点ごとに web.read / web.fetch（必要なら browser.open）で一次情報に当たり、複数ソースで裏取りする\n' +
        '3. Reddit の声が関係する場合は reddit.search も使う\n' +
        '4. 最後に、結論→根拠→出典（URL）の順で、事実と推測を区別して日本語のレポートにまとめる\n' +
        '出典のない断定はしないこと。確認できなかった点は「未確認」と明記すること。',
    });
    console.log('bantoh skills: seeded built-in skill 深掘り調査');
   }
   const builtinSkills = [
     {
       name: '旅行の手配調査',
       description: '航空券・ホテル・列車を安全に比較する',
       instructions: '旅行の手配を調査する手順です。browser.open と browser.act、必要に応じて feed を使い、航空券・ホテル・列車を複数候補で比較してください。必ず税・手数料込みの総額、条件、キャンセル条件を確認します。購入操作は purchase.* のグラントと照合し、未検証のカートでは進まず、purchase.submit の前に内容を提示して承認を得てください。承認なしに予約・購入を確定送信してはいけません。',
     },
     {
       name: '店の予約調査',
       description: '店舗の空き状況と予約条件を調べる',
       instructions: '店の予約を調査する手順です。browser.open と browser.act、必要に応じて feed で空き状況、日時、人数、料金、キャンセル条件を確認し、候補と条件を提示してください。予約の確定操作は必ずユーザーの承認を得てから行い、承認なしに送信・確定してはいけません。',
     },
     {
       name: '買い物の段取り',
       description: '商品と条件を比較し購入準備を整える',
       instructions: '買い物を段取りする手順です。browser.open と browser.act、feed で商品、在庫、送料、税、手数料込みの総額を比較してください。カート投入まででも purchase グラントの範囲と照合し、未検証カートで先へ進まないでください。最終送信は purchase.submit の照合・承認手順を必ず通し、承認なしに購入を確定してはいけません。',
     },
   ];
   if (skills) {
     for (const skill of builtinSkills) {
       if (!skills.findByName(skill.name)) skills.create(skill);
     }
   }
  const skillTools: Record<string, ToolExecutor> = skills
    ? {
        'skill.list': async () => ({
          skills: skills.list().map((s) => ({
            id: s.id,
            name: s.name,
            description: s.description,
            enabled: s.enabled,
          })),
        }),
        'skill.create': async (args) => {
          const name = validateSkillName(args.name);
          if (!name) throw new Error('スキル名は1〜60文字で指定してください');
          const instructions =
            typeof args.instructions === 'string' ? args.instructions : '';
          if (!instructions.trim() || instructions.length > MAX_INSTRUCTIONS_CHARS) {
            throw new Error('手順は1〜20000文字で指定してください');
          }
          if (skills.findByName(name)) throw new Error('同名のスキルが既にあります');
          const created = skills.create({
            name,
            description: typeof args.description === 'string' ? args.description.slice(0, 500) : '',
            instructions,
          });
          return { id: created.id, name: created.name };
        },
      }
    : {};
  // 生成メディア: BANTOH_MEDIA_BASE_URL + BANTOH_MEDIA_API_KEY が揃ったときだけ有効。
  // 画像と読み上げの結果は成果物（ライブラリ）に保存し、会話には参照だけを返す
  const media = createMediaService();
  if (media) console.log('bantoh media: provider configured');
  const mediaTools: Record<string, ToolExecutor> = media
    ? {
        'media.image': async (args) => {
          const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
          if (!prompt) throw new Error('prompt が必要です');
          const image = await media.generateImage(
            prompt,
            typeof args.size === 'string' ? args.size : undefined,
          );
          const artifact = artifacts?.create(
            `画像: ${prompt.slice(0, 40)}`,
            'html',
            `<img src="data:${image.mime};base64,${image.base64}" alt="" style="max-width:100%">`,
          );
          return { artifactId: (artifact as { id?: string } | undefined)?.id, note: '画像を成果物に保存しました' };
        },
        'media.video': async (args) => {
          const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
          if (!prompt) throw new Error('prompt が必要です');
          const video = await media.generateVideo(
            prompt,
            typeof args.durationSeconds === 'number' ? args.durationSeconds : undefined,
          );
          const artifact = artifacts?.create(
            `動画: ${prompt.slice(0, 40)}`,
            'html',
            `<video controls src="data:${video.mime};base64,${video.base64}" style="max-width:100%"></video>`,
          );
          return { artifactId: (artifact as { id?: string } | undefined)?.id, note: '動画を成果物に保存しました' };
        },
        'media.podcast': async (args) => {
          const topic = typeof args.topic === 'string' ? args.topic.trim() : '';
          if (!topic) throw new Error('topic が必要です');
          const result = await router.route({
            messages: [{ role: 'user', content: buildPodcastScriptPrompt(topic) }],
            contextMessages: [
              { role: 'system', content: buildPersonaSystemMessage(personaStore.get()) },
              { role: 'user', content: buildPodcastScriptPrompt(topic) },
            ],
          });
          const script = result.response.text;
          const segments = parsePodcastScript(script);
          if (segments.length === 0) throw new Error('台本を生成できませんでした');
          const audio = await synthesizePodcast(segments, (t, v) => media.speak(t, v));
          const artifact = artifacts?.create(
            `ポッドキャスト: ${topic.slice(0, 40)}`,
            'html',
            buildPodcastArtifactHtml({ topic, script, audio }),
          );
          return {
            artifactId: (artifact as { id?: string } | undefined)?.id,
            segments: segments.length,
            note: 'ポッドキャストを成果物に保存しました',
          };
        },
        'media.transcribe': async (args) => {
          const audioBase64 = typeof args.audioBase64 === 'string' ? args.audioBase64 : '';
          if (!audioBase64) throw new Error('audioBase64 が必要です');
          return media.transcribe(
            audioBase64,
            typeof args.mime === 'string' ? args.mime : 'audio/webm',
            typeof args.language === 'string' ? args.language : 'ja',
          );
        },
        'media.speak': async (args) => {
          const text = typeof args.text === 'string' ? args.text.trim() : '';
          if (!text) throw new Error('text が必要です');
          const audio = await media.speak(
            text,
            typeof args.voice === 'string' ? args.voice : undefined,
          );
          const artifact = artifacts?.create(
            `読み上げ: ${text.slice(0, 40)}`,
            'html',
            `<audio controls src="data:${audio.mime};base64,${audio.base64}"></audio>`,
          );
          return { artifactId: (artifact as { id?: string } | undefined)?.id, note: '読み上げ音声を成果物に保存しました' };
        },
      }
    : {};
  // SNS 取得: 無料・認証不要の公開経路のみ（Reddit は Arctic Shift、X は個別ツイート）
  const social = createSocialService();
  const socialTools: Record<string, ToolExecutor> = {
    'reddit.search': async (args) => {
      const posts = await social.searchReddit({
        subreddit: typeof args.subreddit === 'string' ? args.subreddit : undefined,
        author: typeof args.author === 'string' ? args.author : undefined,
        query: typeof args.query === 'string' ? args.query : undefined,
        limit: typeof args.limit === 'number' ? args.limit : undefined,
      });
      return {
        posts: posts.map((p) => ({
          title: p.title,
          subreddit: p.subreddit,
          author: p.author,
          score: p.score,
          comments: p.comments,
          url: p.url,
          text: p.text.slice(0, 500),
        })),
      };
    },
    'x.tweet': async (args) => {
      const url = typeof args.url === 'string' ? args.url : '';
      if (!url) throw new Error('url が必要です');
      return social.lookupTweet(url);
    },
    // スレッド取得: 登録済みセッションの GraphQL（TweetDetail）が本線。
    // セッションが無い・失敗した場合は個別ポストに落とし、その旨を note で明示する
    // （取れていないものを取れたように見せない）。
    'x.thread': async (args) => {
      const url = typeof args.url === 'string' ? args.url : '';
      if (!url) throw new Error('url が必要です');
      const parsed = parseTweetId(url);
      if (!parsed) {
        throw new Error('X の投稿 URL（x.com/<ユーザー>/status/<ID>）かツイート ID が必要です');
      }
      const limit = typeof args.limit === 'number' ? args.limit : undefined;
      const sessions = xAccounts?.sessions() ?? [];
      if (sessions.length > 0) {
        try {
          const svc = createXLikesService(sessions[0]!);
          const { focal, thread } = await svc.fetchThread(parsed.id, limit);
          if (thread.length > 0) {
            // ツール結果はサーバー側で先頭4,000字に切り詰められてモデルへ渡る。
            // 全フィールド×全件の形では focal の途中で切れてスレッドが読めないため、
            // モデル向けには必須フィールドだけのコンパクト形にする:
            // focal は本文2,400字まで、それ以外は先頭7件を各120字まで載せ、
            // 残りは件数（omitted）で存在を示す。
            const head = focal ?? thread[0]!;
            const slim = (t: (typeof thread)[number], cap: number) => ({
              id: t.id,
              author: t.authorHandle,
              text: t.text.slice(0, cap),
              url: t.url,
            });
            const others = thread.filter((t) => t.id !== head.id);
            const shown = others.slice(0, 7);
            return {
              focal: slim(head, 2400),
              thread: shown.map((t) => slim(t, 120)),
              count: thread.length,
              omitted: others.length - shown.length,
              note: '登録済みの X セッション経由でスレッドを取得しました（focal 以外は先頭7件・各120字のみ表示。残りは omitted の件数分あります）',
            };
          }
        } catch { /* セッション経由で取れない場合は個別ポスト取得に落とす */ }
      }
      const tweet = await social.lookupTweet(url);
      return {
        focal: tweet,
        thread: [tweet],
        count: 1,
        note: 'スレッド全体は取得できませんでした（個別ポストのみ返しています）。X アカウント連携がある環境ではセッション経由でスレッドも取得します',
      };
    },
  };
  // YouTube 字幕（読み取り専用）: yt-dlp を固定引数で実行する専用サービス
  const youtube = createYouTubeFromEnv();
  const youtubeTools: Record<string, ToolExecutor> = youtube
    ? {
        'youtube.read': async (args) => {
          const url = typeof args.url === 'string' ? args.url : '';
          if (!url) throw new Error('url が必要です');
          return youtube.read(url);
        },
      }
    : {};
  // GitHub ツール（読み取りと承認制の書き込み・Actions操作。未接続なら実行時エラーで案内する）
  const githubTools: Record<string, ToolExecutor> = github
    ? {
        'github.repos': async () => github.service.listRepos(),
        'github.issues': async (args) => {
          const repo = validateRepoSlug(args.repo);
          if (!repo) throw new Error('repo は "owner/repo" 形式で指定してください');
          return github.service.listIssues(repo);
        },
        'github.search': async (args) => {
          const query = validateGitHubQuery(args.query);
          if (!query) throw new Error('query は1〜256文字で指定してください');
          return github.service.searchRepos(
            query,
            typeof args.limit === 'number' ? args.limit : undefined,
          );
        },
        'github.read': async (args) => {
          const repo = validateRepoSlug(args.repo);
          if (!repo) throw new Error('repo は "owner/repo" 形式で指定してください');
          const path = args.path === undefined ? undefined : validateRepoPath(args.path);
          if (path === null) throw new Error('path が不正です（リポジトリ内の相対パスで指定してください）');
          return github.service.readRepo(repo, path);
        },
        'github.write_status': async (args) => {
          const repo = validateRepoSlug(args.repo);
          if (!repo) throw new Error('repo は "owner/repo" 形式で指定してください');
          return github.service.repoPermissions(repo);
        },
        'github.actions': async (args) => {
          const repo = validateRepoSlug(args.repo);
          if (!repo) throw new Error('repo は "owner/repo" 形式で指定してください');
          return github.service.listActionRuns(repo);
        },
        'github.push': async (args) => {
          const repo = validateRepoSlug(args.repo);
          if (!repo) throw new Error('repo は "owner/repo" 形式で指定してください');
          const branch = validateBranchName(args.branch);
          if (!branch) throw new Error('branch が不正です');
          const message = validateCommitMessage(args.message);
          if (!message) throw new Error('message が不正です');
          const files = resolveApprovedPushFiles(args.files, resolveDevRoot());
          return github.service.pushFiles({ repo, branch, message, files });
        },
        'github.dispatch': async (args) => {
          const repo = validateRepoSlug(args.repo);
          if (!repo) throw new Error('repo は "owner/repo" 形式で指定してください');
          const workflow = validateWorkflowId(args.workflow);
          if (!workflow) throw new Error('workflow が不正です');
          const ref = args.ref === undefined ? 'main' : validateBranchName(args.ref);
          if (!ref) throw new Error('ref が不正です');
          return github.service.dispatchWorkflow({ repo, workflow, ref, inputs: args.inputs as Record<string, string> | undefined });
        },
        'github.branch_delete': async (args) => {
          const repo = validateRepoSlug(args.repo);
          if (!repo) throw new Error('repo は "owner/repo" 形式で指定してください');
          const branch = validateBranchName(args.branch);
          if (!branch) throw new Error('branch が不正です');
          return github.service.deleteBranch(repo, branch);
        },
      }
    : {};
  // 実ブラウザ操作: BANTOH_BROWSER=1 + chrome-headless-shell がある場合のみ有効
  const browserTools = createBrowserToolsFromEnv(artifacts, vault, {
    // CAPTCHA 引き継ぎ（E6）: 検出したら記録し、ntfy へ「ユーザーの手待ち」を通知する。
    // 自動解題はしない。ユーザーがプロフィール画面のブラウザ欄で解いて再開する。
    onChallenge: (info) => {
      e6Store.recordHandoff({
        sessionId: info.sessionId, url: info.url, title: info.title,
        reason: info.reason, pendingAction: info.pendingAction,
      });
      // 手待ち通知は承認通知と同様、先回りゲートを通さず直接送る
      rawNotifier?.({
        kind: 'proactive',
        category: 'captcha',
        title: 'B.A.N.T.O.H. ブラウザがチャレンジで停止しました',
        message: `${info.title || info.url}: ${info.reason}。アプリのプロフィール→ブラウザ欄でご自身で解き、「再開」を押してください。`,
        dedupeKey: `captcha:${info.sessionId}:${info.url}`,
      });
    },
  });
  // スマートホーム（E6）: 起動時に保管庫参照が設定されている場合だけツールを登録する
  // （未設定ならツール・画面に出ない既存パターン）
  const smartHomeTools = e6Store.smartHomeConfig()
    ? createSmartHomeTools({ store: e6Store, vault: vault ?? undefined })
    : {};
  if (Object.keys(smartHomeTools).length > 0) console.log('bantoh smarthome: SwitchBot tools enabled');
  const feedTools = feeds ? createFeedTools(feeds) : {};
  const usageTools = createUsageTools(externalUsage);
  const sessionTools = createSessionTools({ sessions, router, jobs });
  const jobAdminTools = jobs ? createJobAdminTools({ jobs }) : {};
  // ホスト連携（Wave E）
  const hostTools = createHostToolsFromEnv();
  // DB読み取り照会（Wave F）
  const dbTools = createDbToolsFromEnv();
  const purchaseTools = createPurchaseTools(purchaseService);
  const pages = new PageStore(process.env.BANTOH_PAGES_DB ?? './bantoh-pages.sqlite');
  const pageTools = pages ? createPageTools(pages) : {};
  const extraTools = { ...artifactTools, ...vaultTools, ...(browserTools ?? {}), ...customTools, ...memoryTools, ...skillTools, ...mediaTools, ...socialTools, ...youtubeTools, ...githubTools, ...mailTools, ...smartHomeTools, ...feedTools, ...usageTools, ...sessionTools, ...jobAdminTools, ...hostTools, ...dbTools, ...purchaseTools, ...pageTools };
  let tools =
    builtinTools || Object.keys(extraTools).length > 0
      ? { ...(builtinTools ?? {}), ...extraTools }
      : undefined;
  jobToolRegistry.current = { ...(connectors?.tools() ?? {}), ...(tools ?? {}) };
  // ゴール管理: BANTOH_GOALS=0 で無効化。それ以外は常時有効
  const goals =
    process.env.BANTOH_GOALS !== '0'
      ? new GoalStore(process.env.BANTOH_GOALS_DB ?? './bantoh-goals.sqlite')
      : undefined;
  jobs?.seedGoalBriefingJobs(goals?.active().map((g) => ({ id: g.id, title: g.title })) ?? []);
  if (goals && goals.list().length === 0) {
    goals.create(
      'B.A.N.T.O.H. の開発',
      'Windows／Mac を母艦とし、Android／iOS から操作する全 OSS の個人 AI エージェントを自作する。',
    );
  }
  // RSS 自動記事化: 興味度が高い未読記事を定期的に記事化し、生成記事フィードへ流す
  if (feeds && generatedFeedId) {
    const genFeedId = generatedFeedId;
    let autoWriting = false;
    const autoWriteArticles = async () => {
      if (autoWriting) return;
      autoWriting = true;
      try {
        const store = feeds.raw;
        const taste = feedPrefs.taste();
        const terms = mergeLearnedTerms(
          computeInterestTerms({
            memory: memory
              ? memory.store.list({ status: 'active' }).map((m) => ({ subject: m.subject, content: m.content }))
              : [],
            goalTitles: goals ? goals.list().map((g) => g.title) : [],
            starredTitles: store.listItems({ filter: 'starred', limit: 50 }).map((i) => i.title),
          }),
          taste,
        );
        const doneGuids = new Set(
          store.listItems({ feedId: genFeedId, limit: 500 }).map((i) => i.guid),
        );
        const cutoff = Date.now() - 72 * 60 * 60 * 1000;
        const candidates = store
          .listItems({ filter: 'unread', limit: 200 })
          .filter((i) => i.feedId !== genFeedId && (i.publishedAt ?? i.fetchedAt) >= cutoff)
          .map((i) => ({ item: i, ...scoreWithTaste(i.title, i.summary ?? '', terms, taste) }))
          .filter((c) => c.score >= 3 && !doneGuids.has(`gen-rss-${c.item.id}`))
          .sort((a, b) => b.score - a.score)
          .slice(0, 3);
        for (const { item } of candidates) {
          try {
            const full = store.getItem(item.id);
            let sourceText = (full?.content ?? '').trim();
            if (sourceText.length < 800 && item.link) {
              try {
                const page = (await readWeb({ url: item.link })) as { text?: string };
                if (page.text && page.text.length > sourceText.length) sourceText = page.text.slice(0, 6000);
              } catch { /* 読めなければ摘要で記事化する */ }
            }
            if (!sourceText) sourceText = item.summary ?? item.title;
            const brief = feedPrefs.getBrief();
            const result = await router.route({
              messages: [{ role: 'user', content: 'この記事を題材に解説記事を書いてください' }],
              contextMessages: [
                { role: 'system', content: buildPersonaSystemMessage(personaStore.get()) },
                {
                  role: 'user',
                  content:
                    '次の記事を題材に、ユーザー本人のための解説記事を日本語で書いてください。前置きや作業宣言は書かず、必ず1行目を「# タイトル」で始めてください。\n' +
                    '1行目に「# 記事タイトル」、続けて **リード文：**（2〜3行）、**本文：**（背景・要点・なぜ注目かを含む500〜900字）。\n' +
                    (brief ? `フィードの方向付け（brief）: ${brief}\nこの方向付けに沿ってください。\n` : '') +
                    '\n' +
                    `元記事タイトル: ${item.titleJa ?? item.title}\n出典: ${item.feedTitle ?? ''} ${item.link}\n本文:\n${sourceText.slice(0, 6000)}`,
                },
              ],
            });
            const parts = splitTitleBody(result.response.text);
            const title = parts?.title ?? item.titleJa ?? item.title;
            const body = parts?.body ?? result.response.text;
            store.upsertItems(genFeedId, [{
              guid: `gen-rss-${item.id}`,
              title,
              link: item.link,
              summary: body.replace(/[#*]/g, '').replace(/\s+/g, ' ').slice(0, 200),
              content: body,
              author: `${item.feedTitle ?? 'RSS'} から自動記事化`,
              publishedAt: Date.now(),
            }]);
            console.log(`bantoh feeds: auto article generated: ${title}`);
          } catch { /* 1件の失敗で全体を止めない */ }
        }
      } finally {
        autoWriting = false;
      }
    };
    const firstTimer = setTimeout(() => { void autoWriteArticles(); }, 180_000);
    firstTimer.unref?.();
    const timer = setInterval(() => { void autoWriteArticles(); }, 15 * 60 * 1000);
    timer.unref?.();
    console.log('bantoh feeds: auto article pass enabled (interest score >= 3, up to 3 per pass)');
  }
  // hooks（条件検出エンジン、E2）: 1分間隔で軽量ポーリングする。
  // 通知は先回りゲート経由の notifier を使い、ジョブ実行は JobService に委ねる
  const hookService = new HookService(new HookStore(process.env.BANTOH_HOOKS_DB ?? './bantoh-hooks.sqlite'), {
    fetchUrlText: async (url) => {
      const result = (await fetchWeb({ url })) as { text?: string };
      return result.text ?? '';
    },
    listFeedItems: feeds
      ? () =>
          feeds.raw
            .listItems({ filter: 'unread', limit: 100 })
            .map((i) => ({ id: i.id, title: i.titleJa ?? i.title, summary: i.summary ?? '', fetchedAt: i.fetchedAt }))
        : undefined,
    scoreItem: (item) => {
      const taste = feedPrefs.taste();
      const terms = mergeLearnedTerms(
        computeInterestTerms({
          memory: memory
            ? memory.store.list({ status: 'active' }).map((m) => ({ subject: m.subject, content: m.content }))
            : [],
          goalTitles: goals ? goals.list().map((g) => g.title) : [],
          starredTitles: feeds ? feeds.raw.listItems({ filter: 'starred', limit: 50 }).map((i) => i.title) : [],
        }),
        taste,
      );
      return scoreWithTaste(item.title, item.summary, terms, taste).score;
    },
    notify: notifier,
    runJob: async (jobId) => {
      await jobs?.runNow(jobId);
    },
  });
  const hookTimer = setInterval(() => {
    hookService.tick().catch(() => undefined);
  }, 60_000);
  hookTimer.unref?.();
  // フックの会話ツール（OpenMuse 取り込み）: 会話から監視を仕掛けられるように
  // する。一覧は安全、作成・削除は承認制（ALWAYS_GATED_TOOLS）で、作成内容は
  // 承認レコードの args に固定される。検証は /api/hooks と同じ流儀に揃える。
  const hookTools: Record<string, ToolExecutor> = {
    'hook.list': async () => ({
      hooks: hookService.list().map((h) => ({
        id: h.id,
        name: h.name,
        kind: h.kind,
        url: h.url,
        keyword: h.keyword,
        enabled: h.enabled,
        lastCheckedAt: h.lastCheckedAt,
        lastFiredAt: h.lastFiredAt,
        failureCount: h.failureCount,
        lastError: h.lastError,
      })),
    }),
    'hook.create': async (args) => {
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name || name.length > 60) throw new Error('名前は1〜60文字で指定してください');
      const kind =
        args.kind === 'feed-score' || args.kind === 'feed-keyword' ||
        args.kind === 'url-contains' || args.kind === 'url-price'
          ? args.kind
          : 'url-change';
      const url = typeof args.url === 'string' ? args.url.trim() : '';
      const keyword = typeof args.keyword === 'string' ? args.keyword.trim() : '';
      if (kind === 'url-change' || kind === 'url-contains' || kind === 'url-price') {
        let ok = false;
        try {
          const u = new URL(url);
          ok = u.protocol === 'http:' || u.protocol === 'https:';
        } catch {
          ok = false;
        }
        if (!ok) throw new Error('監視 URL（http/https）が必要です');
      }
      if ((kind === 'feed-keyword' || kind === 'url-contains') && !keyword) {
        throw new Error('キーワード（出現を監視する文字列）が必要です');
      }
      if (
        kind === 'url-price' &&
        !(typeof args.priceThreshold === 'number' && Number.isFinite(args.priceThreshold) && args.priceThreshold > 0)
      ) {
        throw new Error('価格のしきい値（正の数）が必要です');
      }
      const hook = hookService.create({
        name,
        kind,
        url,
        keyword,
        threshold:
          typeof args.threshold === 'number' && Number.isFinite(args.threshold)
            ? Math.min(50, Math.max(1, Math.floor(args.threshold)))
            : 3,
        intervalSec:
          typeof args.intervalSec === 'number' && Number.isFinite(args.intervalSec)
            ? Math.floor(args.intervalSec)
            : undefined,
        priceThreshold:
          typeof args.priceThreshold === 'number' && Number.isFinite(args.priceThreshold)
            ? args.priceThreshold
            : undefined,
        priceDirection: args.priceDirection === 'above' ? 'above' : 'below',
        action: args.action === 'job' ? 'job' : 'notify',
        jobId: typeof args.jobId === 'string' ? args.jobId : '',
        enabled: args.enabled !== false,
      });
      return { id: hook.id, name: hook.name, kind: hook.kind, intervalSec: hook.intervalSec };
    },
    'hook.delete': async (args) => {
      const id = typeof args.id === 'string' ? args.id : '';
      if (!id || !hookService.remove(id)) throw new Error('フックが見つかりません（id を確認してください）');
      return { deleted: true, id };
    },
  };
  tools = { ...(tools ?? {}), ...hookTools };
  // 注文の確認リマインド（E6）: 状態が変わっていない（未完了で最終確認から
  // 3日以上）注文について、「期限」ではなく「確認を促す」通知を出す。
  // 同じ注文への再通知は3日に1回まで。
  const orderReminderTimer = setInterval(() => {
    try {
      const now = Date.now();
      for (const order of e6Store.ordersDueForCheck(now)) {
        if (order.lastRemindedAt && now - order.lastRemindedAt < 3 * 24 * 3_600_000) continue;
        e6Store.markOrderReminded(order.id);
        notifier?.({
          kind: 'proactive',
          category: 'order-check',
          title: 'B.A.N.T.O.H. 注文の確認リマインド',
          message: `「${order.item}」（${order.store}）の状態が最終確認から3日以上変わっていません。配送状況を確認し、注文画面で「確認した」を押してください。`,
          dedupeKey: `order-check:${order.id}:${order.lastCheckedAt}`,
        });
      }
    } catch { /* リマインドの失敗は本体に影響させない */ }
  }, 30 * 60_000);
  orderReminderTimer.unref?.();
  // 購入ハーネスの再確認（要件4）：submitted のまま確定が取れない注文を
  // 初回 +10分・最終 +30分で確認し、なお不明なら unknown にして通知する。
  const purchaseRecheckTimer = setInterval(() => {
    purchaseService.tickRechecks().catch(() => undefined);
  }, 60_000);
  purchaseRecheckTimer.unref?.();
  // C3: ターン単位のツール呼び出しトレース（アクティビティ画面から追えるように）
  const toolTrace = new ToolTraceStore(
    process.env.BANTOH_TOOLTRACE_DB ?? './bantoh-tool-trace.sqlite',
  );
  const slack = new SlackService({
    // C-03 の受け皿：Slack の発言はチャンネル単位の専用セッションへ取り込む。
    // 本体のチャットターン（判定・ツールループ・承認・照合ゲート）への接続は、
    // server.ts のターン実行を内部入口として切り出す作業が前提になるため、
    // ここでは router.route へ直接つながない（安全装置を通らない別経路を作らない）。
    // 返信は受付の固定文のみで、会話の続きは本体チャット側のセッションで扱う。
    onMessage: async (message) => {
      if (!sessions) return;
      const title = `Slack ${message.channel}`;
      const session = sessions.list({ includeArchived: true }).find((item) => item.title === title)
        ?? (() => {
          const created = sessions.create();
          sessions.rename?.(created.id, title);
          return sessions.get(created.id)!;
        })();
      sessions.append(session.id, [{ role: 'user' as const, content: message.text }]);
      await slack.postMessage(
        message.channel,
        'メッセージを受け付けました。Slack からの会話は現在は受け取りのみで、本体チャットのセッション「' + title + '」に記録されています。',
        message.threadTs ?? message.ts,
      ).catch(() => undefined);
    },
  });
  const server = createGatewayServer({
    toolTrace,
    // 誠実さ対策①: プローブ台帳（BANTOH_HONESTY_PROBES_DB で変更可）
    honestyProbesDbPath: process.env.BANTOH_HONESTY_PROBES_DB ?? './bantoh-honesty.sqlite',
    jobs,
    ideas: ideaStore,
    hooks: hookService,
    proactive: proactiveGate,
    feedPrefs,
    permissions: e4Store,
    e6: e6Store,
    purchaseGrantCheck: (tool, args) =>
      e6Store.purchaseGrantCheck(tool, args) || purchaseService.grantCheck(tool, args),
    payments: paymentMethods,
    purchase: purchaseService,
    webpush,
    cliWorkers,
    mail,
    buildCommit: process.env.BANTOH_BUILD_COMMIT ?? 'unknown',
    artifacts,
    goals,
    pages,
    skills,
    media,
    social,
    xAccounts,
    github,
    vault,
    customConnectors,
    connectors,
    feeds,
    externalUsage,
    tools,
    router,
    budget,
    delegation,
    audit,
    memory,
    slack,
    // 承認リクエストの通知（BANTOH_NTFY_URL 等が設定された場合のみ有効）
    notify: notifier,
    // 承認の有効期限（BANTOH_APPROVAL_TTL_MS、既定10分）
    approvalTtlMs: approvalTtlFromEnv(),
    // 承認レコードの永続化（BANTOH_APPROVALS_DB。再起動で承認待ちが消えないように）
    approvalsDbPath: process.env.BANTOH_APPROVALS_DB,
    brain,
    sessions,
    persona: config.persona,
    // 表示名はユーザーが設定画面から変更できる。変更はファイルへ永続化する
    // （BANTOH_PERSONA_FILE、既定 ./bantoh-persona.json。コンテナでは /app 配下＝母艦に残る）
    personaStore,
    brainContextInChat: process.env.BANTOH_BRAIN_CONTEXT === '1',
    // Web UI（apps/web のビルド成果物）を同じポートで配信する。BANTOH_WEB_DIST で上書き可
    webRoot: process.env.BANTOH_WEB_DIST ?? fileURLToPath(new URL('../../web/dist', import.meta.url)),
    // ホスト型配布のアクセストークン（BANTOH_ACCESS_TOKEN）。設定時のみ /api/* に
    // Bearer トークンを要求する。未設定なら従来どおり認証なし（tailnet 前提）。
    accessToken: process.env.BANTOH_ACCESS_TOKEN?.trim() || undefined,
    listCandidates: async () => {
      const modelsByConnection = new Map<string, Awaited<ReturnType<ProviderAdapter['listModels']>>>();
      for (const [id, provider] of providers) {
        try {
          modelsByConnection.set(id, await provider.listModels());
        } catch {
          modelsByConnection.set(id, []);
        }
      }
      // 会話候補一覧からもプロトコル不適合モデルを外す（Router の excludeModel と対）
      return buildCandidates(config.connections, modelsByConnection).filter(
        (c) => !isNonConversationalModel(c.modelId),
      );
    },
  });
  if (slack.configured) slack.start();
  return { server, config, audit, judge };
}

const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  // BANTOH_REDIS_URL があれば Redis/BullMQ キューを使う（失敗時は SQLite へ落とす）。
  // bullmq サブパスは動的 import とし、未使用時に Redis 接続を要求しない。
  let delegationQueue: TaskQueue | undefined;
  const redisUrl = process.env.BANTOH_REDIS_URL;
  if (redisUrl) {
    try {
      const { createBullMQTaskQueue } = await import('@bantoh/delegation/bullmq');
      const handle = createBullMQTaskQueue(redisUrl);
      delegationQueue = handle.queue;
      console.log('bantoh delegation: Redis/BullMQ queue enabled');
    } catch (err) {
      console.warn('bantoh delegation: failed to init Redis queue, falling back to SQLite', err);
    }
  }
  const { server, judge } = buildGatewayFromConfig(undefined, delegationQueue);
  // 判定モデルの予熱と常駐維持（SystemOne のときのみ実働。それ以外は無処理）
  startJudgeWarmup(judge);
  if (process.env.BANTOH_ACCESS_TOKEN?.trim()) {
    console.log('bantoh auth: access token required for /api/* (BANTOH_ACCESS_TOKEN)');
  }
  const port = Number(process.env.PORT ?? 8787);
  server.listen(port, () => {
    console.log(`bantoh-gateway listening on :${port}`);
  });
}
