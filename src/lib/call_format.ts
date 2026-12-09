/**
 * Info: (20261209 - Luphia) 通話共用的格式與設定
 * 通話時長：未滿一小時 m:ss，一小時以上 h:mm:ss
 */
export function formatCallDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

// Info: (20261209 - Luphia) 響鈴逾時：通話開始 60 秒後停止響鈴；發起人還沒有人接時自動掛斷 (伺服器與網頁共用)
export const CALL_RING_TIMEOUT_MS = 60 * 1000;
