import { getLogs, clearLogs, PING_LOG_ENABLED } from '@/repositories/ping_store';
import { jsonFail, jsonOk } from '@/lib/response';
import { ApiCode } from '@/lib/status';

// Info: (20261205 - Luphia) 只在開發環境開放 (紀錄含完整標頭)
const disabled = () => jsonFail(ApiCode.NOT_FOUND, 'Not found');

export async function GET() {
  if (!PING_LOG_ENABLED) return disabled();
  const logs = getLogs();
  return jsonOk(logs);
}

export async function DELETE() {
  if (!PING_LOG_ENABLED) return disabled();
  clearLogs();
  return jsonOk(null, 'Logs cleared');
}
