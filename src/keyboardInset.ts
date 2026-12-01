/**
 * On-screen keyboard height as the CSS variable `--kb` on <html> (0px when it's
 * closed or on desktop). iOS/Android overlay the keyboard instead of resizing
 * the layout viewport, so `100dvh` still includes the part it covers; layouts
 * that must stay visible while typing (the terminal and its key bar) subtract
 * `--kb` from their height.
 */
export function trackKeyboardInset(): void {
  const vv = window.visualViewport;
  if (!vv) return;
  const root = document.documentElement;
  let last = -1;
  const update = () => {
    // What the visual viewport has lost at the bottom (with a hardware keyboard
    // only iOS's ~50px input accessory bar remains); tiny gaps are rounding.
    const raw = window.innerHeight - vv.height - vv.offsetTop;
    const kb = raw > 30 ? Math.round(raw) : 0;
    if (kb === last) return;
    last = kb;
    root.style.setProperty("--kb", `${kb}px`);
    root.classList.toggle("kb-open", kb > 0);
  };
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
  update();
}
