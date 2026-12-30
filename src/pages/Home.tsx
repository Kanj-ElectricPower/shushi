import { useMemo, useState } from 'react';
import {
  AccountTypeIcon,
  IconAlert,
  IconCalendar,
  IconChecklist,
  IconChevronRight,
  IconInfo,
  IconScale,
  IconWallet,
} from '../components/Icons';
import { Link, useNavigate } from 'react-router-dom';
import { AmountInput } from '../components/AmountInput';
import { Field, lastBackupAt, lastStatementCheckAt, parseAmount, signedYen, toast, useBusy, useData, yen } from '../components/ui';
import {
  addAccountSkipped,
  addRecurringSkipped,
  newId,
  removeAccountSkipped,
  removeRecurringSkipped,
  saveTx,
  useIngestMeta,
  usePendingStatements,
  useUserPrefs,
} from '../db/schema';
import {
  accountBalance,
  bankProjectedBalances,
  cardUnpaid,
  effectiveBalance,
  isBond,
  isMoney,
  nextCardPayment,
  nisaPrincipalTotal,
  pointsInvested,
} from '../domain/balance';
import { formatDate, formatMonth, monthOf, today } from '../domain/dates';
import { historyLink } from '../domain/history';
import { awaitingTrade, formatInvestMonth, nextInvest } from '../domain/invest';
import { activeUnparsedEvents, isIngestStale, pendingStatementsToRows } from '../domain/pendingStatement';
import { isComplete, lastRecurringAmount, pendingItems, type PendingItem } from '../domain/recurring';
import { checkStatement, defaultStartDate } from '../domain/statement';
import { monthSummary, unsettledReimbursables } from '../domain/summary';
import type { Tx } from '../domain/types';
import type { EntryState } from './Entry';

const BACKUP_REMIND_DAYS = 30;
/** 記録漏れチェックを前回からこの日数あけたら催促する(一度も使っていなければ出さない) */
const CHECK_REMIND_DAYS = 7;

export function Home() {
  const data = useData();
  const pendingStatements = usePendingStatements();
  const ingestMeta = useIngestMeta();
  const prefs = useUserPrefs();
  const navigate = useNavigate();
  const { busy, run } = useBusy();
  const todayDate = today();
  const month = monthOf(todayDate);
  const summary = monthSummary(data.transactions, data.incomeSources, month);
  const pending = pendingItems(data.recurrings, data.accounts, data.transactions, todayDate);
  const accounts = data.accounts.filter((a) => !a.archived);
  const money = accounts.filter(isMoney);
  const bonds = accounts.filter(isBond);
  const cards = accounts.filter((a) => a.type === 'card');
  const nisa = accounts.filter((a) => a.type === 'nisa');
  const effective = effectiveBalance(data.accounts, data.transactions);
  const nisaTotal = nisaPrincipalTotal(data.accounts, data.transactions);
  const bankProjected = bankProjectedBalances(data.accounts, data.transactions);
  // 投信のカード積立: 次の回の日程(申込締切までにポイント利用の設定を済ませるため)
  const plans = data.recurrings
    .filter((r) => r.active && r.freq === 'invest')
    .map((rec) => ({ rec, next: nextInvest(rec, data.accounts, todayDate) }))
    .filter((p) => p.next !== undefined);
  // 未確定の積立に入力したポイント利用分(予定ごと)
  const [pointsInput, setPointsInput] = useState<Record<string, string>>({});
  const unsettled = unsettledReimbursables(data.transactions).reduce((sum, t) => sum + t.amount, 0);
  // バックアップの催促: 最後の書き出し(まだなら最初の記録)から30日たったら出す
  const lastBackup = lastBackupAt();
  const backupBase =
    lastBackup ?? data.transactions.reduce<number | undefined>((min, t) => (min === undefined || t.createdAt < min ? t.createdAt : min), undefined);
  const backupDue = backupBase !== undefined && data.transactions.length > 0 && Date.now() - backupBase > BACKUP_REMIND_DAYS * 86400000;
  const lastCheck = lastStatementCheckAt();
  const checkDue = lastCheck !== undefined && Date.now() - lastCheck > CHECK_REMIND_DAYS * 86400000;
  const ingestStale = isIngestStale(ingestMeta?.lastReceivedAt, Date.now());
  const unparsedCount = useMemo(
    () => activeUnparsedEvents(ingestMeta, prefs.dismissedUnparsedHashes).length,
    [ingestMeta, prefs.dismissedUnparsedHashes],
  );
  const autoPendingCount = useMemo(() => {
    const autoRows = pendingStatementsToRows(pendingStatements, prefs.transferKeywords, todayDate);
    if (autoRows.length === 0) return 0;
    let startOverride = '';
    try {
      startOverride = localStorage.getItem('statementCheckStart') ?? '';
    } catch {
      startOverride = '';
    }
    const startDate = startOverride || defaultStartDate(data.transactions, todayDate);
    const res = checkStatement(
      { rows: autoRows, ranges: [], balances: [], errors: [] },
      { accounts: data.accounts, txs: data.transactions, startDate, pending },
    );
    return res.rows.filter((r) => r.status === 'missing' || r.status === 'unmapped').length;
  }, [pendingStatements, prefs.transferKeywords, todayDate, data.transactions, data.accounts, pending]);

  /** 毎月入力するポイント利用分。空欄は0、数でないか積立額を超えれば NaN。 */
  const enteredPoints = (item: PendingItem): number | undefined => {
    if (!item.askPoints) return item.template.points;
    const p = parseAmount(pointsInput[item.key] ?? '') ?? 0;
    return Number.isNaN(p) || p < 0 || p > (item.template.amount ?? 0) ? NaN : p || undefined;
  };

  const pendingTx = (item: PendingItem): Partial<Tx> => {
    const points = enteredPoints(item);
    return {
      ...item.template,
      ...(item.askPoints && !Number.isNaN(points) ? { points } : {}),
      date: item.date,
      recurringId: item.recurringId,
      recurringDate: item.recurringDate,
    };
  };

  const confirm = async (item: PendingItem) => {
    if (Number.isNaN(enteredPoints(item))) {
      toast('ポイント利用分は0以上、積立額以下の整数で入力してください', 'error');
      return;
    }
    // 全額ポイントの積立は移動元なし
    await saveTx({ ...(pendingTx(item) as Tx), accountId: item.template.accountId ?? '', id: newId(), createdAt: Date.now() });
    toast(`「${item.name}」を記録しました`);
  };

  // 金額を決めていない予定は、前回確定した金額を入力欄の初期値にする(1タップ確定はさせず、必ず確認してもらう)
  const previousAmount = (item: PendingItem) =>
    item.template.amount ? undefined : lastRecurringAmount(data.transactions, item.recurringId);

  const edit = (item: PendingItem) => {
    const previous = previousAmount(item);
    const state: EntryState = {
      initial: previous !== undefined ? { ...pendingTx(item), amount: previous } : pendingTx(item),
      title: `${item.name}の確定`,
      hint: previous !== undefined ? `前回の金額 ${yen(previous)} を入れてあります。今回の金額に直してから記録してください。` : undefined,
    };
    navigate('/entry', { state });
  };

  const skip = async (item: PendingItem) => {
    if (!window.confirm(`${formatDate(item.date)}の「${item.name}」をスキップしますか？`)) return;
    if (item.cardId) {
      const cardId = item.cardId;
      const recurringDate = item.recurringDate;
      await addAccountSkipped(cardId, recurringDate);
      toast('スキップしました', 'ok', {
        label: '元に戻す',
        onClick: async () => {
          await removeAccountSkipped(cardId, recurringDate);
          toast('スキップを取り消しました');
        },
      });
    } else {
      const recurringId = item.recurringId;
      const recurringDate = item.recurringDate;
      await addRecurringSkipped(recurringId, recurringDate);
      toast('スキップしました', 'ok', {
        label: '元に戻す',
        onClick: async () => {
          await removeRecurringSkipped(recurringId, recurringDate);
          toast('スキップを取り消しました');
        },
      });
    }
  };

  return (
    <>
      <div className="page-header">
        <h1>{formatMonth(month)}の収支</h1>
        <span className="page-subtitle num">{formatDate(todayDate)}</span>
      </div>
      <div className="pc-grid">
        <div>
          {/* カードや国債がなければ残高の合計と同じ額になるので出さない */}
          {(money.length > 0 || bonds.length > 0) && (cards.length > 0 || bonds.length > 0) && (
            <div className="hero-card">
              <div className="hero-label">実質残高</div>
              <div className={`hero-amount${effective.net < 0 ? ' is-negative' : ''}`}>{yen(effective.net)}</div>
              <div className={`hero-breakdown${bonds.length > 0 && cards.length > 0 ? ' hero-breakdown--3' : ''}`}>
                <div>
                  <div className="hero-metric-label">{bonds.length > 0 ? '預金・IC・QR' : '残高の合計'}</div>
                  <div className="hero-metric-value">{yen(effective.money)}</div>
                </div>
                {bonds.length > 0 && (
                  <div>
                    <div className="hero-metric-label">国債(元本)</div>
                    <div className="hero-metric-value">{yen(effective.bond)}</div>
                  </div>
                )}
                {cards.length > 0 && (
                  <div>
                    <div className="hero-metric-label">カードの未払い</div>
                    <div className="hero-metric-value">−{yen(effective.unpaid)}</div>
                  </div>
                )}
              </div>
              <details className="hero-fold">
                <summary>{nisa.length > 0 ? 'NISA積立累計を含む合計・補足' : '計算の補足'}</summary>
                <div className="hero-fold-body">
                  {nisa.length > 0 && (
                    <div className="hero-fold-total">
                      <div>
                        <div className="hero-metric-label">NISA積立累計を含む合計</div>
                        <div className="hero-fold-total-sub num">
                          実質残高 {yen(effective.net)} ＋ NISA積立累計 {yen(nisaTotal)}
                        </div>
                      </div>
                      <div className="hero-fold-total-value">{yen(effective.net + nisaTotal)}</div>
                    </div>
                  )}
                  <div className="hero-footnote">
                    {bonds.length > 0 ? '国債は元本を含みます。NISAと現金は実質残高に含みません。' : 'NISAと現金は実質残高に含みません。'}
                    {nisa.length > 0 && ' NISAは評価額(時価)ではなく積立累計です。'}
                  </div>
                </div>
              </details>
            </div>
          )}

          <div className="card">
            <div className="summary">
              <div>
                <div className="label">収入</div>
                <div className="value income">{yen(summary.income)}</div>
              </div>
              <div>
                <div className="label">支出</div>
                <div className="value expense">{yen(summary.expense)}</div>
              </div>
              <div>
                <div className="label">収支</div>
                <div className={`value ${summary.net < 0 ? 'expense' : ''}`}>{signedYen(summary.net)}</div>
              </div>
            </div>
            {(summary.adjustment !== 0 || summary.reimbursementDiff !== 0) && (
              <div className="sub" style={{ marginTop: 10 }}>
                収支には{summary.adjustment !== 0 && ` 不明金 ${signedYen(summary.adjustment)}`}
                {summary.reimbursementDiff !== 0 && ` 立替精算の差額 ${signedYen(summary.reimbursementDiff)}`} を含みます
              </div>
            )}
          </div>

          {ingestStale && (
            <div className="notice notice--danger" role="alert">
              <span className="notice-icon">
                <IconAlert size={18} />
              </span>
              <div className="notice-body">
                カード利用通知の自動取り込みが54時間以上届いていません。
                <Link to="/settings/check">記録漏れチェック</Link>で受信状況を確認してください。
              </div>
            </div>
          )}

          {unparsedCount > 0 && (
            <div className="notice notice--danger" role="alert">
              <span className="notice-icon">
                <IconAlert size={18} />
              </span>
              <div className="notice-body">
                読み取れなかったカード通知メールが {unparsedCount} 件あります。
                <Link to="/settings/check">記録漏れチェック</Link>で確認してください。
              </div>
            </div>
          )}

          {autoPendingCount > 0 && (
            <div className="notice notice--info">
              <span className="notice-icon">
                <IconInfo size={18} />
              </span>
              <div className="notice-body">
                自動取り込みの確認待ち明細が {autoPendingCount} 件あります。
                <Link to="/settings/check">記録漏れチェック</Link>から内容を確認して記録できます。
              </div>
            </div>
          )}

          {backupDue && (
            <div className="notice">
              <span className="notice-icon">
                <IconInfo size={18} />
              </span>
              <div className="notice-body">
                {lastBackup ? `バックアップを${BACKUP_REMIND_DAYS}日以上書き出していません。` : 'まだバックアップを書き出していません。'}
                念のため<Link to="/settings/backup">設定 → バックアップ</Link>から手元にも保管してください。
              </div>
            </div>
          )}

          {checkDue && (
            <div className="notice">
              <span className="notice-icon">
                <IconInfo size={18} />
              </span>
              <div className="notice-body">
                前回の記録漏れチェックから{CHECK_REMIND_DAYS}日以上たちました。
                <Link to="/settings/check">記録漏れチェック</Link>で明細と突き合わせてください。
              </div>
            </div>
          )}

          {money.length === 0 && bonds.length === 0 && (
            <div className="notice">
              <span className="notice-icon">
                <IconInfo size={18} />
              </span>
              <div className="notice-body">
                銀行口座・交通系IC・QR決済がまだ登録されていません。<Link to="/settings/accounts">設定 → 口座・カード</Link>
                から登録すると残高を管理できます。
              </div>
            </div>
          )}

          {pending.length > 0 && (
            <>
              <h2>未確定の予定</h2>
              <div className="card flush">
                {pending.map((item) => (
                  <div className="row" key={item.key} style={{ alignItems: 'flex-start' }}>
                    <div className="main">
                      <div className="title">
                        {item.name}
                        {item.invest && `(${formatInvestMonth(item.invest.month)})`}
                      </div>
                      <div className="sub num">
                        {formatDate(item.date)}
                        {item.invest && ' カード利用'}・
                        {item.template.amount
                          ? yen(item.template.amount)
                          : previousAmount(item) !== undefined
                            ? `金額未定(前回 ${yen(previousAmount(item)!)})`
                            : '金額未設定'}
                      </div>
                      {item.invest && <div className="sub">約定 {formatDate(item.invest.tradeDate)}予定</div>}
                      {item.askPoints && isComplete(item.template) && (
                        <div style={{ marginTop: 8 }}>
                          <Field label="うちポイント利用分(使っていなければ空欄)">
                            <AmountInput
                              value={pointsInput[item.key] ?? ''}
                              onChange={(v) => setPointsInput((prev) => ({ ...prev, [item.key]: v }))}
                              placeholder="0"
                            />
                          </Field>
                        </div>
                      )}
                      <div className="actions" style={{ marginTop: 8 }}>
                        {isComplete(item.template) && (
                          <button type="button" className="btn small primary" disabled={busy} onClick={() => void run(() => confirm(item))}>
                            確定
                          </button>
                        )}
                        <button type="button" className="btn small" onClick={() => edit(item)}>
                          {isComplete(item.template) ? '修正して確定' : '入力して確定'}
                        </button>
                        <button type="button" className="btn small" disabled={busy} onClick={() => void run(() => skip(item))}>
                          スキップ
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}

          {data.quickButtons.length > 0 && (
            <>
              <h2>クイック入力</h2>
              <div className="quick">
                {data.quickButtons.map((q) => (
                  <button
                    type="button"
                    key={q.id}
                    className="btn"
                    onClick={() => navigate('/entry', { state: { initial: q.template, title: q.label } satisfies EntryState })}
                  >
                    <span>{q.label}</span>
                    <span className="quick-meta">{q.template.amount !== undefined ? yen(q.template.amount) : '金額を入力'}</span>
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        <div>
          {money.length > 0 && (
            <>
              <h2>残高</h2>
              <div className="card flush">
                {money.map((a) => (
                  <button type="button" className="row" key={a.id} onClick={() => navigate(historyLink({ accountId: a.id }))}>
                    <span className="row-icon">
                      <AccountTypeIcon type={a.type} size={17} />
                    </span>
                    <div className="main title">{a.name}</div>
                    <div className="row-trailing">
                      <span className="num amount-val">{yen(accountBalance(a, data.transactions))}</span>
                      <IconChevronRight size={15} className="row-chevron" />
                    </div>
                  </button>
                ))}
                <div className="row total-row">
                  <div className="main sub">合計</div>
                  <div className="num amount-val">{yen(effective.money)}</div>
                </div>
              </div>
              {bankProjected.banks.length > 0 && cards.length > 0 && (
                <details className="card flush fold">
                  <summary>カード未払い差引後の銀行残高(見込み)</summary>
                  {bankProjected.banks.map((b) => (
                    <button
                      type="button"
                      className="row"
                      key={b.bank.id}
                      onClick={() => navigate(historyLink({ accountId: b.bank.id }))}
                    >
                      <span className="row-icon">
                        <AccountTypeIcon type={b.bank.type} size={17} />
                      </span>
                      <div className="main">
                        <div className="title">{b.bank.name}</div>
                        <div className="sub">
                          {b.cards.length > 0 ? (
                            <>
                              <span className="num">残高 {yen(b.balance)}</span> <span className="num">− 未払い {yen(b.unpaid)}</span>
                            </>
                          ) : (
                            '引落設定のカードなし'
                          )}
                        </div>
                        {b.cards.length > 0 && (
                          <div className="sub">{b.cards.map((c) => `${c.card.name} ${yen(c.unpaid)}`).join('・')}</div>
                        )}
                      </div>
                      <div className="row-trailing">
                        <span className={`num amount-val${b.projected < 0 ? ' expense' : ''}`}>{yen(b.projected)}</span>
                        <IconChevronRight size={15} className="row-chevron" />
                      </div>
                    </button>
                  ))}
                  {bankProjected.unassignedCards.length > 0 && (
                    <div className="row">
                      <div className="main sub">
                        引落口座が未設定のカード({bankProjected.unassignedCards.map((c) => `${c.card.name} ${yen(c.unpaid)}`).join('・')})は差し引いていません。
                        <Link to="/settings/accounts">設定 → 口座・カード</Link>で引落口座を設定できます。
                      </div>
                    </div>
                  )}
                </details>
              )}
            </>
          )}

          {bonds.length > 0 && (
            <>
              <h2>国債</h2>
              <div className="card flush">
                {bonds.map((a) => (
                  <button type="button" className="row" key={a.id} onClick={() => navigate(historyLink({ accountId: a.id }))}>
                    <span className="row-icon">
                      <AccountTypeIcon type={a.type} size={17} />
                    </span>
                    <div className="main">
                      <div className="title">{a.name}</div>
                      <div className="sub">元本(実質残高に含む)</div>
                    </div>
                    <div className="row-trailing">
                      <span className="num amount-val">{yen(accountBalance(a, data.transactions))}</span>
                      <IconChevronRight size={15} className="row-chevron" />
                    </div>
                  </button>
                ))}
                {bonds.length > 1 && (
                  <div className="row total-row">
                    <div className="main sub">合計</div>
                    <div className="num amount-val">{yen(effective.bond)}</div>
                  </div>
                )}
              </div>
            </>
          )}

          {cards.length > 0 && (
            <>
              <h2>クレジットカード</h2>
              <div className="card flush">
                {cards.map((card) => {
                  const next = nextCardPayment(card, data.transactions, todayDate);
                  return (
                    <button type="button" className="row" key={card.id} onClick={() => navigate(historyLink({ accountId: card.id }))}>
                      <span className="row-icon">
                        <AccountTypeIcon type={card.type} size={17} />
                      </span>
                      <div className="main">
                        <div className="title">{card.name}</div>
                        <div className="sub num">
                          {!card.closingDay || !card.paymentDay
                            ? '締め日・引落日が未設定'
                            : next
                              ? `次回引落 ${formatDate(next.paymentDate)} ${yen(next.amount)}`
                              : '引落予定なし'}
                        </div>
                      </div>
                      <div className="row-trailing">
                        <div style={{ textAlign: 'right' }}>
                          <div className="sub" style={{ fontSize: '0.72rem' }}>
                            未払い
                          </div>
                          <div className="num amount-val">{yen(cardUnpaid(card, data.transactions))}</div>
                        </div>
                        <IconChevronRight size={15} className="row-chevron" />
                      </div>
                    </button>
                  );
                })}
              </div>
            </>
          )}

          {(nisa.length > 0 || plans.length > 0 || unsettled > 0) && (
            <>
              <h2>その他</h2>
              <div className="card flush">
                {nisa.map((a) => {
                  const points = pointsInvested(a, data.transactions);
                  const waiting = awaitingTrade(a.id, data.recurrings, data.accounts, data.transactions, todayDate);
                  return (
                    <button type="button" className="row" key={a.id} onClick={() => navigate(historyLink({ accountId: a.id }))}>
                      <span className="row-icon">
                        <AccountTypeIcon type={a.type} size={17} />
                      </span>
                      <div className="main">
                        <div className="title">{a.name}</div>
                        <div className="sub num">積立累計{points > 0 && `(うちポイント ${yen(points)})`}</div>
                        {waiting.firstTrade && (
                          <div className="sub num">
                            うち約定待ち {yen(waiting.amount)}({formatDate(waiting.firstTrade)}約定予定)
                          </div>
                        )}
                      </div>
                      <div className="row-trailing">
                        <span className="num amount-val">{yen(accountBalance(a, data.transactions))}</span>
                        <IconChevronRight size={15} className="row-chevron" />
                      </div>
                    </button>
                  );
                })}
                {plans.map(({ rec, next }) => (
                  <Link className="row" key={rec.id} to="/settings/recurrings">
                    <span className="row-icon">
                      <IconCalendar size={17} />
                    </span>
                    <div className="main">
                      <div className="title">
                        {rec.name}・次は{formatInvestMonth(next!.month)}
                      </div>
                      <div className="sub">
                        申込締切 {formatDate(next!.deadline)}・ポイント減算 {formatDate(next!.pointsDate)}・カード利用 {formatDate(next!.chargeDate)}
                      </div>
                      <div className="sub">
                        約定 {formatDate(next!.tradeDate)}予定{next!.paymentDate && `・カード引落 ${formatDate(next!.paymentDate)}`}
                      </div>
                    </div>
                    <div className="row-trailing">
                      {rec.template.amount !== undefined && <span className="num amount-val">{yen(rec.template.amount)}</span>}
                      <IconChevronRight size={15} className="row-chevron" />
                    </div>
                  </Link>
                ))}
                {unsettled > 0 && (
                  <Link className="row" to="/reports">
                    <span className="row-icon">
                      <IconWallet size={17} />
                    </span>
                    <div className="main">
                      <div className="title">精算待ちの立替</div>
                      <div className="sub">出張費など、まだ入金されていない分</div>
                    </div>
                    <div className="row-trailing">
                      <span className="num amount-val">{yen(unsettled)}</span>
                      <IconChevronRight size={15} className="row-chevron" />
                    </div>
                  </Link>
                )}
              </div>
            </>
          )}

          <div className="actions">
            <Link className="btn small" to="/settings/check">
              <IconChecklist size={16} />
              <span>記録漏れをチェック</span>
            </Link>
            <Link className="btn small" to="/settings/reconcile">
              <IconScale size={16} />
              <span>残高を照合する</span>
            </Link>
          </div>
        </div>
      </div>
    </>
  );
}
