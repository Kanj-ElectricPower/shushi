import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { IconAlert, IconUpload } from '../components/Icons';
import { Field, Select, markStatementCheck, nameOf, signedYen, toast, useBusy, useData, yen } from '../components/ui';
import {
  addStatementIgnored,
  db,
  dismissUnparsedHashes,
  newId,
  removeStatementIgnored,
  saveBulkApprovedTxs,
  saveTransferKeywords,
  setPendingStatementStatus,
  useIngestMeta,
  usePendingStatements,
  useUserPrefs,
} from '../db/schema';
import { txEffect } from '../domain/balance';
import { addDays, formatDate, today } from '../domain/dates';
import {
  activeUnparsedEvents,
  isIngestStale,
  pendingStatementsToRows,
} from '../domain/pendingStatement';
import { pendingItems } from '../domain/recurring';
import {
  ROW_TYPE_LABEL,
  accountForLabel,
  checkStatement,
  counterpartAccount,
  defaultStartDate,
  filterVisibleStatementRows,
  guessCategory,
  ignoredAtKey,
  normalizeLabel,
  parseStatement,
  refundCandidates,
  type RowResult,
} from '../domain/statement';
import {
  buildBulkCommitEntries,
  evaluateBulkApproval,
  summarizeBulkApproval,
  type BulkApprovalItem,
} from '../domain/statementBulk';
import {
  decodeStatementFile,
  fileRange,
  importedRows,
  readStatementCsv,
  sameFileRows,
  type FileStatementRow,
  type ImportedStatementFile,
  type StatementFileColumns,
  type StatementFileError,
  type StatementFileResult,
} from '../domain/statementFile';
import { bookedDate, refundableAmount } from '../domain/summary';
import type { Tx } from '../domain/types';
import type { EntryState } from './Entry';
import { txTitle } from './History';

/*
 * 記録漏れチェックの画面。自動取り込みしたカード利用通知、貼り付けたテキスト、
 * カード会社の明細ファイル(CSV)をこの端末の中で記録と突き合わせる。
 * 貼り付けたテキストと読み込んだファイルは、記録を入力して戻ってきたときのために端末に覚えておく。
 */

const TEXT_KEY = 'statementCheckText';
const START_KEY = 'statementCheckStart';
/** 無視した明細の覚えは、この日数より前の明細の分を捨てる */
const IGNORE_KEEP_DAYS = 400;
const FILES_KEY = 'statementCheckFiles';
const LAYOUTS_KEY = 'statementCheckFileLayouts';
const IGNORED_AT_KEY = 'statementCheckIgnoredAt';
/** 覚えておく明細ファイルの数(古いものから外す) */
const MAX_FILES = 12;

function formatDateTime(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const mo = d.getMonth() + 1;
  const day = d.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${y}/${mo}/${day} ${hh}:${mm}`;
}

function readStored(key: string): string {
  try {
    return localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}

function store(key: string, value: string) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // 覚えられなくても、開いている間のチェックには影響しない
  }
}

function readJson(key: string): unknown {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

/** 覚えておいた明細ファイル。形の崩れたものは捨てる */
function readFiles(): ImportedStatementFile[] {
  const value = readJson(FILES_KEY);
  return Array.isArray(value)
    ? value.filter((f): f is ImportedStatementFile => !!f && typeof f.id === 'string' && typeof f.accountId === 'string' && Array.isArray(f.rows))
    : [];
}

/** 明細ファイルの形(見出しの並び)ごとに、前に選んだ口座 */
function readLayouts(): Record<string, string> {
  const value = readJson(LAYOUTS_KEY);
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, string>) : {};
}

/** 明細ファイル・テキスト由来の無視日時(ms)マップ */
function readIgnoredAt(): Record<string, number> {
  const value = readJson(IGNORED_AT_KEY);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

function describeFile(rows: FileStatementRow[]): string {
  const range = fileRange(rows);
  return `${rows.length}件${range ? `(${formatDate(range.from)}〜${formatDate(range.to)})` : ''}`;
}

const describeColumns = (c: StatementFileColumns) =>
  `日付「${c.date}」・利用先「${c.description ?? 'なし'}」・金額「${c.amount}」${c.refund ? `・払戻「${c.refund}」` : ''}`;

/** 口座の残高への影響を、出ていくものは支出の色、入るものは収入の色で出す。 */
function Amount({ value }: { value: number }) {
  return <div className={`num amount-val ${value < 0 ? 'expense' : 'income'}`}>{signedYen(value)}</div>;
}

function rowTypeBadgeClass(type: RowResult['row']['type']): string {
  switch (type) {
    case 'transfer':
    case 'charge':
      return 'badge badge--accent';
    case 'refund':
    case 'deposit':
      return 'badge badge--income';
    default:
      return 'badge badge--neutral';
  }
}

function RowHead({ r }: { r: RowResult }) {
  return (
    <>
      <div className="title">
        {formatDate(r.row.date)} {r.row.label}
        <span className={rowTypeBadgeClass(r.row.type)}>{ROW_TYPE_LABEL[r.row.type]}</span>
        {r.row.stage === 'preliminary' && <span className="badge">速報</span>}
        {r.row.stalePreliminary && <span className="badge badge--danger">取消か金額変更の可能性</span>}
      </div>
      <div className="sub title">
        {r.row.description || (r.row.stage === 'preliminary' ? '(店名は確報で反映されます)' : '(内容の記載なし)')}
      </div>
      {r.row.receivedDate && r.row.type === 'refund' && (
        <div className="sub">
          受信日 {formatDate(r.row.receivedDate)}・元の利用日 {formatDate(r.row.date)}
        </div>
      )}
      {r.row.preliminaryDate && r.row.preliminaryDate !== r.row.date && (
        <div className="sub">速報時の利用日 {formatDate(r.row.preliminaryDate)}</div>
      )}
    </>
  );
}

export function StatementCheckSection() {
  const data = useData();
  const pendingStatements = usePendingStatements();
  const ingestMeta = useIngestMeta();
  const prefs = useUserPrefs();
  const navigate = useNavigate();
  const { busy, run } = useBusy();
  const todayDate = today();
  const [text, setText] = useState(() => readStored(TEXT_KEY));
  const [startOverride, setStartOverride] = useState(() => readStored(START_KEY));
  const [refundLine, setRefundLine] = useState<number>();
  const [files, setFiles] = useState(readFiles);
  const [pendingFile, setPendingFile] = useState<{ name: string; result: StatementFileResult }>();
  const [fileError, setFileError] = useState<{ name: string; error: StatementFileError }>();
  const [dragging, setDragging] = useState(false);
  const [keywordInput, setKeywordInput] = useState('');
  const [selectedLines, setSelectedLines] = useState<Set<number>>(() => new Set());
  const [confirmingBulk, setConfirmingBulk] = useState(false);
  const [ignoredAtMap, setIgnoredAtMap] = useState<Record<string, number>>(readIgnoredAt);
  const fileInput = useRef<HTMLInputElement>(null);
  const parsedText = useMemo(() => parseStatement(text), [text]);
  const autoRows = useMemo(
    () => pendingStatementsToRows(pendingStatements, prefs.transferKeywords, todayDate),
    [pendingStatements, prefs.transferKeywords, todayDate],
  );
  const parsed = useMemo(
    () => ({ ...parsedText, rows: [...parsedText.rows, ...autoRows, ...importedRows(files, data.accounts)] }),
    [parsedText, autoRows, files, data.accounts],
  );
  const startDate = startOverride || defaultStartDate(data.transactions, todayDate);
  const result = checkStatement(parsed, {
    accounts: data.accounts,
    txs: data.transactions,
    startDate,
    pending: pendingItems(data.recurrings, data.accounts, data.transactions, todayDate),
  });
  const ingestStale = isIngestStale(ingestMeta?.lastReceivedAt, Date.now());
  const unparsedList = useMemo(
    () => activeUnparsedEvents(ingestMeta, prefs.dismissedUnparsedHashes),
    [ingestMeta, prefs.dismissedUnparsedHashes],
  );
  const txById = new Map(data.transactions.map((t) => [t.id, t]));
  const accountName = (id?: string) => nameOf(data.accounts, id);
  const visibleRows = filterVisibleStatementRows(result.rows, todayDate, ignoredAtMap);
  const rowsWith = (status: RowResult['status']) => visibleRows.filter((r) => r.status === status);
  const missing = rowsWith('missing').sort((a, b) => a.row.date.localeCompare(b.row.date) || a.row.line - b.row.line);
  const matched = rowsWith('matched');
  const ignored = rowsWith('ignored');
  const beforeStart = rowsWith('beforeStart');
  const unmappedRows = rowsWith('unmapped');

  const bulkMap = new Map<number, BulkApprovalItem>();
  const bulkEligible: BulkApprovalItem[] = [];
  const bulkCtx = { accounts: data.accounts, categories: data.categories, txs: data.transactions };
  for (const r of missing) {
    const item = evaluateBulkApproval(r, result.rows, bulkCtx);
    if (item) {
      bulkMap.set(r.row.line, item);
      bulkEligible.push(item);
    }
  }
  const selectedBulkItems = bulkEligible.filter((item) => selectedLines.has(item.row.row.line));
  const allBulkSelected = bulkEligible.length > 0 && selectedBulkItems.length === bulkEligible.length;

  const toggleBulkLine = (line: number) => {
    setConfirmingBulk(false);
    setSelectedLines((prev) => {
      const next = new Set(prev);
      if (next.has(line)) next.delete(line);
      else next.add(line);
      return next;
    });
  };

  const toggleAllBulk = () => {
    setConfirmingBulk(false);
    if (allBulkSelected) {
      setSelectedLines(new Set());
    } else {
      setSelectedLines(new Set(bulkEligible.map((item) => item.row.row.line)));
    }
  };

  const commitBulkApproval = async () => {
    if (selectedBulkItems.length === 0) return;
    const { entries, mergedPairs } = buildBulkCommitEntries(selectedBulkItems, newId, Date.now());
    await saveBulkApprovedTxs(entries);
    markStatementCheck();
    setSelectedLines(new Set());
    setConfirmingBulk(false);
    toast(
      mergedPairs > 0
        ? `${entries.length}件を登録しました（振替とチャージの重複 ${mergedPairs}組を統合）`
        : `${entries.length}件を登録しました`,
    );
  };

  // 貼り付け・自動取り込みの支払元のうち、どの口座か決まっていないもの(明細ファイルは読み込むときに口座を選ぶ)
  const labels = [
    ...new Map(
      [...parsedText.rows, ...autoRows, ...parsedText.ranges, ...parsedText.balances].map((x) => [normalizeLabel(x.label), x.label]),
    ).values(),
  ];
  const unmapped = labels.filter((l) => !accountForLabel(l, data.accounts));
  const labeled = data.accounts.filter((a) => a.statementLabel);
  const mappable = data.accounts
    .filter((a) => !a.archived && a.type !== 'nisa' && a.type !== 'cash')
    .map((a) => ({ id: a.id, name: a.statementLabel ? `${a.name}(今は「${a.statementLabel}」)` : a.name }));
  const importable = data.accounts.filter((a) => !a.archived && a.type !== 'nisa' && a.type !== 'cash').map((a) => ({ id: a.id, name: a.name }));
  // 使わなくなった口座のファイルも、今の口座を選択肢に残す
  const fileOptions = (accountId: string) =>
    importable.some((a) => a.id === accountId)
      ? importable
      : [...importable, ...data.accounts.filter((a) => a.id === accountId).map((a) => ({ id: a.id, name: a.name }))];

  const changeText = (next: string) => {
    setText(next);
    setRefundLine(undefined);
    store(TEXT_KEY, next);
    if (parseStatement(next).rows.length > 0) markStatementCheck();
  };

  const paste = async () => {
    try {
      const clip = await navigator.clipboard.readText();
      if (!clip.trim()) return toast('クリップボードが空です。Claudeの出力をコピーしてから押してください。', 'warn');
      changeText(clip);
    } catch {
      toast('貼り付けできませんでした。入力欄を長押しして貼り付けてください。', 'warn');
    }
  };

  const saveFiles = (next: ImportedStatementFile[]) => {
    setFiles(next);
    setRefundLine(undefined);
    store(FILES_KEY, next.length > 0 ? JSON.stringify(next) : '');
  };

  const rememberLayout = (layout: string, accountId: string) => store(LAYOUTS_KEY, JSON.stringify({ ...readLayouts(), [layout]: accountId }));

  const addFile = (name: string, result: StatementFileResult, accountId: string, remembered: boolean) => {
    const entry: ImportedStatementFile = {
      id: newId(),
      name,
      accountId,
      layout: result.layout,
      importedAt: Date.now(),
      rows: result.rows,
      ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    };
    // 同じ明細のファイルを読み直したときは置き換える
    saveFiles([...files.filter((f) => !sameFileRows(f.rows, result.rows)), entry].slice(-MAX_FILES));
    rememberLayout(result.layout, accountId);
    setPendingFile(undefined);
    markStatementCheck();
    toast(
      `「${name}」を${accountName(accountId)}の明細として読み込みました(${result.rows.length}件)。${remembered ? '口座は「読み込んだ明細ファイル」で変えられます。' : ''}`,
    );
  };

  const isPdfFile = (file: File, bytes: Uint8Array) =>
    file.name.toLowerCase().endsWith('.pdf') ||
    file.type === 'application/pdf' ||
    (bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d);

  const readFileList = async (list: FileList | File[]) => {
    const incoming = Array.from(list);
    if (incoming.length === 0) return;
    setPendingFile(undefined);
    setFileError(undefined);
    let current = files;
    const layouts = readLayouts();
    let addedCount = 0;
    let lastAdded: { name: string; accountId: string; rows: number } | undefined;

    for (const file of incoming) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let result: StatementFileResult | StatementFileError;
      if (isPdfFile(file, bytes)) {
        const { readSuicaPdf } = await import('../domain/suicaPdf');
        result = await readSuicaPdf(bytes, todayDate);
      } else {
        result = readStatementCsv(decodeStatementFile(bytes), todayDate);
      }
      if ('error' in result) {
        if (addedCount > 0) saveFiles(current);
        setFileError({ name: file.name, error: result });
        return;
      }
      const remembered = layouts[result.layout];
      if (remembered && importable.some((a) => a.id === remembered)) {
        const entry: ImportedStatementFile = {
          id: newId(),
          name: file.name,
          accountId: remembered,
          layout: result.layout,
          importedAt: Date.now(),
          rows: result.rows,
          ...(result.warnings && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
        };
        current = [...current.filter((f) => !sameFileRows(f.rows, result.rows)), entry].slice(-MAX_FILES);
        addedCount += 1;
        lastAdded = { name: file.name, accountId: remembered, rows: result.rows.length };
      } else {
        if (addedCount > 0) saveFiles(current);
        setPendingFile({ name: file.name, result });
        return;
      }
    }

    if (addedCount > 0) {
      saveFiles(current);
      markStatementCheck();
      if (addedCount === 1 && lastAdded) {
        toast(
          `「${lastAdded.name}」を${accountName(lastAdded.accountId)}の明細として読み込みました(${lastAdded.rows}件)。口座は「読み込んだ明細ファイル」で変えられます。`,
        );
      } else {
        toast(`${addedCount}件の明細ファイルを読み込みました。`);
      }
    }
  };

  const changeFileAccount = (id: string, accountId: string) => {
    const target = files.find((f) => f.id === id);
    if (!accountId || !target) return;
    saveFiles(files.map((f) => (f.id === id ? { ...f, accountId } : f)));
    rememberLayout(target.layout, accountId);
  };

  const changeStart = (value: string) => {
    setStartOverride(value);
    store(START_KEY, value);
  };

  const assign = async (label: string, accountId: string) => {
    if (!accountId) return;
    await db.accounts.update(accountId, { statementLabel: label });
    toast(`「${label}」の明細を「${accountName(accountId)}」として扱います`);
  };

  const saveIgnoredAt = (next: Record<string, number>) => {
    const expireBefore = Date.now() - IGNORE_KEEP_DAYS * 86400000;
    const pruned: Record<string, number> = {};
    for (const [k, v] of Object.entries(next)) {
      if (v >= expireBefore) pruned[k] = v;
    }
    setIgnoredAtMap(pruned);
    store(IGNORED_AT_KEY, Object.keys(pruned).length > 0 ? JSON.stringify(pruned) : '');
  };

  const ignore = async (r: RowResult) => {
    if (r.row.pendingStatementId) {
      await setPendingStatementStatus(r.row.pendingStatementId, 'ignored');
      toast('無視しました。下の「無視した明細」から戻せます。');
      return;
    }
    const account = data.accounts.find((a) => a.id === r.accountId);
    if (!account) return;
    const cutoff = addDays(todayDate, -IGNORE_KEEP_DAYS);
    const hasExpired = (account.statementIgnored ?? []).some((k) => k < cutoff);
    if (hasExpired) {
      const kept = (account.statementIgnored ?? []).filter((k) => k >= cutoff && k !== r.key);
      await db.accounts.update(account.id, { statementIgnored: [...kept, r.key] });
    } else {
      await addStatementIgnored(account.id, r.key);
    }
    saveIgnoredAt({ ...ignoredAtMap, [ignoredAtKey(account.id, r.key)]: Date.now() });
    toast('無視しました。下の「無視した明細」から戻せます。');
  };

  const unignore = async (r: RowResult) => {
    if (r.row.pendingStatementId) {
      await setPendingStatementStatus(r.row.pendingStatementId, 'pending');
      return;
    }
    const account = data.accounts.find((a) => a.id === r.accountId);
    if (!account) return;
    await removeStatementIgnored(account.id, r.key);
    const key = ignoredAtKey(account.id, r.key);
    if (key in ignoredAtMap) {
      const next = { ...ignoredAtMap };
      delete next[key];
      saveIgnoredAt(next);
    }
  };

  const addTransferKeyword = async () => {
    const trimmed = keywordInput.trim();
    if (!trimmed) return;
    if (prefs.transferKeywords.some((k) => normalizeLabel(k) === normalizeLabel(trimmed))) {
      setKeywordInput('');
      return;
    }
    await saveTransferKeywords([...prefs.transferKeywords, trimmed]);
    setKeywordInput('');
    toast(`振替の判定語に「${trimmed}」を追加しました`);
  };

  const removeTransferKeyword = async (kw: string) => {
    await saveTransferKeywords(prefs.transferKeywords.filter((k) => k !== kw));
    toast(`「${kw}」を外しました`);
  };

  const hintOf = (r: RowResult) => {
    const dateText =
      r.row.type === 'refund' && r.row.receivedDate
        ? `受信日 ${formatDate(r.row.receivedDate)}（元の利用日 ${formatDate(r.row.date)}）`
        : formatDate(r.row.date);
    return `明細: ${r.row.label} ${dateText} ${yen(r.row.amount)}(${ROW_TYPE_LABEL[r.row.type]})${r.row.description ? ` ${r.row.description}` : ''}`;
  };

  const open = (initial: Partial<Tx>, title: string, r: RowResult) =>
    navigate('/entry', {
      state: {
        initial,
        title,
        hint: hintOf(r),
        pendingStatementId: r.row.pendingStatementId,
      } satisfies EntryState,
    });

  const record = (r: RowResult) => {
    const base = { date: r.row.date, amount: r.row.amount, memo: r.row.description || undefined };
    switch (r.row.type) {
      case 'use':
        return open(
          {
            kind: 'expense',
            accountId: r.accountId,
            ...base,
            ...guessCategory(r.row, data.accounts.find((a) => a.id === r.accountId), data.transactions, data.categories),
          },
          '記録漏れの入力',
          r,
        );
      case 'transfer':
        return open({ kind: 'transfer', accountId: r.accountId, toAccountId: counterpartAccount(r, result.rows, data.accounts), ...base }, '記録漏れの入力', r);
      case 'charge':
        return open({ kind: 'transfer', accountId: counterpartAccount(r, result.rows, data.accounts), toAccountId: r.accountId, ...base }, '記録漏れの入力', r);
      case 'deposit':
        return open({ kind: 'income', accountId: r.accountId, ...base }, '記録漏れの入力', r);
      case 'refund':
        return setRefundLine(refundLine === r.row.line ? undefined : r.row.line);
    }
  };

  const recordRefund = (r: RowResult, origin: Tx) =>
    open(
      {
        kind: 'expense',
        refundOf: origin.id,
        accountId: r.accountId,
        categoryId: origin.categoryId,
        tagId: origin.tagId,
        amount: r.row.amount,
        date: r.row.receivedDate ?? r.row.date,
        // 最初は元の支出と同じ月から差し引く(返金の入力画面と同じ)
        useDate: bookedDate(origin),
      },
      '返金の記録',
      r,
    );

  const confirmPending = (r: RowResult) => {
    const p = r.pending!;
    const t = p.template;
    // ポイント利用分を毎回入力する積立は、積立額と明細の額(移動元から出た額)の差をポイント利用分にする
    const points = p.askPoints && t.amount && t.accountId === r.accountId ? t.amount - r.row.amount || undefined : t.points;
    open(
      { ...t, amount: t.amount ?? r.row.amount, points, date: r.row.date, recurringId: p.recurringId, recurringDate: p.recurringDate },
      `${p.name}の確定`,
      r,
    );
  };

  const describeTx = (t: Tx) =>
    [formatDate(t.date), txTitle(t, data), t.kind === 'transfer' ? '' : accountName(t.accountId), yen(t.amount), t.memo].filter(Boolean).join(' ');

  const matchNote = (r: RowResult) => {
    const txs = r.txIds.map((id) => txById.get(id)).filter((t): t is Tx => !!t);
    const notes = [
      r.txIds.length > 1 ? `${r.txIds.length}件に分けて記録` : '',
      r.groupLines.length > 0 ? `${r.groupLines.length + 1}件をまとめて記録` : '',
      r.dateGap > 0 ? `記録の日付は${txs.map((t) => formatDate(t.date)).join('、')}` : '',
    ].filter(Boolean);
    return `記録: ${txs.map((t) => `${txTitle(t, data)}${t.memo ? `・${t.memo}` : ''}`).join('、')}${notes.length > 0 ? `(${notes.join('・')})` : ''}`;
  };

  const hasResult = visibleRows.length > 0 || result.ranges.length > 0 || result.balances.length > 0;

  return (
    <>
      {ingestStale && ingestMeta?.lastReceivedAt && (
        <div className="notice notice--danger" role="alert">
          <span className="notice-icon">
            <IconAlert size={18} />
          </span>
          <div className="notice-body">
            カード利用通知の自動取り込みが54時間以上届いていません（最終受信: {formatDateTime(ingestMeta.lastReceivedAt)}）。定期実行スクリプトの動作や権限を確認してください。
          </div>
        </div>
      )}

      {unparsedList.length > 0 && (
        <div className="notice notice--danger" role="alert">
          <span className="notice-icon">
            <IconAlert size={18} />
          </span>
          <div className="notice-body">
            <strong>読み取れなかった通知メールが {unparsedList.length} 件あります</strong>
            <ul className="plainlist">
              {unparsedList.map((u) => (
                <li key={u.hash}>
                  {formatDate(u.receivedDate)} {u.cardKey}（
                  {u.reason === 'unknown_subject' ? '設定外の件名・件名変更の可能性' : '書式外のため推測せず除外'}）
                </li>
              ))}
            </ul>
            <div className="actions" style={{ marginTop: 6 }}>
              <button
                type="button"
                className="btn small"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await dismissUnparsedHashes(unparsedList.map((u) => u.hash));
                    toast('未読取の通知を確認済みにしました');
                  })
                }
              >
                確認済みにする
              </button>
            </div>
          </div>
        </div>
      )}

      <details className="card flush fold">
        <summary>
          <span>
            カード通知の自動取り込み
            {ingestMeta?.lastReceivedAt ? `（最終受信 ${formatDateTime(ingestMeta.lastReceivedAt)}）` : '（未受信）'}
          </span>
        </summary>
        <div style={{ padding: '10px 16px 14px' }}>
          <div className="sub">
            {ingestMeta?.lastReceivedAt
              ? `最終受信: ${formatDateTime(ingestMeta.lastReceivedAt)}${
                  ingestMeta.lastSummary
                    ? `（新規 ${ingestMeta.lastSummary.addedCount}件・確報統合 ${ingestMeta.lastSummary.mergedCount}件・重複除外 ${ingestMeta.lastSummary.skippedCount}件）`
                    : ''
                }`
              : '自動取り込みはまだ届いていません。毎日の通知が届くと、下の「記録漏れの候補」に自動で並びます。'}
          </div>
          <div style={{ marginTop: 12 }}>
            <div className="sub" style={{ marginBottom: 6 }}>
              振替として扱う利用先の判定語（交通系ICへのチャージや証券積立など。利用先に含まれると支出ではなく「振替」の候補になります）
            </div>
            {prefs.transferKeywords.length > 0 ? (
              <div className="chips" style={{ marginBottom: 8 }}>
                {prefs.transferKeywords.map((kw) => (
                  <button
                    type="button"
                    key={kw}
                    className="chip chip-compact"
                    disabled={busy}
                    onClick={() => void run(() => removeTransferKeyword(kw))}
                    title="クリックして削除"
                  >
                    {kw} ×
                  </button>
                ))}
              </div>
            ) : (
              <p className="muted" style={{ margin: '4px 0 8px' }}>
                まだ登録されていません。
              </p>
            )}
            <div className="actions" style={{ marginTop: 0 }}>
              <input
                value={keywordInput}
                onChange={(e) => setKeywordInput(e.target.value)}
                placeholder="例: チャージ、積立"
                style={{
                  flex: 1,
                  minHeight: 42,
                  padding: '8px 12px',
                  border: '1px solid var(--line-strong)',
                  borderRadius: 12,
                  background: 'var(--surface)',
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void run(addTransferKeyword);
                  }
                }}
              />
              <button type="button" className="btn small" disabled={busy || !keywordInput.trim()} onClick={() => void run(addTransferKeyword)}>
                追加
              </button>
            </div>
          </div>
        </div>
      </details>

      <div className="card">
        <p className="sub" style={{ marginTop: 0 }}>
          自動取り込みされたカード利用通知のほか、貼り付けたテキストや明細ファイル（カードのCSV・SuicaのPDF）をこの端末の中で記録と突き合わせて、記録漏れの候補を出します。明細ファイルや記録の内容は外に送信しません。
        </p>
        {!text && files.length === 0 && autoRows.length === 0 && (
          <ol className="sub steps">
            <li>カード利用通知の自動取り込みが届くのを待つか、明細のテキストを用意する</li>
            <li>テキストがあれば下の欄に貼り付ける</li>
            <li>カードの明細CSVやSuicaの明細PDFは「明細ファイルを読み込む」から選ぶ</li>
          </ol>
        )}
        <Field label="明細テキストの貼り付け">
          <textarea rows={4} value={text} onChange={(e) => changeText(e.target.value)} placeholder="ここに貼り付け" spellCheck={false} />
        </Field>
        <div className="actions" style={{ marginTop: 0 }}>
          <button type="button" className="btn small" onClick={() => void paste()}>
            クリップボードから貼り付け
          </button>
          <button type="button" className="btn small" disabled={busy} onClick={() => fileInput.current?.click()}>
            明細ファイルを読み込む
          </button>
          {text && (
            <button type="button" className="btn small" onClick={() => changeText('')}>
              クリア
            </button>
          )}
        </div>
        <input
          ref={fileInput}
          type="file"
          accept=".csv,.pdf,text/*,application/vnd.ms-excel,application/pdf"
          multiple
          hidden
          onChange={(e) => {
            const selected = e.target.files ? Array.from(e.target.files) : [];
            e.target.value = '';
            if (selected.length > 0) void run(() => readFileList(selected));
          }}
        />
        <div
          role="button"
          tabIndex={0}
          className={`dropzone${dragging ? ' active' : ''}`}
          onClick={() => !busy && fileInput.current?.click()}
          onKeyDown={(e) => {
            if ((e.key === 'Enter' || e.key === ' ') && !busy) {
              e.preventDefault();
              fileInput.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const dropped = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
            if (dropped.length > 0) void run(() => readFileList(dropped));
          }}
        >
          <IconUpload size={22} />
          <span>明細ファイル（CSV・Suica PDF）をドラッグ＆ドロップ、またはクリックして選択</span>
          <span className="sub">ファイルは端末内だけで読み込みます</span>
        </div>
      </div>

      {pendingFile && (
        <div className="card" style={{ marginTop: 12 }}>
          <strong>「{pendingFile.name}」はどの口座の明細ですか？</strong>
          <p className="sub">
            {describeFile(pendingFile.result.rows)}。
            {pendingFile.result.formatLabel
              ? `形式: ${pendingFile.result.formatLabel}`
              : `読み取った列: ${describeColumns(pendingFile.result.columns)}`}
            。同じ形のファイルは、次から自動でこの口座の明細として読み込みます。
          </p>
          {pendingFile.result.warnings && pendingFile.result.warnings.length > 0 && (
            <div className="notice" style={{ marginBottom: 8 }}>
              <span className="notice-icon">
                <IconAlert size={18} />
              </span>
              <div className="notice-body">
                <ul className="plainlist" style={{ margin: 0 }}>
                  {pendingFile.result.warnings.map((w, idx) => (
                    <li key={idx}>{w}</li>
                  ))}
                </ul>
              </div>
            </div>
          )}
          <Field label="口座">
            <Select value="" onChange={(v) => v && addFile(pendingFile.name, pendingFile.result, v, false)} options={importable} />
          </Field>
          <button type="button" className="btn small" onClick={() => setPendingFile(undefined)}>
            やめる
          </button>
        </div>
      )}

      {fileError && (
        <div className="notice notice--danger" style={{ marginTop: 12 }}>
          <span className="notice-icon">
            <IconAlert size={18} />
          </span>
          <div className="notice-body">
            「{fileError.name}」を読み込めませんでした({fileError.error.error})。
            {fileError.error.firstRow && <>ファイルの最初の行:「{fileError.error.firstRow.slice(0, 10).join(', ')}」</>}
            <div className="actions" style={{ marginTop: 6 }}>
              <button type="button" className="btn small" onClick={() => setFileError(undefined)}>
                閉じる
              </button>
            </div>
          </div>
        </div>
      )}

      {files.length > 0 && (
        <div className="card" style={{ marginTop: 12 }}>
          <strong>読み込んだ明細ファイル</strong>
          {files.map((f) => (
            <div key={f.id} style={{ marginTop: 10 }}>
              <div className="sub" style={{ marginBottom: 4 }}>
                {f.name}: {describeFile(f.rows)}
              </div>
              {f.warnings && f.warnings.length > 0 && (
                <div className="notice" style={{ margin: '6px 0' }}>
                  <span className="notice-icon">
                    <IconAlert size={18} />
                  </span>
                  <div className="notice-body">
                    <ul className="plainlist" style={{ margin: 0 }}>
                      {f.warnings.map((w, idx) => (
                        <li key={idx}>{w}</li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
              <div className="grid2">
                <Select
                  value={data.accounts.some((a) => a.id === f.accountId) ? f.accountId : ''}
                  onChange={(v) => changeFileAccount(f.id, v)}
                  options={fileOptions(f.accountId)}
                />
                <button type="button" className="btn small" onClick={() => saveFiles(files.filter((x) => x.id !== f.id))}>
                  外す
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      {parsed.errors.length > 0 && (
        <div className="notice" style={{ marginTop: 12 }}>
          <span className="notice-icon">
            <IconAlert size={18} />
          </span>
          <div className="notice-body">
            読み取れなかった行があります(この行は突き合わせていません)。
            <ul className="plainlist" style={{ marginBottom: 0 }}>
              {parsed.errors.map((e) => (
                <li key={e.line}>
                  {e.line}行目: {e.reason}「{e.text}」
                </li>
              ))}
            </ul>
          </div>
        </div>
      )}
      {text.trim() && !hasResult && parsed.errors.length === 0 && <p className="muted">貼り付けたテキストから、読み取れる明細がありませんでした。</p>}

      {unmapped.length > 0 && (
        <div className="card" style={{ marginTop: 12 }}>
          <strong>支払元の口座を選んでください</strong>
          <p className="sub">次回からは同じ名前の明細を自動でその口座として扱います(設定 → 口座・カードで変更できます)。</p>
          {unmapped.map((label) => (
            <Field key={label} label={`「${label}」の明細(${unmappedRows.filter((r) => normalizeLabel(r.row.label) === normalizeLabel(label)).length}件)`}>
              <Select value="" onChange={(v) => void run(() => assign(label, v))} options={mappable} />
            </Field>
          ))}
        </div>
      )}

      {hasResult && (
        <>
          <div className="card" style={{ marginTop: 12 }}>
            <div className="stat-grid">
              <div className="stat-tile">
                <div className="stat-tile-label">明細合計</div>
                <div className="stat-tile-value">{visibleRows.length}件</div>
              </div>
              <div className={`stat-tile${missing.length > 0 ? ' is-highlight' : ''}`}>
                <div className="stat-tile-label">記録漏れ候補</div>
                <div className="stat-tile-value">{missing.length}件</div>
              </div>
              <div className="stat-tile">
                <div className="stat-tile-label">記録済み</div>
                <div className="stat-tile-value">{matched.length}件</div>
              </div>
            </div>
            {(ignored.length > 0 || beforeStart.length > 0 || unmappedRows.length > 0) && (
              <div className="sub" style={{ marginBottom: 4 }}>
                {[
                  ignored.length > 0 ? `無視 ${ignored.length}件` : '',
                  beforeStart.length > 0 ? `対象外 ${beforeStart.length}件` : '',
                  unmappedRows.length > 0 ? `口座未設定 ${unmappedRows.length}件` : '',
                ]
                  .filter(Boolean)
                  .join('・')}
              </div>
            )}
            {result.duplicates > 0 && (
              <div className="sub">複数の取り込み元（自動取り込み・貼り付け・明細ファイル）に重なる{result.duplicates}件は、1件として数えています。</div>
            )}
            {result.ranges
              .filter((c) => c.accountId && c.txIds.length === 0)
              .map((c) => (
                <div className="sub" key={c.range.line}>
                  {accountName(c.accountId)}: {formatDate(c.range.from)}〜{formatDate(c.range.to)}の記録はすべて明細にあります。
                </div>
              ))}
            {labeled.length > 0 && (
              <div className="sub">
                支払元: {labeled.map((a) => `${a.statementLabel}=${a.name}`).join('、')}
              </div>
            )}
            <details style={{ marginTop: 6 }}>
              <summary className="sub">チェックの開始日: {formatDate(startDate)}</summary>
              <p className="sub">
                この日より前の明細は、記録を始める前の利用(開始時点の残高・未払い額に入っている分)として対象外にします。最初は、最初に記録を入力した日です。
              </p>
              <Field label="開始日">
                <input type="date" value={startDate} onChange={(e) => changeStart(e.target.value)} />
              </Field>
              {startOverride && (
                <button type="button" className="btn small" onClick={() => changeStart('')}>
                  最初に記録を入力した日に戻す
                </button>
              )}
            </details>
          </div>

          {result.balances
            .filter((b) => b.appBalance !== undefined)
            .map((b) => {
              const diff = b.balance.amount - b.appBalance!;
              // 記録漏れの候補をすべて記録したときの差額
              const pendingEffect = missing
                .filter((r) => r.accountId === b.accountId && r.row.date <= b.balance.date)
                .reduce((sum, r) => sum + r.effect, 0);
              return (
                <div className="card" key={b.balance.line}>
                  <strong>
                    {accountName(b.accountId)}の残高({formatDate(b.balance.date)}の終わり)
                  </strong>
                  <div className="num amount-val" style={{ marginTop: 4 }}>
                    明細 {yen(b.balance.amount)} / アプリ {yen(b.appBalance!)}
                  </div>
                  {diff === 0 ? (
                    <p className="sub" style={{ marginBottom: 0 }}>
                      一致しています。
                    </p>
                  ) : (
                    <p className="sub" style={{ marginBottom: 0 }}>
                      {diff < 0
                        ? `アプリの方が ${yen(-diff)} 多くなっています(記録していない支出があるかもしれません)。`
                        : `アプリの方が ${yen(diff)} 少なくなっています(記録していないチャージや、多く記録した支出があるかもしれません)。`}
                      {pendingEffect !== 0 && diff === pendingEffect && '記録漏れの候補をすべて記録すると一致します。'}
                      {diff !== pendingEffect && (
                        <>
                          原因が見つからないときは<Link to="/settings/reconcile">残高照合</Link>で調整できます。
                        </>
                      )}
                    </p>
                  )}
                </div>
              );
            })}

          <h2>記録漏れの候補({missing.length}件)</h2>
          {missing.length === 0 ? (
            <div className="card">
              <p className="muted" style={{ margin: 0, textAlign: 'center' }}>
                {visibleRows.length > 0 ? '記録漏れの候補はありません。' : '突き合わせる明細がありません。'}
              </p>
            </div>
          ) : (
            <>
              {bulkEligible.length > 0 && (
                <div className="bulk-card">
                  <div className="sub" style={{ color: 'var(--info-text)' }}>
                    <strong>一括承認できる候補: {bulkEligible.length}件</strong>（カテゴリや移動先が自動で決まっている候補のみ。似た記録あり・速報・定期予定は対象外）
                  </div>
                  <div className="actions" style={{ marginTop: 10 }}>
                    <button type="button" className="btn small" disabled={busy} onClick={toggleAllBulk}>
                      {allBulkSelected ? '選択を解除' : `対象 ${bulkEligible.length}件をすべて選択`}
                    </button>
                    <button
                      type="button"
                      className="btn small primary"
                      disabled={busy || selectedBulkItems.length === 0}
                      onClick={() => setConfirmingBulk(true)}
                    >
                      選んだ {selectedBulkItems.length}件を一括登録
                    </button>
                  </div>
                  {confirmingBulk && selectedBulkItems.length > 0 && (() => {
                    const preview = buildBulkCommitEntries(selectedBulkItems, () => '', 0);
                    const breakdown = summarizeBulkApproval(selectedBulkItems)
                      .map((b) => `${b.label} ${b.count}件`)
                      .join('、');
                    return (
                      <div className="card-subtle">
                        <div>
                          <strong>{preview.entries.length}件をまとめて記録に登録しますか？</strong>
                        </div>
                        <div className="sub" style={{ marginTop: 4 }}>
                          内訳: {breakdown}
                          {preview.mergedPairs > 0 && `（振替とチャージの重複 ${preview.mergedPairs}組は1件に統合）`}
                        </div>
                        <div className="actions" style={{ marginTop: 10 }}>
                          <button
                            type="button"
                            className="btn small primary"
                            disabled={busy}
                            onClick={() => void run(commitBulkApproval)}
                          >
                            確定して登録する
                          </button>
                          <button type="button" className="btn small" disabled={busy} onClick={() => setConfirmingBulk(false)}>
                            やめる
                          </button>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              )}
              <div className="card flush">
                {missing.map((r) => {
                  const refunds = refundLine === r.row.line ? refundCandidates(r, data.transactions) : [];
                  const bulkItem = bulkMap.get(r.row.line);
                  const checked = bulkItem ? selectedLines.has(r.row.line) : false;
                  return (
                    <div className="row" key={r.row.line} style={{ alignItems: 'flex-start' }}>
                      {bulkItem && (
                        <label
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            paddingTop: 2,
                            paddingRight: 8,
                            cursor: 'pointer',
                          }}
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            aria-label={`${formatDate(r.row.date)} ${r.row.description || r.row.label} を一括登録の対象に選ぶ`}
                            onChange={() => toggleBulkLine(r.row.line)}
                            style={{ width: 20, height: 20, margin: 0 }}
                          />
                        </label>
                      )}
                      <div className="main">
                        <RowHead r={r} />
                        <div className="sub">
                          {accountName(r.accountId)}
                          {bulkItem && `・一括登録先: ${bulkItem.summaryLabel}`}
                        </div>
                        {r.pending && (
                          <div className="sub">
                            未確定の定期予定「{r.pending.name}」({formatDate(r.pending.date)})と合います。
                          </div>
                        )}
                        {r.similar.map((s) => {
                          const t = txById.get(s.txId);
                          return (
                            t && (
                              <button type="button" key={s.txId} className="linkbtn" onClick={() => navigate(`/entry/${t.id}`)}>
                                {s.reason === 'otherAccount' ? '別の支払元で記録した?' : '金額の違う記録?'} {describeTx(t)} ›
                              </button>
                            )
                          );
                        })}
                        <div className="actions" style={{ marginTop: 6 }}>
                          {r.pending && (
                            <button type="button" className="btn small primary" onClick={() => confirmPending(r)}>
                              予定を確定
                            </button>
                          )}
                          <button
                            type="button"
                            className={`btn small${r.pending ? '' : ' primary'}`}
                            aria-expanded={r.row.type === 'refund' ? refundLine === r.row.line : undefined}
                            onClick={() => record(r)}
                          >
                            {r.row.type === 'refund' ? '返金を記録' : '記録する'}
                          </button>
                          <button type="button" className="btn small" disabled={busy} onClick={() => void run(() => ignore(r))}>
                            無視
                          </button>
                        </div>
                        {refundLine === r.row.line && (
                          <div style={{ marginTop: 8 }}>
                            <div className="sub">どの支出の返金ですか？(返金できる残りが {yen(r.row.amount)} 以上の支出)</div>
                            {refunds.length === 0 && (
                              <p className="muted">この支払元に、返金できる支出が見つかりません。元の支出を先に記録してください。</p>
                            )}
                            {refunds.map((t) => (
                              <button type="button" key={t.id} className="linkbtn" onClick={() => recordRefund(r, t)}>
                                {formatDate(t.date)} {nameOf(data.categories, t.categoryId)}
                                {t.memo ? ` ${t.memo}` : ''} 残り{yen(refundableAmount(data.transactions, t))} ›
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                      <Amount value={r.effect} />
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {result.ranges
            .filter((c) => c.accountId && c.txIds.length > 0)
            .map((c) => (
              <section key={c.range.line}>
                <h2>
                  明細にない記録({accountName(c.accountId)} {formatDate(c.range.from)}〜{formatDate(c.range.to)})
                </h2>
                <p className="sub">
                  明細の期間内なのに、明細に見当たらない記録です。支払元や金額の間違い、二重の記録がないか確認してください。
                </p>
                <div className="card flush">
                  {c.txIds.map((id) => {
                    const t = txById.get(id);
                    return (
                      t && (
                        <button className="row" key={id} onClick={() => navigate(`/entry/${id}`)}>
                          <div className="main">
                            <div className="title">
                              {formatDate(t.date)} {txTitle(t, data)}
                            </div>
                            <div className="sub title">{t.memo}</div>
                          </div>
                          <Amount value={txEffect(t, c.accountId!)} />
                        </button>
                      )
                    );
                  })}
                </div>
              </section>
            ))}

          {matched.length > 0 && (
            <details className="card flush fold">
              <summary>
                <span>記録済み({matched.length}件)</span>
              </summary>
              {matched.map((r) => (
                <div className="row" key={r.row.line}>
                  <div className="main">
                    <RowHead r={r} />
                    <div className="sub">{matchNote(r)}</div>
                  </div>
                  <Amount value={r.effect} />
                </div>
              ))}
            </details>
          )}

          {ignored.length > 0 && (
            <details className="card flush fold">
              <summary>
                <span>無視した明細({ignored.length}件)</span>
              </summary>
              {ignored.map((r) => (
                <div className="row" key={r.row.line}>
                  <div className="main">
                    <RowHead r={r} />
                    <div className="actions" style={{ marginTop: 6 }}>
                      <button type="button" className="btn small" disabled={busy} onClick={() => void run(() => unignore(r))}>
                        戻す
                      </button>
                    </div>
                  </div>
                  <Amount value={r.effect} />
                </div>
              ))}
            </details>
          )}

          {beforeStart.length > 0 && (
            <details className="card flush fold">
              <summary>
                <span>開始日より前の明細(対象外 {beforeStart.length}件)</span>
              </summary>
              {beforeStart.map((r) => (
                <div className="row" key={r.row.line}>
                  <div className="main">
                    <RowHead r={r} />
                  </div>
                  <Amount value={r.effect} />
                </div>
              ))}
            </details>
          )}
        </>
      )}
    </>
  );
}
