import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { IconChevronRight, IconFilter, IconSearch } from '../components/Icons';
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

  const detailFilterCount = [
    filter.dateBasis === 'booked',
    Boolean(filter.kind),
    Boolean(filter.categoryId),
    Boolean(filter.tagId),
    Boolean(filter.accountId),
    Boolean(filter.incomeSourceId),
  ].filter(Boolean).length;

  const [showFilters, setShowFilters] = useState(() => detailFilterCount > 0);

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

  const hasActiveFilter = Boolean(filter.scope === 'all' || detailFilterCount > 0 || filter.query.trim());

  const categoryOptions = [...data.categories, { id: '__none__', name: '未設定' }];
  const tagOptions = [...data.tags, { id: '__none__', name: '未設定' }];
  const sourceOptions = [...data.incomeSources, { id: '__none__', name: '未設定' }];

  const dotClassOf = (tx: Tx) => {
    if (tx.refundOf) return 'tx-dot tx-dot--refund';
    return `tx-dot tx-dot--${tx.kind}`;
  };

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
        <div className="filter-bar">
          <div className="search-input-wrap">
            <IconSearch size={17} className="search-icon" />
            <input
              type="search"
              aria-label="キーワード検索（メモ・カテゴリ・口座・金額）"
              value={filter.query}
              onChange={(e) => updateFilter({ query: e.target.value })}
              placeholder="キーワードで検索"
            />
          </div>
          {filter.query && (
            <button type="button" className="btn small" onClick={() => updateFilter({ query: '' })}>
              クリア
            </button>
          )}
          <button
            type="button"
            className="btn small"
            aria-expanded={showFilters}
            onClick={() => setShowFilters((v) => !v)}
          >
            <IconFilter size={16} />
            <span>絞り込み</span>
            {detailFilterCount > 0 && <span className="filter-count">{detailFilterCount}</span>}
          </button>
        </div>

        {showFilters && (
          <div className="filter-panel">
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
          </div>
        )}

        <div className="filter-summary-row">
          <span className="sub num">
            {txs.length}件・支出 <strong className="expense">{yen(expenseTotal)}</strong> / 収入 <strong className="income">{yen(incomeTotal)}</strong>
            {filter.dateBasis === 'booked' && '（計上日基準）'}
          </span>
          {hasActiveFilter && (
            <button type="button" className="btn small" onClick={resetFilters}>
              条件をクリア
            </button>
          )}
        </div>
      </div>

      {days.length === 0 && (
        <div className="card">
          <p className="muted" style={{ margin: 0, textAlign: 'center' }}>
            この条件に合う記録はありません。
          </p>
        </div>
      )}
      {days.map((day) => {
        const dayTxs = txs.filter((tx) => txEffectiveDate(tx, filter.dateBasis) === day);
        const dayExpense = dayTxs.filter((tx) => tx.kind === 'expense').reduce((s, tx) => s + (tx.refundOf ? -tx.amount : tx.amount), 0);
        const dayIncome = dayTxs.filter((tx) => tx.kind === 'income' && !tx.beforeStart).reduce((s, tx) => s + tx.amount, 0);
        return (
          <section key={day}>
            <h2>
              <span>
                {formatDate(day)}
                {filter.dateBasis === 'booked' && <span className="sub">（計上日）</span>}
              </span>
              {(dayExpense !== 0 || dayIncome !== 0) && (
                <span className="day-totals">
                  {dayIncome > 0 && <span className="income">+{yen(dayIncome)}</span>}
                  {dayIncome > 0 && dayExpense !== 0 && ' / '}
                  {dayExpense !== 0 && <span className={dayExpense > 0 ? 'expense' : 'income'}>{dayExpense > 0 ? yen(-dayExpense) : signedYen(-dayExpense)}</span>}
                </span>
              )}
            </h2>
            <div className="card flush">
              {dayTxs.map((tx) => (
                <button type="button" className="row" key={tx.id} onClick={() => navigate(`/entry/${tx.id}`)}>
                  <span className={dotClassOf(tx)} aria-hidden="true" />
                  <div className="main">
                    <div className="title">
                      {txTitle(tx, data)}
                      {tx.reimbursable && (
                        <span className={`badge ${tx.settledByTxId ? 'badge--accent' : ''}`}>
                          {tx.settledByTxId ? '立替・精算済' : '立替'}
                        </span>
                      )}
                      {tx.beforeStart && <span className="badge badge--neutral">記録開始前</span>}
                      {tx.refundOf && <span className="badge badge--income">返金</span>}
                      {refundedIds.has(tx.id) && <span className="badge badge--neutral">返金あり</span>}
                      {tx.kind === 'expense' && tx.useDate && (
                        <span className="badge badge--neutral">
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
                  <div className="row-trailing">
                    <div
                      className={`num amount-val ${tx.refundOf ? 'income' : tx.kind === 'expense' ? 'expense' : tx.kind === 'income' ? 'income' : 'muted'}`}
                    >
                      {tx.refundOf ? signedYen(tx.amount) : tx.kind === 'expense' ? yen(-tx.amount) : tx.kind === 'transfer' ? yen(tx.amount) : signedYen(tx.amount)}
                    </div>
                    <IconChevronRight size={15} className="row-chevron" />
                  </div>
                </button>
              ))}
            </div>
          </section>
        );
      })}
    </>
  );
}
