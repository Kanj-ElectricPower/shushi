import { useSyncStatus } from '../db/schema';

export function SyncBanner() {
  const status = useSyncStatus();
  if (status.error) {
    return (
      <div className="notice" role="alert">
        同期でエラーが発生しました。通信状態やログインアカウントを確認して再読み込みしてください。
      </div>
    );
  }
  if (!status.online) {
    return (
      <div className="notice" role="status">
        オフライン中です{status.pendingWrites > 0 ? `（未送信 ${status.pendingWrites}件）` : ''}。入力した記録はこの端末に保存され、電波が戻ると自動で同期されます。
      </div>
    );
  }
  if (status.pendingWrites > 0) {
    return (
      <div className="sub" role="status" style={{ marginBottom: 8 }}>
        同期中…（残り {status.pendingWrites}件）
      </div>
    );
  }
  return null;
}
