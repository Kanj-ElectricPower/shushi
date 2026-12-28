import { ymd } from './dates';
import type { RowType, StatementRow } from './statement';
import type { Account } from './types';

/*
 * 記録漏れチェック: カード会社のサイトからダウンロードした明細ファイル(CSV)を読む。
 * ファイルはこの端末の中で読むだけで、外には送らない。カード会社ごとの決め打ちはせず、
 * 見出しの行から利用日・利用先・金額(・払戻額)の列を見分ける。
 */

/** 明細ファイルから読んだ1件。読み込むときに選んだ口座の明細になる。 */
export interface FileStatementRow {
  date: string;
  /** 金額(正の値) */
  amount: number;
  type: Extract<RowType, 'use' | 'refund' | 'charge'>;
  description: string;
  /** 読み取り時のカテゴリ候補（例: 食費、交通費） */
  categoryHint?: string;
}

/** 読み取りに使った列の見出し(読み込むときに見せる) */
export interface StatementFileColumns {
  date: string;
  amount: string;
  description?: string;
  refund?: string;
}

export interface StatementFileResult {
  rows: FileStatementRow[];
  /** 見出しの並び。同じ形のファイルは同じ口座の明細として覚える */
  layout: string;
  columns: StatementFileColumns;
  /** PDFなど特殊な書式の概要表示（指定時は columns の代わりに表示） */
  formatLabel?: string;
  /** 推測せず除外した行や件数不一致などの注意メッセージ */
  warnings?: string[];
}

export interface StatementFileError {
  error: string;
  /** どんなファイルだったかを見せるための、最初の行(見出しが見つかったときはその行) */
  firstRow?: string[];
}

/** 読み込んだ明細ファイル。端末に覚えておき、貼り付けたテキストの明細と一緒に突き合わせる。 */
export interface ImportedStatementFile {
  id: string;
  name: string;
  accountId: string;
  layout: string;
  importedAt: number;
  rows: FileStatementRow[];
  warnings?: string[];
}

/** 1つのファイルから読む明細の上限(行番号の幅に収める) */
const MAX_ROWS = 5000;
/** 明細ファイルの行番号。貼り付けたテキストの行番号と重ならない大きな数から、ファイルごとに幅を取る */
const FILE_LINE_BASE = 1_000_000;
const FILE_LINE_STEP = 10_000;
/** 見出しの行を探す範囲(先頭にカード名や支払日などの行があるファイルが多い) */
const HEADER_SEARCH_ROWS = 40;

/** UTF-8 として読めなければ Shift_JIS として読む(カード会社の CSV は Shift_JIS が多い)。先頭の BOM は外れる。 */
export function decodeStatementFile(bytes: ArrayBuffer | Uint8Array): string {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return new TextDecoder('shift_jis').decode(data);
  }
}

/** CSV を行と列に分ける。"" で囲んだ列の中のカンマ・改行・"" (二重の引用符)も読む。 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = false;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

/** 見出しを比べやすくする(全角半角をそろえ、空白を除く) */
const clean = (s: string) => s.normalize('NFKC').replace(/\s+/g, '');

/** 利用日の列か。支払日・請求日などは除く */
function isDateHeader(h: string): boolean {
  if (/支払|引落|請求|締|発行|振替|確定/.test(h)) return false;
  return /(利用|取引|売上|購入|計上)(年月)?日|日付|年月日/.test(h);
}

/** 利用先の列らしさ(大きいほど優先)。0 は利用先の列ではない */
function descriptionScore(h: string): number {
  const words = ['利用先', '店名', '利用店', '箇所', '加盟店', '場所', '商品', '取引先', '内容', '摘要', '名称'];
  const i = words.findIndex((w) => h.includes(w));
  return i < 0 ? 0 : words.length - i;
}

/** 利用金額の列らしさ(大きいほど優先)。0 は金額の列ではない。分割の各回の支払額より利用金額を選ぶ */
function amountScore(h: string): number {
  if (/手数料|現地|外貨|通貨|レート|残高|回数|区分|うち|ポイント|利息|払戻|返金|取消/.test(h)) return 0;
  if (/利用金額|利用額/.test(h)) return 3;
  if (/支払|請求/.test(h)) return /額/.test(h) ? 1 : 0;
  return /金額/.test(h) ? 2 : 0;
}

/** 払い戻し(返金)の金額の列か */
const isRefundHeader = (h: string) => /払戻|返金|取消/.test(h) && /額/.test(h);

/** スコアがいちばん高い列(0 のものは選ばない)。見つからなければ -1 */
function bestColumn(cells: string[], score: (h: string) => number, skip: number[]): number {
  let best = -1;
  let bestScore = 0;
  cells.forEach((h, i) => {
    const s = skip.includes(i) ? 0 : score(h);
    if (s > bestScore) {
      best = i;
      bestScore = s;
    }
  });
  return best;
}

interface Header {
  index: number;
  cells: string[];
  date: number;
  amount: number;
  description: number;
  refund: number;
}

/**
 * 見出しの行の候補を、見出しらしいものから順に返す(利用金額と利用先の列があるほど見出しらしい。同じなら先の行)。
 * 先頭の案内の行(「作成年月日,…,ご請求金額,…」など)を見出しと取り違えないため。
 */
function findHeaders(rows: string[][]): Header[] {
  const found: (Header & { score: number })[] = [];
  for (let index = 0; index < Math.min(rows.length, HEADER_SEARCH_ROWS); index++) {
    const cells = rows[index].map(clean);
    const date = cells.findIndex(isDateHeader);
    if (date < 0) continue;
    const amount = bestColumn(cells, amountScore, [date]);
    if (amount < 0) continue;
    const description = bestColumn(cells, descriptionScore, [date, amount]);
    const refund = cells.findIndex((h, i) => i !== amount && isRefundHeader(h));
    found.push({ index, cells, date, amount, description, refund, score: amountScore(cells[amount]) * 2 + (description >= 0 ? 1 : 0) });
  }
  return found.sort((a, b) => b.score - a.score || a.index - b.index);
}

/** 見出しの行より下の明細を読む。日付の読めない行(合計や注記)は読み飛ばし、マイナスの金額と払戻額は返金にする。 */
function readRows(rows: string[][], header: Header, todayDate: string): FileStatementRow[] {
  const out: FileStatementRow[] = [];
  for (const cells of rows.slice(header.index + 1)) {
    const date = parseFileDate(cells[header.date] ?? '', todayDate);
    if (!date) continue;
    const description = header.description >= 0 ? tidy(cells[header.description] ?? '') : '';
    const amount = parseFileYen(cells[header.amount] ?? '');
    const refund = header.refund >= 0 ? parseFileYen(cells[header.refund] ?? '') : undefined;
    if (amount) out.push({ date, amount: Math.abs(amount), type: amount < 0 ? 'refund' : 'use', description });
    if (refund) out.push({ date, amount: Math.abs(refund), type: 'refund', description });
  }
  return out;
}

/** 2026/12/01・2026-12-01・2026年12月1日・26/12/01・20261201(後ろに時刻があってもよい)。年のない 12/01 は今日までの直近の日。 */
function parseFileDate(s: string, todayDate: string): string | undefined {
  const t = s.normalize('NFKC').trim();
  const valid = (y: number, m: number, d: number) => {
    const date = new Date(y, m - 1, d);
    return date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === d ? ymd(y, m, d) : undefined;
  };
  let m = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:\s|$)/.exec(t);
  if (m) return valid(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{2})[-/.](\d{1,2})[-/.](\d{1,2})(?:\s|$)/.exec(t);
  if (m) return valid(2000 + Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{4})(\d{2})(\d{2})$/.exec(t);
  if (m) return valid(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[/月](\d{1,2})日?$/.exec(t);
  if (m) {
    const year = Number(todayDate.slice(0, 4));
    const date = valid(year, Number(m[1]), Number(m[2]));
    return date && date > todayDate ? valid(year - 1, Number(m[1]), Number(m[2])) : date;
  }
  return undefined;
}

/** 1,234・¥1,234・1,234円・-440・▲440 を整数にする。空や読めないものは undefined。 */
function parseFileYen(s: string): number | undefined {
  const t = s
    .normalize('NFKC')
    .replace(/[,\s¥\\円]/g, '')
    .replace(/^[−▲△]/, '-');
  return /^-?\d+$/.test(t) ? Number(t) : undefined;
}

/** 利用先の表記を整える(全角半角をそろえ、空白をまとめる。| は区切りと紛れるので置き換える) */
const tidy = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').replace(/\|/g, '/').trim();

/**
 * 明細ファイル(CSV)の中身を読む。見出しの行から利用日・金額・利用先・払戻額の列を見分ける。
 * 明細の行が読めた最初の見出しの候補を使う。
 */
export function readStatementCsv(text: string, todayDate: string): StatementFileResult | StatementFileError {
  const rows = parseCsv(text);
  const headers = findHeaders(rows);
  if (headers.length === 0) {
    const first = rows.find((r) => r.some((c) => c.trim()));
    return { error: '利用日と金額の列が見つかりませんでした', firstRow: first?.map((c) => c.trim()) };
  }
  let header = headers[0];
  let out: FileStatementRow[] = [];
  for (const h of headers) {
    out = readRows(rows, h, todayDate);
    header = h;
    if (out.length > 0) break;
  }
  if (out.length === 0) return { error: '明細の行が見つかりませんでした', firstRow: headers[0].cells };
  if (out.length > MAX_ROWS) return { error: `明細が多すぎます(${MAX_ROWS}件まで)。1か月ごとのファイルにしてください` };
  const name = (i: number) => (i >= 0 ? header.cells[i] : undefined);
  return {
    rows: out,
    layout: header.cells.join('|'),
    columns: { date: header.cells[header.date], amount: header.cells[header.amount], description: name(header.description), refund: name(header.refund) },
  };
}

/** 同じ明細のファイルか(読み直したときに置き換えるため) */
export const sameFileRows = (a: FileStatementRow[], b: FileStatementRow[]) =>
  a.length === b.length &&
  a.every((r, i) => r.date === b[i].date && r.amount === b[i].amount && r.type === b[i].type && r.description === b[i].description);

/** 読み込んだファイルの明細を、貼り付けたテキストの明細と同じ形にする(読み込むときに選んだ口座の明細として扱う)。 */
export function importedRows(files: ImportedStatementFile[], accounts: Account[]): StatementRow[] {
  return files.flatMap((f, fi) => {
    const label = accounts.find((a) => a.id === f.accountId)?.name ?? f.name;
    return f.rows.slice(0, MAX_ROWS).map((r, i) => ({
      ...r,
      line: FILE_LINE_BASE + fi * FILE_LINE_STEP + i,
      label,
      accountId: f.accountId,
      source: f.id,
      ...(f.importedAt > 0 ? { importedAt: f.importedAt } : {}),
    }));
  });
}

/** ファイルの明細の期間(最初と最後の日付) */
export function fileRange(rows: FileStatementRow[]): { from: string; to: string } | undefined {
  if (rows.length === 0) return undefined;
  const dates = rows.map((r) => r.date).sort();
  return { from: dates[0], to: dates[dates.length - 1] };
}
