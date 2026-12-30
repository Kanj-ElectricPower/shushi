import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AccountTypeIcon, IconChevronRight, IconFilter, IconSearch } from '../components/Icons';
import { MonthNav, Select, nameOf, signedYen, useData, yen } from '../components/ui';
import { accountBalance, cardUnpaid, nextCardPayment, pointsInvested, tracksBalance, txEffect } from '../domain/balance';
import { formatDate, formatFullDate, monthOf, today } from '../domain/dates';
import {
  accountPeriodSummary,
  accountRunningBalances,
  buildHistorySearchParams,
  filterHistory,
  parseHistorySearchParams,
  txEffectiveDate,
  type HistoryDateBasis,
  type HistoryFilter,
  type HistoryKindFilter,
  type HistoryScope,
} from '../domain/history';
import { ACCOUNT_TYPE_LABEL, BOND_TYPE_LABEL, type AppData, type Tx } from '../domain/types';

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
  const todayDate = today();
  const defaultMonth = monthOf(todayDate);
  const filter = useMemo(() => parseHistorySearchParams(searchParams, defaultMonth), [searchParams, defaultMonth]);

  // 口座・カードは上部のチップバーで直接切り替えるため、詳細フィルターの件数には含めない
  const detailFilterCount = [
    filter.dateBasis === 'booked',
    Boolean(filter.kind),
    Boolean(filter.categoryId),
    Boolean(filter.tagId),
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

  const selectedAccount = useMemo(
    () => (filter.accountId ? data.accounts.find((a) => a.id === filter.accountId) : undefined),
    [data.accounts, filter.accountId],
  );

  // アクティブな口座・カードを先頭に並べ、アーカイブ済み口座が選択中の場合のみそれもチップに含める
  const stripAccounts = useMemo(() => {
    const active = data.accounts.filter((a) => !a.archived);
    if (selectedAccount && selectedAccount.archived) return [...active, selectedAccount];
    return active;
  }, [data.accounts, selectedAccount]);

  const txs = useMemo(() => filterHistory(data, filter), [data, filter]);
  const days = useMemo(() => [...new Set(txs.map((tx) => txEffectiveDate(tx, filter.dateBasis)))], [txs, filter.dateBasis]);
  // 返金は支出から差し引く
  const expenseTotal = txs.filter((tx) => tx.kind === 'expense').reduce((sum, tx) => sum + (tx.refundOf ? -tx.amount : tx.amount), 0);
  const refundedIds = useMemo(() => new Set(data.transactions.map((tx) => tx.refundOf).filter(Boolean)), [data.transactions]);
  const incomeTotal = txs.filter((tx) => tx.kind === 'income' && !tx.beforeStart).reduce((sum, tx) => sum + tx.amount, 0);

  const periodSummary = useMemo(
    () => (selectedAccount ? accountPeriodSummary(selectedAccount, txs) : undefined),
    [selectedAccount, txs],
  );

  // 銀行口座は日付基準なら検索・種別絞り込み中でも取引時点の残高を表示する（IC/QR/NISAは他フィルターなし時、カードは上部サマリーに集約）
  const showRunningBalance = Boolean(
    selectedAccount &&
      selectedAccount.type !== 'card' &&
      tracksBalance(selectedAccount) &&
      filter.dateBasis === 'date' &&
      (selectedAccount.type === 'bank' || (detailFilterCount === 0 && !filter.query.trim())),
  );
  const runningBalances = useMemo(
    () => (showRunningBalance && selectedAccount ? accountRunningBalances(selectedAccount, data.transactions) : new Map<string, number>()),
    [showRunningBalance, selectedAccount, data.transactions],
  );

  const selectedCurrentBalance = selectedAccount ? accountBalance(selectedAccount, data.transactions) : 0;
  const selectedNextPayment =
    selectedAccount && selectedAccount.type === 'card' ? nextCardPayment(selectedAccount, data.transactions, todayDate) : undefined;
  const selectedPointsTotal =
    selectedAccount && selectedAccount.type === 'nisa' ? pointsInvested(selectedAccount, data.transactions) : 0;

  const hasActiveFilter = Boolean(filter.scope === 'all' || detailFilterCount > 0 || filter.accountId || filter.query.trim());

  const categoryOptions = [...data.categories, { id: '__none__', name: '未設定' }];
  const tagOptions = [...data.tags, { id: '__none__', name: '未設定' }];
  const sourceOptions = [...data.incomeSources, { id: '__none__', name: '未設定' }];

  const dotClassOf = (tx: Tx) => {
    if (tx.refundOf) return 'tx-dot tx-dot--refund';
    return `tx-dot tx-dot--${tx.kind}`;
  };

  const renderTxAmount = (tx: Tx) => {
    if (selectedAccount) {
      if (tx.beforeStart) {
        return {
          text: tx.kind === 'expense' ? yen(-tx.amount) : signedYen(tx.amount),
          cls: 'muted',
        };
      }
      const eff = txEffect(tx, selectedAccount.id);
      if (eff > 0) return { text: signedYen(eff), cls: 'income' };
      if (eff < 0) return { text: yen(eff), cls: 'expense' };
      return { text: yen(tx.amount), cls: 'muted' };
    }
    const cls = tx.refundOf ? 'income' : tx.kind === 'expense' ? 'expense' : tx.kind === 'income' ? 'income' : 'muted';
    const text = tx.refundOf
      ? signedYen(tx.amount)
      : tx.kind === 'expense'
        ? yen(-tx.amount)
        : tx.kind === 'transfer'
          ? yen(tx.amount)
          : signedYen(tx.amount);
    return { text, cls };
  };

  const renderRunningLabel = (bal: number) => {
    if (!selectedAccount) return '';
    if (selectedAccount.type === 'nisa') return `累計 ${yen(bal)}`;
    if (selectedAccount.type === 'bond') return `元本 ${yen(bal)}`;
    return `残高 ${yen(bal)}`;
  };

  return (
    <>
      <h1>履歴</h1>

      {stripAccounts.length > 0 && (
        <div className="account-strip" role="group" aria-label="口座・カードで切り替え">
          <button
            type="button"
            className="chip chip-compact"
            aria-pressed={!filter.accountId}
            onClick={() => updateFilter({ accountId: '' })}
          >
            すべて
          </button>
          {stripAccounts.map((acc) => (
            <button
              type="button"
              key={acc.id}
              className="chip chip-compact"
              aria-pressed={filter.accountId === acc.id}
              onClick={() => updateFilter({ accountId: filter.accountId === acc.id ? '' : acc.id })}
            >
              <AccountTypeIcon type={acc.type} size={14} />
              <span>{acc.name}</span>
              {acc.archived && <span className="sub">（不使用）</span>}
            </button>
          ))}
        </div>
      )}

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

      {selectedAccount && periodSummary && (
        <div className="card account-summary-card">
          <div className="account-summary-head">
            <div className="account-summary-title">
              <span className={`row-icon${selectedAccount.archived ? ' is-muted' : ''}`}>
                <AccountTypeIcon type={selectedAccount.type} size={18} />
              </span>
              <div className="main">
                <div className="title" style={{ fontWeight: 700 }}>
                  {selectedAccount.name}
                  {selectedAccount.archived && <span className="badge badge--neutral">不使用</span>}
                </div>
                <div className="sub num">
                  {ACCOUNT_TYPE_LABEL[selectedAccount.type]}
                  {selectedAccount.type === 'card' &&
                    (selectedNextPayment
                      ? `・次回引落 ${formatDate(selectedNextPayment.paymentDate)} ${yen(selectedNextPayment.amount)}`
                      : selectedAccount.closingDay && selectedAccount.paymentDay
                        ? '・引落予定なし'
                        : '')}
                  {selectedAccount.type === 'nisa' && selectedPointsTotal > 0 && `・累計ポイント ${yen(selectedPointsTotal)}`}
                </div>
              </div>
            </div>
            {tracksBalance(selectedAccount) ? (
              <div className="account-summary-current">
                <div className="sub">
                  {selectedAccount.type === 'card'
                    ? '現在の未払い'
                    : selectedAccount.type === 'nisa'
                      ? '積立元本の累計'
                      : selectedAccount.type === 'bond'
                        ? '現在の元本'
                        : '現在の残高'}
                </div>
                <div className={`num account-summary-balance${selectedAccount.type !== 'card' && selectedCurrentBalance < 0 ? ' expense' : ''}`}>
                  {yen(selectedAccount.type === 'card' ? cardUnpaid(selectedAccount, data.transactions) : selectedCurrentBalance)}
                </div>
              </div>
            ) : (
              <div className="account-summary-current">
                <div className="sub">残高管理なし</div>
              </div>
            )}
          </div>

          <div className="summary account-summary-metrics">
            {selectedAccount.type === 'card' ? (
              <>
                <div>
                  <div className="label">利用額</div>
                  <div className="value expense">{yen(periodSummary.outflow)}</div>
                </div>
                <div>
                  <div className="label">引落・返金</div>
                  <div className="value income">{yen(periodSummary.inflow)}</div>
                </div>
                <div>
                  <div className="label">未払い増減</div>
                  <div className={`value ${periodSummary.outflow - periodSummary.inflow > 0 ? 'expense' : periodSummary.outflow - periodSummary.inflow < 0 ? 'income' : ''}`}>
                    {signedYen(periodSummary.outflow - periodSummary.inflow)}
                  </div>
                </div>
              </>
            ) : selectedAccount.type === 'nisa' ? (
              <>
                <div>
                  <div className="label">積立額</div>
                  <div className="value income">{yen(periodSummary.inflow)}</div>
                </div>
                <div>
                  <div className="label">うちポイント</div>
                  <div className="value">{yen(periodSummary.points)}</div>
                </div>
                <div>
                  <div className="label">件数</div>
                  <div className="value">{txs.length}件</div>
                </div>
              </>
            ) : selectedAccount.type === 'bond' ? (
              <>
                <div>
                  <div className="label">購入額</div>
                  <div className="value income">{yen(periodSummary.inflow)}</div>
                </div>
                <div>
                  <div className="label">償還・解約</div>
                  <div className="value expense">{yen(periodSummary.outflow)}</div>
                </div>
                <div>
                  <div className="label">期間増減</div>
                  <div className={`value ${periodSummary.net < 0 ? 'expense' : periodSummary.net > 0 ? 'income' : ''}`}>
                    {signedYen(periodSummary.net)}
                  </div>
                </div>
              </>
            ) : selectedAccount.type === 'cash' ? (
              <>
                <div>
                  <div className="label">収入</div>
                  <div className="value income">{yen(incomeTotal)}</div>
                </div>
                <div>
                  <div className="label">支出</div>
                  <div className="value expense">{yen(expenseTotal)}</div>
                </div>
                <div>
                  <div className="label">件数</div>
                  <div className="value">{txs.length}件</div>
                </div>
              </>
            ) : (
              <>
                <div>
                  <div className="label">入金・増加</div>
                  <div className="value income">{yen(periodSummary.inflow)}</div>
                </div>
                <div>
                  <div className="label">出金・利用</div>
                  <div className="value expense">{yen(periodSummary.outflow)}</div>
                </div>
                <div>
                  <div className="label">期間増減</div>
                  <div className={`value ${periodSummary.net < 0 ? 'expense' : periodSummary.net > 0 ? 'income' : ''}`}>
                    {signedYen(periodSummary.net)}
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      )}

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
            {selectedAccount ? (
              <>
                {selectedAccount.name}: {txs.length}件
                {filter.dateBasis === 'booked' && '（計上日基準）'}
              </>
            ) : (
              <>
                {txs.length}件・支出 <strong className="expense">{yen(expenseTotal)}</strong> / 収入 <strong className="income">{yen(incomeTotal)}</strong>
                {filter.dateBasis === 'booked' && '（計上日基準）'}
              </>
            )}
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
        const daySummary = selectedAccount ? accountPeriodSummary(selectedAccount, dayTxs) : undefined;
        const dayExpense = dayTxs.filter((tx) => tx.kind === 'expense').reduce((s, tx) => s + (tx.refundOf ? -tx.amount : tx.amount), 0);
        const dayIncome = dayTxs.filter((tx) => tx.kind === 'income' && !tx.beforeStart).reduce((s, tx) => s + tx.amount, 0);
        return (
          <section key={day}>
            <h2>
              <span>
                {formatDate(day)}
                {filter.dateBasis === 'booked' && <span className="sub">（計上日）</span>}
              </span>
              {daySummary ? (
                (daySummary.inflow > 0 || daySummary.outflow > 0) && (
                  <span className="day-totals">
                    {daySummary.inflow > 0 && <span className="income">+{yen(daySummary.inflow)}</span>}
                    {daySummary.inflow > 0 && daySummary.outflow > 0 && ' / '}
                    {daySummary.outflow > 0 && <span className="expense">{yen(-daySummary.outflow)}</span>}
                  </span>
                )
              ) : (
                (dayExpense !== 0 || dayIncome !== 0) && (
                  <span className="day-totals">
                    {dayIncome > 0 && <span className="income">+{yen(dayIncome)}</span>}
                    {dayIncome > 0 && dayExpense !== 0 && ' / '}
                    {dayExpense !== 0 && <span className={dayExpense > 0 ? 'expense' : 'income'}>{dayExpense > 0 ? yen(-dayExpense) : signedYen(-dayExpense)}</span>}
                  </span>
                )
              )}
            </h2>
            <div className="card flush">
              {dayTxs.map((tx) => {
                const amt = renderTxAmount(tx);
                const bal = runningBalances.get(tx.id);
                return (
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
                            ? [
                                tx.points ? `振替・うちポイント${yen(tx.points)}` : '振替',
                                tx.bondType ? BOND_TYPE_LABEL[tx.bondType] : '',
                                tx.bondRate !== undefined ? `年${tx.bondRate}%` : '',
                                tx.bondMaturityDate ? `満期${formatFullDate(tx.bondMaturityDate)}` : '',
                              ]
                                .filter(Boolean)
                                .join('・')
                            : tx.beforeStart
                              ? tx.kind === 'expense'
                                ? `${nameOf(data.accounts, tx.accountId)}・残高に含めない`
                                : '残高・収支に含めない'
                              : selectedAccount
                                ? ''
                                : nameOf(data.accounts, tx.accountId),
                          tx.memo,
                        ]
                          .filter(Boolean)
                          .join('・')}
                      </div>
                    </div>
                    <div className="row-trailing">
                      <div className="tx-amount-col">
                        <div className={`num amount-val ${amt.cls}`}>{amt.text}</div>
                        {bal !== undefined && <div className="tx-balance num">{renderRunningLabel(bal)}</div>}
                      </div>
                      <IconChevronRight size={15} className="row-chevron" />
                    </div>
                  </button>
                );
              })}
            </div>
          </section>
        );
      })}
    </>
  );
}
