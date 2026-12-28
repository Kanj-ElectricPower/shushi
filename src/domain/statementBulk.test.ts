import { describe, expect, it } from 'vitest';
import type { RowResult, StatementRow } from './statement';
import { buildBulkCommitEntries, evaluateBulkApproval, summarizeBulkApproval, type BulkApprovalItem } from './statementBulk';
import type { Account, Category, Tx } from './types';

const accounts: Account[] = [
  { id: 'acc-suica', name: 'モバイルSuica', type: 'ic', openingBalance: 0, order: 0 },
  { id: 'acc-card', name: 'テストカード', type: 'card', openingBalance: 0, order: 1 },
  { id: 'acc-nisa', name: 'つみたてNISA', type: 'nisa', openingBalance: 0, order: 2 },
];

const categories: Category[] = [
  { id: 'cat-food', name: '食費', order: 0 },
  { id: 'cat-transit', name: '交通費', order: 1 },
];

function makeRowResult(partial: Partial<StatementRow>, overrides?: Partial<RowResult>): RowResult {
  const row: StatementRow = {
    line: 1,
    label: 'モバイルSuica',
    date: '2026-12-20',
    amount: 500,
    type: 'use',
    description: '物販',
    ...partial,
  };
  return {
    row,
    key: `${row.date}|-${row.amount}|0`,
    accountId: row.accountId ?? 'acc-suica',
    effect: row.type === 'charge' || row.type === 'refund' || row.type === 'deposit' ? row.amount : -row.amount,
    status: 'missing',
    txIds: [],
    groupLines: [],
    dateGap: 0,
    similar: [],
    ...overrides,
  };
}

describe('記録漏れ候補の一括登録承認', () => {
  it('カテゴリが決まっている支出は対象になり、カテゴリ未決は対象外になる', () => {
    const pastTxs: Tx[] = [
      {
        id: 'tx-prev',
        createdAt: 1000,
        date: '2026-12-01',
        kind: 'expense',
        amount: 800,
        accountId: 'acc-card',
        categoryId: 'cat-food',
        tagId: 'tag-self',
        memo: 'いつものカフェ',
      },
    ];
    const ctx = { accounts, categories, txs: pastTxs };

    const rFood = makeRowResult({ line: 1, description: '物販', amount: 500, categoryHint: '食費' });
    const rTransit = makeRowResult({ line: 2, description: '東京→品川', amount: 178, categoryHint: '交通費' });
    const rPast = makeRowResult({ line: 3, accountId: 'acc-card', description: 'いつものカフェ', amount: 650, pendingStatementId: 'ps-1' });
    const rUnknown = makeRowResult({ line: 4, description: '物販', amount: 3500 });
    const all = [rFood, rTransit, rPast, rUnknown];

    const iFood = evaluateBulkApproval(rFood, all, ctx);
    expect(iFood?.summaryLabel).toBe('食費');
    expect(iFood?.draft).toMatchObject({ kind: 'expense', categoryId: 'cat-food', amount: 500, accountId: 'acc-suica' });

    const iTransit = evaluateBulkApproval(rTransit, all, ctx);
    expect(iTransit?.summaryLabel).toBe('交通費');
    expect(iTransit?.draft).toMatchObject({ kind: 'expense', categoryId: 'cat-transit', amount: 178, memo: '東京→品川' });

    const iPast = evaluateBulkApproval(rPast, all, ctx);
    expect(iPast?.summaryLabel).toBe('食費');
    expect(iPast?.draft).toMatchObject({ categoryId: 'cat-food', tagId: 'tag-self' });
    expect(iPast?.pendingStatementId).toBe('ps-1');

    expect(evaluateBulkApproval(rUnknown, all, ctx)).toBeUndefined();
  });

  it('要注意候補（似た記録あり・速報・確報未着・定期予定一致）と返金・入金はすべて対象外になる', () => {
    const ctx = { accounts, categories, txs: [] };
    const rSimilar = makeRowResult({ line: 1, categoryHint: '食費' }, { similar: [{ txId: 't1', reason: 'otherAccount' }] });
    const rPrelim = makeRowResult({ line: 2, categoryHint: '食費', stage: 'preliminary' });
    const rStale = makeRowResult({ line: 3, categoryHint: '食費', stalePreliminary: true });
    const rPending = makeRowResult(
      { line: 4, categoryHint: '食費' },
      {
        pending: {
          key: 'rec-1:2026-12-20',
          recurringId: 'rec-1',
          recurringDate: '2026-12-20',
          date: '2026-12-20',
          name: '定期支出',
          template: { kind: 'expense', accountId: 'acc-card', amount: 500 },
        },
      },
    );
    const rRefund = makeRowResult({ line: 5, type: 'refund', categoryHint: '食費' });
    const rDeposit = makeRowResult({ line: 6, type: 'deposit', description: '入金' });
    const all = [rSimilar, rPrelim, rStale, rPending, rRefund, rDeposit];

    for (const r of all) {
      expect(evaluateBulkApproval(r, all, ctx)).toBeUndefined();
    }
  });

  it('振替とチャージは相手口座が決まる場合のみ対象になり、NISA移動先は対象外になる', () => {
    const ctx = { accounts, categories, txs: [] };
    const rCardTransfer = makeRowResult({
      line: 1,
      accountId: 'acc-card',
      type: 'transfer',
      amount: 3000,
      description: 'モバイルSuica チャージ',
      pendingStatementId: 'ps-card',
    });
    const rSuicaCharge = makeRowResult({
      line: 2,
      accountId: 'acc-suica',
      type: 'charge',
      amount: 3000,
      description: 'VIEW モバイル',
    });
    const rStandaloneCharge = makeRowResult({
      line: 3,
      accountId: 'acc-suica',
      type: 'charge',
      amount: 5000,
      description: 'VIEW モバイル',
    });
    const rNisaTransfer = makeRowResult({
      line: 4,
      accountId: 'acc-card',
      type: 'transfer',
      amount: 10000,
      description: 'つみたてNISA',
    });
    const all = [rCardTransfer, rSuicaCharge, rStandaloneCharge, rNisaTransfer];

    const iCard = evaluateBulkApproval(rCardTransfer, all, ctx);
    expect(iCard?.draft).toMatchObject({ kind: 'transfer', accountId: 'acc-card', toAccountId: 'acc-suica', amount: 3000 });

    const iSuica = evaluateBulkApproval(rSuicaCharge, all, ctx);
    expect(iSuica?.draft).toMatchObject({ kind: 'transfer', accountId: 'acc-card', toAccountId: 'acc-suica', amount: 3000 });

    // 相手不明のチャージ・NISA積立は対象外
    expect(evaluateBulkApproval(rStandaloneCharge, all, ctx)).toBeUndefined();
    expect(evaluateBulkApproval(rNisaTransfer, all, ctx)).toBeUndefined();

    // カード振替とSuicaチャージの両方を選んだときは1件に統合し、pendingStatementIdsを引き継ぐ
    let seq = 0;
    const { entries, mergedPairs } = buildBulkCommitEntries([iCard!, iSuica!], () => `id-${++seq}`, 10000);
    expect(mergedPairs).toBe(1);
    expect(entries).toHaveLength(1);
    expect(entries[0].tx).toMatchObject({ id: 'id-1', kind: 'transfer', accountId: 'acc-card', toAccountId: 'acc-suica', amount: 3000 });
    expect(entries[0].pendingStatementIds).toEqual(['ps-card']);
  });

  it('確認用の内訳を件数の多い順で集計できる', () => {
    const ctx = { accounts, categories, txs: [] };
    const rows = [
      makeRowResult({ line: 1, categoryHint: '食費', amount: 300 }),
      makeRowResult({ line: 2, categoryHint: '交通費', amount: 200 }),
      makeRowResult({ line: 3, categoryHint: '交通費', amount: 220 }),
    ];
    const items = rows.map((r) => evaluateBulkApproval(r, rows, ctx)).filter((x): x is BulkApprovalItem => !!x);
    expect(summarizeBulkApproval(items)).toEqual([
      { label: '交通費', count: 2 },
      { label: '食費', count: 1 },
    ]);
  });
});
