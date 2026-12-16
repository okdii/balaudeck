// Drawing: an architecture diagram (isometric icons) with the request
// simulation running. DRAW_MODE=steps shows a story step instead (phones).
const DIAGRAM = {
  layout: "iso", title: "Shop checkout", subtitle: "From a tap to a paid order",
  nodes: [
    { id: "u", label: "Customer", iso: "user" }, { id: "web", label: "Mobile app", iso: "mobile" }, { id: "dns", label: "DNS", iso: "dns" },
    { id: "cdn", label: "CDN / edge", iso: "cdn" }, { id: "lb", label: "Load balancer", iso: "lb" },
    { id: "a", label: "api-01", iso: "server" }, { id: "b", label: "api-02", iso: "server" },
    { id: "redis", label: "Redis", iso: "cache" }, { id: "db", label: "PostgreSQL", iso: "database" },
    { id: "q", label: "Queue", iso: "queue" }, { id: "w", label: "Email worker", iso: "worker" },
  ],
  edges: [
    { from: "u", to: "web" }, { from: "web", to: "dns", dashed: true }, { from: "web", to: "cdn", label: "HTTPS" }, { from: "cdn", to: "lb", label: "HTTPS" },
    { from: "lb", to: "a" }, { from: "lb", to: "b" }, { from: "a", to: "redis" }, { from: "b", to: "redis" },
    { from: "a", to: "db" }, { from: "b", to: "db" }, { from: "a", to: "q" }, { from: "q", to: "w" },
  ],
  steps: [
    { title: "Tap", body: "The customer taps Pay. The app prepares the request.", nodes: ["u", "web"] },
    { title: "DNS", body: "The app looks up the shop's address.", nodes: ["web", "dns"] },
    { title: "Edge", body: "The CDN filters traffic and forwards it to the load balancer.", nodes: ["web", "cdn", "lb"] },
    { title: "Load balancer", body: "Requests are shared between api-01 and api-02. If one goes down, the other takes over.", nodes: ["lb", "a", "b"] },
    { title: "Cache", body: "Carts are read from Redis first.", nodes: ["a", "b", "redis"] },
    { title: "Database", body: "The order is written to PostgreSQL.", nodes: ["a", "b", "db"] },
    { title: "Email", body: "The receipt email is queued and sent in the background.", nodes: ["a", "q", "w"] },
    { title: "Simulate", body: "Send requests and watch them flow.", nodes: ["u", "web", "dns", "cdn", "lb", "a", "b", "redis", "db", "q", "w"], sim: true },
  ],
};
module.exports = async (page, opts = {}) => {
  if (opts.mobile) { await page.locator("button.menu-toggle").click(); await page.waitForTimeout(400); }
  await page.locator('button[title="New connection"]').click();
  await page.locator(".new-conn-wrap button", { hasText: "Drawing" }).click();
  await page.locator(".modal input").first().fill("Shop checkout");
  await page.locator(".modal button", { hasText: "Save" }).click();
  await page.waitForTimeout(1500);
  if (opts.mobile && (await page.locator("aside.sidebar.open, .sidebar-backdrop").count())) await page.keyboard.press("Escape");
  if (!opts.mobile && process.env.DRAW_SIDEBAR !== "1") { await page.locator("button.menu-toggle, header button").first().click(); await page.waitForTimeout(500); }
  let diagram = DIAGRAM;
  if (process.env.DRAW_SMALL === "1") {
    // Phones: fewer columns so the icons stay readable in portrait.
    const keep = new Set(["u", "lb", "a", "b", "redis", "db"]);
    diagram = { ...DIAGRAM, nodes: DIAGRAM.nodes.filter((n) => keep.has(n.id)),
      edges: [{ from: "u", to: "lb", label: "HTTPS" }, ...DIAGRAM.edges.filter((e) => keep.has(e.from) && keep.has(e.to))],
      steps: DIAGRAM.steps.map((st) => ({ ...st, nodes: st.nodes.filter((n) => keep.has(n)) })).filter((st) => st.nodes.length) };
  }
  await page.evaluate((d) => { window.__aiDiagram = JSON.stringify(d); }, diagram);
  const E = (fn) => page.evaluate(new Function(`const e = window.__drawEngine; return (${fn})(e);`));
  await E("e => { e.clearCanvas(); e.selected = new Set(); e.invalidate(); }");
  await page.locator('button[title^="AI diagram"]').click();
  await page.locator(".draw-ai textarea").fill("shop checkout");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(1500);
  await E("e => { e.selected = new Set(); e.invalidate(); e.changed(false); }");
  await page.keyboard.press("Escape");
  if (process.env.DRAW_MODE === "steps") {
    await page.locator(".draw-steps button", { hasText: "Load balancer" }).click();
    await page.waitForTimeout(400);
    await E("e => { e.zoomToFit(1.4, window.__drawRight || 0); e.invalidate(); }");
    await page.waitForTimeout(900);
  } else {
    await page.locator(".draw-steps button", { hasText: "Simulate" }).click();
    await page.waitForTimeout(500);
    await page.waitForTimeout(300);
    await page.locator(".draw-sim .draw-chip", { hasText: "Loop" }).click();
    if (process.env.DRAW_HIDEPANEL === "1") await page.addStyleTag({ content: ".draw-sim{display:none!important}" });
    await page.evaluate(() => { const p = document.querySelector(".draw-sim"); window.__drawRight = p && p.offsetParent ? p.getBoundingClientRect().width + 30 : 0; });
    await E("e => { e.zoomToFit(1.4, window.__drawRight || 0); e.invalidate(); }");
    await page.waitForTimeout(6000);
  }
  await page.mouse.move(2, 2);
};
