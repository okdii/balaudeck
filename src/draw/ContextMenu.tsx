// The menu that a right click on the drawing opens, at the pointer.

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

export type CtxItem =
  | "sep"
  | { row: string; chips: { label: string; title: string; run: () => void }[] }
  | { label: string; kbd?: string; on?: boolean; danger?: boolean; disabled?: boolean; run: () => void };

export function ContextMenu({ x, y, items, onClose }: { x: number; y: number; items: CtxItem[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  // Stay inside the pane.
  useLayoutEffect(() => {
    const el = ref.current,
      box = el?.parentElement;
    if (!el || !box) return;
    el.style.left = `${Math.max(8, Math.min(x, box.clientWidth - el.offsetWidth - 8))}px`;
    el.style.top = `${Math.max(8, Math.min(y, box.clientHeight - el.offsetHeight - 8))}px`;
  }, [x, y, items]);
  useEffect(() => {
    const away = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) close.current();
    };
    const blur = () => close.current();
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("wheel", away, true);
    window.addEventListener("blur", blur);
    window.addEventListener("resize", blur);
    return () => {
      document.removeEventListener("pointerdown", away, true);
      document.removeEventListener("wheel", away, true);
      window.removeEventListener("blur", blur);
      window.removeEventListener("resize", blur);
    };
  }, []);
  const act = (run: () => void) => () => {
    onClose();
    run();
  };
  // No line at the start or end, or two in a row.
  const shown = items.filter((it, i) => it !== "sep" || (i > 0 && i < items.length - 1 && items[i - 1] !== "sep"));
  return (
    <div ref={ref} className="draw-ui draw-menu draw-ctx" role="menu" onContextMenu={(e) => e.preventDefault()}>
      {shown.map((it, i): ReactNode => {
        if (it === "sep") return <div key={i} className="draw-menu-sep" />;
        if ("chips" in it)
          return (
            <div key={i} className="draw-menu-row">
              <span>{it.row}</span>
              {it.chips.map((c) => (
                <button key={c.title} className="draw-chip" title={c.title} onClick={act(c.run)}>
                  {c.label}
                </button>
              ))}
            </div>
          );
        return (
          <button key={i} role="menuitem" className={it.danger ? "danger" : undefined} disabled={it.disabled} onClick={act(it.run)}>
            <span>
              {it.on ? "✓ " : ""}
              {it.label}
            </span>
            {it.kbd && <kbd>{it.kbd}</kbd>}
          </button>
        );
      })}
    </div>
  );
}
