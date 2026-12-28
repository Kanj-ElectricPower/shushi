import { accountBalance, tracksBalance, txEffect } from './balance';
import { daysBetween, toYmd, ymd } from './dates';
import type { PendingItem } from './recurring';
import { refundableAmount } from './summary';
import type { Account, Category, Tx } from './types';

/*
 * 記録漏れチェック。
 * カードの利用通知メールや交通系ICの利用履歴を Claude が決まった形式のテキストにし、それを貼り付けてもらう。
 * 記録との突き合わせはこの端末の中だけで行う(記録は外に出さない)。
 *
 * 形式(1行に1件。区切りは | かタブ):
 *   支払元|日付|金額|種類|内容|カテゴリ候補
 *   #範囲|支払元|開始日|終了日   この期間の明細は漏れなく載っている(記録だけにあるものも探す)
 *   #残高|支払元|日付|金額       その日の最後の残高(交通系ICの残額など)
 * 種類は 利用・返金・チャージ・振替・入金。金額は正の整数。# で始まるその他の行は読み飛ばす。
 * カード会社の明細ファイル(CSV)は statementFile.ts で読み、読み込むときに選んだ口座の明細として一緒に突き合わせる。
 */

/** 明細の種類。利用・振替は口座からお金が出ていき、返金・チャージ・入金は口座に入る。 */
export type RowType = 'use' | 'refund' | 'charge' | 'transfer' | 'deposit';

export const ROW_TYPE_LABEL: Record<RowType, string> = {
  use: '利用',
  refund: '返金',
  charge: 'チャージ',
  transfer: '振替',
  deposit: '入金',
};

const TYPE_WORDS: Record<string, RowType> = {
  利用: 'use',
  支払: 'use',
  支払い: 'use',
  支出: 'use',
  返金: 'refund',
  払い戻し: 'refund',
  払戻: 'refund',
  払戻し: 'refund',
  取消: 'refund',
  チャージ: 'charge',
  振替: 'transfer',
  入金: 'deposit',
};

export interface StatementRow {
  /** 貼り付けたテキストの何行目か(1から) */
  line: number;
  /** 支払元(テキストに書かれたまま) */
  label: string;
  date: string;
  /** 金額(正の値) */
  amount: number;
  type: RowType;
  description: string;
  /** Claude が付けたカテゴリの候補(任意) */
  categoryHint?: string;
  /** 明細ファイルから読んだ明細: 読み込むときに選んだ口座(支払元の名前より優先) */
  accountId?: string;
  /** どこから読んだ明細か。貼り付けたテキストは undefined、明細ファイルはファイルごとの id */
  source?: string;
  /** 自動取り込み明細の受信日（YYYY-MM-DD、日本時間） */
  receivedDate?: string;
  /** 自動取り込み明細のドキュメント ID */
  pendingStatementId?: string;
  /** 自動取り込み明細の段階（速報 / 確報） */
  stage?: 'preliminary' | 'confirmed';
  /** 速報と確報を統合した場合の速報時の利用日 */
  preliminaryDate?: string;
  /** 14日たっても確報が来ない速報かどうか */
  stalePreliminary?: boolean;
  /** 自動取り込み明細の現在状態 */
  pendingStatus?: 'pending' | 'confirmed' | 'ignored';
  /** 明細を取り込んだ日時(ms)。ファイル由来は importedAt、自動取り込みは createdAt */
  importedAt?: number;
  /** 自動取り込み明細を無視した日時(ms) */
  ignoredAt?: number;
}

export interface StatementRange {
  line: number;
  label: string;
  from: string;
  to: string;
}

export interface StatementBalance {
  line: number;
  label: string;
  date: string;
  amount: number;
}

export interface ParseError {
  line: number;
  text: string;
  reason: string;
}

export interface ParsedStatement {
  rows: StatementRow[];
  ranges: StatementRange[];
  balances: StatementBalance[];
  errors: ParseError[];
}

/** 2026-12-08、2026/12/8、2026年12月8日 を YYYY-MM-DD にする。実在しない日付は undefined。 */
function parseDate(s: string): string | undefined {
  const m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/.exec(s);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return undefined;
  return ymd(y, mo, d);
}

/** 1,234円・¥1234・-440 などを整数にする。読めなければ undefined。 */
function parseYen(s: string): number | undefined {
  const t = s.replace(/[,\s¥\\円]/g, '').replace(/^[−▲△]/, '-');
  return /^-?\d+$/.test(t) ? Number(t) : undefined;
}

/** 前後の | を落として、| かタブで分ける(Markdown の表で出力されても読めるように)。 */
const splitCells = (s: string) =>
  s
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split(/\||\t/)
    .map((c) => c.trim());

/** 貼り付けたテキストを読む。読めない行は errors に入れ、他の行は読み進める。 */
export function parseStatement(text: string): ParsedStatement {
  const result: ParsedStatement = { rows: [], ranges: [], balances: [], errors: [] };
  const lines = text.split(/\r?\n/);
  for (const [i, raw] of lines.entries()) {
    const line = i + 1;
    // 全角の数字・記号・区切り(｜)と半角カナをそろえる
    const s = raw.normalize('NFKC').trim();
    // 空行、コードブロックの囲み、Markdown の表の区切り線
    if (!s || s.startsWith('```') || /^[|:\- ]+$/.test(s)) continue;
    const error = (reason: string) => result.errors.push({ line, text: raw.trim(), reason });
    if (s.startsWith('#')) {
      const [name, label, a, b] = splitCells(s.slice(1));
      if (name === '範囲') {
        const from = parseDate(a ?? '');
        const to = parseDate(b ?? '');
        if (!label || !from || !to || from > to) error('範囲は「#範囲|支払元|開始日|終了日」の形で書いてください');
        else result.ranges.push({ line, label, from, to });
      } else if (name === '残高') {
        const date = parseDate(a ?? '');
        const amount = parseYen(b ?? '');
        if (!label || !date || amount === undefined) error('残高は「#残高|支払元|日付|金額」の形で書いてください');
        else result.balances.push({ line, label, date, amount });
      }
      // 見出し(#収支チェック v1)やコメントは読み飛ばす
      continue;
    }
    const cells = splitCells(s);
    // 列の見出し
    if (cells[0] === '支払元' || cells[1] === '日付') continue;
    if (cells.length < 4) {
      error('列が足りません(支払元|日付|金額|種類|内容)');
      continue;
    }
    const [label, dateText, amountText, typeText, description = '', categoryHint = ''] = cells;
    const date = parseDate(dateText);
    const amount = parseYen(amountText);
    // 「利用(速報)」のような補足は外して読む
    let type: RowType | undefined = TYPE_WORDS[typeText.replace(/\(.*\)$/, '').trim()];
    if (!label) error('支払元がありません');
    else if (!date) error('日付が読み取れません');
    else if (amount === undefined || amount === 0) error('金額が読み取れません');
    else if (!type) error('種類が分かりません(利用・返金・チャージ・振替・入金のどれか)');
    else if (amount < 0 && type !== 'use' && type !== 'refund') error('金額は正の値で書いてください');
    else {
      // マイナスの利用は返金、マイナスの返金は利用として読む
      if (amount < 0) type = type === 'use' ? 'refund' : 'use';
      result.rows.push({ line, label, date, amount: Math.abs(amount), type, description, categoryHint: categoryHint || undefined });
    }
  }
  return result;
}

/** 明細がその口座の残高をいくら動かすか。 */
export const rowEffect = (row: Pick<StatementRow, 'type' | 'amount'>) =>
  row.type === 'use' || row.type === 'transfer' ? -row.amount : row.amount;

/** 支払元の名前の比べ方(全角半角・大文字小文字・前後の空白を区別しない)。 */
export const normalizeLabel = (s: string) => s.normalize('NFKC').trim().toLowerCase();

/** 明細の支払元に対応する口座。口座に設定した名前を優先し、なければ口座名が同じものを探す。 */
export function accountForLabel(label: string, accounts: Account[]): Account | undefined {
  const key = normalizeLabel(label);
  if (!key) return undefined;
  return (
    accounts.find((a) => a.statementLabel !== undefined && normalizeLabel(a.statementLabel) === key) ??
    accounts.find((a) => normalizeLabel(a.name) === key)
  );
}

/**
 * 明細と突き合わせる記録か。調整(不明金)と、カードの引落(銀行→カード)は利用明細に載らないので除く。
 * 記録開始前の記録は残高を動かさないので、ここでも数えない。
 */
function countsFor(tx: Tx, account: Account): boolean {
  if (tx.kind === 'adjustment') return false;
  if (account.type === 'card' && tx.kind === 'transfer' && tx.toAccountId === account.id) return false;
  return txEffect(tx, account.id) !== 0;
}

/**
 * この日より前の明細は記録開始前として扱う(開始時点の残高・未払い額に入っているため)。
 * 最初に記録を入力した日を使う。記録がなければ今日。
 */
export function defaultStartDate(txs: Tx[], todayDate: string): string {
  if (txs.length === 0) return todayDate;
  return toYmd(new Date(txs.reduce((min, t) => Math.min(min, t.createdAt), Infinity)));
}

export type RowStatus = 'matched' | 'missing' | 'ignored' | 'beforeStart' | 'unmapped';

export interface SimilarTx {
  txId: string;
  /** otherAccount: 金額は同じで別の口座の記録 / otherAmount: 同じ口座で金額の違う記録 */
  reason: 'otherAccount' | 'otherAmount';
}

export interface RowResult {
  row: StatementRow;
  /** 対応する口座(支払元が分からなければ undefined) */
  accountId?: string;
  /** 口座の残高への影響(利用・振替はマイナス) */
  effect: number;
  /** 「無視」の覚え方。日付|残高への影響|同じ日・同じ金額の何件目か */
  key: string;
  status: RowStatus;
  /** 記録済み: 対応する記録。1件の明細を分けて記録したものは複数 */
  txIds: string[];
  /** 記録済み: 何件かの明細をまとめて1件で記録したとき、同じ記録に対応する他の明細の行 */
  groupLines: number[];
  /** 記録済み: 明細と記録の日付のずれ(日数) */
  dateGap: number;
  /** 記録漏れ: 金額と日付が合う未確定の定期予定 */
  pending?: PendingItem;
  /** 記録漏れ: 口座や金額を間違えて記録したかもしれない記録 */
  similar: SimilarTx[];
}

export interface RangeCheck {
  range: StatementRange;
  accountId?: string;
  /** 範囲内にあるのに、明細に対応するものがない記録 */
  txIds: string[];
}

export interface BalanceCheck {
  balance: StatementBalance;
  accountId?: string;
  /** その日の終わりのアプリ上の残高。カードなど残高を比べない口座は undefined */
  appBalance?: number;
}

export interface CheckResult {
  rows: RowResult[];
  ranges: RangeCheck[];
  balances: BalanceCheck[];
  /** 貼り付けたテキストと明細ファイルの両方にあり、1件にまとめた明細の数 */
  duplicates: number;
}

export interface CheckOptions {
  accounts: Account[];
  txs: Tx[];
  /** この日より前の明細は記録開始前として扱う */
  startDate: string;
  /** 未確定の定期予定(記録漏れが予定の確定忘れなら、それを案内する) */
  pending?: PendingItem[];
}

/** 明細と記録の日付がこれだけずれていても同じものとみなす(通販の発送日、深夜の利用など) */
export const MATCH_WINDOW_DAYS = 7;
/** 分けて記録した・まとめて記録したものを探すときに、組み合わせを試す件数の上限 */
const GROUP_POOL = 12;
/** 1件の明細を何件まで分けて記録したとみなすか */
const MAX_SPLIT = 4;
/** 何件の明細までまとめて1件で記録したとみなすか(交通系ICの1日分など) */
const MAX_GROUP = 6;
/** 支払元や金額を間違えて記録したかもしれない記録を探す日数 */
const SIMILAR_DAYS = 3;
/** 貼り付けたテキストと明細ファイル(またはファイルどうし)で、同じ明細とみなす日付のずれ(利用日と売上日の違いなど) */
const DUPLICATE_DAYS = 2;
/**
 * 返金の明細は、カードの明細では元の利用日で載ることが多く、お金が戻った日(記録の日付や利用通知メールの日付)と
 * 数週間ずれる。返金だけは、この日数まで離れた記録や明細とも突き合わせる。
 */
const REFUND_WINDOW_DAYS = 45;
const matchWindow = (row: StatementRow) => (row.type === 'refund' ? REFUND_WINDOW_DAYS : MATCH_WINDOW_DAYS);
const duplicateWindow = (row: StatementRow) => (row.type === 'refund' ? REFUND_WINDOW_DAYS : DUPLICATE_DAYS);

const sameSign = (a: number, b: number) => (a < 0) === (b < 0);

const gap = (a: string, b: string) => Math.abs(daysBetween(a, b));

/** values から minSize〜maxSize 件を選んで合計が target になる組み合わせ(添字)。すべて target と同じ符号。 */
function findSubset(target: number, values: number[], minSize: number, maxSize: number): number[] | undefined {
  const picked: number[] = [];
  const search = (start: number, sum: number): boolean => {
    if (sum === target) return picked.length >= minSize;
    if (picked.length === maxSize) return false;
    for (let i = start; i < values.length; i++) {
      const next = sum + values[i];
      if (Math.abs(next) > Math.abs(target)) continue;
      picked.push(i);
      if (search(i + 1, next)) return true;
      picked.pop();
    }
    return false;
  };
  return search(0, 0) ? [...picked] : undefined;
}

interface Candidate {
  tx: Tx;
  effect: number;
}

interface ResolvedRow {
  row: StatementRow;
  account?: Account;
}

/**
 * 別々に読んだ明細(貼り付けたテキストと明細ファイルなど)の両方にある明細を1件にする。同じ口座・同じ金額で、
 * 日付のずれが DUPLICATE_DAYS 以内(返金は REFUND_WINDOW_DAYS 以内)のものを、先に読んだ方(貼り付けたテキスト)に寄せる。
 * 内容が空なら後の方の内容で補う。
 * 同じ読み込み元の中の、同じ日・同じ金額の明細は別々の利用として残す。
 */
function dropDuplicates(items: ResolvedRow[]): { kept: ResolvedRow[]; duplicates: number } {
  const kept: ResolvedRow[] = [];
  const paired = new Set<number>();
  let duplicates = 0;
  const sources = [...new Set(items.map((i) => i.row.source ?? ''))];
  for (const source of sources) {
    const earlier = kept.length;
    for (const item of items.filter((i) => (i.row.source ?? '') === source)) {
      const effect = rowEffect(item.row);
      let best = -1;
      if (item.account) {
        for (let k = 0; k < earlier; k++) {
          const e = kept[k];
          if (paired.has(k) || e.account?.id !== item.account.id || rowEffect(e.row) !== effect) continue;
          const days = gap(e.row.date, item.row.date);
          if (days <= duplicateWindow(item.row) && (best < 0 || days < gap(kept[best].row.date, item.row.date))) best = k;
        }
      }
      if (best < 0) {
        kept.push(item);
        continue;
      }
      paired.add(best);
      duplicates++;
      const base = kept[best];
      if (!base.row.description && item.row.description) kept[best] = { ...base, row: { ...base.row, description: item.row.description } };
    }
  }
  return { kept, duplicates };
}

/**
 * 明細と記録を突き合わせる。同じ口座で、残高への影響(金額と向き)が同じ記録を探す。
 * 1. 同じ日の記録
 * 2. 同じ日に、分けて記録したもの(合計が一致)と、何件かをまとめて記録したもの
 * 3. 日付が近い記録(ずれの小さいものから)
 * 4. 前後1日に、分けて記録したもの・まとめて記録したもの
 * 1つの記録は、口座ごとに1つの明細(まとめて記録したものは、そのまとまり)にだけ対応させる。
 * 振替は移動元と移動先の両方の明細に対応できる(カード→交通系ICのチャージなど)。
 * 明細ファイルの明細は読み込むときに選んだ口座の明細とし、貼り付けたテキストと重なる明細は1件にする。
 */
export function checkStatement(parsed: ParsedStatement, opts: CheckOptions): CheckResult {
  const { accounts, txs, startDate, pending = [] } = opts;
  const accountById = new Map(accounts.map((a) => [a.id, a]));

  const { kept, duplicates } = dropDuplicates(
    parsed.rows.map((row) => ({ row, account: row.accountId ? accountById.get(row.accountId) : accountForLabel(row.label, accounts) })),
  );
  // 同じ日・同じ金額の明細が何件目かを数えて、「無視」の覚え方にする
  const counts = new Map<string, number>();
  const rows = kept.map(({ row, account }): RowResult => {
    const effect = rowEffect(row);
    const base = { row, effect, txIds: [] as string[], groupLines: [] as number[], dateGap: 0, similar: [] as SimilarTx[] };
    if (!account) return { ...base, key: '', status: 'unmapped' };
    const id = `${account.id}|${row.date}|${effect}`;
    const n = (counts.get(id) ?? 0) + 1;
    counts.set(id, n);
    const key = `${row.date}|${effect}|${n}`;
    const effectiveStartDate =
      row.type === 'refund' && row.receivedDate && row.receivedDate > row.date ? row.receivedDate : row.date;
    const status: RowStatus =
      effectiveStartDate < startDate
        ? 'beforeStart'
        : row.pendingStatus === 'ignored' || account.statementIgnored?.includes(key)
          ? 'ignored'
          : 'missing';
    return { ...base, accountId: account.id, key, status };
  });

  const cache = new Map<string, Candidate[]>();
  const candidatesOf = (accountId: string): Candidate[] => {
    let list = cache.get(accountId);
    if (!list) {
      const account = accountById.get(accountId);
      list = account
        ? txs
            .filter((tx) => countsFor(tx, account))
            .map((tx) => ({ tx, effect: txEffect(tx, accountId) }))
            .sort((a, b) => a.tx.date.localeCompare(b.tx.date) || a.tx.createdAt - b.tx.createdAt)
        : [];
      cache.set(accountId, list);
    }
    return list;
  };
  const used = new Set<string>();
  const isUsed = (accountId: string, c: Candidate) => used.has(`${accountId}|${c.tx.id}`);
  const open = () => rows.filter((r) => r.status === 'missing');

  const matchRow = (r: RowResult, cs: Candidate[], groupLines: number[] = []) => {
    r.status = 'matched';
    r.txIds = cs.map((c) => c.tx.id);
    r.dateGap = Math.max(...cs.map((c) => gap(c.tx.date, r.row.date)));
    r.groupLines = groupLines;
    for (const c of cs) used.add(`${r.accountId}|${c.tx.id}`);
  };

  // 組み合わせを試す候補は、日付の近いものから GROUP_POOL 件まで
  const closest = <T>(list: T[], dateOf: (x: T) => string, target: string) =>
    [...list].sort((a, b) => gap(dateOf(a), target) - gap(dateOf(b), target)).slice(0, GROUP_POOL);

  const groupPass = (maxGap: number) => {
    // 1件の明細を、カテゴリ別などに分けて何件かで記録したもの
    for (const r of open()) {
      const aid = r.accountId!;
      const pool = closest(
        candidatesOf(aid).filter(
          (c) => !isUsed(aid, c) && sameSign(c.effect, r.effect) && Math.abs(c.effect) < Math.abs(r.effect) && gap(c.tx.date, r.row.date) <= maxGap,
        ),
        (c) => c.tx.date,
        r.row.date,
      );
      const picked = findSubset(r.effect, pool.map((c) => c.effect), 2, MAX_SPLIT);
      if (picked) matchRow(r, picked.map((i) => pool[i]));
    }
    // 何件かの明細(交通系ICの1日分など)を、まとめて1件で記録したもの
    const accountIds = new Set(open().map((r) => r.accountId!));
    for (const aid of accountIds) {
      for (const c of candidatesOf(aid)) {
        if (isUsed(aid, c)) continue;
        const pool = closest(
          open().filter(
            (r) => r.accountId === aid && sameSign(r.effect, c.effect) && Math.abs(r.effect) < Math.abs(c.effect) && gap(r.row.date, c.tx.date) <= maxGap,
          ),
          (r) => r.row.date,
          c.tx.date,
        );
        const picked = findSubset(c.effect, pool.map((r) => r.effect), 2, MAX_GROUP);
        if (!picked) continue;
        const group = picked.map((i) => pool[i]);
        for (const r of group) {
          matchRow(
            r,
            [c],
            group.filter((g) => g !== r).map((g) => g.row.line),
          );
        }
      }
    }
  };

  // 1. 同じ日の記録
  for (const r of open()) {
    const aid = r.accountId!;
    const c = candidatesOf(aid).find((c) => !isUsed(aid, c) && c.tx.date === r.row.date && c.effect === r.effect);
    if (c) matchRow(r, [c]);
  }
  // 2. 同じ日に分けて・まとめて記録したもの
  groupPass(0);
  // 3. 日付が近い記録(返金は元の利用日で載ることがあるので広めに探す)。ずれの小さい組から決める
  const pairs: { r: RowResult; c: Candidate; days: number }[] = [];
  for (const r of open()) {
    for (const c of candidatesOf(r.accountId!)) {
      if (isUsed(r.accountId!, c) || c.effect !== r.effect) continue;
      const days = gap(c.tx.date, r.row.date);
      if (days <= matchWindow(r.row)) pairs.push({ r, c, days });
    }
  }
  pairs.sort((a, b) => a.days - b.days || a.r.row.line - b.r.row.line || a.c.tx.createdAt - b.c.tx.createdAt);
  for (const { r, c } of pairs) {
    if (r.status === 'missing' && !isUsed(r.accountId!, c)) matchRow(r, [c]);
  }
  // 4. 前後1日に分けて・まとめて記録したもの
  groupPass(1);

  // 記録漏れ: 確定し忘れた定期予定と、口座や金額を間違えた記録を探す
  const pendingUsed = new Set<string>();
  for (const r of open()) {
    const aid = r.accountId!;
    r.pending = pending
      .filter((p) => !p.cardId && !pendingUsed.has(p.key) && (p.template.toAccountId === aid || (p.template.accountId ?? aid) === aid))
      .filter((p) => {
        const t = p.template;
        // 移動元が未設定の振替は、この口座への入金として見る
        const accountId = t.accountId ?? (t.toAccountId === aid ? '' : aid);
        // 金額を決めていない予定は、向き(出る・入る)が合えば候補にする
        const probe: Tx = { ...t, id: '', createdAt: 0, date: p.date, amount: t.amount ?? Math.abs(r.effect) + (t.points ?? 0), accountId };
        const effect = txEffect(probe, aid);
        // ポイント利用分を毎回入力する積立は、移動元から出る額が積立額以下なら候補にする
        if (p.askPoints && t.amount && t.accountId === aid) return effect !== 0 && sameSign(effect, r.effect) && Math.abs(r.effect) <= Math.abs(effect);
        return t.amount ? effect === r.effect : effect !== 0 && sameSign(effect, r.effect);
      })
      .filter((p) => gap(p.date, r.row.date) <= MATCH_WINDOW_DAYS)
      .sort((a, b) => gap(a.date, r.row.date) - gap(b.date, r.row.date))[0];
    if (r.pending) pendingUsed.add(r.pending.key);

    const similar: (SimilarTx & { days: number })[] = [];
    for (const tx of txs) {
      if (tx.accountId === aid || tx.toAccountId === aid) continue;
      const days = gap(tx.date, r.row.date);
      if (days > SIMILAR_DAYS) continue;
      for (const other of [tx.accountId, tx.toAccountId]) {
        const account = other ? accountById.get(other) : undefined;
        if (!account || !countsFor(tx, account) || used.has(`${account.id}|${tx.id}`)) continue;
        if (txEffect(tx, account.id) === r.effect) {
          similar.push({ txId: tx.id, reason: 'otherAccount', days });
          break;
        }
      }
    }
    for (const c of candidatesOf(aid)) {
      if (isUsed(aid, c) || c.effect === r.effect || !sameSign(c.effect, r.effect)) continue;
      const days = gap(c.tx.date, r.row.date);
      if (days <= 1) similar.push({ txId: c.tx.id, reason: 'otherAmount', days });
    }
    r.similar = similar
      .sort((a, b) => a.days - b.days)
      .slice(0, 3)
      .map(({ txId, reason }) => ({ txId, reason }));
  }

  const ranges: RangeCheck[] = parsed.ranges.map((range) => {
    const account = accountForLabel(range.label, accounts);
    if (!account) return { range, txIds: [] };
    // 記録開始前の明細とは突き合わせていないので、開始日より前の記録は出さない
    const from = range.from > startDate ? range.from : startDate;
    const txIds = candidatesOf(account.id)
      .filter((c) => c.tx.date >= from && c.tx.date <= range.to && !isUsed(account.id, c))
      .map((c) => c.tx.id);
    return { range, accountId: account.id, txIds };
  });

  const balances: BalanceCheck[] = parsed.balances.map((balance) => {
    const account = accountForLabel(balance.label, accounts);
    if (!account) return { balance };
    const comparable = tracksBalance(account) && account.type !== 'card';
    return {
      balance,
      accountId: account.id,
      appBalance: comparable ? accountBalance(account, txs.filter((t) => t.date <= balance.date)) : undefined,
    };
  });

  return { rows, ranges, balances, duplicates };
}

/** 返金の明細に対応しそうな元の支出。まだ返金しきっていないもので、金額がちょうど合うものを先に、新しい順。 */
export function refundCandidates(r: RowResult, txs: Tx[]): Tx[] {
  return txs
    .filter(
      (t) =>
        t.kind === 'expense' &&
        !t.refundOf &&
        t.accountId === r.accountId &&
        // 返金は買ったあと。予約から1年以内のキャンセルまで探す
        daysBetween(t.date, r.row.date) >= -SIMILAR_DAYS &&
        daysBetween(t.date, r.row.date) <= 366 &&
        refundableAmount(txs, t) >= r.row.amount,
    )
    .sort(
      (a, b) =>
        Number(refundableAmount(txs, b) === r.row.amount) - Number(refundableAmount(txs, a) === r.row.amount) ||
        b.date.localeCompare(a.date),
    )
    .slice(0, 8);
}

/**
 * 記録するときのカテゴリと目的タグの初期値。次の順に決める(入力画面で変えられる)。
 * 1. 口座に決めた少額の利用のカテゴリ(コンビニなど、決まった金額以下の利用)
 * 2. 明細を読み取ったときのカテゴリ候補(交通系ICの物販など、決まりで付けたもの)
 * 3. 前に同じ内容(メモ)で記録した支出のカテゴリ
 * 目的タグは、前に同じ内容で記録した支出が同じカテゴリなら、そのタグにする。
 */
export function guessCategory(
  row: Pick<StatementRow, 'type' | 'amount' | 'description' | 'categoryHint'>,
  account: Account | undefined,
  txs: Tx[],
  categories: Category[],
): { categoryId?: string; tagId?: string } {
  const memo = row.description.trim();
  let last: Tx | undefined;
  if (memo) {
    for (const t of txs) {
      if (t.kind !== 'expense' || t.refundOf || t.memo?.trim() !== memo || !t.categoryId) continue;
      if (!last || t.date > last.date || (t.date === last.date && t.createdAt > last.createdAt)) last = t;
    }
  }
  const exists = (id: string | undefined): id is string => !!id && categories.some((c) => c.id === id);
  const withTag = (categoryId: string) => (last?.categoryId === categoryId && last.tagId ? { categoryId, tagId: last.tagId } : { categoryId });
  const rule = account?.statementSmallUse;
  if (row.type === 'use' && rule && row.amount <= rule.maxAmount && exists(rule.categoryId)) return withTag(rule.categoryId);
  const hint = row.categoryHint;
  const named = hint ? categories.find((c) => normalizeLabel(c.name) === normalizeLabel(hint)) : undefined;
  if (named) return withTag(named.id);
  if (last && exists(last.categoryId)) return last.tagId ? { categoryId: last.categoryId, tagId: last.tagId } : { categoryId: last.categoryId };
  return {};
}

/**
 * 振替・チャージの相手の口座。まだ記録していない明細に、同じ金額で向きが逆のもの(カードの「振替」と
 * 交通系ICの「チャージ」など)があればその口座。なければ、内容に名前が含まれる口座。
 */
export function counterpartAccount(r: RowResult, rows: RowResult[], accounts: Account[]): string | undefined {
  const pairType: RowType | undefined = r.row.type === 'transfer' ? 'charge' : r.row.type === 'charge' ? 'transfer' : undefined;
  if (!pairType) return undefined;
  const pair = rows.find(
    (x) =>
      x !== r &&
      x.status === 'missing' &&
      x.accountId &&
      x.accountId !== r.accountId &&
      x.row.type === pairType &&
      x.row.amount === r.row.amount &&
      gap(x.row.date, r.row.date) <= 1,
  );
  if (pair) return pair.accountId;
  // チャージは移動元がどこか分からないので、名前では探さない
  if (r.row.type !== 'transfer') return undefined;
  const text = normalizeLabel(r.row.description);
  if (!text) return undefined;
  const names = accounts
    .filter((a) => !a.archived && a.id !== r.accountId)
    .flatMap((a) => [a.statementLabel, a.name].filter((n): n is string => !!n?.trim()).map((n) => ({ id: a.id, name: normalizeLabel(n) })))
    .sort((a, b) => b.name.length - a.name.length);
  return names.find((n) => text.includes(n.name))?.id;
}

/** 記録済み・無視・開始日より前の明細を画面表示と件数から外す経過日数 */
export const RESOLVED_RETENTION_DAYS = 7;

/** 端末のローカル無視日時マップ用キー（口座ID + 明細キー） */
export const ignoredAtKey = (accountId: string | undefined, rowKey: string) => `${accountId ?? ''}|${rowKey}`;

/**
 * 突き合わせ結果から、表示・件数に残す行だけを返す。
 * - 記録漏れの候補(missing)と口座未設定(unmapped)は常に残す。
 * - 無視(ignored)は無視した日から7日、記録済み(matched)と開始日より前(beforeStart)は
 *   取り込んだ日(受信日)から7日たったら画面表示と件数から外す（データ自体は重複防止のため削除しない）。
 */
export function filterVisibleStatementRows(
  rows: RowResult[],
  todayDate: string,
  ignoredAtByKey?: Record<string, number>,
): RowResult[] {
  const ymdFromMs = (ms: number | undefined): string | undefined =>
    typeof ms === 'number' && Number.isFinite(ms) ? toYmd(new Date(ms)) : undefined;

  return rows.filter((r) => {
    if (r.status === 'ignored') {
      const localIgnoredMs = ignoredAtByKey?.[ignoredAtKey(r.accountId, r.key)];
      const baseDate = ymdFromMs(r.row.ignoredAt) ?? ymdFromMs(localIgnoredMs) ?? ymdFromMs(r.row.importedAt) ?? r.row.receivedDate;
      if (baseDate && daysBetween(baseDate, todayDate) >= RESOLVED_RETENTION_DAYS) return false;
      return true;
    }
    if (r.status === 'matched' || r.status === 'beforeStart') {
      const baseDate = r.row.receivedDate ?? ymdFromMs(r.row.importedAt);
      if (baseDate && daysBetween(baseDate, todayDate) >= RESOLVED_RETENTION_DAYS) return false;
      return true;
    }
    return true;
  });
}
