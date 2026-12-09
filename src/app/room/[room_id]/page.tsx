'use client';

import { useParams, useSearchParams, useRouter } from 'next/navigation';
import RoomWorkspace from '@/components/room_workspace';

export default function RoomPage() {
  const params = useParams();
  // Info: (20261203 - Luphia) 專案有 Pages Router (S3 介面) 時 useSearchParams 的型別可能為 null
  const searchParams = useSearchParams() ?? new URLSearchParams();
  const router = useRouter();

  // Info: (20260113 - Luphia) In client components, useParams returns the params directly.
  const roomId = params?.room_id as string;
  const initialPassword = searchParams.get('pwd') || undefined;
  // Info: (20261105 - Luphia) ?file= 直接開啟指定檔案 (Copy link 產生的連結)
  const initialFile = searchParams.get('file') || undefined;
  // Info: (20261124 - Luphia) 進房時開啟房間設定：?setup=paid (剛建立的收費房) → Sell access；?panel=plan (收入頁或通知的「延長」) → Plan & storage
  const initialPanel = searchParams.get('setup') === 'paid' ? 'sell' : searchParams.get('panel') === 'plan' ? 'plan' : undefined;

  if (!roomId) {
    return <div className="p-8 text-center text-slate-500">Invalid Room ID</div>;
  }

  return (
    <RoomWorkspace
      roomId={roomId}
      initialPassword={initialPassword}
      initialFile={initialFile}
      initialPanel={initialPanel}
      initialCall={searchParams.get('call') === '1'}
      onExit={() => router.push('/')}
    />
  );
}
