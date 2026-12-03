import { NextRequest } from 'next/server';
import { handleMcpPost } from '@/lib/mcp_server';

export const dynamic = 'force-dynamic';

/**
 * Info: (20261203 - Luphia) MCP 介面 (Streamable HTTP，無狀態)：POST 傳送 JSON-RPC 訊息；不提供 GET 事件串流
 */
export const POST = (request: NextRequest) => handleMcpPost(request);

export function GET() {
  return new Response(null, { status: 405, headers: { Allow: 'POST' } });
}

export function DELETE() {
  return new Response(null, { status: 405, headers: { Allow: 'POST' } });
}
