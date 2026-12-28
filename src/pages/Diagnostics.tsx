import { useState } from 'react';
import { useAuth } from '../auth/AuthGate';
import { getLoadedFirebaseClient } from '../db/firebase';
import { db, loadAllFromServer, useSyncStatus } from '../db/schema';

/**
 * 同期や保存が終わらない不具合の調査用。
 * 本番データは変えない(診断用の一時データを書いて、同じ処理の中で消す)。
 */

interface Result {
  label: string;
  ok: boolean;
  detail: string;
}

const DIAG_ID = 'diag-health-check';
const TIMEOUT_MS = 8000;

async function timed(label: string, fn: () => Promise<string | void | unknown>): Promise<Result> {
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${TIMEOUT_MS / 1000}秒たっても完了しませんでした`)), TIMEOUT_MS);
    });
    const extra = await Promise.race([fn(), timeout]);
    const ms = `${Math.round(performance.now() - t0)}ms`;
    return { label, ok: true, detail: typeof extra === 'string' && extra ? `${ms} (${extra})` : ms };
  } catch (e) {
    return { label, ok: false, detail: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

export function DiagnosticsSection() {
  const { user } = useAuth();
  const syncStatus = useSyncStatus();
  const [running, setRunning] = useState(false);
  const [report, setReport] = useState('');
  const [copied, setCopied] = useState('');

  const run = async () => {
    setRunning(true);
    setCopied('');
    setReport('診断中…(最大30秒ほどかかります)');
    const results: Result[] = [];

    results.push(
      await timed('ログイン権限の確認(サーバー)', async () => {
        const token = await user.getIdToken();
        const res = await fetch('/api/auth/verify', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
      }),
    );
    results.push(
      await timed('データ読み込み(サーバー)', async () => {
        const loaded = await loadAllFromServer();
        return `口座 ${loaded.accounts.length}件・記録 ${loaded.transactions.length}件`;
      }),
    );
    results.push(await timed('一時書き込み', () => db.tags.put({ id: DIAG_ID, name: 'diag', order: -1 })));
    results.push(await timed('一時データ後片付け', () => db.tags.delete(DIAG_ID)));

    const client = getLoadedFirebaseClient();
    const env = [
      `UA: ${navigator.userAgent}`,
      `表示: ${matchMedia('(display-mode: standalone)').matches ? 'インストール済みアプリ' : 'ブラウザのタブ'}`,
      `Service Worker 制御: ${navigator.serviceWorker?.controller ? 'あり' : 'なし'}`,
      `通信状態: ${navigator.onLine ? 'オンライン' : 'オフライン'} / オフライン保存キャッシュ: ${client.persistentCacheEnabled ? '有効' : '無効'}`,
      `未送信の書き込み: ${syncStatus.pendingWrites}件 / 最終同期: ${syncStatus.lastSyncedAt ? new Date(syncStatus.lastSyncedAt).toLocaleString('ja-JP') : '未完了'}`,
    ];
    try {
      env.push(`ストレージ永続化: ${(await navigator.storage?.persisted?.()) ? 'あり' : 'なし'}`);
      const est = await navigator.storage?.estimate?.();
      if (est) env.push(`端末使用量: ${Math.round((est.usage ?? 0) / 1024)}KB / 上限 ${Math.round((est.quota ?? 0) / 1024 / 1024)}MB`);
    } catch (e) {
      env.push(`ストレージ情報: 取得できず(${String(e)})`);
    }

    setReport(
      [
        `診断日時: ${new Date().toLocaleString('ja-JP')}`,
        ...results.map((r) => `${r.ok ? 'OK ' : 'NG '} ${r.label}: ${r.detail}`),
        ...env,
      ].join('\n'),
    );
    setRunning(false);
  };

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(report);
      setCopied('コピーしました。');
    } catch {
      setCopied('コピーできませんでした。下の文字を長押しして選択・コピーしてください。');
    }
  };

  return (
    <>
      <p className="sub">
        同期や保存に時間がかかるときの調査用です。診断用の一時データを書いてすぐ消すだけで、登録済みのデータは変わりません。
      </p>
      <div className="actions">
        <button className="btn primary" onClick={() => void run()} disabled={running}>
          {running ? '診断中…' : '診断を実行'}
        </button>
        {report && !running && (
          <button className="btn" onClick={() => void copy()}>
            結果をコピー
          </button>
        )}
      </div>
      {copied && <p className="sub">{copied}</p>}
      {report && (
        <pre className="card" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', fontSize: '0.8rem', userSelect: 'text' }}>
          {report}
        </pre>
      )}
    </>
  );
}
