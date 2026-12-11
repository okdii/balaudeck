// Supporter status — a thank-you for people who back development through an
// in-app purchase. It never gates a feature: supporters get cosmetic extras
// (crown badge, alternate app icons, extra accents / terminal schemes);
// everyone keeps the full app.
//
// The store is the source of truth (StoreKit 2 on iOS, Play Billing on Android,
// via src-tauri/plugins/tauri-plugin-iap). This module keeps the last verified
// state locally so the perks show instantly on launch, and refreshes it from
// the store on every launch (a refund takes the perks away again).

import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";

export type SupporterTier = "supporter" | "patron";

/** Store product ids (same on App Store Connect and Play Console). */
export const PRODUCTS = {
  supporter: "com.okdii.balaudeck.supporter",
  patron: "com.okdii.balaudeck.patron",
  /** Auto-renewable, monthly. Anyone who has ever subscribed keeps the
   *  Supporter perks for good, even after cancelling. */
  monthly: "com.okdii.balaudeck.monthly",
  tips: [
    "com.okdii.balaudeck.tip.small",
    "com.okdii.balaudeck.tip.medium",
    "com.okdii.balaudeck.tip.large",
  ],
} as const;

const KEY = "bd.supporter"; // tier from the store
const PREVIEW_KEY = "bd.supporter.preview"; // test builds only
// Set once the store has shown a monthly subscription. Never cleared: the perks
// stay after the subscription lapses. iOS can also re-derive it from the
// transaction history; Play only reports active subscriptions, so on Android
// this flag is what keeps them (until the app's data is cleared).
const EVER_MONTHLY_KEY = "bd.supporter.monthly";
const listeners = new Set<() => void>();

/** Test builds: `VITE_SUPPORTER_PREVIEW=1` shows a switch in About so the perks
 *  can be checked on a device without buying. Off in normal release builds
 *  (the flag is inlined at build time). */
export const supporterPreview = import.meta.env.DEV || import.meta.env.VITE_SUPPORTER_PREVIEW === "1";

function read(key: string): SupporterTier | null {
  try {
    const v = localStorage.getItem(key);
    return v === "supporter" || v === "patron" ? v : null;
  } catch {
    return null;
  }
}

function write(key: string, tier: SupporterTier | null) {
  try {
    if (tier) localStorage.setItem(key, tier);
    else localStorage.removeItem(key);
  } catch {
    /* storage unavailable: perks just won't persist */
  }
  listeners.forEach((l) => l());
}

const rank = (t: SupporterTier | null) => (t === "patron" ? 2 : t === "supporter" ? 1 : 0);

export function supporterTier(): SupporterTier | null {
  const bought = read(KEY);
  const preview = supporterPreview ? read(PREVIEW_KEY) : null;
  return rank(preview) > rank(bought) ? preview : bought;
}

/** Test-build switch (About). Never touches the purchased state. */
export function setPreviewTier(tier: SupporterTier | null) {
  write(PREVIEW_KEY, tier);
}

export function isSupporter(): boolean {
  return supporterTier() !== null;
}

/** Subscribe outside React (settings.ts re-applies accent / terminal scheme). */
export function onSupporterChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

export function useSupporter(): SupporterTier | null {
  const [tier, setTier] = useState(supporterTier);
  useEffect(() => {
    const l = () => setTier(supporterTier());
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  }, []);
  return tier;
}

// --- Store ------------------------------------------------------------------

export interface StoreProduct {
  id: string;
  title: string;
  description: string;
  /** Localised price string from the store, e.g. "RM 19.90". */
  price: string;
}

export type PurchaseStatus = "purchased" | "pending" | "cancelled" | "owned";

function everMonthly(): boolean {
  try {
    return localStorage.getItem(EVER_MONTHLY_KEY) === "1";
  } catch {
    return false;
  }
}

function tierFrom(owned: string[]): SupporterTier | null {
  if (owned.includes(PRODUCTS.monthly)) {
    try {
      localStorage.setItem(EVER_MONTHLY_KEY, "1");
    } catch {
      /* ignore */
    }
  }
  if (owned.includes(PRODUCTS.patron)) return "patron";
  if (owned.includes(PRODUCTS.supporter) || everMonthly()) return "supporter";
  return null;
}

export const store = {
  products: () =>
    invoke<{ products: StoreProduct[] }>("plugin:iap|products", {
      ids: [PRODUCTS.supporter, PRODUCTS.patron, ...PRODUCTS.tips],
      subs: [PRODUCTS.monthly],
    }).then((r) => r.products),

  async purchase(id: string): Promise<PurchaseStatus> {
    const consumable = (PRODUCTS.tips as readonly string[]).includes(id);
    const subscription = id === PRODUCTS.monthly;
    const r = await invoke<{ status: PurchaseStatus }>("plugin:iap|purchase", { id, consumable, subscription });
    // A bought/already-owned tier: re-read the store so the perks follow it.
    if (!consumable && (r.status === "purchased" || r.status === "owned")) await refreshSupporter();
    return r.status;
  },

  /** Ask the store to re-sync (App Store sign-in prompt on iOS). */
  async restore(): Promise<SupporterTier | null> {
    const r = await invoke<{ owned: string[] }>("plugin:iap|restore");
    const tier = tierFrom(r.owned);
    write(KEY, tier);
    return tier;
  },
};

/** Re-read owned purchases from the store (launch, after a purchase). Silent:
 *  on error (offline, no store) the last known state is kept. */
export async function refreshSupporter(): Promise<void> {
  try {
    const r = await invoke<{ owned: string[] }>("plugin:iap|entitlements");
    const tier = tierFrom(r.owned);
    if (tier !== read(KEY)) write(KEY, tier);
  } catch {
    /* keep the cached tier */
  }
}

// Dev builds: also toggle from the console (`__bdSupporter("supporter")`, `__bdSupporter(null)`).
if (import.meta.env.DEV) {
  (window as unknown as { __bdSupporter: typeof setPreviewTier }).__bdSupporter = setPreviewTier;
}
