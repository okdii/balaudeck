// Supporter status — a thank-you for people who back development through the
// in-app purchase. It never gates a feature: supporters get cosmetic extras
// (crown badge now; extra icons/themes later), everyone keeps the full app.
//
// The store purchase (StoreKit / Play Billing) is the source of truth once it's
// wired in; this module only remembers the last verified state locally so the
// badge shows instantly on launch. Being a cosmetic flag, a local copy is fine.

import { useEffect, useState } from "react";

export type SupporterTier = "supporter" | "patron";

const KEY = "bd.supporter";
const listeners = new Set<() => void>();

export function supporterTier(): SupporterTier | null {
  try {
    const v = localStorage.getItem(KEY);
    return v === "supporter" || v === "patron" ? v : null;
  } catch {
    return null;
  }
}

/** Record the verified purchase state (null = none / refunded). */
export function setSupporterTier(tier: SupporterTier | null) {
  try {
    if (tier) localStorage.setItem(KEY, tier);
    else localStorage.removeItem(KEY);
  } catch {
    /* storage unavailable: badge just won't persist */
  }
  listeners.forEach((l) => l());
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

/** Test builds: `VITE_SUPPORTER_PREVIEW=1` shows a switch in About so the perks
 *  can be checked on a device before the store purchase exists. Off in normal
 *  release builds (the flag is inlined at build time). */
export const supporterPreview = import.meta.env.DEV || import.meta.env.VITE_SUPPORTER_PREVIEW === "1";

// Dev builds: also toggle from the console (`__bdSupporter("supporter")`, `__bdSupporter(null)`).
if (import.meta.env.DEV) {
  (window as unknown as { __bdSupporter: typeof setSupporterTier }).__bdSupporter = setSupporterTier;
}
