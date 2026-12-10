import { useCallback, useEffect, useRef, useState } from 'react';
import type { PDFDocumentProxy, RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { MinusIcon, PlusIcon } from '@/components/icons';

/**
 * Info: (20261210 - Luphia)
 * 手機與觸控裝置的 PDF 檢視 (pdf.js)：手機瀏覽器的內嵌 PDF 只顯示第一頁 (iOS) 或無法顯示 (Android)
 * - 所有頁面上下捲動；頁面寬度符合畫面，可放大縮小 (100% ~ 300%)
 * - 只繪製畫面附近的頁面，遠離的頁面釋放畫布 (手機記憶體有限，大檔案也能看)
 * - 畫布像素有上限 (iOS 單一畫布約 1,670 萬像素)
 * - legacy 版本：支援較舊的 iOS Safari
 */

interface IPdfViewerProps {
  blob: Blob;
  filename: string;
  onError: (message: string) => void;
}

interface IPageSize {
  width: number;
  height: number;
}

const ZOOMS = [1, 1.5, 2, 3];
const MAX_CANVAS_PIXELS = 12 * 1000 * 1000;
// Info: (20261210 - Luphia) 只保留畫面前後幾頁的畫布
const KEEP_PAGES = 4;
const PAGE_GAP = 12;

type TPdfjs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');
let pdfjsPromise: Promise<TPdfjs> | null = null;

function loadPdfjs(): Promise<TPdfjs> {
  pdfjsPromise ??= import('pdfjs-dist/legacy/build/pdf.mjs').then(pdfjs => {
    if (!pdfjs.GlobalWorkerOptions.workerPort) {
      pdfjs.GlobalWorkerOptions.workerPort = new Worker(new URL('pdfjs-dist/legacy/build/pdf.worker.min.mjs', import.meta.url), { type: 'module' });
    }
    return pdfjs;
  });
  return pdfjsPromise;
}

export const prefersPdfJs = () =>
  typeof window !== 'undefined' && (window.matchMedia('(pointer: coarse)').matches || /iPhone|iPad|iPod|Android/i.test(navigator.userAgent));

export default function PdfViewer({ blob, filename, onError }: IPdfViewerProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [sizes, setSizes] = useState<IPageSize[]>([]);
  const [width, setWidth] = useState(0);
  const [zoom, setZoom] = useState(0);
  const [visible, setVisible] = useState(1);
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  // Info: (20261210 - Luphia) 開啟文件：先用第一頁的尺寸當所有頁面的預設，繪製時再更新實際尺寸
  useEffect(() => {
    let cancelled = false;
    let task: ReturnType<TPdfjs['getDocument']> | null = null;
    (async () => {
      try {
        const pdfjs = await loadPdfjs();
        const data = new Uint8Array(await blob.arrayBuffer());
        if (cancelled) return;
        task = pdfjs.getDocument({ data });
        const opened = await task.promise;
        if (cancelled) return;
        const first = (await opened.getPage(1)).getViewport({ scale: 1 });
        if (cancelled) return;
        setSizes(Array.from({ length: opened.numPages }, () => ({ width: first.width, height: first.height })));
        setDoc(opened);
      } catch (err) {
        if (cancelled) return;
        const name = err instanceof Error ? err.name : '';
        onErrorRef.current(name === 'PasswordException' ? 'This PDF is password protected.' : 'This PDF could not be displayed.');
      }
    })();
    return () => {
      cancelled = true;
      task?.destroy().catch(() => undefined);
    };
  }, [blob]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const observer = new ResizeObserver(() => setWidth(el.clientWidth));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const pageWidth = Math.max(0, width - 2 * PAGE_GAP) * ZOOMS[zoom];
  const heightOf = useCallback((i: number) => (sizes[i] ? (pageWidth * sizes[i].height) / sizes[i].width : 0), [sizes, pageWidth]);

  // Info: (20261210 - Luphia) 目前看到的頁碼 (畫面中線所在的頁面)
  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || !sizes.length) return;
    const middle = el.scrollTop + el.clientHeight / 2;
    let top = PAGE_GAP;
    for (let i = 0; i < sizes.length; i++) {
      top += heightOf(i) + PAGE_GAP;
      if (top >= middle) {
        setVisible(i + 1);
        return;
      }
    }
    setVisible(sizes.length);
  };

  // Info: (20261210 - Luphia) 縮放時維持目前的閱讀位置 (以比例換算捲動位置)
  const changeZoom = (next: number) => {
    const el = scrollRef.current;
    if (!el || next === zoom) return;
    const ratio = ZOOMS[next] / ZOOMS[zoom];
    const top = el.scrollTop;
    const left = el.scrollLeft;
    setZoom(next);
    requestAnimationFrame(() => {
      el.scrollTop = top * ratio;
      el.scrollLeft = left * ratio + (el.clientWidth / 2) * (ratio - 1);
    });
  };

  const updateSize = useCallback((index: number, size: IPageSize) => {
    setSizes(prev => (prev[index] && Math.abs(prev[index].width / prev[index].height - size.width / size.height) < 0.001 ? prev : prev.map((s, i) => (i === index ? size : s))));
  }, []);

  return (
    <div className="relative h-full">
      <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-auto bg-slate-800" role="document" aria-label={`PDF ${filename}`}>
        {doc && pageWidth > 0 && (
          <div className="flex flex-col items-center" style={{ gap: PAGE_GAP, padding: PAGE_GAP, width: pageWidth + 2 * PAGE_GAP, minWidth: '100%' }}>
            {sizes.map((_, i) => (
              <PdfPage
                key={i}
                doc={doc}
                index={i}
                width={pageWidth}
                height={heightOf(i)}
                active={Math.abs(i + 1 - visible) <= KEEP_PAGES}
                onSize={updateSize}
              />
            ))}
          </div>
        )}
        {!doc && <div className="flex h-full items-center justify-center font-mono text-sm text-slate-400 animate-pulse">Opening PDF…</div>}
      </div>
      {doc && (
        <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
          <div className="pointer-events-auto flex items-center gap-1 rounded-full border border-white/10 bg-slate-950/90 p-1 text-xs text-slate-200 shadow-lg shadow-black/40">
            <button
              type="button"
              aria-label="Zoom out"
              disabled={zoom === 0}
              onClick={() => changeZoom(zoom - 1)}
              className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-white/10 disabled:opacity-30"
            >
              <MinusIcon className="h-4 w-4" />
            </button>
            <span className="min-w-[72px] text-center font-mono tabular-nums" aria-live="polite">
              {visible} / {sizes.length}
            </span>
            <button
              type="button"
              aria-label="Zoom in"
              disabled={zoom === ZOOMS.length - 1}
              onClick={() => changeZoom(zoom + 1)}
              className="flex h-9 w-9 items-center justify-center rounded-full hover:bg-white/10 disabled:opacity-30"
            >
              <PlusIcon className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

interface IPdfPageProps {
  doc: PDFDocumentProxy;
  index: number;
  width: number;
  height: number;
  active: boolean;
  onSize: (index: number, size: IPageSize) => void;
}

// Info: (20261210 - Luphia) 單一頁面：在畫面附近時繪製；離開時釋放畫布
function PdfPage({ doc, index, width, height, active, onSize }: IPdfPageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (!active) {
      // Info: (20261210 - Luphia) 釋放畫布記憶體 (iOS 對畫布總量有限制)
      canvas.width = 0;
      canvas.height = 0;
      const reset = setTimeout(() => setDrawn(false), 0);
      return () => clearTimeout(reset);
    }
    let task: RenderTask | null = null;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const page = await doc.getPage(index + 1);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        onSize(index, { width: base.width, height: base.height });
        const cssScale = width / base.width;
        let scale = cssScale * Math.min(window.devicePixelRatio || 1, 2);
        const pixels = base.width * base.height * scale * scale;
        if (pixels > MAX_CANVAS_PIXELS) scale *= Math.sqrt(MAX_CANVAS_PIXELS / pixels);
        const viewport = page.getViewport({ scale });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        task = page.render({ canvas, viewport });
        await task.promise;
        if (!cancelled) setDrawn(true);
      } catch {
        // Info: (20261210 - Luphia) 取消繪製 (捲動或縮放) 或單頁錯誤：保留空白頁
      }
    }, 60);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      task?.cancel();
    };
  }, [doc, index, width, active, onSize]);

  return (
    <div className="relative shrink-0 bg-white shadow-lg shadow-black/40" style={{ width, height }}>
      <canvas ref={canvasRef} className="block h-full w-full" aria-label={`Page ${index + 1}`} />
      {!drawn && <span className="absolute inset-0 flex items-center justify-center font-mono text-xs text-slate-400">{index + 1}</span>}
    </div>
  );
}
