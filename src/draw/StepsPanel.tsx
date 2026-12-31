// Story steps: tabs along the bottom, each highlighting part of the drawing
// (everything else dims, arrows between highlighted things flow) with a title
// and explanation on the right. A step can also open the simulation.

import { useEffect } from "react";
import type { DrawEngine } from "./engine";
import type { DrawElement, StoryStep } from "./types";
import { DIcon } from "./icons";
import { randomId } from "./util";

/** Highlighted set for a step: groups, labels and connecting arrows come along. */
export function focusSets(els: readonly DrawElement[], ids: string[]): { show: Set<string>; flow: Set<string> } {
  const live = els.filter((e) => !e.isDeleted);
  const show = new Set(ids);
  const groups = new Set(live.filter((e) => show.has(e.id)).flatMap((e) => e.groupIds));
  for (const e of live) if (e.groupIds.some((g) => groups.has(g))) show.add(e.id);
  const flow = new Set<string>();
  for (const e of live) {
    if (e.type !== "arrow" && e.type !== "line") continue;
    const a = e.startBinding?.elementId,
      b = e.endBinding?.elementId;
    if (show.has(e.id) || (a && b && show.has(a) && show.has(b))) {
      show.add(e.id);
      flow.add(e.id);
    }
  }
  for (const e of live) if (e.type === "text" && e.containerId && show.has(e.containerId)) show.add(e.id);
  return { show, flow };
}

interface Props {
  eng: DrawEngine;
  steps: StoryStep[];
  active: number | null;
  readOnly: boolean;
  selectedIds: string[];
  onActivate: (i: number | null) => void;
  onClose: () => void;
  /** Hide the right-hand text (e.g. the simulation panel is showing instead). */
  hideText?: boolean;
}

export function StepsBar({ eng, steps, active, readOnly, selectedIds, onActivate, onClose, hideText }: Props) {
  const save = (next: StoryStep[]) => eng.setExtra({ steps: next.length ? next : undefined });
  const cur = active !== null ? steps[active] : null;

  const add = () => {
    const ids = selectedIds.length ? selectedIds : eng.els.filter((e) => !e.isDeleted).map((e) => e.id);
    const step: StoryStep = { id: randomId(), title: `Step ${steps.length + 1}`, body: "", ids, view: { ...eng.vp } };
    const next = [...steps, step];
    save(next);
    onActivate(next.length - 1);
  };
  const patch = (p: Partial<StoryStep>) => {
    if (active === null) return;
    save(steps.map((s, i) => (i === active ? { ...s, ...p } : s)));
  };
  const move = (d: number) => {
    if (active === null) return;
    const j = active + d;
    if (j < 0 || j >= steps.length) return;
    const next = [...steps];
    [next[active], next[j]] = [next[j], next[active]];
    save(next);
    onActivate(j);
  };
  const remove = () => {
    if (active === null) return;
    save(steps.filter((_, i) => i !== active));
    onActivate(steps.length > 1 ? Math.max(0, active - 1) : null);
  };

  // ←/→ walk the steps when nothing is selected.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (selectedIds.length || (e.target as HTMLElement).closest("input, textarea, [contenteditable]")) return;
      if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
      if (!steps.length) return;
      e.preventDefault();
      e.stopPropagation();
      const i = active ?? -1;
      onActivate(Math.max(0, Math.min(steps.length - 1, i + (e.key === "ArrowRight" ? 1 : -1))));
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [steps.length, active, selectedIds.length, onActivate]);

  return (
    <>
      <div className="draw-ui draw-steps" onPointerDown={(e) => e.stopPropagation()}>
        {steps.map((s, i) => (
          <button key={s.id} className={i === active ? "on" : ""} onClick={() => onActivate(i === active ? null : i)} title={s.title}>
            {s.sim && <DIcon name="play" />}
            {s.title || `Step ${i + 1}`}
          </button>
        ))}
        {!readOnly && (
          <button className="add" title={selectedIds.length ? "New step highlighting the selection" : "New step (select things first to highlight them)"} onClick={add}>
            <DIcon name="plus" />
          </button>
        )}
        <button className="add" title="Close steps" onClick={onClose}>
          <DIcon name="close" />
        </button>
      </div>

      {cur && !hideText && (
        <div className="draw-ui draw-step-text" onPointerDown={(e) => e.stopPropagation()}>
          <div className="draw-step-count">
            Step {active! + 1} of {steps.length}
          </div>
          {readOnly ? (
            <>
              <h3>{cur.title}</h3>
              <p>{cur.body}</p>
            </>
          ) : (
            <>
              <input
                className="draw-step-title"
                value={cur.title}
                placeholder="Title"
                onChange={(e) => patch({ title: e.target.value })}
                onKeyDown={(e) => e.stopPropagation()}
              />
              <textarea
                spellCheck
                className="draw-step-body"
                value={cur.body}
                placeholder="What happens in this step…"
                rows={6}
                onChange={(e) => patch({ body: e.target.value })}
                onKeyDown={(e) => e.stopPropagation()}
              />
              <div className="draw-step-actions">
                <button
                  className="draw-chip"
                  disabled={!selectedIds.length}
                  title="Highlight the current selection in this step"
                  onClick={() => patch({ ids: selectedIds })}
                >
                  Use selection
                </button>
                <button className="draw-chip" title="Remember the current zoom and position for this step" onClick={() => patch({ view: { ...eng.vp } })}>
                  Save view
                </button>
                <label className="draw-step-check">
                  <input type="checkbox" checked={!!cur.sim} onChange={(e) => patch({ sim: e.target.checked || undefined })} /> Opens simulation
                </label>
              </div>
              <div className="draw-step-actions">
                <button className="draw-chip" disabled={active === 0} onClick={() => move(-1)} title="Move left">
                  ←
                </button>
                <button className="draw-chip" disabled={active === steps.length - 1} onClick={() => move(1)} title="Move right">
                  →
                </button>
                <span style={{ flex: 1 }} />
                <button className="draw-chip danger" onClick={remove}>
                  Delete step
                </button>
              </div>
            </>
          )}
          <div className="draw-step-nav">
            <button className="draw-chip" disabled={active === 0} onClick={() => onActivate(active! - 1)}>
              Back
            </button>
            <button className="draw-chip on" disabled={active === steps.length - 1} onClick={() => onActivate(active! + 1)}>
              Next
            </button>
          </div>
        </div>
      )}
    </>
  );
}
