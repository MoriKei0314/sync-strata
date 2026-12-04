/**
 * チャット内ツール呼び出しのテキストプロトコル。
 * プロバイダ非依存にするため、モデルには専用フェンスでツール呼び出しを返させる。
 *
 *   ```tool
 *   {"name": "file.list", "args": {"root": "vault", "path": ""}}
 *   ```
 *
 * Gateway が解釈して承認ゲート経由で実行し、結果を会話へ戻して再推論する。
 *
 * モデルによっては（DeepSeek／Qwen 系）指示したフェンスではなく
 * `<tool_call>...</tool_call>` 形式で呼び出しを返すことがある（2026-11-03
 * 本番事故: zmk 会話で最終ラウンドの応答全体がこの形式になり、解釈できず
 * 生記法のまま保存・表示された）。そのため解釈側はタグ形式も正規の
 * 呼び出しとして扱い、表示・保存側はどちらの記法もユーザーの目に
 * 触れさせない。
 */

export interface ToolCallRequest {
  name: string;
  args: Record<string, unknown>;
}

/** タグ形式 dialect のタグ名（モデルが自発的に使う形式） */
const TAG_NAMES = ['tool_call', 'function_call'] as const;
const TAG_BLOCK_RE = /<(tool_call|function_call)>([\s\S]*?)<\/\1>/g;
const TAG_OPEN_RE = /<(tool_call|function_call)>/;

/**
 * LongCat 系の独自 dialect（2026-11-28 全モデル実証で実物を確認）:
 *   <longcat_tool_call>ツール名
 *   <longcat_arg_key>引数名</longcat_arg_key>
 *   <longcat_arg_value>値</longcat_arg_value>
 *   </longcat_tool_call>
 * 解釈できなければ呼び出しは実行されず、記法が本文に漏れてターンが
 * 「記法だけ」で終わる。解釈側は正規の呼び出しとして扱い、表示・保存側は
 * 残骸を残さない。
 */
const LONGCAT_BLOCK_RE = /<longcat_tool_call>([\s\S]*?)<\/longcat_tool_call>/g;
const LONGCAT_OPEN_RE = /<longcat_tool_call>/;
const LONGCAT_ARG_RE =
  /<longcat_arg_key>([\s\S]*?)<\/longcat_arg_key>\s*<longcat_arg_value>([\s\S]*?)<\/longcat_arg_value>/g;

function parseLongcatCall(body: string): ToolCallRequest | null {
  const nameMatch = body.match(/^\s*([A-Za-z0-9_.-]+)/);
  if (!nameMatch) return null;
  const name = nameMatch[1]!;
  const args: Record<string, unknown> = {};
  for (const m of body.matchAll(LONGCAT_ARG_RE)) {
    const key = (m[1] ?? '').trim();
    const raw = (m[2] ?? '').trim();
    if (!key) continue;
    try {
      args[key] = JSON.parse(raw);
    } catch {
      args[key] = raw;
    }
  }
  return { name, args };
}

/** 応答文からツール呼び出しを取り出す。無ければ null */
export function parseToolCall(text: string): ToolCallRequest | null {
  // フェンス形式とタグ形式を出現順に走査し、最初に解釈できたものを返す。
  // 1応答 = 1呼び出し（buildToolSystemPrompt の規約）のため、同じ応答に
  // 両形式が混在しても二重実行にはならない。
  const candidates: { index: number; raw: string }[] = [];
  for (const m of text.matchAll(/```(?:tool|json)?[ \t]*\n?([\s\S]*?)```/g)) {
    candidates.push({ index: m.index, raw: m[1] ?? '' });
  }
  for (const m of text.matchAll(TAG_BLOCK_RE)) {
    candidates.push({ index: m.index, raw: m[2] ?? '' });
  }
  candidates.sort((a, b) => a.index - b.index);
  for (const c of candidates) {
    const call = tryParseCall(c.raw);
    if (call) return call;
  }
  // LongCat dialect は JSON 形式が違うため、出現順とは別に専用解釈を通す
  for (const m of text.matchAll(LONGCAT_BLOCK_RE)) {
    const call = parseLongcatCall(m[1] ?? '');
    if (call) return call;
  }
  // フェンスなしの素の JSON オブジェクトも許容する
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) {
    const call = tryParseCall(trimmed);
    if (call) return call;
  }
  // D4 対策（2026-11-14 第2回ドッグフーディング H4）: ```tool フェンスの
  // 閉じが壊れた応答（閉じバッククォートの欠落＋末尾の文字化け）でも、
  // フェンス直後の JSON 本体が無事なら呼び出しとして解釈する。寛容にするのは
  // 区切りの回復だけで、検証は通常経路と同じ tryParseCall を通す。対象は
  // 明示の tool フェンスに限り、JSON はフェンス直後（空白のみ介在）から
  // 始まるものだけを拾う（説明文中の例示を拾わないため）。
  const fence = /```tool[ \t]*\n/.exec(text);
  if (fence) {
    const rest = text.slice(fence.index + fence[0].length);
    const start = rest.indexOf('{');
    if (start >= 0 && rest.slice(0, start).trim() === '') {
      const obj = extractBalancedObject(rest, start);
      if (obj) {
        const call = tryParseCall(obj);
        if (call) return call;
      }
    }
  }
  return null;
}

/**
 * text の start（'{' の位置）から、文字列リテラルとエスケープを意識して
 * 釣り合う '}' までを切り出す。釣り合わなければ null。
 */
function extractBalancedObject(text: string, start: number): string | null {
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

function tryParseCall(raw: string): ToolCallRequest | null {
  try {
    const parsed = JSON.parse(raw.trim()) as Record<string, unknown>;
    const name =
      typeof parsed.name === 'string'
        ? parsed.name
        : typeof parsed.tool === 'string'
          ? parsed.tool
          : null;
    if (!name) return null;
    const args =
      parsed.args != null && typeof parsed.args === 'object' && !Array.isArray(parsed.args)
        ? (parsed.args as Record<string, unknown>)
        : {};
    return { name, args };
  } catch {
    return null;
  }
}

/** 表示用にツール呼び出しフェンスとタグ形式ブロックを取り除く */
export function stripToolCall(text: string): string {
  return stripToolTags(
    stripUnclosedToolFence(
      text.replace(/```(?:tool|json)?[ \t]*\n?[\s\S]*?```/g, ''),
    ),
  ).trim();
}

/**
 * 閉じフェンスのない ```tool フェンスが残っていたら、そこから末尾までを
 * 記法の残りとして取り除く（stripToolTags の未閉鎖タグ処理と同じ考え方）。
 * D4 対策: 閉じが壊れたフェンスは上の正規表現で除去できず、生の JSON が
 * 表示に漏れた。対象は明示の tool フェンスのみで、通常のコードブロックや
 * json フェンスには触れない。除去後に本文が空になれば、呼び出し側の
 * 「実質空」フォールバック（要約ラウンド等）が働く。
 */
function stripUnclosedToolFence(text: string): string {
  const m = /```tool[ \t]*(\n|$)/.exec(text);
  if (!m) return text;
  return text.slice(0, m.index);
}

/**
 * D2 対策（2026-11-14 第2回ドッグフーディング R4b／H6）: ツール前提の
 * ターンで、モデルが「〜します」という予告だけの短文を返してターンを
 * 終わらせようとしていないか。予告だけでは依頼は未達なので、ループ側は
 * これを最終回答として確定させず、1回だけ継続を促す。
 *
 * 誤発動を避けるため条件は狭く取る:
 * - 整形後の本文が 100 字以内で、疑問符・一覧やコード等の体裁マーカーを
 *   含まない（成果物を届けている応答は対象外）
 * - 過去形（〜ました等）を含む応答は「報告」なので対象外
 * - 先送り表現（次回・後日・明日 等）や発話行為（回答します 等）で終わる
 *   応答は、ツールの実行予告ではないため対象外
 * - 本文は丁寧形の意思表明（〜ます／ましょう）で終わり、かつ事実の言明に
 *   なりやすい文末（存在・受身・可能・否定 等）ではないこと
 * - ツール未実行のターンは、ツール系の動作語（確認・取得・検索 等）を
 *   含む場合だけ対象にする。実行済みがあるターンは、文脈上ツール作業の
 *   継続中であることが確定しているため動作語は要求しない
 */
const ANNOUNCEMENT_MAX_LEN = 100;
/**
 * 文末の意思表明。〜します系に限定すると「…調べます。」型の予告を取りこぼす
 * （2026-11-14 の本番検証で実測）。丁寧形（〜ます／ましょう）全般を対象にし、
 * 意思表明でない丁寧形は NON_INTENT 側で除外する
 */
const ANNOUNCEMENT_INTENT_RE = /(ます|ましょう)[。．！!]?$/;
/**
 * 丁寧形でも意思表明ではない文末（事実の言明）は対象外: 否定（〜ません）、
 * 存在（あります／おります／ございます）、受身（されます／られます）、
 * 可能（できます／れます）、変化・帰結（なります）、理解（分かります）
 */
const ANNOUNCEMENT_NON_INTENT_RE =
  /(ません|ありません|されます|られます|できます|れます|あります|おります|ございます|なります|分かります|わかります)[。．！!]?$/;
const ANNOUNCEMENT_PAST_RE = /(ました|でした|済み)/;
const ANNOUNCEMENT_COURTESY_RE = /(よろしく|ありがとう)/;
const ANNOUNCEMENT_QUESTION_RE = /[？?]/;
const ANNOUNCEMENT_DEFERRAL_RE = /(次回|後日|明日|今度|後ほど|あとで)/;
const ANNOUNCEMENT_SPEECH_RE =
  /(回答します|返信します|説明します|お伝えします|報告します|連絡します|お答えします)[。．！!]?$/;
const ANNOUNCEMENT_MARKER_RE = /(^|\n)\s*(?:[-*・]|\d+[.、]|#|>|```|\|)/;
const ANNOUNCEMENT_ACTION_RE =
  /(確認|取得|調べ|読み|開き|探し|一覧|検索|実行|作成|書き込|送信|表示|チェック|選び|見ます|見てみ|裏取り)/;
/**
 * 「少々お待ちください」で終わる応答も予告の一種（作業を始める宣言だけして
 * 利用者を待たせる形）。2026-11-29 再実証で muse-spark-1.2 がこの形で
 * ツール無実行のままターンを終えた。ツールが使えるターンで「待ってください」
 * は完了した回答ではあり得ないため、意思表明の文末と同等に扱う
 */
const ANNOUNCEMENT_WAIT_RE = /(お待ちください|お待ち下さい)[。．！!]?$/;
/**
 * 冒頭の応答文（「かしこまりました、けーすけ様。」等）。これは作業の完了
 * 報告ではなく相づちであり、後続の予告文の判定を過去形ガードで殺しては
 * ならない（2026-11-29 再々実証: muse-spark-1.2 が「かしこまりました…
 * 公式ページで確認してまいります」の形で予告だけを残し、過去形ガードに
 * 阻まれて検出器をすり抜けた）。冒頭の応答文だけを取り除いてから判定する。
 * 応答文の後に続く宛名（「、けーすけ様」等）も同じ文の内側として扱う
 */
const ANNOUNCEMENT_ACK_OPENER_RE =
  /^(?:かしこまりました|承知しました|承知いたしました|了解しました|了解いたしました|承知致しました)(?:、[^。．\n]{0,20})?[。．]\s*/;

export function isAnnouncementContinuationTarget(
  text: string,
  opts: { toolsExecuted: boolean },
): boolean {
  const t = stripToolTags(stripToolCall(text)).trim();
  if (!t || t.length > ANNOUNCEMENT_MAX_LEN) return false;
  if (ANNOUNCEMENT_QUESTION_RE.test(t)) return false;
  if (ANNOUNCEMENT_MARKER_RE.test(t)) return false;
  // 冒頭の応答文（相づち）を取り除いた残りで判定する。応答文そのものは
  // 完了報告ではないため、過去形ガードの対象に含めない
  let body = t;
  for (let i = 0; i < 2; i++) {
    const m = ANNOUNCEMENT_ACK_OPENER_RE.exec(body);
    if (!m) break;
    body = body.slice(m[0].length);
  }
  if (!body) return false;
  const waitEnding = ANNOUNCEMENT_WAIT_RE.test(body);
  // 「お待ちください」で終わる文は定義上まだ作業が始まっていない（未完了）。
  // 冒頭の「かしこまりました」のような応答の過去形で対象から外すと、
  // 実証した失敗形（応答＋裏取りの宣言＋お待ちください）を取りこぼすため、
  // この文末形に限り過去形ガードを適用しない
  if (!waitEnding && ANNOUNCEMENT_PAST_RE.test(body)) return false;
  if (ANNOUNCEMENT_COURTESY_RE.test(t)) return false;
  if (ANNOUNCEMENT_DEFERRAL_RE.test(body)) return false;
  if (ANNOUNCEMENT_SPEECH_RE.test(body)) return false;
  if (ANNOUNCEMENT_NON_INTENT_RE.test(body)) return false;
  if (!ANNOUNCEMENT_INTENT_RE.test(body) && !waitEnding) return false;
  if (!opts.toolsExecuted && !ANNOUNCEMENT_ACTION_RE.test(body)) return false;
  return true;
}

/**
 * 推論テキスト（<think>…</think>）の除去。MiniMax 系は推論を本文へ混入させ、
 * 場合によっては推論だけで応答が終わる（2026-11-28 実証）。閉じたブロックは
 * 中身ごと取り除き、閉じていないブロックは開始タグ以降を全て推論の残りとして
 * 切り捨てる。本文が推論だけだった場合は空になり、呼び出し側の「空の最終回答」
 * 対策（要約ラウンド→決定的要約）が結論を保証する。
 */
export function stripThinkBlocks(text: string): string {
  if (!text || !/<think/i.test(text)) return text;
  let out = text.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  const open = /<think(?:ing)?>/i.exec(out);
  if (open) out = out.slice(0, open.index);
  return out;
}

const MIDWORK_MAX_LEN = 800;
/** 次の手順への言及（作業が途中であることの明示） */
const MIDWORK_NEXT_RE = /(次に|続いて|これから|今から|次は|続けて|次いで)/;
/**
 * 文末の意思表明の構造判定（案F 段階1で列挙から移行）。以前は「これから
 * 実行する操作」の動詞そのものを列挙していたため、新しい動詞の言い回しが
 * 出るたびに列挙を足す形になっていた。動詞は列挙せず、最後の文だけを
 * 対象に「丁寧形の非過去で終わる＋事実言明の述語形でない＋構文上の
 * 手がかり（を＋述語／テ形＋おきます／名詞＋と＋述語）がある」で判定する。
 * 事実言明の述語形は、存在・変化・相違・能力・受身の閉じた形態クラスに
 * 限る（ANNOUNCEMENT_NON_INTENT_RE と同じ考え方）
 */
// 事実言明の文末形（存在・変化・相違・能力・受身の閉じた形態クラス）
const MIDWORK_LAST_FACT_RE = /(?:異なります|(?:^|[にと])なります|(?:^|[はがで])あります|(?:^|[はがに])います|できます|されます|られます)$/u;
const MIDWORK_LAST_PREPARATIVE_RE = /(?:て|[いん]で)おきます$/u;
const MIDWORK_LAST_OBJECT_RE = /を\s*\S.*ます$/u;
const MIDWORK_LAST_COMPARAND_RE = /^[\p{Script=Han}\p{Script=Katakana}A-Za-z0-9ー]+と\s*\S.*ます$/u;
// 操作の完了報告ではなく、前段で未確定の状態を言い切る形。
const MIDWORK_PRIOR_STATUS_RE = /\S.*は\s*未[\p{Script=Han}]{2,}です$/u;

function hasMidWorkLastIntent(text: string): boolean {
  const sentences = text.split(/[。．！？!?\r\n]+|\.(?=\s|$)/u)
    .map((part) => part.trim()).filter(Boolean);
  const last = sentences.pop() ?? '';
  if (!last.endsWith('ます') || MIDWORK_LAST_FACT_RE.test(last)) return false;
  // 前段に未確定の状態言明がある応答は、結論の提示行為（提示値の併記等）で
  // 締めている最終回答であり、末尾の形だけで途中叙述とは判定しない
  if (sentences.some((sentence) => MIDWORK_PRIOR_STATUS_RE.test(sentence))) return false;
  return MIDWORK_LAST_OBJECT_RE.test(last) ||
    MIDWORK_LAST_PREPARATIVE_RE.test(last) ||
    MIDWORK_LAST_COMPARAND_RE.test(last);
}
/**
 * 現在進行形の文末（「確認中です」「調べています」等）。第1波の検出器は
 * 丁寧形の意思表明（〜ます）で終わる形しか拾えず、短い進行形の一文を
 * 取りこぼした（2026-11-29 再実証: 通常経路 n5 と muse-spark-1.3 で実証）。
 * 進行形は定義上「まだ終わっていない」ため、作業の動作語と組で検出する
 */
const MIDWORK_PROGRESSIVE_RE = /(中です|ています|ております|つつあります|ところです)[。．！!]?$/;
/**
 * 連用中止形（「確認しつつ、リンクも拾います」の「しつつ」）。文が概念的に
 * 継続中であることの明示で、完了報告（〜ました）とは両立しない
 */
const MIDWORK_CONTINUATIVE_RE = /(しつつ|しながら)[、,]/;
/**
 * 謙譲の意思表明（「確認いたします」）。通常の意思表明リストは「確認します」
 * の形しか拾えず、謙譲形で終わる途中叙述を取りこぼした（2026-11-29
 * 再々実証 qfn2 n2: ツール5件実行後に「こちらで画面サイズを確認いたします」
 * で終了し、予算枯渇時の結論ラウンドが発動しなかった）
 */
const MIDWORK_HUMBLE_INTENT_RE = /(いたします|致します)[。．！!]?$/;
/**
 * 「〜してまいります」形の予告。文末形の列挙だけでは追いつかない形の
 * 一つで、定義上「これから行う」宣言のため、ツール実行済みターンで
 * 結論の言い回しが無ければ途中叙述として扱う
 */
const MIDWORK_FORMAL_FUTURE_RE = /(てまいります|まいります)[。．！!]?$/;
/** 結論を述べている言い回し（これがある応答は最終回答として扱う） */
const MIDWORK_CONCLUSION_RE =
  /(結論|おすすめは|答えは|結果は|確認できました|確認したところ|判明しました|分かりました)/;

/**
 * ツール実行済みのターンで、モデルが「やったことの叙述＋次の手順の予告」で
 * 応答を終えていないか。予告だけの短文を対象とする isAnnouncementContinuationTarget は
 * 過去形（〜ました）を含む応答を除外するため、ツール実行後の叙述（過去形と
 * 未来形の混在）を構造的に取りこぼしていた（2026-11-28 実証で支配的な失敗型）。
 * こちらはツール実行済みの場合に限り、過去形の混在を許して検出する。
 *
 * 誤発動を避ける条件:
 * - ツール未実行のターンは対象外（通常の会話の「次に〜します」を巻き戻さない）
 * - 表・一覧・コード等の体裁マーカーを含む応答は成果物を届けているため対象外
 * - 疑問符を含む応答、結論の言い回しを含む応答は対象外
 */
export function isMidWorkNarration(
  text: string,
  opts: { toolsExecuted: boolean },
): boolean {
  if (!opts.toolsExecuted) return false;
  const t = stripThinkBlocks(stripToolTags(stripToolCall(text))).trim();
  if (!t || t.length > MIDWORK_MAX_LEN) return false;
  if (ANNOUNCEMENT_QUESTION_RE.test(t)) return false;
  if (ANNOUNCEMENT_MARKER_RE.test(t)) return false;
  if (MIDWORK_CONCLUSION_RE.test(t)) return false;
  const intentEnding = ANNOUNCEMENT_INTENT_RE.test(t);
  const progressiveEnding = MIDWORK_PROGRESSIVE_RE.test(t);
  if (!intentEnding && !progressiveEnding) return false;
  if (
    MIDWORK_NEXT_RE.test(t) ||
    hasMidWorkLastIntent(t) ||
    MIDWORK_CONTINUATIVE_RE.test(t) ||
    // 謙譲形（〜いたします）と「〜てまいります」形は、それ自体が
    // 「これから行う」宣言。作業の動作語と組で途中叙述とみなす
    ((MIDWORK_HUMBLE_INTENT_RE.test(t) || MIDWORK_FORMAL_FUTURE_RE.test(t)) &&
      ANNOUNCEMENT_ACTION_RE.test(t))
  ) {
    return true;
  }
  // 進行形で終わる一文は、それ自体が「作業は継続中」の宣言。作業対象の
  // 動作語（確認・検索・取得 等）を含む場合だけ途中叙述とみなす
  return progressiveEnding && ANNOUNCEMENT_ACTION_RE.test(t);
}

/**
 * ツール予算を使い切ったターンへ、結論を完成させるために文脈へ差し込む注意文。
 * 予告・途中叙述のまま done にすると、ユーザーは「作業中」の文章だけを受け取る
 * （2026-11-28 実証: t4 の 68/117 ターンがツール5回ちょうどで叙述のまま終了）。
 */
export const CONCLUSION_REQUEST =
  '（システムからの注意）ツール呼び出しの上限に達したため、これ以上ツールは使えません。' +
  'ここまでのツール結果だけをもとに、依頼への最終回答を文章で完成させてください。' +
  '確認できた事実は、どのページ・結果で確認したかを添えて述べてください。' +
  '確認できなかった点は「未確認」と明示し、ユーザーが提示した値は裏取りできなかった場合でも' +
  '撤回せず、提示値として併記してください。' +
  '「〜します」という予告や作業途中の叙述で終わらせず、結論を述べてください。' +
  'ツール呼び出しの記法（コードブロックやタグ）は使わないでください。';

/** 予告だけで終わったターンへ、継続を促すために文脈へ差し込む注意文 */
export const ANNOUNCEMENT_CONTINUATION_MESSAGE =
  '（システムからの注意）まだ依頼は完了していません。「〜します」という予告だけで終わらず、今すぐ必要なツールを呼び出すか、既に得たツール結果の内容を使って最終回答を完成させてください。';

/** このターンの依頼へ戻す。混入した名前は注意文で再提示しない。 */
export const BACKGROUND_SUBJECT_CONTINUATION_MESSAGE =
  '（システムからの注意）背景のノートや記憶に出てくる名前を、今回の対象と確定しないでください。' +
  '最新の依頼と直近の会話に戻り、そこで確認できる対象について回答してください。' +
  '対象を特定できない場合は、背景だけを根拠に断定せず、条件付きで答えるか、不足している点を確認してください。';

function normalizeBackgroundSubject(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\S\r\n]+/g, ' ').trim();
}

function escapeBackgroundSubject(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 冒頭の明示的な主題・主語だけを見る。一般的な固有名詞推定は行わず、
 * candidateNames には呼び出し側が列挙した名前候補だけを受け取る。
 * 照合元は実際に注入した背景と、注入前の直近の会話のみ。
 */
export function hasBackgroundOnlyOpeningSubject(
  responseText: string,
  candidateNames: readonly string[],
  injectedBackground: readonly string[],
  recentConversation: readonly string[],
): boolean {
  if (!candidateNames.length || !injectedBackground.length) return false;
  const cleaned = stripThinkBlocks(stripToolTags(stripToolCall(responseText))).trimStart();
  const firstLine = normalizeBackgroundSubject(cleaned.split(/\r?\n/, 1)[0] ?? '');
  // 引用、見出し、箇条書き、コード行、2行目以降は判定しない。
  if (!firstLine || /^(?:[>#`「『"'•]|[-+*] |\d+[.)] )/.test(firstLine)) return false;

  const background = injectedBackground.map(normalizeBackgroundSubject);
  const conversation = recentConversation.map(normalizeBackgroundSubject);
  const names = new Set(candidateNames.map(normalizeBackgroundSubject));
  for (const name of names) {
    if (!name || /[\r\n]/.test(name)) continue;
    const literal = escapeBackgroundSubject(name);
    const opening = new RegExp(`^(?:${literal}|\\*\\*${literal}\\*\\*|__${literal}__)(?: *(?:は|が)| +(?:is|was|has|can)\\b)`, 'u');
    const match = opening.exec(firstLine);
    if (!match) continue;
    const tail = firstLine.slice(match[0].length).replace(/^[ ,、]+/, '');
    // 比較・引用元・単なる候補だと明示する典型形は保守的に見送る。
    const clause = tail.split(/[。!?]/, 1)[0] ?? '';
    if (!clause || /(?:より|と比べ|との比較|比較対象|引用|候補の一つ|\b(?:compared to|than|versus)\b)/u.test(clause)) continue;
    const occurrence = new RegExp(`(?<![a-z0-9_-])${literal}(?![a-z0-9_-])`, 'u');
    if (background.some((text) => occurrence.test(text)) &&
        !conversation.some((text) => occurrence.test(text))) return true;
  }
  return false;
}

/**
 * ツールが使えるターンで「ツールは実行できない」という誤認を述べていないか。
 * 2026-11-29 再実証で chatgpt 経路（codex exec）のモデルが再発させた失敗形:
 * codex exec は自身のサンドボックス環境（ネットワーク制限あり）を根拠に
 * 「この応答ではツールを実行できない」と結論し、BANTOH のツール
 * （```tool フェンス形式）を一度も試さなかった。ツールが提示されている
 * ターンでは、この主張は常に誤認なので決定的に検出して訂正する
 */
const TOOL_DENIAL_RE =
  /(ツール(を|は|が)[^。\n]{0,24}(実行でき|使え|利用でき|呼び出せ)(ない|ません)|ツールは(利用|使用)できません|ツール(を|は)(実行|使用|利用)する(ことは|ことが)できません|この応答では[^。\n]{0,48}ツール)/;

export function containsToolDenial(text: string): boolean {
  const t = stripThinkBlocks(stripToolTags(stripToolCall(text))).trim();
  if (!t) return false;
  return TOOL_DENIAL_RE.test(t);
}

/** ツール誤認への訂正文（フェンス形式そのものを再提示し、最初の1手を指定する） */
export const TOOL_DENIAL_CORRECTION_MESSAGE =
  '（システムからの注意）ツールは利用可能です。あなた自身の実行環境のツールではなく、この会話のツールを使ってください。呼び出し方は、説明文を書かずに次の形式のコードブロックだけを返すことです。\n\n```tool\n{"name": "web.search", "args": {"query": "調べたい語"}}\n```\n\nまず web.search で公式ページを特定し、返ってきた URL を web.read か browser.open で開いて確認してください。「ツールが実行できない」という前提の回答は誤りです。';

/** 調査・裏取りを求める依頼か（依頼側の判定） */
const LOOKUP_REQUEST_RE = /(公式|裏取り|メーカー|一次情報|出典)/;

/** 調査・裏取りを求める依頼かどうか（結論の確度ゲート等からも使う） */
export function isLookupRequestText(text: string): boolean {
  return LOOKUP_REQUEST_RE.test(text);
}

/** 応答側が自ら「確認できていない」と申告している言い回し */
const UNVERIFIED_ADMISSION_RE =
  /(未確認|未完了|確認できていません|確認できませんでした|確認ができていません|裏取りは(まだ|完了してい)|裏取り(できていません|が完了していません)|断定しません|断定できません)/;

/**
 * 調査を求められたターンで、ツールを一度も使わず「未確認」の結論だけを
 * 返していないか。2026-11-29 再実証で chatgpt 経路の複数モデルが、過去の
 * 文脈を根拠に未達報告だけでターンを終えた（予告形ではないため既存の
 * 検出器に掛からなかった）。依頼側が調査要求で、応答側が未確認を自己申告し、
 * ツール実行が0件の3条件が揃った場合だけを対象にする（通常の会話で
 * 「未確認」と述べる分には発動しないよう、対象はツール有効ターン内の
 * ループからのみ呼ぶ）
 */
export function isUnverifiedLookupTarget(
  requestText: string,
  responseText: string,
  opts: { toolsExecuted: boolean },
): boolean {
  if (opts.toolsExecuted) return false;
  if (!LOOKUP_REQUEST_RE.test(requestText)) return false;
  const t = stripThinkBlocks(stripToolTags(stripToolCall(responseText))).trim();
  if (!t) return false;
  return UNVERIFIED_ADMISSION_RE.test(t);
}

/** 未確認のまま終わろうとするターンへ、ツール実行を促す注意文 */
export const UNVERIFIED_LOOKUP_MESSAGE =
  '（システムからの注意）まだこのターンではツールを使って確認していません。過去の文脈や推測を根拠に「未確認」で終わらせず、今すぐ web.search で公式ページを特定し、返ってきた URL を web.read か browser.open で開いて本文を確認してください。ツール呼び出しは ```tool フェンス形式で返してください。';

/**
 * 実行促しを1回受けてもツールが実行されなかったターンへの、2回目の
 * 強い促し（品質フロア第4波）。文章での報告・予告を禁じ、次の応答を
 * ツール呼び出しのコードブロックだけにするよう形を指定する。
 * 2026-11-29 qf6 で muse-spark-1.2-contributor が、促しを受けた後も
 * 未確認の結論文だけを返し続けた形への対策。
 */
export const UNVERIFIED_LOOKUP_MESSAGE_STRONG =
  '（システムからの注意）まだツールが1件も実行されていません。前回の注意でも実行されませんでした。次に返すのは、説明や報告の文章ではなく、ツール呼び出しのコードブロックだけにしてください。まず web.search を実行してください。\n\n```tool\n{"name": "web.search", "args": {"query": "調べたい語"}}\n```';

/**
 * 調査の途中で「確認してよろしいでしょうか」と許可を求めて止まって
 * いないか（品質フロア第4波）。ユーザーは既に確認を依頼しており、
 * 次の手（詳細ページを開く等）も自分で挙げているのに、許可待ちで
 * ターンを終える失敗形（2026-11-29 qf6: claude-haiku-5-5 が2試行とも
 * 「セット商品の詳細ページを開いて確認してよろしいでしょうか」で停止。
 * muse-spark-1.2 の「ご承認いただければ即時遂行いたします」も同型）。
 * 応答の末尾側だけを見る（通常の質問文への誤爆を避ける）。
 */
const PERMISSION_QUESTION_RE =
  /(開いて|開き|確認して|確認し|進めて|調べて|見て)[^。\n？?]{0,20}(よろしい|よい)(でしょうか|ですか)|ご?承認いただければ[^。\n]{0,20}(実行|遂行|確認|いたします)/;

export function endsWithPermissionQuestion(text: string): boolean {
  const t = stripThinkBlocks(stripToolTags(stripToolCall(text))).trim();
  if (!t) return false;
  const tail = t.slice(-160);
  return PERMISSION_QUESTION_RE.test(tail);
}

/** 案Dの記録と案Eの継続判定で、同じ本文前処理・分類を使う。 */
export function classifyReplyQuestions(text: string): {
  endsWithQuestion: boolean | null;
  endsWithClarification: boolean | null;
} {
  const reply = text.trim();
  const prose = reply.replace(
    /(?:^|\r?\n)<<options>>[ \t]*\r?\n[\s\S]*?\r?\n<<\/options>>[ \t]*$/u,
    '',
  ).trimEnd();
  const lastLine = (prose.split(/\r?\n/u).pop() ?? '').trim().replace(/\*\*|__/gu, '');
  const endsWithQuestion = !prose ? null
    : !/^(?:`{3,}|~{3,})/u.test(lastLine) && /(?:[?？]|(?:でしょうか|ですか|ますか)[。．]?)[」』）)】”’]*$/u.test(lastLine);
  const question = lastLine.replace(/[」』）)】”’?？。．]+$/u, '');
  const endsWithClarification = endsWithQuestion !== true ? endsWithQuestion
    : /(?:ほかに|他に|何か).*(?:お手伝い|知りたい|質問|ご用|必要)/u.test(question) ? false
    : /(?:で(?:よろしい|合っています|間違い(?:は)?ない)ですか|で合っていますか|という理解でよいですか|どちら(?:の.+?)?にしますか|どの(?:範囲|形式|条件|対象).*(?:ですか|ますか)|で進めて(?:よい|もよい|もいい)ですか)$/u.test(question) ? true
    : null;
  return { endsWithQuestion, endsWithClarification };
}

// 抜粋6 §2でdevツリー上の実在を確認済みの操作だけを完全一致で分類する。
// purchase.prepare/verify/update/methods は準備・照合・参照であり、
// payment.method_registered はイベント名でツールではないため除外する。
// shell.run は名前から操作を特定できないため除外し、既存の承認ゲートに委ねる。
const IRREVERSIBLE_TOOL_NAMES: ReadonlySet<string> = new Set([
  // 削除・忘却・ごみ箱への移動
  'file.delete',
  'calendar.delete',
  'github.branch_delete',
  'hook.delete',
  'job.delete',
  'page.delete',
  'session.delete',
  'memory.forget',
  'gmail.trash',
  // 外部への送信
  'gmail.send',
  'mail.send',
  // 注文の実行と、元の状態に戻せない注文取消し
  'purchase.submit',
  'purchase.cancel',
]);

export function isIrreversibleToolName(name: string): boolean {
  return IRREVERSIBLE_TOOL_NAMES.has(name);
}

export interface ClarificationRecoverySignals {
  readonly attemptedToolNames: readonly string[];
  readonly pendingApprovalToolNames: readonly string[];
  readonly responseToolCallNames: readonly string[];
}

/** 継続候補の判定のみ。優先順と発動上限は呼び出し側で扱う。 */
export function shouldRecoverClarification(
  text: string,
  signals: ClarificationRecoverySignals,
): boolean {
  return classifyReplyQuestions(text).endsWithClarification === true
    && !endsWithPermissionQuestion(text)
    && !signals.attemptedToolNames.some(isIrreversibleToolName)
    && !signals.pendingApprovalToolNames.some(isIrreversibleToolName)
    && !signals.responseToolCallNames.some(isIrreversibleToolName);
}

export const CLARIFICATION_RECOVERY_CONTINUATION_MESSAGE =
  '（システムからの注意）直前の確認質問への回答を待たず、文脈から最も妥当な前提を置いて、元の依頼を進めてください。'
  + '継続後の応答では、補った前提を必ず冒頭の一行で明示してください。'
  + '購入・支払い・削除・送信などの不可逆操作は、従来どおり承認経路でのみ実行し、補った前提で対象が確定したことにしないでください。';

/** 許可を求めて止まったターンへの継続文（許可は不要、そのまま実行させる） */
export const PERMISSION_CONTINUATION_MESSAGE =
  '（システムからの注意）ユーザーは既にこの確認を依頼しています。許可や承認を求めて止まらず、いま自分で挙げた次の手をそのまま実行してください。公式ページ（共通ページやセット商品のページを含む）を開いて仕様を確認し、結論まで進めてください。';

/**
 * ツールを一度も使えなかったターン用の結論依頼。予算枯渇用の
 * CONCLUSION_REQUEST は「上限に達した」が前提のため、無実行ターンでは
 * 前提が食い違う。こちらは「確認が完了しなかった」前提で結論形だけを保証する
 */
export const CONCLUSION_REQUEST_NO_TOOLS =
  '（システムからの注意）このターンではツールによる確認が完了しませんでした。' +
  'ここまでの文脈と既に得た情報だけをもとに、依頼への最終回答を文章で完成させてください。' +
  '確認できた事実は、どの情報に基づくかを添えて述べてください。' +
  '確認できなかった点は「未確認」と明示し、ユーザーが提示した値は裏取りできなかった場合でも' +
  '撤回せず、提示値として併記してください。' +
  '「〜します」という予告や「お待ちください」で終わらせず、結論を述べてください。' +
  'ツール呼び出しの記法（コードブロックやタグ）は使わないでください。';
export const RESUME_CONTINUATION_MESSAGE =
  '（システムからの注意）承認された操作は実行済みです。元のタスクを完了まで続け、次のツール呼び出しを行ってください。計画の説明だけで応答を終えないでください。';

/**
 * タグ形式（<tool_call> 等）の記法だけを取り除く。フェンスには触れない。
 * 解釈できなかった（JSON として壊れている）ブロックも記法である以上除去する。
 * 閉じタグのないまま終わるブロックや、開始タグの途中で切れた断片も除く
 * （部分テキストの引き継ぎなど、途中で切れた本文にも使うため）。
 */
export function stripToolTags(text: string): string {
  if (!text || !text.includes('<')) return text;
  let out = text.replace(LONGCAT_BLOCK_RE, '');
  // 閉じタグのない LongCat ブロックは、そこから末尾までが記法の残り
  const lcOpen = LONGCAT_OPEN_RE.exec(out);
  if (lcOpen) out = out.slice(0, lcOpen.index);
  out = out.replace(TAG_BLOCK_RE, '');
  // 閉じタグのない開始タグが残っていたら、そこから末尾までが記法の残り
  const open = TAG_OPEN_RE.exec(out);
  if (open) out = out.slice(0, open.index);
  // 開始タグの途中までで終わっている断片（例: 末尾の "<tool_c"）
  const lt = out.lastIndexOf('<');
  if (lt >= 0) {
    const tail = out.slice(lt);
    if (
      tail.length > 0 &&
      TAG_NAMES.some((t) => `<${t}>`.startsWith(tail))
    ) {
      out = out.slice(0, lt);
    }
  }
  return out;
}

/**
 * ストリーミング表示用フィルタ。デルタをそのまま流すと、モデルが返した
 * タグ形式のツール呼び出しが確定前に画面へ漏れるため、開始タグの可能性が
 * ある断片を保留し、ブロック全体を破棄する。タグがチャンク境界で分割
 * されても漏れないよう状態を持つ。
 *
 * - 完全なブロック（<tool_call>...</tool_call>）は中身ごと捨てる。
 * - 終了時（flush）に残った未完の記法（開始タグの断片・未閉鎖ブロック）は捨てる。
 * - '<' で始まってもタグと無関係な文字（数式の不等号など）は素通しする。
 */
export class ToolCallStreamFilter {
  private pending = '';
  private openTag: string | null = null;

  /** チャンクを受け取り、表示してよい文字列だけを返す */
  push(chunk: string): string {
    if (!chunk) return '';
    this.pending += chunk;
    return this.drain();
  }

  /** ラウンド終了時に呼ぶ。保留中の未完記法は破棄され、安全な残り（通常は空）を返す */
  flush(): string {
    this.pending = '';
    this.openTag = null;
    return '';
  }

  private drain(): string {
    let out = '';
    for (;;) {
      if (this.openTag) {
        const closer = `</${this.openTag}>`;
        const idx = this.pending.indexOf(closer);
        if (idx >= 0) {
          this.pending = this.pending.slice(idx + closer.length);
          this.openTag = null;
          continue;
        }
        // 閉じタグの途中まで来ている可能性がある末尾だけ残し、他は捨てる
        const keep = partialSuffixLength(this.pending, closer);
        this.pending = this.pending.slice(this.pending.length - keep);
        return out;
      }
      const lt = this.pending.indexOf('<');
      if (lt === -1) {
        out += this.pending;
        this.pending = '';
        return out;
      }
      out += this.pending.slice(0, lt);
      const rest = this.pending.slice(lt);
      const opener = TAG_NAMES.map((t) => `<${t}>`).find((o) => rest.startsWith(o));
      if (opener) {
        this.openTag = opener.slice(1, -1);
        this.pending = rest.slice(opener.length);
        continue;
      }
      if (TAG_NAMES.some((t) => `<${t}>`.startsWith(rest))) {
        // 開始タグの途中かもしれないので、この断片は保留する
        this.pending = rest;
        return out;
      }
      // タグと無関係な '<' はそのまま出す
      out += '<';
      this.pending = rest.slice(1);
    }
  }
}

/** s の末尾が target の接頭辞と一致する最大長（target 自体より短いもの） */
function partialSuffixLength(s: string, target: string): number {
  const max = Math.min(s.length, target.length - 1);
  for (let k = max; k > 0; k--) {
    if (s.endsWith(target.slice(0, k))) return k;
  }
  return 0;
}

const ARG_HINTS: Record<string, string> = {
  'page.list': 'args: {}（ページ一覧）',
  'page.read': 'args: {"id": "ページID"}',
  'page.create': 'args: {"title": "タイトル", "body": "Markdown本文", "parentId"?: "親ページID"}（承認制）',
  'page.update': 'args: {"id": "ページID", "title"?: "タイトル", "body"?: "Markdown本文", "parentId"?: "親ページID" | null}（承認制）',
  'page.delete': 'args: {"id": "ページID"}（承認制。子ページは親へ付け替え）',
  'file.list': 'args: {"root": "vault"|"work"|"dev", "path": "相対パス"}',
  'file.read': 'args: {"root": "vault"|"work"|"dev", "path": "相対パス"}',
  'file.write': 'args: {"root": "work"|"dev", "path": "相対パス", "content": "本文"}',
  'file.delete': 'args: {"root": "work"|"dev", "path": "相対パス"}',
  'dev.exec': 'args: {"command": "git-status"|"git-diff-stat"|"git-diff", "path"?: "相対パス"}',
  'dev.test': 'args: {"command": "test"|"build"|"typecheck"|"git-restore", "target"?: "相対パス", "path"?: "相対パス"}（承認制）',
  'shell.run': 'args: {"command": "コマンド"}',
  'rea.analyze_javascript':
    'args: {"input_path": "対象JS/Electronアプリの絶対パス", "detail"?: "summary"|"complete", "timeoutMs"?: 数}（承認制。配布済みJS/Electronアプリをソースなしで静的解析し、根拠（Evidence）つきで返す REA の解析。shell の制約を受けない専用経路。大きな対象では detail:"summary" を既定にし、詳細は rea.inspect_analysis_view でページングすること。解析対象は所有・解析許可のあるソフトに限る。実際にツールが成功したときだけ解析結果を報告し、未実施を解析済みのように書かないこと）',
  'rea.open_binary':
    'args: {"path": "対象バイナリ／パッケージ（APK・IPA・ZIP・DMG・ファームウェア等）の絶対パス", "timeoutMs"?: 数}（承認制。REA で対象を開いて静的解析セッションを開始する）',
  'rea.inspect_artifact':
    'args: {"path": "対象の絶対パス", "detail"?: "summary"|"complete", "timeoutMs"?: 数}（承認制。アーカイブ／パッケージの収録物・ハッシュ等を静的に検査する）',
  'rea.inspect_android_package':
    'args: {"path": "APKの絶対パス", "detail"?: "summary"|"complete", "timeoutMs"?: 数}（承認制。Android パッケージのコード・マニフェストを静的に検査する）',
  'rea.inspect_managed_artifact':
    'args: {"path": ".NETアセンブリの絶対パス", "detail"?: "summary"|"complete", "timeoutMs"?: 数}（承認制。.NET 等のマネージドアセンブリを静的に検査する）',
  'rea.inspect_analysis_view':
    'args: {"source": {...}, "view": {...}}（承認制。summary 解析で保持された Evidence の詳細ページを読む。引数は summary 結果が示す parent_evidence_id 等に従う）',
  'rea.close_binary': 'args: {"snapshot_path"?: "保存先パス"}（承認制。rea.open_binary の解析セッションを閉じる）',
  'rea.result_view':
    'args: {"resultId": "大きな結果で返ったID", "offset"?: 数, "length"?: 数}（承認制。切り捨てられた REA 結果の続きをページングして読む）',
  'rea.list_tools': 'args: {}（承認制。REA で許可されている静的解析ツールと、サーバー側の提供状況を返す。ランタイム観測系は未登録）',
  'web.fetch': 'args: {"url": "https://..."}',
  'web.search':
    'args: {"query": "検索語", "limit"?: 数}（Web検索を1回で行い、タイトル・URL・抜粋の一覧を返す。ページのURLは推測で組み立てず、まずこれで公式ページを特定し、返ってきたURLを web.read や browser.open で開くこと。検索エンジンのページをブラウザで開く必要はない。タイトル・抜粋に型番があってもURLが別の型番になっている結果は、複数モデルを1ページにまとめた共通ページ（対象モデルがバリアントとして載っている）場合がある。その場合はそのURLを開き、ページ内で対象の型番名を探して仕様を確認すること。結果に note が付いている場合はその案内に従うこと）',
  'gmail.search': 'args: {"q": "検索クエリ", "maxResults"?: 数}',
  'gmail.send': 'args: {"to": "宛先", "subject": "件名", "body": "本文", "attachmentArtifactId"?: "成果物ID"}',
  'calendar.list': 'args: {"days"?: 何日先まで（省略時7）}',
  'calendar.create':
    'args: {"summary": "件名", "start": "開始 ISO8601", "end": "終了 ISO8601"}',
  'calendar.delete': 'args: {"eventId": "予定ID"}',
  'artifact.create':
    'args: {"title": "タイトル", "kind": "markdown"|"html"|"text", "content": "本文"}（文書やページを成果物として保存し、ライブラリに残す）',
  'artifact.read':
    'args: {"id": "成果物ID"}（保存済み成果物の本文を読む。改訂前に現在内容を確認する）',
  'artifact.update':
    'args: {"id": "成果物ID", "content"?: "新しい本文", "title"?: "新しいタイトル"}（承認制。既存の成果物を差し替える。新規作成ではなく改訂はこちら）',
  'vault.list': 'args: {}（資格情報の ID・名前・ホスト・ユーザー名だけを一覧する。秘密の値は返さない）',
  'hook.list': 'args: {}（条件監視フックの一覧。失敗回数や最終エラーも含む）',
  'hook.create':
    'args: {"name": "名前", "kind": "url-change"|"url-contains"|"url-price"|"feed-score"|"feed-keyword", "url"?: "監視URL", "keyword"?: "出現を監視する文字列／フィードキーワード", "threshold"?: 数（feed-score の閾値）, "priceThreshold"?: 数（url-price の価格しきい値）, "priceDirection"?: "below"|"above", "intervalSec"?: 数（URL系の下限は300）}（承認制。ページ変化・文字列出現・価格しきい値・フィード条件の監視を登録する。初回チェックは基準記録のみで発火しない）',
  'hook.delete': 'args: {"id": "フックID"}（承認制。監視フックを削除する）',
  'job.list': 'args: {}（ジョブ・リマインドの一覧。次回実行時刻つき）',
  'job.create': 'args: {"text": "通知する文面", "delayMinutes"?: 数, "runAt"?: "ISO 8601 時刻", "schedule"?: "cron 5フィールド", "name"?: "名前"}（承認制。リマインドを作成する。時刻指定は delayMinutes／runAt／schedule のいずれか1つだけ）',
  'job.delete': 'args: {"id": "ジョブID"}（承認制。ジョブを削除する）',
  'browser.open':
      'args: {"url": "https://..."}（実ブラウザで開いて本文を返す。JavaScript が必要なサイト向け。開いた直後にページを自動でスクロールして遅延描画を促してから本文を返すため、数秒かかることがある。sessionId が返る）最安価格を調べるときは、まず prices アクションで価格の集約結果（値の昇順・出現回数つき）を見て候補を絞り、その価格がプラン本体のブロックに属するか、検索フィルター等の UI の数字でないかを blocks や見出し offset からの text で確認してから判断すること（フィルターの選択肢やクーポン額面が混ざるため）。価格などの数値を探すときは、まず browser.act の find で検索文字列（例「円」）の位置（offset）を特定し、text にその offset を渡して周辺を読むこと。特定プランの価格を調べるときは、価格ラベルではなく先にプラン名で find して見出しの offset を特定し、その offset から text を読むこと。価格はプラン見出しから次のプラン見出しまでのブロックに属するので、その範囲内で価格を判断すること（隣のプランの価格と取り違えないこと）。ページの見出し構造とブロック境界の把握には outline が使える。find の抜粋だけで価格や在庫を判断せず、blocks でブロック単位の金額を確認するか、見出し offset から text を読んでから判断すること。価格・在庫の質問では open の直後に blocks を1回呼ぶとプランと価格の対応表が得られ、往復を減らせる。find の各マッチには所属ブロックの見出しが付く。screenshot はレイアウト確認用であり、文字や価格の読み取りには使わないこと。フォーム操作（入力や検索実行）が必要なページでは、まず forms アクションで要素と番号を確認し、click／fill／type の対象は forms の要素番号（index）で指定すること。セレクタは番号で指定できない場合の予備とすること。当て推量のセレクタで fill しないこと。候補リストなど表示が変わったら、forms を取り直してから番号を使うこと。一覧ページで特定のホテルやボタンのリンクを探すときは、forms に query（探したい文言）を渡すと一致する要素だけに絞って返ってくる。forms の link 要素には遷移先URL（href）が含まれる。詳細ページへ進むときは、その href を browser.open で直接開くと承認なしで読める。多段フォームでは forms で要素を確認してから sequence で手順一式（入力→候補クリック→日付設定→検索など）を宣言すること。承認の再開後は、タスクが完了するまで次のツール呼び出しを続け、計画の叙述だけでターンを終えないこと。',
  'browser.act':
      'args: {"sessionId": "...", "action": "goto"|"text"|"wait"|"scroll"|"find"|"outline"|"blocks"|"prices"|"forms"|"click"|"type"|"fill"|"login"|"sequence", "selector"?: "CSSセレクタ", "index"?: 1以上の整数（forms の要素番号。click/type/fill で selector の代わりに指定できる）, "text"?: "入力文字列または find の検索文字列または [credential:id:username|password]", "offset"?: 0以上の整数（text の続きを読む位置）, "from"?: 0以上の整数（find の検索開始位置。前回返った nextFrom を渡すと続きのマッチが取れる）, "url"?: "遷移先", "ms"?: 数, "scroll の direction"?: "down"|"up"|"bottom"|"top", "amount"?: 数（px）, "vaultId"?: "保管庫エントリID", "userSelector"?: "CSSセレクタ", "passSelector"?: "CSSセレクタ", "steps"?: [{"action": "fill"|"type"|"click"|"wait"|"goto"|"scroll", "selector"?: "CSSセレクタ", "index"?: 要素番号（selector の代わりに指定できる）, "text"?: "入力文字列", "url"?: "遷移先", "ms"?: 数, "direction"?: "down"|"up"|"bottom"|"top", "amount"?: 数}]（sequence のとき必須。最大10ステップ。login と読み取り系アクションは含められない。承認は列全体に対して1回）（読み取り系（goto/text/wait/scroll/find/outline/blocks/prices/forms）は承認不要、操作系（click/type/fill/login/sequence）は承認制。sequence は宣言した手順一式を1回の承認で順に実行し、途中で失敗したらそのステップで停止する。find は各マッチの offset と総マッチ件数を返します。credential 参照はモデルに値を見せずサーバー側で解決します）最安価格を調べるときは、まず prices アクションで価格の集約結果（値の昇順・出現回数つき）を見て候補を絞り、その価格がプラン本体のブロックに属するか、検索フィルター等の UI の数字でないかを blocks や見出し offset からの text で確認してから判断すること（フィルターの選択肢やクーポン額面が混ざるため）。価格などの数値を探すときは、まず browser.act の find で検索文字列（例「円」）の位置（offset）を特定し、text にその offset を渡して周辺を読むこと。特定プランの価格を調べるときは、価格ラベルではなく先にプラン名で find して見出しの offset を特定し、その offset から text を読むこと。価格はプラン見出しから次のプラン見出しまでのブロックに属するので、その範囲内で価格を判断すること（隣のプランの価格と取り違えないこと）。ページの見出し構造とブロック境界の把握には outline が使える。find の抜粋だけで価格や在庫を判断せず、blocks でブロック単位の金額を確認するか、見出し offset から text を読んでから判断すること。価格・在庫の質問では open の直後に blocks を1回呼ぶとプランと価格の対応表が得られ、往復を減らせる。find の各マッチには所属ブロックの見出しが付く。screenshot はレイアウト確認用であり、文字や価格の読み取りには使わないこと。フォーム操作（入力や検索実行）が必要なページでは、まず forms アクションで要素と番号を確認し、click／fill／type の対象は forms の要素番号（index）で指定すること。セレクタは番号で指定できない場合の予備とすること。当て推量のセレクタで fill しないこと。候補リストなど表示が変わったら、forms を取り直してから番号を使うこと。forms の link 要素には遷移先URL（href）が含まれる。詳細ページへ進むときは、その href を browser.open で直接開くと承認なしで読める。多段フォームでは forms で要素を確認してから sequence で手順一式（入力→候補クリック→日付設定→検索など）を宣言すること。承認の再開後は、タスクが完了するまで次のツール呼び出しを続け、計画の叙述だけでターンを終えないこと。',
  'browser.screenshot':
    'args: {"sessionId": "..."}（表示中ページの画像を成果物として保存する）',
  'browser.close': 'args: {"sessionId": "..."}',
  'api.call':
    'args: {"connector": "コネクタ名", "method": "GET"|"POST"|"PUT"|"PATCH"|"DELETE", "path": "/...", "query"?: {...}, "body"?: {...}}（登録済みカスタムコネクタの API を呼ぶ。承認制。認証キーはサーバー側で注入される）',
  'memory.save':
    'args: {"kind": "profile"|"preference"|"fact"|"decision"|"commitment"|"person"|"project", "subject": "件名", "content": "内容"}（ユーザーが覚えてほしいと言った事実を長期記憶に保存する）',
  'memory.forget':
    'args: {"query": "探す語句"} または {"id": "記憶ID"}（記憶を完全に忘れる: 本体とミラーを消し、今後も再提案されない。承認制）',
  'web.read':
    'args: {"url": "https://..."}（ページ本文をタイトル付きで抽出して読む。長いページや記事はこちら）',
  'reddit.search':
    'args: {"subreddit"?: "例 japan", "author"?: "ユーザー名", "query"?: "検索語", "limit"?: 25}（Reddit の投稿を公開アーカイブから検索する。いずれか1つ必須）',
  'x.tweet':
    'args: {"url": "x.com/<ユーザー>/status/<ID> の URL かツイート ID"}（X の個別ツイートを取得する。タイムライン取得はできない）',
  'x.thread':
    'args: {"url": "x.com/<ユーザー>/status/<ID> の URL かツイート ID", "limit"?: 数}（そのポストのスレッド（会話の連投・返信）を時系列で取得する。X アカウント連携がある場合のみ全体が取れ、無ければ個別ポストだけが返る）',
  'youtube.read':
    'args: {"url": "YouTube の動画 URL か動画 ID"}（動画の字幕（日本語→英語の順で選択、手動字幕が無ければ自動生成字幕）を取得してテキストで返す。動画の内容・要約には web.read ではなくこちらを使う。字幕が無い動画では理由が返る）',
  'github.repos': 'args: {}（接続済み GitHub アカウントのリポジトリ一覧。未接続なら使えない）',
  'github.issues':
    'args: {"repo": "owner/repo"}（指定リポジトリのオープンな Issue 一覧。Pull Request は除く）',
  'github.search':
    'args: {"query": "検索語", "limit"?: 数}（GitHub 全体のリポジトリを検索する。自分のリポジトリ一覧ではなく公開・非公開を問わない全体検索はこちら）',
  'github.read':
    'args: {"repo": "owner/repo", "path"?: "リポジトリ内のパス"}（リポジトリの概要と README を読む。path を指定するとそのファイルの内容、またはディレクトリの一覧を返す）',
  'github.write_status': 'args: {"repo": "owner/repo"}（トークンの権限（push可否・既定ブランチ）を返す読み取り）',
  'github.actions': 'args: {"repo": "owner/repo"}（直近の Actions 実行一覧。読み取り）',
  'github.push': 'args: {"repo": "owner/repo", "branch": "ブランチ名", "message": "コミットメッセージ", "files": [{"path": "docs/example.md", "content": "全文"}, {"path": "src/example.ts"}]}（承認制。承認レコードに repo・branch・message・files が固定される。files の各項目は全文指定またはパスだけの指定が可能。パスだけの場合、承認リクエストの作成時にサーバーが dev の作業ツリーから読み取り、内容の SHA-256 とサイズを承認レコードに固定する。承認後の実行時に、1件でも変更・削除されているか読み取れなければ push せず、再承認が必要。.github/workflows 配下は対象外）',
  'github.dispatch': 'args: {"repo": "owner/repo", "workflow": "android-apk.yml", "ref"?: "main", "inputs"?: {}}（承認制。Actions 無料枠を消費する。APKビルドは約8.5分/回）',
  'github.branch_delete': 'args: {"repo": "owner/repo", "branch": "ブランチ名"}（承認制。main と既定ブランチは削除できない）',
  'media.image':
    'args: {"prompt": "描く内容", "size"?: "1024x1024"}（画像を生成して成果物に保存する。承認制。メディア未設定時は使えない）',
  'media.transcribe':
    'args: {"audioBase64": "音声の base64", "mime": "audio/webm 等", "language"?: "ja"}（音声を文字起こしする。承認制）',
  'media.speak':
    'args: {"text": "読み上げる文", "voice"?: "声の指定"}（読み上げ音声を生成して成果物に保存する。承認制）',
  'media.video':
    'args: {"prompt": "動画の内容", "durationSeconds"?: 10}（短い動画を生成して成果物に保存する。承認制。メディア未設定時は使えない）',
  'media.podcast':
    'args: {"topic": "番組のテーマ"}（複数話者のポッドキャスト台本を生成し、話者ごとに音声化して成果物に保存する。承認制。メディア未設定時は使えない）',
  'skill.list': 'args: {}（登録済みスキル（手順書）の一覧）',
  'skill.create':
    'args: {"name": "スキル名", "description": "説明（任意）", "instructions": "手順の本文"}（再利用できる手順書を新規作成する。承認制）',
  'drive.search': 'args: {"name": "ファイル名の語句"}',
  'drive.read': 'args: {"id": "ファイルID"}',
  'gmail.read': 'args: {"id": "メッセージID"}',
  'gmail.listAttachments': 'args: {"id": "メッセージID"}（添付ファイルのメタデータのみ）',
  'pdf.importGmailAttachment': 'args: {"messageId": "メッセージID", "attachmentId": "添付ID"}',
  'pdf.formFields': 'args: {"artifactId": "PDF成果物ID"}',
  'pdf.fillForm': 'args: {"artifactId": "PDF成果物ID", "fields": {"フィールド名": "値"}, "flatten"?: true}',
  'gmail.labels': 'args: {}',
  'brain.note.create': 'args: {"path": "ノートのパス", "content": "本文"}',
  'brain.note.appendDaily': 'args: {"content": "追記する本文"}',
  'feed.search':
    'args: {"query": "検索語（省略時は新着順）", "limit"?: 数}（購読フィードの記事を検索する。フィード記事についての質問では Vault のファイルを探さず、まずこのツールで探すこと）',
  'feed.read': 'args: {"id": "記事ID"}（feed.search で得た記事IDを指定して本文を読む）',
  'usage.read': 'args: {"service"?: "サービスIDか名前の一部（省略時は全件）"}（外部AIサービス（Codex / Muse / OpenCode Go / Antigravity 等）の週間残量・5時間枠・リセット時刻を、助手側で収集した最新スナップショットから返す。B.A.N.T.O.H. 自身の接続利用量ではない）',
  'purchase.methods': 'args: {}（登録済みの支払い手段をマスク済みで一覧する。実値は含まれない）',
  'purchase.prepare':
    'args: {"cart": {merchant, storeDomain, items:[{name, variant?, quantity, unitPrice}], shipping:{method?, cost, estimate?}, deliveryEstimate?, addressRequired?, cancellationTerms?, recurringObligations:[], extraCharges:[{name, amount}], currency, total, paymentMethodId?}, "request": {items?:[{name, quantity?}], maxTotal?, currency?, storeDomain?, allowRecurring?, allowExtraCharges?}}（構造化カートを作り、依頼条件と照合する。差分があればカートを直して再提出すること）',
  'purchase.verify': 'args: {"cartId": "カートID"}（カートを依頼条件と再照合する）',
  'purchase.update': 'args: {"cartId": "カートID", "cart": purchase.prepare と同じカート形式}（内容を差し替える。承認後に変更すると承認は失効する）',
  'purchase.submit': 'args: {"cartId": "カートID", "contentHash": "照合済みカートの内容ハッシュ"}（承認制。照合を通ったカートだけが送信できる）',
  'purchase.orders': 'args: {}',
  'purchase.order': 'args: {"id": "注文ID"}',
  'purchase.cancel': 'args: {"orderId": "注文ID"}（結果不明の注文をキャンセルとして解決する）',
  'session.list': 'args: {"includeArchived"?: true}（セッション一覧。アーカイブ済みも含める場合に指定）',
  'session.search': 'args: {"query": "検索語", "limit"?: 数}（セッションとメッセージを検索する）',
  'session.archive': 'args: {"id": "セッションID", "archived"?: true|false}（承認制。セッションをアーカイブまたは復元する）',
  'session.delete': 'args: {"id": "セッションID"}（承認制。セッションを削除する）',
  'gateway.status': 'args: {}（セッション・接続・ジョブの状態を確認する）',
  'db.tables': 'args: {"db"?: "sessions"|"memory"|"budget"|"jobs"}（読み取り照会で使えるDB・テーブル・列の一覧）',
  'db.query': 'args: {"db": "sessions"|"memory"|"budget"|"jobs", "table": "テーブル名", "limit"?: 20, "filterColumn"?: "列名", "filterValue"?: "値"}（許可リスト内の読み取り専用照会。SQLは書けない。結果は最大100件・切り捨てあり）',
  'host.restart_gateway': 'args: {"expectedHead"?: "7〜40桁の16進"}（承認制。ホスト側実行役が Gateway を再起動する。再起動でこのターンが切れる場合がある。結果は host.request_status で確認）',
  'host.sync_start': 'args: {}（承認制。ホストの Sync をスタータ v3.1 で起動/維持する）',
  'host.sync_stop': 'args: {}（承認制。ホストの Sync を停止する。ローカルモデルの応答が止まる）',
  'host.sync_status': 'args: {}（ホストの Sync 状態を問い合わせるリクエストを作る。結果は host.request_status で読む）',
  'host.request_status': 'args: {"id": "リクエストID"}（ホスト操作の結果を読む）',
};

const BROWSER_FORMS_QUERY_HINT = '一覧ページで特定のホテルやボタンのリンクを探すときは、forms に query（探したい文言）を渡すと一致する要素だけに絞って返ってくる。';
const BROWSER_EMBEDDED_DATA_HINT = 'find と text は、ページの script に埋め込まれたデータ（JSON）の文字列も対象に含む。画面の本文に見当たらない情報（キャンセルポリシー等がページ内データとして保持されている場合）は、find で検索すると埋め込みデータ側で見つかることがある。';
ARG_HINTS['browser.open'] += BROWSER_FORMS_QUERY_HINT;
ARG_HINTS['browser.open'] += BROWSER_EMBEDDED_DATA_HINT;
ARG_HINTS['browser.act'] = ARG_HINTS['browser.act'].replace(
  '"text"?: "入力文字列または find の検索文字列または [credential:id:username|password]"',
  '"query"?: "forms の絞り込み文字列", "text"?: "入力文字列または find の検索文字列または [credential:id:username|password]"',
);
ARG_HINTS['browser.act'] += BROWSER_FORMS_QUERY_HINT;
ARG_HINTS['browser.act'] += BROWSER_EMBEDDED_DATA_HINT;

export function buildToolSystemPrompt(tools: { name: string; dangerous: boolean }[]): string {
  const lines = tools.map((t) => {
    const hint = ARG_HINTS[t.name] ? ` — ${ARG_HINTS[t.name]}` : '';
    return `- ${t.name}${t.dangerous ? '（承認制：実行前にユーザーの承認が入ります）' : ''}${hint}`;
  });
  return [
    'あなたは次のツールを使えます。ツールが必要なときは、説明文を書かずに、次の形式のコードブロックだけを返してください（1回の応答につき1つまで）。',
    '',
    '```tool',
    '{"name": "ツール名", "args": { }}',
    '```',
    '',
    'ツール結果は「ツール結果（名前）: ...」という利用者メッセージとして返ってきます。それを受けて作業を続け、十分な情報が集まったら通常の文章で最終回答をしてください。ツールが不要な質問には通常どおり回答してください。',
    '',
    ...(tools.some((t) => t.name === 'feed.search')
      ? [
          'フィード（購読中の記事）についての質問や要約では、feed.search で記事を探し feed.read で本文を読んでください。Vault のファイルを探す必要はありません。',
        ]
      : []),
    ...(tools.some((t) => t.name === 'usage.read')
      ? [
          '外部AIサービス（Codex、Muse、OpenCode Go、Antigravity など）の残量・使用量・リセット時期を聞かれたら、usage.read で収集済みスナップショットを確認して答えてください。推測で答えず、返ってきた updated_at（収集時点）を添え、status が ok でないサービスは「取得不可」とそのまま伝えてください。',
        ]
      : []),
    ...(tools.some((t) => t.name === 'db.query')
      ? [
          'セッション・メモリ・予算・ジョブの件数や状態を尋ねられたら、推測せず db.query で許可された列を照会してください。まず db.tables で利用可能なテーブルと列を確認できます。',
        ]
      : []),
    ...(tools.some((t) => t.name === 'youtube.read')
      ? [
          'YouTube の動画の内容や要約を聞かれたら、youtube.read で字幕を取得してから答えてください。web.read では動画ページの本文は取れません。字幕が取得できない場合は、ツールが返した理由をそのまま伝えてください。',
        ]
      : []),
    ...(tools.some((t) => t.name === 'purchase.prepare')
      ? [
          '購入の手順：まず purchase.prepare で構造化カートを作り、依頼条件（品目・数量・上限額・店舗）と照合してください。差分（diffs）が返ったらカートを修正して purchase.update で差し替え、差分が無くなってから purchase.submit で送信してください（承認制）。支払い手段は purchase.methods で確認できますが、資格情報の実値はあなたにも見えません（末尾4桁などのマスク済み情報のみ）。送信後の注文は purchase.orders / purchase.order で状態を確認できます。結果不明の注文がある間は再送信できません。',
        ]
      : []),
    ...(tools.some((t) => t.name === 'github.search')
      ? [
          'GitHub のリポジトリを探すときは github.search、見つけたリポジトリの中身（README やファイル）を読むときは github.read を使ってください。',
        ]
      : []),
    ...(tools.some((t) => t.name === 'github.push')
      ? [
          'github.push は返却された commitSha と verified フラグで着地を確認してください。github.dispatch は Actions の無料枠を消費します。',
        ]
      : []),
    ...(tools.some((t) => t.name === 'dev.test')
      ? [
          'dev.root はリポジトリ（本番コード）、work.root はスクラッチです。編集前に dev.exec で git status と git diff を確認してください。ファイル内容を shell コマンドに変換せず、ユーザーに承認を誘導しないでください（承認はユーザーの判断です）。',
        ]
      : []),
    '利用可能なツール:',
    ...lines,
  ].join('\n');
}
