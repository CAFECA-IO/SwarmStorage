import { notFound } from 'next/navigation';
import PongPage from '@/components/pong_page';
import { PING_LOG_ENABLED } from '@/repositories/ping_store';

/**
 * Info: (20261205 - Luphia)
 * /pong (檢視 /api/v1/ping 收到的請求) 只在開發環境開放：記錄含完整標頭 (cookie、Authorization)，正式環境不提供
 */
export default function Page() {
  if (!PING_LOG_ENABLED) notFound();
  return <PongPage />;
}
