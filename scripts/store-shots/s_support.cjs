// "Support BalauDeck" sheet (in-app purchases). Env:
//   OWNED=1     shows a supporter (crown in the top bar + "Yours")
//   PLATFORM    ios (default) | android — store wording follows it
//   PRICES=usd  US prices (store listing); default is the mock's MYR prices
const USD = [
  ["com.okdii.balaudeck.supporter", "$4.99"], ["com.okdii.balaudeck.patron", "$9.99"],
  ["com.okdii.balaudeck.monthly", "$1.99"], ["com.okdii.balaudeck.tip.small", "$0.99"],
  ["com.okdii.balaudeck.tip.medium", "$1.99"], ["com.okdii.balaudeck.tip.large", "$4.99"],
].map(([id, price]) => ({ id, title: "", description: "", price }));
module.exports = async (page) => {
  const setup = async () => page.evaluate(({ platform, owned, usd }) => {
    window.__platform = platform;
    if (usd) window.__iapPrices = usd;
    if (owned) window.__owned = ["com.okdii.balaudeck.supporter"];
  }, { platform: process.env.PLATFORM || "ios", owned: process.env.OWNED === "1", usd: process.env.PRICES === "usd" ? USD : null });
  if (process.env.OWNED === "1") {
    await page.evaluate(() => localStorage.setItem("bd.supporter", "supporter"));
    await page.reload();
    await page.waitForTimeout(1500);
  }
  await setup();
  await page.locator('button[title="About BalauDeck"]').click();
  await page.waitForTimeout(500);
  await page.locator("button.about-support").click();
  await page.waitForTimeout(800);
  await page.mouse.move(1, 1);
};
