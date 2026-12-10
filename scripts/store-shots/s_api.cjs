// HTTP API: open the "Shop API" collection, pick a request, Send (mocked).
module.exports = async (page, opts = {}) => {
  if (opts.openItem) await opts.openItem("Shop API");
  else {
    await page.locator(".folder", { hasText: "Production" }).first().click();
    await page.waitForTimeout(250);
    await page.locator(".item", { hasText: "Shop API" }).first().click();
  }
  await page.waitForTimeout(1200);
  // iPad: give the request/response the room the connections list would take.
  if (!opts.mobile && page.viewportSize().width < 1200) {
    await page.locator("button.menu-toggle").click().catch(() => {});
    await page.waitForTimeout(500);
  }
  if (opts.mobile) {
    // collections drawer
    const t = page.locator(".api-crumbs button").first();
    if (await t.isVisible()) { await t.click(); await page.waitForTimeout(400); }
  }
  for (const f of ["Orders"]) {
    const row = page.locator(".api-tree-row", { hasText: f }).first();
    if (await row.isVisible()) { await row.click(); await page.waitForTimeout(250); }
  }
  await page.locator(".api-tree-row", { hasText: "Get order" }).first().click();
  await page.waitForTimeout(600);
  const env = page.locator("select", { has: page.locator("option", { hasText: "Production" }) }).first();
  if (await env.count()) await env.selectOption({ label: "Production" }).catch(() => {});
  await page.waitForTimeout(300);
  await page.getByRole("button", { name: "Send" }).first().click();
  await page.waitForTimeout(1200);
  if (process.env.API_TAB) { await page.locator(".api-res .seg button", { hasText: process.env.API_TAB }).first().click(); await page.waitForTimeout(500); }
  await page.mouse.move(1000, 5);
  await page.waitForTimeout(400);
};
