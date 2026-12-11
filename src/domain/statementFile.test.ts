import { describe, expect, it } from 'vitest';
import { checkStatement, parseStatement } from './statement';
import {
  decodeStatementFile,
  importedRows,
  parseCsv,
  readStatementCsv,
  sameFileRows,
  type ImportedStatementFile,
  type StatementFileError,
  type StatementFileResult,
} from './statementFile';
import type { Account, Tx } from './types';

const cardA: Account = { id: 'cardA', name: 'Aカード', type: 'card', openingBalance: 0, order: 0, statementLabel: 'CardA' };
const cardB: Account = { id: 'cardB', name: 'Bカード', type: 'card', openingBalance: 0, order: 1 };
const suica: Account = { id: 'suica', name: 'Suica', type: 'ic', openingBalance: 2000, order: 2 };
const accounts = [cardA, cardB, suica];

const ok = (r: StatementFileResult | StatementFileError): StatementFileResult => {
  if ('error' in r) throw new Error(r.error);
  return r;
};
const hex = (h: string) => new Uint8Array(h.match(/../g)!.map((b) => parseInt(b, 16)));

describe('明細ファイル: 文字コードと CSV', () => {
  it('UTF-8(BOM あり・なし)と Shift_JIS を読み分ける', () => {
    const utf8 = new TextEncoder().encode('ご利用日,金額\n');
    expect(decodeStatementFile(utf8)).toBe('ご利用日,金額\n');
    expect(decodeStatementFile(new Uint8Array([0xef, 0xbb, 0xbf, ...utf8]))).toBe('ご利用日,金額\n');
    // 「ご利用日,ご利用先,ご利用金額」と半角カナの「ｺﾝﾋﾞﾆ」を Shift_JIS で書いたもの
    const sjis = hex('82b29798977093fa2c82b29798977090e62c82b2979897708be08a7a0d0a323032362f31312f30332cbaddcbdec62c3535300d0a');
    expect(decodeStatementFile(sjis)).toBe('ご利用日,ご利用先,ご利用金額\r\n2026/11/03,ｺﾝﾋﾞﾆ,550\r\n');
    expect(ok(readStatementCsv(decodeStatementFile(sjis), '2026-12-10')).rows).toEqual([
      { date: '2026-11-03', amount: 550, type: 'use', description: 'コンビニ' },
    ]);
  });

  it('引用符の中のカンマ・改行・二重の引用符を読み、CRLF と最後の改行を扱う', () => {
    expect(parseCsv('a,"b,c","d ""e"""\r\n"f\ng",h\n')).toEqual([
      ['a', 'b,c', 'd "e"'],
      ['f\ng', 'h'],
    ]);
    expect(parseCsv('a,b')).toEqual([['a', 'b']]);
  });
});

describe('明細ファイル: 列の見分け方', () => {
  it('先頭の案内の行を飛ばして見出しを探し、分割の支払額ではなく利用金額を、合計の行は読み飛ばす', () => {
    const csv = [
      'カード名称,テストカード',
      'お支払日,2026/12/10',
      'ご利用者,ご利用日,ご利用先,ご利用金額(円),支払区分,お支払金額(円),備考',
      '本人,2026/11/03,コンビニ,550,1回払い,550,',
      '本人,2026/11/05,"書店 本店",1200,1回払い,1200,',
      '本人,2026/11/10,家電店,"30,000",3回払い,"10,000",',
      '本人,2026/11/12,書店 本店,-1200,1回払い,-1200,',
      ',,合計,30550,,10550,',
    ].join('\r\n');
    const r = ok(readStatementCsv(csv, '2026-12-10'));
    expect(r.columns).toEqual({ date: 'ご利用日', amount: 'ご利用金額(円)', description: 'ご利用先', refund: undefined });
    expect(r.rows).toEqual([
      { date: '2026-11-03', amount: 550, type: 'use', description: 'コンビニ' },
      { date: '2026-11-05', amount: 1200, type: 'use', description: '書店 本店' },
      { date: '2026-11-10', amount: 30000, type: 'use', description: '家電店' },
      { date: '2026-11-12', amount: 1200, type: 'refund', description: '書店 本店' },
    ]);
    expect(r.layout).toBe('ご利用者|ご利用日|ご利用先|ご利用金額(円)|支払区分|お支払金額(円)|備考');
  });

  it('案内の行に日付と請求金額の見出しがあっても、利用金額と利用先のある行を見出しにする', () => {
    const csv = ['作成年月日,2026/12/01,ご請求金額,1500', '2026/12/01,,1500,', '利用日,利用店名,利用金額', '2026/11/08,カフェ,1500'].join('\n');
    const r = ok(readStatementCsv(csv, '2026-12-10'));
    expect(r.columns.date).toBe('利用日');
    expect(r.rows).toEqual([{ date: '2026-11-08', amount: 1500, type: 'use', description: 'カフェ' }]);
  });

  it('払戻額の列は返金として読み、手数料などの列は金額に使わない', () => {
    const csv = [
      'ご利用年月日,ご利用箇所,ご利用額,払戻額,ご請求額(うち手数料・利息),支払区分(回数)',
      '2026/11/20,駅ビル,2500,,2500,1回',
      '2026/11/21,通販,,800,-800,1回',
    ].join('\n');
    const r = ok(readStatementCsv(csv, '2026-12-10'));
    expect(r.columns).toEqual({ date: 'ご利用年月日', amount: 'ご利用額', description: 'ご利用箇所', refund: '払戻額' });
    expect(r.rows).toEqual([
      { date: '2026-11-20', amount: 2500, type: 'use', description: '駅ビル' },
      { date: '2026-11-21', amount: 800, type: 'refund', description: '通販' },
    ]);
  });

  it('いろいろな日付の書き方を読み、年のない日付は今日までの直近の日にする', () => {
    const csv = ['利用日,利用店名,利用金額', '26/11/01,A,100', '2026年11月2日,B,200', '20261103,C,300', '12/31,D,400', '11/04,E,500', '2026/02/30,F,600'].join('\n');
    expect(ok(readStatementCsv(csv, '2026-12-10')).rows.map((r) => r.date)).toEqual(['2026-11-01', '2026-11-02', '2026-11-03', '2025-12-31', '2026-11-04']);
  });

  it('見出しが見つからないファイルは、最初の行を添えて読めないことを返す', () => {
    expect(readStatementCsv('日時,摘要,お引出し,お預入れ\n2026/11/01,ATM,1000,', '2026-12-10')).toEqual({
      error: '利用日と金額の列が見つかりませんでした',
      firstRow: ['日時', '摘要', 'お引出し', 'お預入れ'],
    });
    expect(readStatementCsv('ご利用日,ご利用先,ご利用金額\n,,', '2026-12-10')).toMatchObject({ error: '明細の行が見つかりませんでした' });
  });
});

describe('明細ファイル: 突き合わせ', () => {
  const file = (id: string, accountId: string, rows: ImportedStatementFile['rows']): ImportedStatementFile => ({
    id,
    name: `${id}.csv`,
    accountId,
    layout: 'x',
    importedAt: 0,
    rows,
  });
  const check = (text: string, files: ImportedStatementFile[], txs: Tx[] = []) => {
    const parsed = parseStatement(text);
    return checkStatement({ ...parsed, rows: [...parsed.rows, ...importedRows(files, accounts)] }, { accounts, txs, startDate: '2026-11-01' });
  };

  it('ファイルの明細は、読み込むときに選んだ口座の明細になる', () => {
    const rows = importedRows([file('f1', 'cardB', [{ date: '2026-11-03', amount: 550, type: 'use', description: 'コンビニ' }])], accounts);
    expect(rows).toEqual([
      { date: '2026-11-03', amount: 550, type: 'use', description: 'コンビニ', line: 1_000_000, label: 'Bカード', accountId: 'cardB', source: 'f1' },
    ]);
    const r = check('', [file('f1', 'cardB', [{ date: '2026-11-03', amount: 550, type: 'use', description: 'コンビニ' }])], [
      { id: 't1', createdAt: 1, date: '2026-11-03', kind: 'expense', amount: 550, accountId: 'cardB' },
    ]);
    expect(r.rows.map((x) => [x.accountId, x.status])).toEqual([['cardB', 'matched']]);
  });

  it('貼り付けたテキストとファイルの両方にある明細は1件にし、空の内容はファイルの内容で補う', () => {
    const r = check(['CardA|2026-11-06|2500|利用||', 'CardA|2026-11-06|300|利用|カフェ'].join('\n'), [
      file('f1', 'cardA', [
        { date: '2026-11-07', amount: 2500, type: 'use', description: '駅ビル' },
        { date: '2026-11-06', amount: 300, type: 'use', description: 'カフェ' },
        { date: '2026-11-20', amount: 990, type: 'use', description: '書店' },
      ]),
    ]);
    expect(r.duplicates).toBe(2);
    expect(r.rows.map((x) => [x.row.date, x.row.amount, x.row.description])).toEqual([
      ['2026-11-06', 2500, '駅ビル'],
      ['2026-11-06', 300, 'カフェ'],
      ['2026-11-20', 990, '書店'],
    ]);
  });

  it('同じ読み込み元の中の同じ明細は別々の利用として残し、別の口座や離れた日付はまとめない', () => {
    const r = check(['Suica|2026-11-06|160|利用', 'Suica|2026-11-06|160|利用'].join('\n'), [
      file('f1', 'cardA', [
        { date: '2026-11-06', amount: 160, type: 'use', description: '' },
        { date: '2026-11-06', amount: 160, type: 'use', description: '' },
      ]),
      file('f2', 'cardA', [
        { date: '2026-11-06', amount: 160, type: 'use', description: '' },
        { date: '2026-11-15', amount: 160, type: 'use', description: '' },
      ]),
    ]);
    // Suica の2件は残す。カードの2件(f1)と、f2 の 11/6 は f1 と同じ明細、11/15 は別の明細
    expect(r.duplicates).toBe(1);
    expect(r.rows.map((x) => [x.accountId, x.row.date])).toEqual([
      ['suica', '2026-11-06'],
      ['suica', '2026-11-06'],
      ['cardA', '2026-11-06'],
      ['cardA', '2026-11-06'],
      ['cardA', '2026-11-15'],
    ]);
  });

  it('返金は元の利用日で載っていても、お金が戻った日の記録や利用通知の返金と突き合わせる', () => {
    const refund: Tx = { id: 'r1', createdAt: 2, date: '2026-11-28', kind: 'expense', amount: 500, accountId: 'cardA', refundOf: 'p1' };
    const purchase: Tx = { id: 'p1', createdAt: 1, date: '2026-11-01', kind: 'expense', amount: 500, accountId: 'cardA' };
    const fileRows: ImportedStatementFile['rows'] = [
      { date: '2026-11-01', amount: 500, type: 'use', description: '動画配信' },
      { date: '2026-11-01', amount: 500, type: 'refund', description: '動画配信' },
    ];
    const onlyFile = check('', [file('f1', 'cardA', fileRows)], [purchase, refund]);
    expect(onlyFile.rows.map((x) => [x.row.type, x.status, x.txIds])).toEqual([
      ['use', 'matched', ['p1']],
      ['refund', 'matched', ['r1']],
    ]);
    // 利用通知(受け取った日付の返金)とファイル(元の利用日の返金)は同じ返金として1件にする
    const both = check('CardA|2026-11-28|500|返金|動画配信(11/1付)', [file('f1', 'cardA', fileRows)], [purchase, refund]);
    expect(both.duplicates).toBe(1);
    expect(both.rows.map((x) => [x.row.date, x.row.type, x.status])).toEqual([
      ['2026-11-28', 'refund', 'matched'],
      ['2026-11-01', 'use', 'matched'],
    ]);
  });

  it('読み直した同じファイルは同じ明細として見分ける', () => {
    const rows: ImportedStatementFile['rows'] = [{ date: '2026-11-03', amount: 550, type: 'use', description: 'コンビニ' }];
    expect(sameFileRows(rows, [{ ...rows[0] }])).toBe(true);
    expect(sameFileRows(rows, [{ ...rows[0], amount: 551 }])).toBe(false);
  });
});
