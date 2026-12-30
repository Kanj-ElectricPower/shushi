import { useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  DEVICE_ID,
  deleteTx,
  getDocMeta,
  newId,
  restoreDeletedTx,
  saveTx,
  setPendingStatementStatus,
} from '../db/schema';
import { addDays, addYears, formatDate, formatFullDate, today } from '../domain/dates';
import { formatInvestMonth, investMonthOf, investSchedule, sourceCard } from '../domain/invest';
import { bookedDate, refundableAmount, refundsOf, unsettledReimbursables } from '../domain/summary';
import { BOND_TYPE_LABEL, BOND_TYPE_YEARS, type Account, type BondType, type Tx, type TxKind } from '../domain/types';
import { AmountInput } from './AmountInput';
import { IconAlert, IconChevronRight, IconInfo } from './Icons';
import { InvestScheduleTable } from './InvestScheduleTable';
import { Chips, Field, Select, nameOf, parseAmount, toast, useBusy, useData, yen } from './ui';

const KINDS: { id: TxKind; name: string }[] = [
  { id: 'expense', name: '支出' },
  { id: 'income', name: '収入' },
  { id: 'transfer', name: '振替' },
];

const BOND_TYPE_OPTIONS = (Object.keys(BOND_TYPE_LABEL) as BondType[]).map((id) => ({ id, name: BOND_TYPE_LABEL[id] }));

/** 年利率(%)の入力を数値にする。空欄は undefined、不正な書式は NaN。 */
function parseRate(input: string): number | undefined {
  const normalized = input
    .trim()
    .replace(/[０-９．％]/g, (c) => (c === '．' ? '.' : c === '％' ? '%' : String.fromCharCode(c.charCodeAt(0) - 0xfee0)))
    .replace(/%$/, '')
    .trim();
  if (!normalized) return undefined;
  if (!/^\d+(\.\d+)?$/.test(normalized)) return NaN;
  return Number(normalized);
}

const LAST_ACCOUNT_KEY = { expense: 'lastExpenseAccount', income: 'lastIncomeAccount' } as const;

function lastAccount(kind: 'expense' | 'income'): string | undefined {
  try {
    return localStorage.getItem(LAST_ACCOUNT_KEY[kind]) ?? undefined;
  } catch {
    return undefined;
  }
}

function rememberAccount(kind: TxKind, accountId: string) {
  if (kind !== 'expense' && kind !== 'income') return;
  try {
    localStorage.setItem(LAST_ACCOUNT_KEY[kind], accountId);
  } catch {
    // 保存できなくても入力には影響しない
  }
}

export interface EntryFormProps {
  /** 新規入力の初期値(クイックボタン・定期予定) */
  initial?: Partial<Tx>;
  /** 立替精算の新規入力時に最初から選択する立替支出 ID */
  initialSettledIds?: string[];
  /** 自動取り込みの確認待ち明細から入力する場合の ID */
  pendingStatementId?: string;
  /** 編集する既存の記録 */
  editing?: Tx;
  onDone: () => void;
}

export function EntryForm({ initial, initialSettledIds, pendingStatementId, editing, onDone }: EntryFormProps) {
  const data = useData();
  const navigate = useNavigate();
  const amountInputRef = useRef<HTMLInputElement>(null);
  const base: Partial<Tx> = editing ?? initial ?? {};
  // 返金の記録なら元の支出
  const isRefund = !!base.refundOf;
  const origin = isRefund ? data.transactions.find((t) => t.id === base.refundOf) : undefined;
  // 編集中の支出に紐付いた返金
  const refunds = editing && !isRefund ? refundsOf(data.transactions, editing.id) : [];
  const refundedTotal = refunds.reduce((sum, t) => sum + t.amount, 0);
  const [kind, setKind] = useState<TxKind>(base.kind ?? 'expense');
  const [amount, setAmount] = useState(base.amount !== undefined ? String(base.amount) : '');
  const [date, setDate] = useState(base.date ?? today());
  const [accountByKind, setAccountByKind] = useState<Partial<Record<TxKind, string>>>({
    expense: lastAccount('expense'),
    income: lastAccount('income'),
    ...(base.accountId ? { [base.kind ?? 'expense']: base.accountId } : {}),
  });
  const [selectedTo, setToAccountId] = useState(base.toAccountId);
  const [points, setPoints] = useState(base.points !== undefined ? String(base.points) : '');
  const [categoryId, setCategoryId] = useState(base.categoryId);
  // 返金は元の支出のタグをそのまま使う(タグなしなら既定のタグも付けない)
  const [tagId, setTagId] = useState(base.tagId ?? (editing || base.refundOf ? undefined : data.tags[0]?.id));
  const [incomeSourceId, setIncomeSourceId] = useState(base.incomeSourceId);
  const [gross, setGross] = useState(base.gross !== undefined ? String(base.gross) : '');
  const [withholding, setWithholding] = useState(base.withholding !== undefined ? String(base.withholding) : '');
  const [reimbursable, setReimbursable] = useState(base.reimbursable ?? false);
  const [separateUse, setSeparateUse] = useState(!!base.useDate);
  const [useDate, setUseDate] = useState(base.useDate ?? '');
  const [memo, setMemo] = useState(base.memo ?? '');
  const [beforeStart, setBeforeStart] = useState(base.beforeStart ?? false);
  const [tradeDate, setTradeDate] = useState(base.tradeDate ?? '');
  const [settleDate, setSettleDate] = useState(base.settleDate ?? '');
  const [bondType, setBondType] = useState<BondType | ''>(base.bondType ?? '');
  const [bondRate, setBondRate] = useState(base.bondRate !== undefined ? String(base.bondRate) : '');
  const [bondMaturityDate, setBondMaturityDate] = useState(base.bondMaturityDate ?? '');
  const [settledIds, setSettledIds] = useState<string[]>(() =>
    editing
      ? data.transactions.filter((t) => t.settledByTxId === editing.id).map((t) => t.id)
      : (initialSettledIds ?? []),
  );
  const [error, setError] = useState('');
  const [openedUpdatedAt, setOpenedUpdatedAt] = useState<number | undefined>(() =>
    editing ? getDocMeta('transactions', editing.id)?.updatedAt : undefined,
  );
  const { busy, run } = useBusy();
  const latestEditing = editing ? data.transactions.find((t) => t.id === editing.id) : undefined;
  const latestMeta = editing ? getDocMeta('transactions', editing.id) : undefined;
  const remoteDeleted = Boolean(editing && !latestEditing);
  const remoteUpdated = Boolean(
    editing &&
      latestEditing &&
      latestMeta?.updatedAt !== undefined &&
      latestMeta.updatedAt !== openedUpdatedAt &&
      latestMeta.updatedBy !== DEVICE_ID,
  );

  const reloadLatest = () => {
    if (!latestEditing) return;
    setKind(latestEditing.kind);
    setAmount(String(latestEditing.amount));
    setDate(latestEditing.date);
    setAccountByKind((prev) => ({ ...prev, [latestEditing.kind]: latestEditing.accountId || undefined }));
    setToAccountId(latestEditing.toAccountId);
    setPoints(latestEditing.points !== undefined ? String(latestEditing.points) : '');
    setCategoryId(latestEditing.categoryId);
    setTagId(latestEditing.tagId);
    setIncomeSourceId(latestEditing.incomeSourceId);
    setGross(latestEditing.gross !== undefined ? String(latestEditing.gross) : '');
    setWithholding(latestEditing.withholding !== undefined ? String(latestEditing.withholding) : '');
    setReimbursable(latestEditing.reimbursable ?? false);
    setSeparateUse(Boolean(latestEditing.useDate));
    setUseDate(latestEditing.useDate ?? '');
    setMemo(latestEditing.memo ?? '');
    setBeforeStart(latestEditing.beforeStart ?? false);
    setTradeDate(latestEditing.tradeDate ?? '');
    setSettleDate(latestEditing.settleDate ?? '');
    setBondType(latestEditing.bondType ?? '');
    setBondRate(latestEditing.bondRate !== undefined ? String(latestEditing.bondRate) : '');
    setBondMaturityDate(latestEditing.bondMaturityDate ?? '');
    setSettledIds(data.transactions.filter((t) => t.settledByTxId === latestEditing.id).map((t) => t.id));
    setOpenedUpdatedAt(latestMeta?.updatedAt);
    toast('最新の内容を読み込みました');
  };

  const active = (a: Account) => !a.archived || a.id === editing?.accountId || a.id === editing?.toAccountId;
  const accounts = data.accounts.filter(active);
  const accountOptions =
    kind === 'income'
      ? accounts.filter((a) => a.type !== 'card' && a.type !== 'nisa' && a.type !== 'bond')
      : kind === 'adjustment'
        ? accounts
        : kind === 'transfer'
          ? accounts.filter((a) => a.type !== 'nisa')
          : accounts.filter((a) => a.type !== 'nisa' && a.type !== 'bond');
  const selectedAccount = accountByKind[kind];
  const accountId = accountOptions.some((a) => a.id === selectedAccount) ? selectedAccount : undefined;
  const setAccountId = (id: string) => setAccountByKind((prev) => ({ ...prev, [kind]: id }));
  const toOptions = accounts.filter((a) => a.id !== accountId);
  const toAccountId = toOptions.some((a) => a.id === selectedTo) ? selectedTo : undefined;
  const fromAccount = data.accounts.find((a) => a.id === accountId);
  const toAccount = data.accounts.find((a) => a.id === toAccountId);
  // NISAへの積立は、ポイントで払った分を分けて記録できる(全額ポイントなら移動元はなし)
  const showPoints = kind === 'transfer' && toAccount?.type === 'nisa';
  // 国債の購入(銀行等 → 国債)と償還・解約(国債 → 銀行等)
  const isBondPurchase = kind === 'transfer' && toAccount?.type === 'bond';
  const isBondRedemption = kind === 'transfer' && fromAccount?.type === 'bond';
  const bondYears = bondType ? BOND_TYPE_YEARS[bondType] : undefined;
  const suggestedMaturity = isBondPurchase && bondYears && /^\d{4}-\d{2}-\d{2}$/.test(date) ? addYears(date, bondYears) : undefined;
  const amountValue = parseAmount(amount);
  const pointsValue = showPoints ? parseAmount(points) : undefined;
  const cashPart =
    amountValue !== undefined && pointsValue !== undefined && !Number.isNaN(amountValue) && !Number.isNaN(pointsValue) && pointsValue > 0
      ? amountValue - pointsValue
      : undefined;
  // 投信のカード積立の記録: その回(M月分)の日程。約定日・受渡日は実績を入れればそれを使う
  const investRec = data.recurrings.find((r) => r.id === base.recurringId && r.freq === 'invest');
  const schedule =
    showPoints && investRec?.invest && base.recurringDate
      ? investSchedule(investRec.invest, investMonthOf(base.recurringDate), sourceCard(accountId, data.accounts), { tradeDate, settleDate })
      : undefined;

  const source = data.incomeSources.find((s) => s.id === incomeSourceId);
  const isReimbursement = kind === 'income' && source?.incomeType === 'reimbursement';
  const showTax = kind === 'income' && (source?.incomeType === 'salary' || source?.incomeType === 'misc');
  // 記録開始前の収入は給与・雑所得だけ(年収の壁の集計用)。入金先は選ばない
  const isBeforeStart = showTax && beforeStart;
  // 立替は収支に入らないので計上日は要らない(立替への返金も同じ)
  const showUseDate = kind === 'expense' && (isRefund ? !origin?.reimbursable : !reimbursable);
  const hasUseDate = showUseDate && separateUse;
  // 記録開始前に払った支出(残高は動かさず、計上日の月の収支にだけ数える)
  const showExpenseBeforeStart = kind === 'expense' && !isRefund && !reimbursable;
  const isExpenseBeforeStart = showExpenseBeforeStart && beforeStart;
  const settleCandidates = isReimbursement
    ? [...unsettledReimbursables(data.transactions), ...data.transactions.filter((t) => editing && t.settledByTxId === editing.id)].sort(
        (a, b) => a.date.localeCompare(b.date),
      )
    : [];
  const settledTotal = settleCandidates.filter((t) => settledIds.includes(t.id)).reduce((sum, t) => sum + t.amount, 0);

  const updateTax = (nextGross: string, nextWithholding: string) => {
    setGross(nextGross);
    setWithholding(nextWithholding);
    const g = parseAmount(nextGross);
    const w = parseAmount(nextWithholding) ?? 0;
    if (g !== undefined && !Number.isNaN(g) && !Number.isNaN(w)) setAmount(String(g - w));
  };

  const submit = async (keepOpen = false) => {
    setError('');
    const value = amountValue;
    if (value === undefined || Number.isNaN(value) || (kind === 'adjustment' ? value === 0 : value <= 0)) {
      return setError(kind === 'adjustment' ? '金額を0以外の整数で入力してください' : '金額を1円以上の整数で入力してください');
    }
    if (isRefund) {
      if (!origin) return setError('元の支出が見つかりません');
      const limit = refundableAmount(data.transactions, origin, editing?.id);
      if (value > limit) return setError(`返金額は元の支出の残り(${yen(limit)})以下にしてください`);
    }
    if (refunds.length > 0) {
      if (kind !== 'expense') return setError('返金の記録があるため、支出以外には変更できません');
      if (value < refundedTotal) return setError(`返金済みの合計(${yen(refundedTotal)})より少ない金額にはできません`);
    }
    if (!date) return setError(isRefund ? '返金日を入力してください' : hasUseDate ? '購入日を入力してください' : '日付を入力してください');
    if (hasUseDate && !useDate) return setError('計上日(使用日)を入力してください');
    if (pointsValue !== undefined && (Number.isNaN(pointsValue) || pointsValue < 0 || pointsValue > value)) {
      return setError('ポイント利用分は0以上、積立額以下の整数で入力してください');
    }
    const allPoints = pointsValue === value;
    if (!accountId && !isBeforeStart && !allPoints) return setError(isRefund ? '戻り先を選んでください' : kind === 'income' ? '入金先を選んでください' : kind === 'transfer' ? (showPoints ? '移動元を選んでください(全額ポイントのときだけ「なし」にできます)' : '移動元を選んでください') : '支払元を選んでください');
    if (kind === 'expense' && !categoryId) return setError('カテゴリを選んでください');
    if (kind === 'income' && !incomeSourceId) return setError('収入源を選んでください');
    if (kind === 'transfer' && (!toAccountId || toAccountId === accountId)) return setError('移動元と異なる移動先を選んでください');
    if (schedule && tradeDate && settleDate && settleDate < tradeDate) return setError('受渡日は約定日より後の日にしてください');
    const rateValue = isBondPurchase ? parseRate(bondRate) : undefined;
    if (rateValue !== undefined && (Number.isNaN(rateValue) || !Number.isFinite(rateValue) || rateValue < 0 || rateValue > 100)) {
      return setError('年利率は0〜100の数値で入力してください');
    }
    if (isBondPurchase && bondMaturityDate && bondMaturityDate < date) {
      return setError('満期日は日付より後の日にしてください');
    }
    const g = showTax ? parseAmount(gross) : undefined;
    const w = showTax ? parseAmount(withholding) : undefined;
    if (Number.isNaN(g) || Number.isNaN(w) || (g ?? 0) < 0 || (w ?? 0) < 0) return setError('額面・源泉徴収額は0以上の整数で入力してください');

    const tx: Tx = {
      id: editing?.id ?? newId(),
      createdAt: editing?.createdAt ?? Date.now(),
      date,
      kind,
      amount: value,
      // 記録開始前の収入と、全額ポイントの積立は口座なし
      accountId: isBeforeStart ? '' : (accountId ?? ''),
      recurringId: base.recurringId,
      recurringDate: base.recurringDate,
      memo: memo.trim() || undefined,
    };
    if (kind === 'expense') {
      tx.categoryId = categoryId;
      tx.tagId = tagId;
      if (hasUseDate && useDate !== date) tx.useDate = useDate;
      if (isExpenseBeforeStart) tx.beforeStart = true;
      if (isRefund) {
        tx.refundOf = base.refundOf;
      } else if (reimbursable) {
        tx.reimbursable = true;
        tx.settledByTxId = editing?.settledByTxId;
      }
    } else if (kind === 'income') {
      tx.incomeSourceId = incomeSourceId;
      tx.gross = g;
      tx.withholding = w;
      if (isBeforeStart) tx.beforeStart = true;
    } else if (kind === 'transfer') {
      tx.toAccountId = toAccountId;
      if (pointsValue) tx.points = pointsValue;
      if (schedule && tradeDate) tx.tradeDate = tradeDate;
      if (schedule && settleDate) tx.settleDate = settleDate;
      if (isBondPurchase) {
        if (bondType) tx.bondType = bondType;
        if (rateValue !== undefined) tx.bondRate = rateValue;
        if (bondMaturityDate) tx.bondMaturityDate = bondMaturityDate;
      }
    }
    // 収入なら精算の紐付けを付け直す(立替精算以外に変えたときは外す)
    await saveTx(tx, kind === 'income' ? (isReimbursement ? settledIds : []) : editing?.kind === 'income' ? [] : undefined);
    if (!editing && pendingStatementId) {
      await setPendingStatementStatus(pendingStatementId, 'confirmed', tx.id);
    }
    if (accountId && !isBeforeStart && !isExpenseBeforeStart) rememberAccount(kind, accountId);
    if (keepOpen && !editing) {
      setAmount('');
      setGross('');
      setWithholding('');
      setPoints('');
      setBondType('');
      setBondRate('');
      setBondMaturityDate('');
      setMemo('');
      setSeparateUse(false);
      setUseDate('');
      setBeforeStart(false);
      setReimbursable(false);
      setSettledIds([]);
      toast('記録しました（続けて入力できます）');
      window.scrollTo(0, 0);
      setTimeout(() => amountInputRef.current?.focus(), 0);
      return;
    }
    toast(editing ? '変更を保存しました' : '記録しました');
    onDone();
  };

  const remove = async () => {
    const message = refunds.length > 0 ? `この記録と、紐付いた返金の記録${refunds.length}件を削除しますか？` : 'この記録を削除しますか？';
    if (!editing || !window.confirm(message)) return;
    const deletedTx = editing;
    const deletedRefunds = [...refunds];
    const prevSettledIds = data.transactions.filter((t) => t.settledByTxId === deletedTx.id).map((t) => t.id);
    await deleteTx(deletedTx.id);
    toast('削除しました', 'ok', {
      label: '元に戻す',
      onClick: async () => {
        await restoreDeletedTx(deletedTx, deletedRefunds, prevSettledIds);
        toast('削除を取り消しました');
      },
    });
    onDone();
  };

  const duplicate = () => {
    if (!editing) return;
    const copy: Partial<Tx> = {
      kind: editing.kind,
      amount: editing.amount,
      date: today(),
      accountId: editing.accountId,
      toAccountId: editing.toAccountId,
      points: editing.points,
      categoryId: editing.categoryId,
      tagId: editing.tagId,
      incomeSourceId: editing.incomeSourceId,
      gross: editing.gross,
      withholding: editing.withholding,
      reimbursable: editing.reimbursable,
      bondType: editing.bondType,
      bondRate: editing.bondRate,
      bondMaturityDate: editing.bondMaturityDate,
      memo: editing.memo,
    };
    navigate('/entry', { state: { initial: copy, title: '記録の複製' } });
  };

  const startRefund = () => {
    if (!editing) return;
    const initial: Partial<Tx> = {
      kind: 'expense',
      refundOf: editing.id,
      accountId: editing.accountId,
      categoryId: editing.categoryId,
      tagId: editing.tagId,
      amount: refundableAmount(data.transactions, editing),
      // 最初は元の支出と同じ月から差し引く
      useDate: bookedDate(editing),
    };
    navigate('/entry', { state: { initial, title: '返金の記録' } });
  };

  const todayStr = today();
  const quickDates = [
    { label: '今日', value: todayStr },
    { label: '昨日', value: addDays(todayStr, -1) },
    { label: '一昨日', value: addDays(todayStr, -2) },
  ];
  const hasDetailOption = separateUse || beforeStart || reimbursable;

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        void run(() => submit(false));
      }}
    >
      {remoteDeleted && (
        <div className="notice notice--danger" role="alert">
          <span className="notice-icon">
            <IconAlert size={18} />
          </span>
          <div className="notice-body">別の端末でこの記録が削除されました。このまま保存すると新しい記録として作り直されます。</div>
        </div>
      )}
      {remoteUpdated && (
        <div className="notice" role="alert">
          <span className="notice-icon">
            <IconAlert size={18} />
          </span>
          <div className="notice-body">
            <div>別の端末でこの記録が更新されました。このまま保存すると新しい内容が上書きされます。</div>
            <div className="actions" style={{ marginTop: 8 }}>
              <button type="button" className="btn small" onClick={reloadLatest}>
                最新の内容を読み直す
              </button>
            </div>
          </div>
        </div>
      )}
      {isRefund ? (
        <div className="notice notice--info">
          <span className="notice-icon">
            <IconInfo size={18} />
          </span>
          <div className="notice-body">
            {origin
              ? `${formatDate(origin.date)}「${nameOf(data.categories, origin.categoryId)}${origin.memo ? `・${origin.memo}` : ''}」${yen(origin.amount)} の返金です。返金できる残り: ${yen(refundableAmount(data.transactions, origin, editing?.id))}`
              : '元の支出が見つかりません。'}
          </div>
        </div>
      ) : kind === 'adjustment' ? (
        <div className="notice notice--info">
          <span className="notice-icon">
            <IconInfo size={18} />
          </span>
          <div className="notice-body">残高照合で記録した不明金です。プラスは残高の増加、マイナスは減少を表します。</div>
        </div>
      ) : (
        <div className="segmented" role="group" aria-label="記録の種類">
          {KINDS.map((k) => (
            <button type="button" key={k.id} data-kind={k.id} aria-pressed={kind === k.id} onClick={() => setKind(k.id)}>
              {k.name}
            </button>
          ))}
        </div>
      )}

      <div className="card">
        {kind === 'income' && (
          <Field label="収入源">
            <Select value={incomeSourceId} onChange={setIncomeSourceId} options={data.incomeSources} />
          </Field>
        )}

        {showTax && (
          <div className="grid2">
            <Field label="額面(任意)">
              <AmountInput value={gross} onChange={(v) => updateTax(v, withholding)} />
            </Field>
            <Field label="源泉徴収額(任意)">
              <AmountInput value={withholding} onChange={(v) => updateTax(gross, v)} />
            </Field>
          </div>
        )}

        <Field
          label={
            isRefund
              ? '返金額'
              : kind === 'income'
                ? showTax
                  ? '手取り額(入金額)'
                  : '金額(入金額)'
                : showPoints
                  ? '積立額(ポイント分を含む)'
                  : isBondPurchase
                    ? '購入金額(元本)'
                    : isBondRedemption
                      ? '償還・解約額(元本)'
                      : '金額'
          }
        >
          <div className={`amount-box${isRefund || kind === 'income' ? ' is-income' : kind === 'expense' ? ' is-expense' : ''}`}>
            <span className="amount-prefix" aria-hidden="true">
              ¥
            </span>
            <AmountInput
              inputRef={amountInputRef}
              className="amount"
              value={amount}
              onChange={setAmount}
              allowNegative={kind === 'adjustment'}
              placeholder="0"
              autoFocus={!editing && base.amount === undefined}
            />
          </div>
        </Field>

        {kind === 'expense' && !isRefund && (
          <>
            <Field label="カテゴリ(何に払ったか)">
              <Chips value={categoryId} onChange={setCategoryId} options={data.categories} />
            </Field>
            <Field label="目的タグ(何のためか)">
              <Chips value={tagId} onChange={setTagId} options={data.tags} />
            </Field>
          </>
        )}

        {showTax && (
          <>
            <label className="check">
              <input type="checkbox" checked={beforeStart} onChange={(e) => setBeforeStart(e.target.checked)} />
              <span>記録開始前の収入(年収の壁の集計用)</span>
            </label>
            {beforeStart && (
              <p className="sub">
                口座残高と月の収支には入れず、「集計 → 年間の所得」にだけ数えます。給与明細ごとでも、数か月分の合計でも入れられます。日付は入金日(合計なら最後の入金日)にしてください。
              </p>
            )}
          </>
        )}

        <div className={kind === 'transfer' ? 'grid2' : undefined} hidden={isBeforeStart}>
          <Field label={isRefund ? '戻り先' : kind === 'income' ? '入金先' : kind === 'transfer' ? '移動元' : kind === 'adjustment' ? '口座' : '支払元'}>
            <Select value={accountId} onChange={setAccountId} options={accountOptions} empty={showPoints ? 'なし(全額ポイント)' : undefined} />
          </Field>
          {kind === 'transfer' && (
            <Field label="移動先">
              <Select value={toAccountId} onChange={setToAccountId} options={toOptions} />
            </Field>
          )}
        </div>
        {kind === 'transfer' && !showPoints && !isBondPurchase && !isBondRedemption && (
          <p className="sub" style={{ marginTop: -4 }}>
            チャージ・ATM引き出し・カードの引き落とし・NISA積立・国債購入など。収支には計上されません。
          </p>
        )}
        {showPoints && (
          <>
            <Field label="うちポイント利用分(任意)">
              <AmountInput value={points} onChange={setPoints} placeholder="0" />
            </Field>
            <p className="sub" style={{ marginTop: -4 }}>
              NISAの積立累計には積立額の全額が入り、移動元からはポイント分を引いた額だけが出ていきます。全額ポイントなら移動元は「なし」にできます。収支には計上されません。
              {cashPart !== undefined && cashPart >= 0 && ` 移動元から出る額: ${yen(cashPart)}`}
            </p>
          </>
        )}
        {isBondPurchase && (
          <>
            <div className="grid2">
              <Field label="国債の種類(任意)">
                <Select value={bondType} onChange={(v) => setBondType(v as BondType | '')} options={BOND_TYPE_OPTIONS} empty="未設定" />
              </Field>
              <Field label="年利率(%, 任意)">
                <input
                  type="text"
                  inputMode="decimal"
                  value={bondRate}
                  onChange={(e) => setBondRate(e.target.value)}
                  placeholder="例: 0.75"
                />
              </Field>
            </div>
            <Field label="満期日(任意)">
              <input type="date" value={bondMaturityDate} onChange={(e) => setBondMaturityDate(e.target.value)} />
              {suggestedMaturity && bondMaturityDate !== suggestedMaturity && (
                <div className="chips" style={{ marginTop: 8 }}>
                  <button type="button" className="chip chip-compact" onClick={() => setBondMaturityDate(suggestedMaturity)}>
                    購入日の{bondYears}年後({formatFullDate(suggestedMaturity)})を入力
                  </button>
                </div>
              )}
            </Field>
            <p className="sub" style={{ marginTop: -4 }}>
              国債の元本は実質残高に含まれます(通常の預金とは分けて表示)。収支には計上されません。
            </p>
          </>
        )}
        {isBondRedemption && !isBondPurchase && (
          <p className="sub" style={{ marginTop: -4 }}>
            満期償還や途中解約で戻った元本を記録します。利子や中途換金調整額は別途「収入」等で記録してください。収支には計上されません。
          </p>
        )}

        <Field label={isRefund ? '返金日(戻った日)' : hasUseDate ? '購入日(支払った日)' : schedule ? '日付(カード利用日)' : '日付'}>
          <input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          <div className="chips" style={{ marginTop: 8 }}>
            {quickDates.map((d) => (
              <button
                type="button"
                key={d.label}
                className="chip chip-compact"
                aria-pressed={date === d.value}
                onClick={() => setDate(d.value)}
              >
                {d.label}
              </button>
            ))}
          </div>
        </Field>

        {schedule && (
          <>
            <div className="field">
              <span>{formatInvestMonth(schedule.month)}の日程</span>
              <InvestScheduleTable schedules={[schedule]} />
            </div>
            <div className="grid2">
              <Field label="約定日(実績)">
                <input type="date" value={tradeDate} onChange={(e) => setTradeDate(e.target.value)} />
              </Field>
              <Field label="受渡日(実績)">
                <input type="date" value={settleDate} onChange={(e) => setSettleDate(e.target.value)} />
              </Field>
            </div>
            <p className="sub">取引履歴で約定日・受渡日が分かったら入れてください。空欄の間は予定日として扱います(海外市場の休場などでずれることがあります)。</p>
          </>
        )}

        <Field label="メモ(任意)">
          <input value={memo} onChange={(e) => setMemo(e.target.value)} placeholder={isRefund ? 'キャンセル料を引いた額など' : kind === 'expense' ? 'お店の名前やメモなど' : ''} />
        </Field>

        {isRefund && showUseDate && (
          <>
            <label className="check">
              <input type="checkbox" checked={separateUse} onChange={(e) => setSeparateUse(e.target.checked)} />
              <span>返金日とは別の日に計上する</span>
            </label>
            {separateUse && (
              <>
                <Field label="計上日(この日の月の支出から差し引く)">
                  <input type="date" value={useDate} onChange={(e) => setUseDate(e.target.value)} />
                </Field>
                <p className="sub">最初は元の支出の計上日が入っています。口座残高とカードの締め・引落は返金日で数えます。</p>
              </>
            )}
          </>
        )}
      </div>

      {kind === 'expense' && !isRefund && (
        <details className="card flush fold" open={hasDetailOption}>
          <summary>
            <span>
              詳細オプション（計上日・立替・開始前）
              {hasDetailOption && <span className="badge badge--accent">設定あり</span>}
            </span>
          </summary>
          <div style={{ padding: '10px 16px 14px' }}>
            {showUseDate && (
              <>
                <label className="check">
                  <input type="checkbox" checked={separateUse} onChange={(e) => setSeparateUse(e.target.checked)} />
                  <span>使う日が購入日と違う(ホテル・切符など)</span>
                </label>
                {separateUse && (
                  <>
                    <Field label="計上日(使用日)">
                      <input type="date" value={useDate} onChange={(e) => setUseDate(e.target.value)} />
                    </Field>
                    <p className="sub">月の収支と内訳は計上日の月に数えます。口座残高とカードの締め・引落は購入日のままです。</p>
                  </>
                )}
              </>
            )}

            {showExpenseBeforeStart && (
              <>
                <label className="check">
                  <input type="checkbox" checked={beforeStart} onChange={(e) => setBeforeStart(e.target.checked)} />
                  <span>記録開始前に支払った(残高には反映しない)</span>
                </label>
                {beforeStart && (
                  <p className="sub">
                    支払った分はもう開始時点の残高に入っているので、口座残高とカードの引落予定は動かしません。使う日を計上日にすると、その月の支出として数えます。キャンセルしたときは、この記録から「返金を記録」できます。
                  </p>
                )}
              </>
            )}

            <label className="check">
              <input type="checkbox" checked={reimbursable} onChange={(e) => setReimbursable(e.target.checked)} />
              <span>立替(後日、精算される)</span>
            </label>
          </div>
        </details>
      )}

      {isReimbursement && (
        <div className="card">
          <div className="sub" style={{ marginBottom: 6 }}>
            この入金で精算される立替を選んでください
          </div>
          {settleCandidates.length === 0 && <p className="muted">精算待ちの立替はありません。</p>}
          {settleCandidates.map((t) => (
            <label className="check" key={t.id}>
              <input
                type="checkbox"
                checked={settledIds.includes(t.id)}
                onChange={(e) => setSettledIds((ids) => (e.target.checked ? [...ids, t.id] : ids.filter((id) => id !== t.id)))}
              />
              <span>
                {formatDate(t.date)} {nameOf(data.categories, t.categoryId)} {yen(t.amount)}
                {t.memo ? ` ${t.memo}` : ''}
              </span>
            </label>
          ))}
          {settledIds.length > 0 && <div className="sub num">選択した立替の合計: {yen(settledTotal)}</div>}
        </div>
      )}

      {editing && editing.kind === 'expense' && !isRefund && (
        <div className="card">
          <div className="sub" style={{ marginBottom: 6 }}>
            返金(キャンセルなど)
          </div>
          {refunds.length === 0 && <p className="muted">返金の記録はありません。</p>}
          {refunds.map((t) => (
            <button type="button" className="row" key={t.id} onClick={() => navigate(`/entry/${t.id}`)}>
              <div className="main">
                <div className="title">
                  {formatDate(t.date)} {nameOf(data.accounts, t.accountId)}
                  {t.memo ? `・${t.memo}` : ''}
                </div>
              </div>
              <div className="row-trailing">
                <span className="num amount-val income">{yen(t.amount)}</span>
                <IconChevronRight size={15} className="row-chevron" />
              </div>
            </button>
          ))}
          {refunds.length > 0 && (
            <div className="sub num" style={{ marginTop: 8 }}>
              返金後の支出: {yen(editing.amount - refundedTotal)}
            </div>
          )}
          {editing.amount > refundedTotal && (
            <div className="actions" style={{ marginTop: 8 }}>
              <button type="button" className="btn small" onClick={startRefund}>
                返金を記録
              </button>
            </div>
          )}
        </div>
      )}

      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        {editing && (
          <button type="button" className="btn danger" onClick={() => void run(remove)} disabled={busy}>
            削除
          </button>
        )}
        {editing && editing.kind !== 'adjustment' && !isRefund && (
          <button type="button" className="btn" onClick={duplicate} disabled={busy}>
            複製
          </button>
        )}
        {!editing && !isRefund && !pendingStatementId && (
          <button type="button" className="btn" onClick={() => void run(() => submit(true))} disabled={busy}>
            続けて入力
          </button>
        )}
        <button type="submit" className="btn primary grow" disabled={busy}>
          {busy ? '保存中…' : editing ? '変更を保存' : '記録する'}
        </button>
      </div>
    </form>
  );
}
