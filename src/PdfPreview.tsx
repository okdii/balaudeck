import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { Icon } from "./Icon";
import { previewBytes } from "./previewBytes";

/** In-panel PDF viewer backed by bundled pdf.js — Linux webkitgtk and the
 *  Android WebView ship no native PDF plugin, so an <embed> would show nothing.
 *  pdf.js (and its worker) load lazily on first use to keep the main bundle
 *  small; one page renders to a canvas at a time behind a Prev/Next pager. */
export function PdfPreview({ data, name }: { data: string; name: string }) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [page, setPage] = useState(1);
  const [rendering, setRendering] = useState(false);
  const [error, setError] = useState("");
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const fitRef = useRef<HTMLDivElement | null>(null);
  // Bumped (debounced) when the container resizes so the current page re-fits.
  const [fitRev, setFitRev] = useState(0);
  const lastFitWidthRef = useRef(0);
  // Hard busy-guard mirroring `rendering` — a ref flips synchronously, so two
  // rapid clicks can't both slip through before React re-renders the buttons.
  const busyRef = useRef(false);

  // Parse the document. The pdf.js import stays inside the effect so Vite
  // splits it into a lazy chunk that only loads when a PDF is actually opened.
  useEffect(() => {
    let cancelled = false;
    let loaded: PDFDocumentProxy | null = null;
    setDoc(null);
    setPage(1);
    setError("");
    (async () => {
      try {
        // The LEGACY build: the modern one calls Promise.withResolvers & co.
        // unpolyfilled (Safari 17.4+ / Chrome 119+), so PDF preview failed on
        // iOS 15-17.3 and macOS 12 WebKit. Legacy ships core-js polyfills.
        const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
        // ?worker&url makes Vite bundle the worker itself, so it's transpiled to
        // build.target like the app. A plain ?url copied it verbatim, and its
        // class static block (Safari 16.4+) broke PDF preview on iOS 15-16.3.
        const worker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs?worker&url");
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        // pdf.js transfers (detaches) the buffer it's given — pass a copy so
        // the memoised bytes stay usable for a re-mount.
        const bytes = (await previewBytes(data)).slice();
        const d = await pdfjs.getDocument({ data: bytes }).promise;
        if (cancelled) {
          d.destroy();
          return;
        }
        loaded = d;
        setDoc(d);
      } catch (e) {
        if (!cancelled) setError(String(e));
      }
    })();
    return () => {
      cancelled = true;
      loaded?.destroy();
    };
  }, [data]);

  // Re-fit on container resize (window resize, sidebar collapse, split drag).
  // Keyed on `doc` because the fitRef div only exists once the document loads.
  useEffect(() => {
    const el = fitRef.current;
    if (!doc || !el) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      const w = el.clientWidth;
      // Ignore hidden panes (w=0) and the initial no-op fire on observe().
      if (!w || w === lastFitWidthRef.current) return;
      clearTimeout(timer);
      timer = setTimeout(() => setFitRev((r) => r + 1), 150);
    });
    ro.observe(el);
    return () => {
      clearTimeout(timer);
      ro.disconnect();
    };
  }, [doc]);

  // Draw the current page. `page` only changes while idle (the pager guards),
  // so two renders never race on the shared canvas; a leftover in-flight task
  // is cancelled if the document is swapped out from underneath it.
  useEffect(() => {
    if (!doc) return;
    let cancelled = false;
    let task: RenderTask | null = null;
    busyRef.current = true;
    setRendering(true);
    (async () => {
      try {
        const p = await doc.getPage(page);
        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;
        // Fit the page to the container width; the canvas backing store is
        // scaled by devicePixelRatio so text stays sharp on hidpi screens.
        const base = p.getViewport({ scale: 1 });
        const width = fitRef.current?.clientWidth || base.width;
        lastFitWidthRef.current = fitRef.current?.clientWidth || 0;
        const dpr = window.devicePixelRatio || 1;
        const viewport = p.getViewport({ scale: (width / base.width) * dpr });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.style.width = `${Math.floor(viewport.width / dpr)}px`;
        canvas.style.height = `${Math.floor(viewport.height / dpr)}px`;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;
        // pdf.js 5 takes the canvas itself (canvasContext is kept for older paths).
        task = p.render({ canvas, canvasContext: ctx, viewport });
        await task.promise;
      } catch (e) {
        if (!cancelled) setError(String(e));
      } finally {
        busyRef.current = false;
        if (!cancelled) setRendering(false);
      }
    })();
    return () => {
      cancelled = true;
      task?.cancel();
    };
  }, [doc, page, fitRev]);

  function go(delta: number) {
    if (!doc || busyRef.current) return;
    setPage((p) => Math.min(Math.max(p + delta, 1), doc.numPages));
  }

  if (error) return <pre className="error">{error}</pre>;
  if (!doc) return <p className="empty">Loading PDF…</p>;

  return (
    <>
      <div className="form-row">
        <button className="ghost" onClick={() => go(-1)} disabled={page <= 1 || rendering}>
          <Icon name="back" size={14} /> Prev
        </button>
        <span>
          Page {page} / {doc.numPages}
        </span>
        <button
          className="ghost"
          onClick={() => go(1)}
          disabled={page >= doc.numPages || rendering}
        >
          Next <Icon name="chevronRight" size={14} />
        </button>
      </div>
      <div className="mongo-docs">
        <div ref={fitRef}>
          <canvas ref={canvasRef} aria-label={name} />
        </div>
      </div>
    </>
  );
}
