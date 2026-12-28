import { ymd } from './dates';
import type { FileStatementRow, StatementFileError, StatementFileResult } from './statementFile';

/*
 * モバイルSuica「残高ご利用明細」PDF のテキスト要素（座標付き）から明細行を復元する純粋パーサ。
 *
 * - PDF 内の描画順が見た目と異なるため、ページごとに (x, y) 座標から行・列を復元する。
 * - 列の境界はハードコードせず、見出し行「月 / 日 / 種別 / 利用駅 / 種別 / 利用駅 / 入金・利用額」の座標から算出する。
 * - 確認済みの種別と符号の組み合わせだけを明細として採用し、未知の種別や想定外の符号は推測せず「読めなかった行」として知らせる。
 * - 種別「繰」（繰越残高の表示行）は明細から除外する。
 */

export interface PdfTextItem {
  page: number;
  x: number;
  y: number;
  width: number;
  text: string;
}

export interface SuicaPdfUnparsedRow {
  page: number;
  monthDay: string;
  kind: string;
  reason: string;
}

export interface SuicaPdfInternalResult {
  rows: FileStatementRow[];
  unparsed: SuicaPdfUnparsedRow[];
  carryoverCount: number;
  issueDate?: string;
  expectedCount?: number;
  warnings: string[];
}

const MAX_ROWS = 5000;
const ROW_Y_TOLERANCE = 3.5;

/** 確認済みのチャージ系種別（NFKC正規化・大文字化後の完全一致） */
const CHARGE_KINDS = new Set([
  'VIEW',
  'オート',
  '現金',
  'クレジット',
  'チャージ',
  '入金',
  'カード',
  'ATM',
  '銀行',
]);

/** 確認済みの利用系種別（NFKC正規化後） */
const USE_KINDS = new Set(['物販', '入', '*入', 'バス等', 'バス']);

const cleanToken = (s: string) => s.normalize('NFKC').replace(/\s+/g, '');
const tidyCell = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').replace(/\|/g, '/').trim();

interface VisualLine {
  page: number;
  y: number;
  items: PdfTextItem[];
}

interface ColumnBounds {
  /** 残高列を含む8列形式か（falseなら7列形式） */
  hasBalance: boolean;
  /** 列の区切りX座標（7列なら6個、8列なら7個） */
  splits: number[];
}

function groupLinesByPage(items: PdfTextItem[]): Map<number, VisualLine[]> {
  const byPage = new Map<number, PdfTextItem[]>();
  for (const it of items) {
    if (!it.text || !it.text.trim()) continue;
    const list = byPage.get(it.page);
    if (list) list.push(it);
    else byPage.set(it.page, [it]);
  }

  const result = new Map<number, VisualLine[]>();
  for (const [page, pageItems] of [...byPage.entries()].sort((a, b) => a[0] - b[0])) {
    // 上から下（Y降順）、同じYなら左から右（X昇順）
    const sorted = [...pageItems].sort((a, b) => b.y - a.y || a.x - b.x);
    const lines: VisualLine[] = [];
    for (const it of sorted) {
      const target = lines.find((line) => Math.abs(line.y - it.y) <= ROW_Y_TOLERANCE);
      if (target) {
        target.items.push(it);
      } else {
        lines.push({ page, y: it.y, items: [it] });
      }
    }
    for (const line of lines) {
      line.items.sort((a, b) => a.x - b.x);
    }
    lines.sort((a, b) => b.y - a.y);
    result.set(page, lines);
  }
  return result;
}

function parseIssueDateFromText(text: string): string | undefined {
  const t = cleanToken(text);
  const m = /^(\d{4})[/.\-](\d{1,2})[/.\-](\d{1,2})$/.exec(t);
  if (!m) return undefined;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return undefined;
  return ymd(y, mo, d);
}

function detectHeaderBounds(line: VisualLine): ColumnBounds | undefined {
  // 1行のアイテムから見出し（7列または残高あり8列）を左から順に探す
  const tokens = line.items.map((it) => ({ item: it, text: cleanToken(it.text) })).filter((t) => t.text.length > 0);
  if (tokens.length < 7) return undefined;

  const findNext = (startIdx: number, pred: (s: string) => boolean): number => {
    for (let i = startIdx; i < tokens.length; i++) {
      if (pred(tokens[i].text)) return i;
    }
    return -1;
  };

  const iMonth = findNext(0, (s) => s === '月');
  if (iMonth < 0) return undefined;
  const iDay = findNext(iMonth + 1, (s) => s === '日');
  if (iDay < 0) return undefined;
  const iType1 = findNext(iDay + 1, (s) => s === '種別');
  if (iType1 < 0) return undefined;
  const iPlace1 = findNext(iType1 + 1, (s) => s === '利用駅' || s === '利用場所');
  if (iPlace1 < 0) return undefined;
  const iType2 = findNext(iPlace1 + 1, (s) => s === '種別');
  if (iType2 < 0) return undefined;
  const iPlace2 = findNext(iType2 + 1, (s) => s === '利用駅' || s === '利用場所');
  if (iPlace2 < 0) return undefined;
  const iBalance = findNext(iPlace2 + 1, (s) => s === '残高' || s === '残額');
  const iAmount = findNext(iBalance >= 0 ? iBalance + 1 : iPlace2 + 1, (s) => s.includes('利用額') || s.includes('入金'));
  if (iAmount < 0) return undefined;

  const xMonth = tokens[iMonth].item.x;
  const xDay = tokens[iDay].item.x;
  const xType1 = tokens[iType1].item.x;
  const xPlace1 = tokens[iPlace1].item.x;
  const xType2 = tokens[iType2].item.x;
  const xPlace2 = tokens[iPlace2].item.x;
  const amtItem = tokens[iAmount].item;

  if (iBalance >= 0) {
    const balItem = tokens[iBalance].item;
    const balRight = balItem.x + Math.max(balItem.width, 0);
    // 残高列・入金利用額列はどちらも右揃えのため、残高見出し右端と入金・利用額見出し左端の中間で区切る
    const splitBalAmt = balRight < amtItem.x ? (balRight + amtItem.x) / 2 : (balItem.x + amtItem.x) / 2;
    return {
      hasBalance: true,
      splits: [
        (xMonth + xDay) / 2,
        (xDay + xType1) / 2,
        (xType1 + xPlace1) / 2,
        (xPlace1 + xType2) / 2,
        (xType2 + xPlace2) / 2,
        (xPlace2 + balItem.x) / 2,
        splitBalAmt,
      ],
    };
  }

  return {
    hasBalance: false,
    splits: [
      (xMonth + xDay) / 2,
      (xDay + xType1) / 2,
      (xType1 + xPlace1) / 2,
      (xPlace1 + xType2) / 2,
      (xType2 + xPlace2) / 2,
      (xPlace2 + amtItem.x) / 2,
    ],
  };
}

function assignColumn(x: number, bounds: ColumnBounds): number {
  for (let i = 0; i < bounds.splits.length; i++) {
    if (x < bounds.splits[i]) return i;
  }
  return bounds.splits.length;
}

function joinCellItems(items: PdfTextItem[]): string {
  if (items.length === 0) return '';
  let out = items[0].text;
  for (let i = 1; i < items.length; i++) {
    const prev = items[i - 1];
    const curr = items[i];
    const gap = curr.x - (prev.x + Math.max(prev.width, 0));
    out += gap > 3 ? ` ${curr.text}` : curr.text;
  }
  return tidyCell(out);
}

function isNonDataLine(lineText: string): boolean {
  const c = cleanToken(lineText);
  if (!c) return true;
  if (/^\*+$/.test(c)) return true;
  if (/^\(\d+\/\d+\)$/.test(c)) return true;
  if (parseIssueDateFromText(c)) return true;
  if (/残高ご利用明細|利用履歴|残高履歴|ご利用ありがとう|システムの都合上|東日本旅客鉄道/.test(c)) return true;
  if (/^[A-Z]{2}\*+[0-9*]*$/i.test(c)) return true;
  return false;
}

/** 発行日（または今日）以下となる直近の年を解決する。実在しない日付（2/30等）は undefined。 */
function resolveMonthDay(month: number, day: number, referenceDate: string): string | undefined {
  if (!Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12 || day < 1 || day > 31) {
    return undefined;
  }
  const refYear = Number(referenceDate.slice(0, 4));
  const check = (y: number) => {
    const dt = new Date(y, month - 1, day);
    return dt.getFullYear() === y && dt.getMonth() === month - 1 && dt.getDate() === day ? ymd(y, month, day) : undefined;
  };
  const sameYear = check(refYear);
  if (sameYear && sameYear <= referenceDate) return sameYear;
  const prevYear = check(refYear - 1);
  if (prevYear && prevYear <= referenceDate) return prevYear;
  return undefined;
}

function parseSignedAmount(raw: string): number | undefined {
  const t = raw
    .normalize('NFKC')
    .replace(/[,\s¥\\円]/g, '')
    .replace(/^[−―ー‐▲△]/, '-');
  if (!/^[+-]?\d+$/.test(t)) return undefined;
  const n = Number(t);
  return Number.isSafeInteger(n) && n !== 0 ? n : undefined;
}

function isChargeKind(kindNorm: string): boolean {
  return CHARGE_KINDS.has(kindNorm) || CHARGE_KINDS.has(kindNorm.toUpperCase());
}

/**
 * 座標付きテキスト配列からモバイルSuica残高ご利用明細を解析する（純粋関数）。
 */
export function parseSuicaPdfItems(items: PdfTextItem[], todayDate: string): SuicaPdfInternalResult | StatementFileError {
  if (items.length === 0) {
    return { error: 'PDFから文字を読み取れませんでした（画像のみのPDFは対応していません）' };
  }

  const linesByPage = groupLinesByPage(items);

  // 全ページから発行日と記載件数を拾う
  let issueDate: string | undefined;
  let expectedCount: number | undefined;
  for (const lines of linesByPage.values()) {
    for (const line of lines) {
      const joined = line.items.map((it) => it.text).join(' ');
      const cleaned = cleanToken(joined);
      if (!issueDate) {
        for (const it of line.items) {
          const d = parseIssueDateFromText(it.text);
          if (d) {
            issueDate = d;
            break;
          }
        }
      }
      if (expectedCount === undefined && (cleaned.includes('利用履歴') || cleaned.includes('残高履歴'))) {
        const m = /[（(](\d+)件[）)]/.exec(cleaned);
        if (m) expectedCount = Number(m[1]);
      }
    }
  }

  const referenceDate = issueDate ?? todayDate;
  const rows: FileStatementRow[] = [];
  const unparsed: SuicaPdfUnparsedRow[] = [];
  let carryoverCount = 0;
  let activeBounds: ColumnBounds | undefined;
  let foundAnyHeader = false;

  for (const [page, lines] of linesByPage.entries()) {
    let headerIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      const detected = detectHeaderBounds(lines[i]);
      if (detected) {
        activeBounds = detected;
        foundAnyHeader = true;
        headerIdx = i;
        break;
      }
    }
    if (!activeBounds) continue;

    const startIdx = headerIdx >= 0 ? headerIdx + 1 : 0;
    for (let i = startIdx; i < lines.length; i++) {
      const line = lines[i];
      const lineText = line.items.map((it) => it.text).join(' ');
      if (isNonDataLine(lineText)) continue;

      const colCount = activeBounds.hasBalance ? 8 : 7;
      const cols: PdfTextItem[][] = Array.from({ length: colCount }, () => []);
      for (const it of line.items) {
        cols[assignColumn(it.x, activeBounds)].push(it);
      }
      const joinedCols = cols.map(joinCellItems);
      const [monthRaw, dayRaw, type1Raw, place1Raw, type2Raw, place2Raw] = joinedCols;
      const amountRaw = activeBounds.hasBalance ? joinedCols[7] : joinedCols[6];
      const monthClean = cleanToken(monthRaw);
      const dayClean = cleanToken(dayRaw);
      const type1Norm = cleanToken(type1Raw);
      const type2Norm = cleanToken(type2Raw);

      // 月・日がどちらも空で種別も金額もなければただの装飾・注記行
      if (!monthClean && !dayClean && !type1Norm && !cleanToken(amountRaw)) continue;

      // 種別「繰」（繰越残高の表示行）は明細から除外する
      if (type1Norm === '繰' || type1Norm === '繰越') {
        carryoverCount += 1;
        continue;
      }

      const monthDayLabel = monthClean && dayClean ? `${monthClean}/${dayClean}` : '(日付不明)';

      if (!/^\d{1,2}$/.test(monthClean) || !/^\d{1,2}$/.test(dayClean)) {
        // 金額や種別があるのに日付が読めない行は推測せず未読取とする
        if (type1Norm || cleanToken(amountRaw)) {
          unparsed.push({ page, monthDay: monthDayLabel, kind: type1Norm || '(種別なし)', reason: '月日を読み取れませんでした' });
        }
        continue;
      }

      const date = resolveMonthDay(Number(monthClean), Number(dayClean), referenceDate);
      if (!date) {
        unparsed.push({ page, monthDay: monthDayLabel, kind: type1Norm || '(種別なし)', reason: '日付が不正です' });
        continue;
      }

      const signedAmount = parseSignedAmount(amountRaw);
      if (signedAmount === undefined) {
        unparsed.push({ page, monthDay: monthDayLabel, kind: type1Norm || '(種別なし)', reason: '金額を読み取れませんでした' });
        continue;
      }

      if (USE_KINDS.has(type1Norm)) {
        if (signedAmount > 0) {
          unparsed.push({
            page,
            monthDay: monthDayLabel,
            kind: type1Norm,
            reason: `利用種別「${type1Norm}」にプラス金額があるため推測せず除外`,
          });
          continue;
        }
        const absAmount = Math.abs(signedAmount);
        let description = type1Raw;
        let categoryHint: string | undefined;
        if (type1Norm === '物販') {
          description = place1Raw ? `物販 ${place1Raw}` : '物販';
          if (absAmount <= 2000) categoryHint = '食費';
        } else if (type1Norm === '入' || type1Norm === '*入') {
          if ((type2Norm === '出' || type2Norm === '*出') && place1Raw && place2Raw) {
            description = `${place1Raw}→${place2Raw}`;
          } else {
            description = [type1Raw, place1Raw, type2Raw, place2Raw].filter(Boolean).join(' ');
          }
          categoryHint = '交通費';
        } else {
          description = [type1Raw, place1Raw].filter(Boolean).join(' ');
          categoryHint = '交通費';
        }
        rows.push({
          date,
          amount: absAmount,
          type: 'use',
          description,
          ...(categoryHint ? { categoryHint } : {}),
        });
      } else if (isChargeKind(type1Norm)) {
        if (signedAmount < 0) {
          unparsed.push({
            page,
            monthDay: monthDayLabel,
            kind: type1Norm,
            reason: `チャージ種別「${type1Norm}」にマイナス金額があるため推測せず除外`,
          });
          continue;
        }
        const description = [type1Raw, place1Raw].filter(Boolean).join(' ');
        rows.push({ date, amount: signedAmount, type: 'charge', description });
      } else {
        unparsed.push({
          page,
          monthDay: monthDayLabel,
          kind: type1Norm || '(種別なし)',
          reason: `未対応の種別「${type1Norm || '空'}」のため推測せず除外`,
        });
      }
    }
  }

  if (!foundAnyHeader) {
    return { error: 'モバイルSuicaの残高ご利用明細の見出し（「月・日・種別・利用駅・入金・利用額」）が見つかりませんでした' };
  }
  if (rows.length > MAX_ROWS) {
    return { error: `明細が多すぎます(${MAX_ROWS}件まで)。期間を分けて出力してください` };
  }

  const warnings: string[] = [];
  if (unparsed.length > 0) {
    const sample = unparsed
      .slice(0, 5)
      .map((u) => `${u.monthDay} ${u.kind}（${u.reason}）`)
      .join('、');
    warnings.push(
      `読み取れなかった行が ${unparsed.length}件あります（推測せず除外しました）: ${sample}${unparsed.length > 5 ? ' ほか' : ''}`,
    );
  }
  if (expectedCount !== undefined) {
    const accounted = rows.length + unparsed.length;
    const matches = accounted === expectedCount || (carryoverCount > 0 && accounted + carryoverCount === expectedCount);
    if (!matches) {
      warnings.push(`PDFの記載件数(${expectedCount}件)と読み取った件数(${accounted}件)が一致しません`);
    }
  }

  if (rows.length === 0) {
    const reasonSample = unparsed
      .slice(0, 3)
      .map((u) => `${u.kind}(${u.reason})`)
      .join('、');
    return {
      error:
        unparsed.length > 0
          ? `読み取れる明細がありませんでした（未対応・形式外の行が ${unparsed.length}件あります。例: ${reasonSample}）`
          : '明細の行が見つかりませんでした',
    };
  }

  return {
    rows,
    unparsed,
    carryoverCount,
    issueDate,
    expectedCount,
    warnings,
  };
}

export function toStatementFileResult(parsed: SuicaPdfInternalResult): StatementFileResult {
  const parts = ['Suica PDF'];
  if (parsed.issueDate) parts.push(`発行日 ${parsed.issueDate.replace(/-/g, '/')}`);
  if (parsed.expectedCount !== undefined) parts.push(`履歴 ${parsed.expectedCount}件`);
  if (parsed.carryoverCount > 0) parts.push(`繰越行 ${parsed.carryoverCount}件除外`);
  return {
    rows: parsed.rows,
    layout: 'suica-pdf:v1',
    columns: { date: '月・日', amount: '入金・利用額', description: '種別・利用駅' },
    formatLabel: parts.join('・'),
    warnings: parsed.warnings.length > 0 ? parsed.warnings : undefined,
  };
}
