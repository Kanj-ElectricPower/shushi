import { useMemo } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { MonthNav, Select, nameOf, signedYen, useData, yen } from '../components/ui';
import { formatDate, monthOf, today } from '../domain/dates';
import {
  buildHistorySearchParams,
  filterHistory,
  parseHistorySearchParams,
  txEffectiveDate,
  type HistoryDateBasis,
  type HistoryFilter,
  type HistoryKindFilter,
  type HistoryScope,
} from '../domain/history';
import type { AppData, Tx } from '../domain/types';

export function txTitle(tx: Tx, data: AppData): string {
  switch (tx.kind) {
    case 'expense':
      return nameOf(data.categories, tx.categoryId, 'カテゴリなし');
    case 'income':
      return nameOf(data.incomeSources, tx.incomeSourceId, '収入');
    case 'transfer':
      // 全額ポイントの積立は移動元なし
      return `${nameOf(data.accounts, tx.accountId, 'ポイント')} → ${nameOf(data.accounts, tx.toAccountId)}`;
    case 'adjustment':
      return '不明金(残高照合)';
  }
}

const KIND_FILTER_OPTIONS: { id: HistoryKindFilter; name: string }[] = [
  { id: 'expense', name: '支出（返金含む）' },
  { id: 'income', name: '収入' },
  { id: 'transfer', name: '振替' },
  { id: 'reimbursable', name: '立替のみ' },
  { id: 'refund', name: '返金のみ' },
  { id: 'adjustment', name: '不明金(調整)' },
];

export function History() {
  const data = useData();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const defaultMonth = monthOf(today());
  const filter = useMemo(() => parseHistorySearchParams(searchParams, defaultMonth), [searchParams, defaultMonth]);

  const updateFilter = (patch: Partial<HistoryFilter>) => {
    const next: HistoryFilter = { ...filter, ...patch };
    setSearchParams(buildHistorySearchParams(next, defaultMonth), { replace: true });
  };

  const resetFilters = () => {
    setSearchParams(buildHistorySearchParams({ month: filter.month }, defaultMonth), { replace: true });
  };

  const txs = useMemo(() => filterHistory(data, filter), [data, filter]);
  const days = useMemo(() => [...new Set(txs.map((tx) => txEffectiveDate(tx, filter.dateBasis)))], [txs, filter.dateBasis]);
  // 返金は支出から差し引く
  const expenseTotal = txs.filter((tx) => tx.kind === 'expense').reduce((sum, tx) => sum + (tx.refundOf ? -tx.amount : tx.amount), 0);
  const refundedIds = useMemo(() => new Set(data.transactions.map((tx) => tx.refundOf).filter(Boolean)), [data.transactions]);
  const incomeTotal = txs.filter((tx) => tx.kind === 'income' && !tx.beforeStart).reduce((sum, tx) => sum + tx.amount, 0);

  const hasActiveFilter = Boolean(
    filter.scope === 'all' ||
      filter.dateBasis === 'booked' ||
      filter.kind ||
      filter.categoryId ||
      filter.tagId ||
      filter.accountId ||
      filter.incomeSourceId ||
      filter.query.trim(),
  );

  const categoryOptions = [...data.categories, { id: '__none__', name: '未設定' }];
  const tagOptions = [...data.tags, { id: '__none__', name: '未設定' }];
  const sourceOptions = [...data.incomeSources, { id: '__none__', name: '未設定' }];

  return (
    <>
      <h1>履歴</h1>
      <div className="segmented" role="group" aria-label="表示期間">
        {(
          [
            ['month', 'この月'],
            ['all', '全期間'],
          ] as [HistoryScope, string][]
        ).map(([val, label]) => (
          <button type="button" key={val} aria-pressed={filter.scope === val} onClick={() => updateFilter({ scope: val })}>
            {label}
          </button>
        ))}
      </div>

      {filter.scope === 'month' && <MonthNav month={filter.month} onChange={(m) => updateFilter({ month: m })} />}

      <div className="card">
        <label className="field" style={{ marginBottom: 8 }}>
          <span>キーワード検索（メモ・カテゴリ・口座・金額）</span>
          <div className="search-row">
            <input
              type="search"
              value={filter.query}
              onChange={(e) => updateFilter({ query: e.target.value })}
              placeholder="例: コンビニ、ホテル、1200"
            />
            {filter.query && (
              <button type="button" className="btn small" onClick={() => updateFilter({ query: '' })}>
                クリア
              </button>
            )}
          </div>
        </label>

        <div className="grid2">
          <label className="field">
            <span>種類</span>
            <Select value={filter.kind} onChange={(v) => updateFilter({ kind: v as HistoryKindFilter })} options={KIND_FILTER_OPTIONS} empty="すべて" />
          </label>
          <label className="field">
            <span>日付の基準</span>
            <Select
              value={filter.dateBasis}
              onChange={(v) => updateFilter({ dateBasis: v as HistoryDateBasis })}
              options={[
                { id: 'date', name: '購入日・入金日' },
                { id: 'booked', name: '計上日（集計と同じ）' },
              ]}
            />
          </label>
          <label className="field">
            <span>カテゴリ</span>
            <Select value={filter.categoryId} onChange={(v) => updateFilter({ categoryId: v })} options={categoryOptions} empty="すべて" />
          </label>
          <label className="field">
            <span>目的タグ</span>
            <Select value={filter.tagId} onChange={(v) => updateFilter({ tagId: v })} options={tagOptions} empty="すべて" />
          </label>
          <label className="field">
            <span>口座・カード</span>
            <Select value={filter.accountId} onChange={(v) => updateFilter({ accountId: v })} options={data.accounts} empty="すべて" />
          </label>
          <label className="field">
            <span>収入源</span>
            <Select value={filter.incomeSourceId} onChange={(v) => updateFilter({ incomeSourceId: v })} options={sourceOptions} empty="すべて" />
          </label>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <span className="sub num">
            {txs.length}件・支出 {yen(expenseTotal)} / 収入 {yen(incomeTotal)}
            {filter.dateBasis === 'booked' && '（計上日基準）'}
          </span>
          {hasActiveFilter && (
            <button type="button" className="btn small" onClick={resetFilters}>
              条件をクリア
            </button>
          )}
        </div>
      </div>

      {days.length === 0 && <p className="muted">この条件に合う記録はありません。</p>}
      {days.map((day) => (
        <section key={day}>
          <h2>
            {formatDate(day)}
            {filter.dateBasis === 'booked' && <span className="sub">（計上日）</span>}
          </h2>
          <div className="card flush">
            {txs
              .filter((tx) => txEffectiveDate(tx, filter.dateBasis) === day)
              .map((tx) => (
                <button className="row" key={tx.id} onClick={() => navigate(`/entry/${tx.id}`)}>
                  <div className="main">
                    <div className="title">
                      {txTitle(tx, data)}
                      {tx.reimbursable && <span className="badge">{tx.settledByTxId ? '立替・精算済' : '立替'}</span>}
                      {tx.beforeStart && <span className="badge">記録開始前</span>}
                      {tx.refundOf && <span className="badge">返金</span>}
                      {refundedIds.has(tx.id) && <span className="badge">返金あり</span>}
                      {tx.kind === 'expense' && tx.useDate && (
                        <span className="badge">
                          {filter.dateBasis === 'booked' ? `購入${formatDate(tx.date)}` : `${formatDate(tx.useDate)}計上`}
                        </span>
                      )}
                    </div>
                    <div className="sub title">
                      {[
                        tx.kind === 'expense' ? nameOf(data.tags, tx.tagId, '') : '',
                        tx.kind === 'transfer'
                          ? tx.points
                            ? `振替・うちポイント${yen(tx.points)}`
                            : '振替'
                          : tx.beforeStart
                            ? tx.kind === 'expense'
                              ? `${nameOf(data.accounts, tx.accountId)}・残高に含めない`
                              : '残高・収支に含めない'
                            : nameOf(data.accounts, tx.accountId),
                        tx.memo,
                      ]
                        .filter(Boolean)
                        .join('・')}
                    </div>
                  </div>
                  <div className={`num ${tx.refundOf ? 'income' : tx.kind === 'expense' ? 'expense' : tx.kind === 'income' ? 'income' : 'muted'}`}>
                    {tx.refundOf ? signedYen(tx.amount) : tx.kind === 'expense' ? yen(-tx.amount) : tx.kind === 'transfer' ? yen(tx.amount) : signedYen(tx.amount)}
                  </div>
                </button>
              ))}
          </div>
        </section>
      ))}
    </>
  );
}
