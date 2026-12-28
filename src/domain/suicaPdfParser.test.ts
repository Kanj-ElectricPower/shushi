import { describe, expect, it } from 'vitest';
import { checkStatement, guessCategory } from './statement';
import { importedRows, type ImportedStatementFile } from './statementFile';
import { parseSuicaPdfItems, toStatementFileResult, type PdfTextItem } from './suicaPdfParser';
import type { Account, Category } from './types';

/** テスト用の架空モバイルSuica PDF 1ページ分の座標付きテキストを生成する */
function buildHeaderItems(page: number, y = 689): PdfTextItem[] {
  return [
    { page, x: 158.4, y, width: 9, text: '月' },
    { page, x: 185.4, y, width: 9, text: '日' },
    { page, x: 219.7, y, width: 18, text: '種別' },
    { page, x: 275.4, y, width: 27, text: '利用駅' },
    { page, x: 342.4, y, width: 18, text: '種別' },
    { page, x: 397.1, y, width: 27, text: '利用駅' },
    { page, x: 480.4, y, width: 54, text: '入金・利用額' },
  ];
}

function buildRowItems(
  page: number,
  y: number,
  cols: {
    month?: string;
    day?: string;
    type1?: string;
    place1?: string;
    type2?: string;
    place2?: string;
    amount?: string;
  },
): PdfTextItem[] {
  const out: PdfTextItem[] = [];
  if (cols.month) out.push({ page, x: 158.5, y, width: 9, text: cols.month });
  if (cols.day) out.push({ page, x: 185.5, y, width: 9, text: cols.day });
  if (cols.type1) out.push({ page, x: 219.8, y, width: 18, text: cols.type1 });
  if (cols.place1) out.push({ page, x: 275.5, y, width: 36, text: cols.place1 });
  if (cols.type2) out.push({ page, x: 342.5, y, width: 18, text: cols.type2 });
  if (cols.place2) out.push({ page, x: 397.2, y, width: 36, text: cols.place2 });
  if (cols.amount) out.push({ page, x: 509, y, width: 27, text: cols.amount });
  return out;
}

function buildChromeItems(page: number, opts: { issueDate?: string; count?: number; pageLabel?: string }): PdfTextItem[] {
  const out: PdfTextItem[] = [
    { page, x: 231.2, y: 744.9, width: 48, text: 'モバイル' },
    { page, x: 291.2, y: 744.9, width: 60, text: 'Ｓｕｉｃａ' },
    { page, x: 363.2, y: 744.9, width: 84, text: '残高ご利用明細' },
    { page, x: 363.9, y: 733.7, width: 90, text: 'JE*** **** **** 0000' },
  ];
  if (opts.count !== undefined) {
    out.push(
      { page, x: 212.5, y: 711.3, width: 36, text: '利用履歴' },
      { page, x: 257.5, y: 711.3, width: 31.5, text: `（${opts.count}件）` },
    );
  }
  if (opts.issueDate) {
    out.push({ page, x: 158.4, y: 88.6, width: 45, text: opts.issueDate });
  }
  out.push(
    { page, x: 158.4, y: 77.5, width: 126, text: 'ご利用ありがとうございます。' },
    { page, x: 158.4, y: 66.7, width: 306, text: 'システムの都合上、最新のご利用明細が反映されていない場合があります。' },
    { page, x: 158.4, y: 41.3, width: 22.5, text: opts.pageLabel ?? '(1/1)' },
    { page, x: 435.4, y: 41.3, width: 99, text: '東日本旅客鉄道株式会社' },
  );
  return out;
}

describe('Suica PDF 座標パーサ', () => {
  it('描画順が見た目と逆でも座標から行・列を復元し、物販・電車・バス・チャージを分類して繰越行を除外する', () => {
    // 実際のPDFと同様に、明細行が見出しやタイトルより先に現れる順序で渡す
    const items: PdfTextItem[] = [
      ...buildRowItems(1, 677.9, { month: '12', day: '20', type1: '物販', amount: '-540' }),
      ...buildRowItems(1, 667.0, {
        month: '12',
        day: '21',
        type1: '入',
        place1: '東京',
        type2: '出',
        place2: '新宿',
        amount: '-208',
      }),
      ...buildRowItems(1, 656.1, { month: '12', day: '22', type1: 'バス等', place1: 'テストバス', amount: '-220' }),
      ...buildRowItems(1, 645.2, { month: '12', day: '23', type1: 'VIEW', place1: 'モバイル', amount: '+3,000' }),
      ...buildRowItems(1, 634.3, { month: '12', day: '23', type1: '繰', amount: '4,500' }),
      { page: 1, x: 342.4, y: 612.7, width: 4.5, text: '*' },
      { page: 1, x: 342.4, y: 601.8, width: 4.5, text: '*' },
      ...buildHeaderItems(1, 689),
      ...buildChromeItems(1, { issueDate: '2026/12/28', count: 4 }),
    ];

    const parsed = parseSuicaPdfItems(items, '2026-12-28');
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;

    expect(parsed.issueDate).toBe('2026-12-28');
    expect(parsed.expectedCount).toBe(4);
    expect(parsed.carryoverCount).toBe(1);
    expect(parsed.unparsed).toHaveLength(0);
    expect(parsed.warnings).toHaveLength(0);
    expect(parsed.rows).toEqual([
      { date: '2026-12-20', amount: 540, type: 'use', description: '物販', categoryHint: '食費' },
      { date: '2026-12-21', amount: 208, type: 'use', description: '東京→新宿', categoryHint: '交通費' },
      { date: '2026-12-22', amount: 220, type: 'use', description: 'バス等 テストバス', categoryHint: '交通費' },
      { date: '2026-12-23', amount: 3000, type: 'charge', description: 'VIEW モバイル' },
    ]);
  });

  it('物販のプラス金額や未知の種別は推測せず未読取行として警告に出す', () => {
    const items: PdfTextItem[] = [
      ...buildChromeItems(1, { issueDate: '2026/12/28', count: 4 }),
      ...buildHeaderItems(1, 689),
      ...buildRowItems(1, 677.9, { month: '12', day: '20', type1: '物販', amount: '-300' }),
      ...buildRowItems(1, 667.0, { month: '12', day: '21', type1: '物販', amount: '+300' }),
      ...buildRowItems(1, 656.1, { month: '12', day: '22', type1: '未知種別', place1: 'テスト駅', amount: '-150' }),
      ...buildRowItems(1, 645.2, { month: '12', day: '23', type1: 'VIEW', place1: 'モバイル', amount: '-1,000' }),
    ];

    const parsed = parseSuicaPdfItems(items, '2026-12-28');
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;

    expect(parsed.rows).toEqual([{ date: '2026-12-20', amount: 300, type: 'use', description: '物販', categoryHint: '食費' }]);
    expect(parsed.unparsed).toHaveLength(3);
    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.warnings[0]).toContain('読み取れなかった行が 3件あります');
  });

  it('年またぎ（12月と1月が混在）を発行日基準で正しい西暦に解決する', () => {
    const items: PdfTextItem[] = [
      ...buildChromeItems(1, { issueDate: '2027/01/05', count: 2 }),
      ...buildHeaderItems(1, 689),
      ...buildRowItems(1, 677.9, { month: '12', day: '29', type1: '物販', amount: '-450' }),
      ...buildRowItems(1, 667.0, { month: '01', day: '03', type1: '物販', amount: '-680' }),
    ];

    const parsed = parseSuicaPdfItems(items, '2027-01-10');
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;

    expect(parsed.rows.map((r) => r.date)).toEqual(['2026-12-29', '2027-01-03']);
    expect(parsed.warnings).toHaveLength(0);
  });

  it('複数ページ（2ページ目に見出しなし／あり）をまとめて読み取り、件数不一致時は警告を出す', () => {
    const items: PdfTextItem[] = [
      ...buildChromeItems(1, { issueDate: '2026/12/28', count: 5, pageLabel: '(1/2)' }),
      ...buildHeaderItems(1, 689),
      ...buildRowItems(1, 677.9, { month: '12', day: '10', type1: '物販', amount: '-120' }),
      // 2ページ目は見出しなしで明細行のみ
      ...buildRowItems(2, 700.0, { month: '12', day: '11', type1: '物販', amount: '-240' }),
      { page: 2, x: 158.4, y: 41.3, width: 22.5, text: '(2/2)' },
    ];

    const parsed = parseSuicaPdfItems(items, '2026-12-28');
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;

    expect(parsed.rows).toHaveLength(2);
    expect(parsed.warnings.some((w) => w.includes('一致しません'))).toBe(true);
  });

  it('文字がないPDFやSuica以外のPDFはエラーを返す', () => {
    const empty = parseSuicaPdfItems([], '2026-12-28');
    expect('error' in empty).toBe(true);

    const other = parseSuicaPdfItems([{ page: 1, x: 100, y: 700, width: 80, text: '請求書 合計 1,000円' }], '2026-12-28');
    expect('error' in other).toBe(true);
  });

  it('StatementFileResultへ変換し、記録漏れチェックで支出とチャージ（振替候補）として突き合わせできる', () => {
    const items: PdfTextItem[] = [
      ...buildChromeItems(1, { issueDate: '2026/12/28', count: 2 }),
      ...buildHeaderItems(1, 689),
      ...buildRowItems(1, 677.9, { month: '12', day: '24', type1: '物販', amount: '-320' }),
      ...buildRowItems(1, 667.0, { month: '12', day: '25', type1: 'VIEW', place1: 'モバイル', amount: '5,000' }),
    ];
    const parsed = parseSuicaPdfItems(items, '2026-12-28');
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;

    const fileResult = toStatementFileResult(parsed);
    expect(fileResult.layout).toBe('suica-pdf:v1');
    expect(fileResult.formatLabel).toContain('Suica PDF');

    const suica: Account = { id: 'acc-suica', name: 'モバイルSuica', type: 'ic', openingBalance: 0, order: 1 };
    const imported: ImportedStatementFile = {
      id: 'f1',
      name: 'sample.pdf',
      accountId: suica.id,
      layout: fileResult.layout,
      importedAt: Date.now(),
      rows: fileResult.rows,
    };
    const rows = importedRows([imported], [suica]);
    const checked = checkStatement(
      { rows, ranges: [], balances: [], errors: [] },
      { accounts: [suica], txs: [], startDate: '2026-12-01', pending: [] },
    );
    expect(checked.rows).toHaveLength(2);
    expect(checked.rows[0].row.type).toBe('use');
    expect(checked.rows[0].effect).toBe(-320);
    expect(checked.rows[1].row.type).toBe('charge');
    expect(checked.rows[1].effect).toBe(5000);
  });

  it('残高列を含む8列形式（残高履歴）で残高と入金・利用額を分離し、繰越行を含めた件数と照合できる', () => {
    const header8: PdfTextItem[] = [
      { page: 1, x: 158.4, y: 689, width: 9, text: '月' },
      { page: 1, x: 185.4, y: 689, width: 9, text: '日' },
      { page: 1, x: 219.7, y: 689, width: 18, text: '種別' },
      { page: 1, x: 275.4, y: 689, width: 27, text: '利用駅' },
      { page: 1, x: 342.4, y: 689, width: 18, text: '種別' },
      { page: 1, x: 397.1, y: 689, width: 27, text: '利用駅' },
      { page: 1, x: 448.0, y: 689, width: 18, text: '残高' },
      { page: 1, x: 484.0, y: 689, width: 54, text: '入金・利用額' },
    ];
    const row8 = (
      y: number,
      cols: { month: string; day: string; type1: string; place1?: string; type2?: string; place2?: string; balance: string; amount?: string },
    ): PdfTextItem[] => {
      const out: PdfTextItem[] = [
        { page: 1, x: 158.5, y, width: 9, text: cols.month },
        { page: 1, x: 185.5, y, width: 9, text: cols.day },
        { page: 1, x: 219.8, y, width: 18, text: cols.type1 },
        { page: 1, x: 438.0, y, width: 28, text: cols.balance },
      ];
      if (cols.place1) out.push({ page: 1, x: 275.5, y, width: 36, text: cols.place1 });
      if (cols.type2) out.push({ page: 1, x: 342.5, y, width: 18, text: cols.type2 });
      if (cols.place2) out.push({ page: 1, x: 397.2, y, width: 36, text: cols.place2 });
      if (cols.amount) out.push({ page: 1, x: 509.0, y, width: 27, text: cols.amount });
      return out;
    };

    const items: PdfTextItem[] = [
      { page: 1, x: 212.5, y: 711.3, width: 36, text: '残高履歴' },
      { page: 1, x: 257.5, y: 711.3, width: 31.5, text: '（5件）' },
      ...header8,
      ...row8(677.9, { month: '12', day: '20', type1: '物販', balance: '2,460', amount: '-540' }),
      ...row8(667.0, { month: '12', day: '21', type1: '入', place1: '東京', type2: '出', place2: '新宿', balance: '2,252', amount: '-208' }),
      ...row8(656.1, { month: '12', day: '22', type1: 'バス等', place1: 'テストバス', balance: '2,032', amount: '-220' }),
      ...row8(645.2, { month: '12', day: '23', type1: 'VIEW', place1: 'モバイル', balance: '5,032', amount: '+3,000' }),
      ...row8(634.3, { month: '12', day: '19', type1: '繰', balance: '3,000' }),
      { page: 1, x: 158.4, y: 88.6, width: 45, text: '2026/12/28' },
    ];

    const parsed = parseSuicaPdfItems(items, '2026-12-28');
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;

    expect(parsed.expectedCount).toBe(5);
    expect(parsed.carryoverCount).toBe(1);
    expect(parsed.unparsed).toHaveLength(0);
    expect(parsed.warnings).toHaveLength(0);
    expect(parsed.rows).toEqual([
      { date: '2026-12-20', amount: 540, type: 'use', description: '物販', categoryHint: '食費' },
      { date: '2026-12-21', amount: 208, type: 'use', description: '東京→新宿', categoryHint: '交通費' },
      { date: '2026-12-22', amount: 220, type: 'use', description: 'バス等 テストバス', categoryHint: '交通費' },
      { date: '2026-12-23', amount: 3000, type: 'charge', description: 'VIEW モバイル' },
    ]);
  });

  it('すべて未読取で0件になったときはエラーに原因の例を含める', () => {
    const items: PdfTextItem[] = [
      ...buildChromeItems(1, { issueDate: '2026/12/28', count: 1 }),
      ...buildHeaderItems(1, 689),
      ...buildRowItems(1, 677.9, { month: '12', day: '20', type1: '未知種別', amount: '-100' }),
    ];
    const parsed = parseSuicaPdfItems(items, '2026-12-28');
    expect('error' in parsed).toBe(true);
    if (!('error' in parsed)) return;
    expect(parsed.error).toContain('未知種別');
    expect(parsed.error).toContain('未対応の種別');
  });

  it('*入（および全角＊入）のマイナス金額は通常の電車利用として読み取り、プラス金額は推測せず除外する', () => {
    const items: PdfTextItem[] = [
      ...buildChromeItems(1, { issueDate: '2026/12/28', count: 2 }),
      ...buildHeaderItems(1, 689),
      ...buildRowItems(1, 677.9, { month: '12', day: '18', type1: '*入', place1: '渋谷', type2: '出', place2: '品川', amount: '-178' }),
      ...buildRowItems(1, 667.0, { month: '12', day: '19', type1: '＊入', place1: '上野', type2: '出', place2: '東京', amount: '+168' }),
    ];
    const parsed = parseSuicaPdfItems(items, '2026-12-28');
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;

    expect(parsed.rows).toEqual([{ date: '2026-12-18', amount: 178, type: 'use', description: '渋谷→品川', categoryHint: '交通費' }]);
    expect(parsed.unparsed).toHaveLength(1);
    expect(parsed.unparsed[0].kind).toBe('*入');
  });

  it('物販は2,000円以下のみ食費・2,001円以上は候補なし、電車とバスは交通費が初期値になる', () => {
    const items: PdfTextItem[] = [
      ...buildChromeItems(1, { issueDate: '2026/12/28', count: 4 }),
      ...buildHeaderItems(1, 689),
      ...buildRowItems(1, 677.9, { month: '12', day: '20', type1: '物販', amount: '-2,000' }),
      ...buildRowItems(1, 667.0, { month: '12', day: '21', type1: '物販', amount: '-2,001' }),
      ...buildRowItems(1, 656.1, { month: '12', day: '22', type1: '入', place1: '東京', type2: '出', place2: '品川', amount: '-178' }),
      ...buildRowItems(1, 645.2, { month: '12', day: '23', type1: 'バス等', place1: 'テストバス', amount: '-220' }),
    ];
    const parsed = parseSuicaPdfItems(items, '2026-12-28');
    expect('error' in parsed).toBe(false);
    if ('error' in parsed) return;

    const suica: Account = { id: 'acc-suica', name: 'モバイルSuica', type: 'ic', openingBalance: 0, order: 1 };
    const categories: Category[] = [
      { id: 'cat-food', name: '食費', order: 0 },
      { id: 'cat-transit', name: '交通費', order: 1 },
    ];
    const imported: ImportedStatementFile = {
      id: 'f-cat',
      name: 'cat.pdf',
      accountId: suica.id,
      layout: 'suica-pdf:v1',
      importedAt: Date.now(),
      rows: parsed.rows,
    };
    const rows = importedRows([imported], [suica]);
    expect(guessCategory(rows[0], suica, [], categories)).toEqual({ categoryId: 'cat-food' });
    expect(guessCategory(rows[1], suica, [], categories)).toEqual({});
    expect(guessCategory(rows[2], suica, [], categories)).toEqual({ categoryId: 'cat-transit' });
    expect(guessCategory(rows[3], suica, [], categories)).toEqual({ categoryId: 'cat-transit' });
  });
});
