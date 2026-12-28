import { describe, expect, it } from 'vitest';
import type { PendingItem } from './recurring';
import {
  accountForLabel,
  checkStatement,
  counterpartAccount,
  defaultStartDate,
  filterVisibleStatementRows,
  guessCategory,
  ignoredAtKey,
  parseStatement,
  refundCandidates,
  type CheckOptions,
  type RowResult,
} from './statement';
import type { Account, Category, Tx } from './types';

const bank: Account = { id: 'bank', name: '銀行', type: 'bank', openingBalance: 100000, order: 0 };
const suica: Account = { id: 'suica', name: 'Suica', type: 'ic', openingBalance: 2000, order: 1 };
const cardA: Account = { id: 'cardA', name: 'Aカード', type: 'card', openingBalance: 0, order: 2, statementLabel: 'CardA' };
const cardB: Account = { id: 'cardB', name: 'Bカード', type: 'card', openingBalance: 0, order: 3, statementLabel: 'CardB' };
const nisa: Account = { id: 'nisa', name: 'NISA', type: 'nisa', openingBalance: 0, order: 4 };
const accounts = [bank, suica, cardA, cardB, nisa];

let seq = 0;
const tx = (partial: Partial<Tx> & Pick<Tx, 'date' | 'kind' | 'amount' | 'accountId'>): Tx => ({
  id: `t${++seq}`,
  createdAt: seq,
  ...partial,
});
const expense = (date: string, amount: number, accountId: string, extra: Partial<Tx> = {}) =>
  tx({ date, kind: 'expense', amount, accountId, categoryId: 'food', ...extra });

const check = (text: string, txs: Tx[], opts: Partial<CheckOptions> = {}) =>
  checkStatement(parseStatement(text), { accounts, txs, startDate: '2026-11-01', ...opts });
const byLine = (rows: RowResult[], line: number) => rows.find((r) => r.row.line === line)!;

describe('記録漏れチェック: 読み取り', () => {
  it('明細・範囲・残高を読み、見出しやコードブロックの囲みは読み飛ばす', () => {
    const p = parseStatement(
      [
        '```',
        '#収支チェック v1',
        '#範囲|Suica|2026-11-28|2026-12-09',
        '#残高|Suica|2026-12-09|2,345',
        '支払元|日付|金額|種類|内容|カテゴリ候補',
        'CardA|2026-12-07|12,340円|利用|新幹線|交通費',
        'Suica\t2026/12/5\t3000\tチャージ\t',
        '```',
      ].join('\n'),
    );
    expect(p.errors).toEqual([]);
    expect(p.ranges).toEqual([{ line: 3, label: 'Suica', from: '2026-11-28', to: '2026-12-09' }]);
    expect(p.balances).toEqual([{ line: 4, label: 'Suica', date: '2026-12-09', amount: 2345 }]);
    expect(p.rows).toEqual([
      { line: 6, label: 'CardA', date: '2026-12-07', amount: 12340, type: 'use', description: '新幹線', categoryHint: '交通費' },
      { line: 7, label: 'Suica', date: '2026-12-05', amount: 3000, type: 'charge', description: '', categoryHint: undefined },
    ]);
  });

  it('全角や Markdown の表で書かれていても読み、マイナスの利用は返金として読む', () => {
    const p = parseStatement(['| 支払元 | 日付 | 金額 |', '|---|---|---|', '| ＣａｒｄＡ | ２０２６－１２－０３ | －５５０ | 利用(売上到着) | ｺﾝﾋﾞﾆ |'].join('\n'));
    expect(p.errors).toEqual([]);
    expect(p.rows).toMatchObject([{ label: 'CardA', date: '2026-12-03', amount: 550, type: 'refund', description: 'コンビニ' }]);
  });

  it('読めない行は行番号と理由を返し、他の行は読み進める', () => {
    const p = parseStatement(['CardA|2026-02-30|100|利用', 'CardA|2026-12-01|百円|利用', 'CardA|2026-12-01|100|買物', 'CardA|2026-12-01', 'CardA|2026-12-02|100|利用|コンビニ'].join('\n'));
    expect(p.errors.map((e) => [e.line, e.reason])).toEqual([
      [1, '日付が読み取れません'],
      [2, '金額が読み取れません'],
      [3, '種類が分かりません(利用・返金・チャージ・振替・入金のどれか)'],
      [4, '列が足りません(支払元|日付|金額|種類|内容)'],
    ]);
    expect(p.rows).toHaveLength(1);
  });
});

describe('記録漏れチェック: 支払元と口座', () => {
  it('口座に設定した名前を優先し、なければ口座名で探す(全角半角・大文字小文字は区別しない)', () => {
    expect(accountForLabel('carda', accounts)?.id).toBe('cardA');
    expect(accountForLabel('ＳＵＩＣＡ', accounts)?.id).toBe('suica');
    expect(accountForLabel('Aカード', accounts)?.id).toBe('cardA');
    expect(accountForLabel('CardC', accounts)).toBeUndefined();
  });

  it('対応する口座がない明細は、突き合わせずに分けておく', () => {
    const r = check('CardC|2026-12-01|500|利用|書店', []);
    expect(r.rows[0].status).toBe('unmapped');
  });
});

describe('記録漏れチェック: 突き合わせ', () => {
  it('同じ口座・同じ金額の記録を、日付の近いものから対応させる', () => {
    const txs = [expense('2026-12-02', 178, 'suica'), expense('2026-12-04', 980, 'cardA')];
    const r = check(['Suica|2026-12-01|178|利用', 'Suica|2026-12-02|178|利用', 'CardA|2026-12-01|980|利用'].join('\n'), txs);
    // 12/2 の記録は 12/2 の明細に対応し、12/1 の明細は記録漏れになる
    expect(byLine(r.rows, 1).status).toBe('missing');
    expect(byLine(r.rows, 2)).toMatchObject({ status: 'matched', txIds: [txs[0].id], dateGap: 0 });
    // 通販の発送日などで日付がずれていても対応させる
    expect(byLine(r.rows, 3)).toMatchObject({ status: 'matched', txIds: [txs[1].id], dateGap: 3 });
  });

  it('別の口座の記録や、日付が離れすぎた記録には対応させない', () => {
    const txs = [expense('2026-12-01', 500, 'cardB'), expense('2026-11-20', 500, 'cardA')];
    const r = check('CardA|2026-12-01|500|利用', txs);
    expect(r.rows[0].status).toBe('missing');
    // 別の口座で同じ金額の記録は、口座の間違いかもしれないものとして知らせる
    expect(r.rows[0].similar).toEqual([{ txId: txs[0].id, reason: 'otherAccount' }]);
  });

  it('1件の支払いを分けて記録したもの、何件かをまとめて記録したものも記録済みにする', () => {
    const split = [expense('2026-12-01', 600, 'cardA'), expense('2026-12-01', 400, 'cardA', { categoryId: 'daily' })];
    const day = expense('2026-12-03', 576, 'suica');
    const r = check(
      ['CardA|2026-12-01|1000|利用|スーパー', 'Suica|2026-12-03|178|利用', 'Suica|2026-12-03|178|利用', 'Suica|2026-12-03|220|利用'].join('\n'),
      [...split, day],
    );
    expect(byLine(r.rows, 1)).toMatchObject({ status: 'matched', txIds: split.map((t) => t.id) });
    for (const line of [2, 3, 4]) expect(byLine(r.rows, line)).toMatchObject({ status: 'matched', txIds: [day.id] });
    expect(byLine(r.rows, 2).groupLines).toEqual([3, 4]);
  });

  it('同じ日に分けて記録したものを、別の日の同じ金額の明細に取られない', () => {
    const split = [expense('2026-12-01', 600, 'cardA'), expense('2026-12-01', 400, 'cardA')];
    const r = check(['CardA|2026-12-01|1000|利用', 'CardA|2026-12-02|600|利用'].join('\n'), split);
    expect(byLine(r.rows, 1).status).toBe('matched');
    expect(byLine(r.rows, 2).status).toBe('missing');
  });

  it('振替は移動元と移動先の両方の明細に対応し、ポイント分は移動元から出ていかない', () => {
    const charge = tx({ date: '2026-12-05', kind: 'transfer', amount: 3000, accountId: 'cardB', toAccountId: 'suica' });
    const invest = tx({ date: '2026-12-01', kind: 'transfer', amount: 30000, points: 1200, accountId: 'cardA', toAccountId: 'nisa' });
    const r = check(['CardB|2026-12-05|3000|振替|モバイルSuica', 'Suica|2026-12-05|3000|チャージ', 'CardA|2026-12-01|28800|振替|NISA'].join('\n'), [charge, invest]);
    expect(r.rows.map((x) => [x.status, x.txIds])).toEqual([
      ['matched', [charge.id]],
      ['matched', [charge.id]],
      ['matched', [invest.id]],
    ]);
  });

  it('返金は返金の記録に対応させ、カードの引落や不明金の調整には対応させない', () => {
    const origin = expense('2026-11-20', 5000, 'cardA');
    const refund = expense('2026-12-03', 5000, 'cardA', { refundOf: origin.id });
    const payment = tx({ date: '2026-12-10', kind: 'transfer', amount: 1200, accountId: 'bank', toAccountId: 'cardA' });
    const adjust = tx({ date: '2026-12-02', kind: 'adjustment', amount: -800, accountId: 'suica' });
    const r = check(['CardA|2026-12-03|5000|返金', 'CardA|2026-12-10|1200|返金', 'Suica|2026-12-02|800|利用'].join('\n'), [origin, refund, payment, adjust]);
    expect(r.rows.map((x) => x.status)).toEqual(['matched', 'missing', 'missing']);
  });

  it('記録開始前の明細と、無視した明細は突き合わせない。同じ日・同じ金額の明細は何件目かで区別する', () => {
    const ignoring: Account = { ...suica, statementIgnored: ['2026-12-01|-178|2'] };
    const r = checkStatement(parseStatement(['Suica|2026-10-31|178|利用', 'Suica|2026-12-01|178|利用', 'Suica|2026-12-01|178|利用'].join('\n')), {
      accounts: [ignoring],
      txs: [],
      startDate: '2026-11-01',
    });
    expect(r.rows.map((x) => [x.status, x.key])).toEqual([
      ['beforeStart', '2026-10-31|-178|1'],
      ['missing', '2026-12-01|-178|1'],
      ['ignored', '2026-12-01|-178|2'],
    ]);
  });

  it('金額の違う記録は、打ち間違いかもしれないものとして知らせる', () => {
    const typo = expense('2026-12-01', 1820, 'cardA');
    const r = check('CardA|2026-12-01|1280|利用', [typo]);
    expect(r.rows[0]).toMatchObject({ status: 'missing', similar: [{ txId: typo.id, reason: 'otherAmount' }] });
  });

  it('記録漏れが未確定の定期予定と合えば、その予定を案内する', () => {
    const item = (key: string, accountId: string, amount?: number): PendingItem => ({
      key,
      recurringId: key,
      date: '2026-12-01',
      recurringDate: '2026-12-01',
      name: key,
      template: { kind: 'expense', amount, accountId, categoryId: 'sub' },
    });
    const pending = [item('other-card', 'cardB', 440), item('fixed', 'cardA', 440), item('variable', 'cardA')];
    const r = check(['CardA|2026-12-02|440|利用|動画配信', 'CardA|2026-12-02|1500|利用|クラウド'].join('\n'), [], { pending });
    expect(byLine(r.rows, 1).pending?.key).toBe('fixed');
    // 金額を決めていない予定は、どの金額の明細にも候補として出す
    expect(byLine(r.rows, 2).pending?.key).toBe('variable');
  });

  it('ポイント利用分を毎回入力する積立は、積立額以下のカード利用を候補にする', () => {
    const plan: PendingItem = {
      key: 'plan',
      recurringId: 'plan',
      date: '2026-11-20',
      recurringDate: '2026-12-01',
      name: '積立',
      template: { kind: 'transfer', amount: 10000, accountId: 'cardA', toAccountId: 'nisa' },
      askPoints: true,
    };
    const r = check(['CardA|2026-11-20|9500|利用', 'CardA|2026-11-20|12000|利用'].join('\n'), [], { pending: [plan] });
    expect(byLine(r.rows, 1).pending?.key).toBe('plan');
    expect(byLine(r.rows, 2).pending).toBeUndefined();
  });

  it('範囲を指定した口座は、範囲内で明細にない記録を返す', () => {
    const recorded = expense('2026-12-02', 178, 'suica');
    const extra = expense('2026-12-03', 500, 'suica');
    const old = expense('2026-10-20', 300, 'suica');
    const outside = expense('2026-12-20', 400, 'suica');
    const r = check(['#範囲|Suica|2026-10-01|2026-12-09', 'Suica|2026-12-02|178|利用'].join('\n'), [recorded, extra, old, outside]);
    // 開始日より前の記録と、範囲の外の記録は出さない
    expect(r.ranges).toEqual([{ range: { line: 1, label: 'Suica', from: '2026-10-01', to: '2026-12-09' }, accountId: 'suica', txIds: [extra.id] }]);
  });

  it('残高は、その日の終わりのアプリ上の残高と比べる(カードは比べない)', () => {
    const txs = [expense('2026-12-02', 178, 'suica'), expense('2026-12-10', 500, 'suica')];
    const r = check(['#残高|Suica|2026-12-09|1822', '#残高|CardA|2026-12-09|5000', '#残高|CardC|2026-12-09|0'].join('\n'), txs);
    expect(r.balances.map((b) => [b.accountId, b.appBalance])).toEqual([
      ['suica', 1822],
      ['cardA', undefined],
      [undefined, undefined],
    ]);
  });
});

describe('記録漏れチェック: 記録するときの初期値', () => {
  it('返金の元になりそうな支出は、返金しきっていないもののうち金額が合うものを先に出す', () => {
    const small = expense('2026-11-25', 300, 'cardA');
    const exact = expense('2026-11-01', 1000, 'cardA');
    const larger = expense('2026-11-28', 5000, 'cardA');
    const refunded = expense('2026-11-29', 1000, 'cardA');
    const done = expense('2026-11-30', 1000, 'cardA', { refundOf: refunded.id });
    const r = check('CardA|2026-12-01|1000|返金', [small, exact, larger, refunded, done]);
    expect(refundCandidates(r.rows[0], [small, exact, larger, refunded, done]).map((t) => t.id)).toEqual([exact.id, larger.id]);
  });

  it('カテゴリは、口座の少額のルール・明細のカテゴリ候補・前に同じ内容で記録したものの順に決める', () => {
    const categories: Category[] = [
      { id: 'food', name: '食費', order: 0 },
      { id: 'transit', name: '交通費', order: 1 },
      { id: 'daily', name: '日用品', order: 2 },
    ];
    const small: Account = { ...cardB, statementSmallUse: { maxAmount: 2000, categoryId: 'food' } };
    const txs = [
      expense('2026-11-01', 500, 'cardB', { memo: 'コンビニ', categoryId: 'daily', tagId: 'self' }),
      expense('2026-11-02', 900, 'cardB', { memo: '駅の売店', categoryId: 'food', tagId: 'social' }),
    ];
    const use = (amount: number, description: string, categoryHint?: string) => ({ type: 'use' as const, amount, description, categoryHint });
    // 1. 少額のルールは、前に別のカテゴリで記録した内容よりも優先する(金額ちょうどまで)
    expect(guessCategory(use(2000, 'コンビニ'), small, txs, categories)).toEqual({ categoryId: 'food' });
    // ルールの金額を超える利用・返金・ルールのない口座には使わない
    expect(guessCategory(use(2001, 'コンビニ'), small, txs, categories)).toEqual({ categoryId: 'daily', tagId: 'self' });
    expect(guessCategory({ ...use(500, 'コンビニ'), type: 'refund' }, small, txs, categories)).toEqual({ categoryId: 'daily', tagId: 'self' });
    expect(guessCategory(use(500, 'コンビニ'), cardB, txs, categories)).toEqual({ categoryId: 'daily', tagId: 'self' });
    // 2. カテゴリ候補は前の記録より優先し、カテゴリが同じなら前の記録の目的タグを使う
    expect(guessCategory(use(3000, 'コンビニ', '交通費'), cardB, txs, categories)).toEqual({ categoryId: 'transit' });
    expect(guessCategory(use(900, '駅の売店', '食費'), cardB, txs, categories)).toEqual({ categoryId: 'food', tagId: 'social' });
    // 3. 候補がないか、同じ名前のカテゴリがなければ前の記録。どちらもなければ決めない
    expect(guessCategory(use(3000, 'コンビニ', '書籍'), cardB, txs, categories)).toEqual({ categoryId: 'daily', tagId: 'self' });
    expect(guessCategory(use(3000, '書店', '書籍'), cardB, txs, categories)).toEqual({});
    // ルールのカテゴリが削除されていれば使わない
    expect(guessCategory(use(500, '書店'), { ...cardB, statementSmallUse: { maxAmount: 2000, categoryId: 'gone' } }, txs, categories)).toEqual({});
  });

  it('振替・チャージの相手は、向きが逆の記録漏れの明細か、内容に含まれる口座の名前から探す', () => {
    const r = check(['CardB|2026-12-05|3000|振替|モバイルSuica', 'Suica|2026-12-05|3000|チャージ', 'CardA|2026-12-06|1000|振替|モバイルSuicaチャージ'].join('\n'), []);
    expect(counterpartAccount(r.rows[0], r.rows, accounts)).toBe('suica');
    expect(counterpartAccount(r.rows[1], r.rows, accounts)).toBe('cardB');
    expect(counterpartAccount(r.rows[2], r.rows, accounts)).toBe('suica');
  });

  it('記録開始日は、最初に記録を入力した日にする', () => {
    const first = new Date(2026, 10, 16, 9, 0).getTime();
    expect(defaultStartDate([{ ...expense('2026-11-01', 100, 'cardA'), createdAt: first + 1000 }, { ...expense('2026-11-20', 100, 'cardA'), createdAt: first }], '2026-12-10')).toBe(
      '2026-11-16',
    );
    expect(defaultStartDate([], '2026-12-10')).toBe('2026-12-10');
  });

  it('記録済み・対象外は受信/取り込み日から7日、無視は無視日から7日で表示・件数から外れる（未処理候補は残る）', () => {
    const todayDate = '2026-12-28';
    const msOf = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12, 0).getTime();
    const mk = (
      line: number,
      status: RowResult['status'],
      extra: Partial<RowResult['row']>,
      accountId = 'cardA',
    ): RowResult => ({
      row: { line, label: 'CardA', date: '2026-12-01', amount: 500, type: 'use', description: 'テスト', ...extra },
      key: `2026-12-01|-500|${line}`,
      accountId,
      effect: -500,
      status,
      txIds: [],
      groupLines: [],
      dateGap: 0,
      similar: [],
    });

    const rows: RowResult[] = [
      // 自動取り込み: 受信日から6日 -> 残る / 7日 -> 消える
      mk(1, 'matched', { receivedDate: '2026-12-22' }),
      mk(2, 'matched', { receivedDate: '2026-12-21' }),
      mk(3, 'beforeStart', { receivedDate: '2026-12-22' }),
      mk(4, 'beforeStart', { receivedDate: '2026-12-21' }),
      // 自動取り込みの無視: 受信日は古くても、無視日から6日 -> 残る / 7日 -> 消える
      mk(5, 'ignored', { receivedDate: '2026-12-01', ignoredAt: msOf(2026, 12, 22) }),
      mk(6, 'ignored', { receivedDate: '2026-12-25', ignoredAt: msOf(2026, 12, 21) }),
      // 明細ファイル由来: 取り込み日から6日 -> 残る / 7日 -> 消える
      mk(7, 'matched', { importedAt: msOf(2026, 12, 22) }, 'suica'),
      mk(8, 'matched', { importedAt: msOf(2026, 12, 21) }, 'suica'),
      mk(9, 'beforeStart', { importedAt: msOf(2026, 12, 21) }, 'suica'),
      // 明細ファイル由来の無視: ローカル無視日時が6日前 -> 残る / 7日前 -> 消える
      mk(10, 'ignored', { importedAt: msOf(2026, 12, 1) }, 'suica'),
      mk(11, 'ignored', { importedAt: msOf(2026, 12, 27) }, 'suica'),
      // 未処理候補・口座未設定は30日前でも必ず残る
      mk(12, 'missing', { receivedDate: '2026-11-20', importedAt: msOf(2026, 11, 20) }),
      mk(13, 'unmapped', { receivedDate: '2026-11-20', importedAt: msOf(2026, 11, 20) }),
    ];

    const ignoredAtMap: Record<string, number> = {
      [ignoredAtKey('suica', rows[9].key)]: msOf(2026, 12, 22),
      [ignoredAtKey('suica', rows[10].key)]: msOf(2026, 12, 21),
    };

    const visible = filterVisibleStatementRows(rows, todayDate, ignoredAtMap);
    expect(visible.map((r) => r.row.line)).toEqual([1, 3, 5, 7, 10, 12, 13]);
  });
});
