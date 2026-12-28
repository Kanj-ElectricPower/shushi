import { useSyncStatus } from '../db/schema';
import { IconAlert, IconInfo } from './Icons';

export function SyncBanner() {
  const status = useSyncStatus();
  if (status.error) {
    return (
      <div className="notice notice--danger" role="alert">
        <span className="notice-icon">
          <IconAlert size={18} />
        </span>
        <div className="notice-body">
          同期でエラーが発生しました。通信状態やログインアカウントを確認して再読み込みしてください。
        </div>
      </div>
    );
  }
  if (!status.online) {
    return (
      <div className="notice" role="status">
        <span className="notice-icon">
          <IconInfo size={18} />
        </span>
        <div className="notice-body">
          オフライン中です{status.pendingWrites > 0 ? `（未送信 ${status.pendingWrites}件）` : ''}
          。入力した記録はこの端末に保存され、電波が戻ると自動で同期されます。
        </div>
      </div>
    );
  }
  if (status.pendingWrites > 0) {
    return (
      <div className="sync-pill" role="status" style={{ marginBottom: 10 }}>
        <span className="sync-dot is-pending" aria-hidden="true" />
        <span>同期中…（残り {status.pendingWrites}件）</span>
      </div>
    );
  }
  return null;
}
