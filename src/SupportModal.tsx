import { useEffect, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Icon } from "./Icon";
import { PRODUCTS, store, useSupporter, type StoreProduct } from "./supporter";
import iconGold from "./assets/app-icons/gold.png";
import iconMidnight from "./assets/app-icons/midnight.png";
import iconLight from "./assets/app-icons/light.png";
import iconMono from "./assets/app-icons/mono.png";

const TIP_LABELS = ["Small tip", "Medium tip", "Large tip"];
const PRIVACY_URL = "https://okdii.com/balaudeck/privacy";
// Apple's standard licence agreement (BalauDeck has no custom EULA).
const APPLE_EULA_URL = "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/";
const MANAGE_SUBS_URL = {
  ios: "https://apps.apple.com/account/subscriptions",
  macos: "https://apps.apple.com/account/subscriptions",
  android: "https://play.google.com/store/account/subscriptions?package=com.okdii.balaudeck",
};

/** "Support BalauDeck": supporter tiers + tips through the App Store / Google
 *  Play (iOS, Android and the Mac App Store build). One-time purchases; everything in the app stays free —
 *  supporters only get cosmetic thank-yous (see supporter.ts). */
export function SupportModal({ onClose, platform }: { onClose: () => void; platform: "ios" | "android" | "macos" }) {
  const apple = platform === "ios" || platform === "macos";
  const storeName = apple ? "App Store" : "Google Play";
  const tier = useSupporter();
  const [products, setProducts] = useState<StoreProduct[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<{ text: string; ok?: boolean } | null>(null);

  useEffect(() => {
    store
      .products()
      .then(setProducts)
      .catch((e) => setLoadError(String(e)));
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopImmediatePropagation();
        onClose();
      }
    };
    // Capture phase, so Escape closes this sheet before About sees it.
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  const product = (id: string) => products?.find((p) => p.id === id);

  async function buy(id: string) {
    if (busy) return;
    setBusy(id);
    setNote(null);
    try {
      const status = await store.purchase(id);
      const tip = (PRODUCTS.tips as readonly string[]).includes(id);
      if (status === "purchased" || status === "owned") {
        setNote({
          ok: true,
          text: tip
            ? "Thank you so much for the tip! ♥"
            : id === PRODUCTS.monthly
              ? "Thank you for your monthly support! Your perks are on for good — see Settings → Appearance."
              : "Thank you for supporting BalauDeck! Your perks are on — see Settings → Appearance.",
        });
      } else if (status === "pending") {
        setNote({ text: "Your purchase is pending approval. The perks turn on once it goes through." });
      }
    } catch (e) {
      setNote({ text: `Purchase failed: ${e}` });
    } finally {
      setBusy(null);
    }
  }

  async function restore() {
    if (busy) return;
    setBusy("restore");
    setNote(null);
    try {
      const t = await store.restore();
      setNote(
        t
          ? { ok: true, text: `Restored: you're a ${t === "patron" ? "Patron" : "Supporter"}. Thank you!` }
          : { text: "No supporter purchase found for this account." },
      );
    } catch (e) {
      setNote({ text: `Restore failed: ${e}` });
    } finally {
      setBusy(null);
    }
  }

  function TierCard({
    id,
    name,
    blurb,
    owned,
    suffix = "",
  }: {
    id: string;
    name: string;
    blurb: string;
    owned: boolean;
    suffix?: string;
  }) {
    const p = product(id);
    return (
      <div className={"support-tier" + (owned ? " owned" : "")}>
        <div className="support-tier-head">
          <span className="support-tier-name">
            <Icon name="crown" size={15} /> {name}
          </span>
          {owned ? (
            <span className="support-owned">
              <Icon name="check" size={13} /> Yours
            </span>
          ) : (
            <button className="primary sm" disabled={!p || !!busy} onClick={() => buy(id)}>
              {busy === id ? "…" : p ? p.price + suffix : "—"}
            </button>
          )}
        </div>
        <p>{blurb}</p>
      </div>
    );
  }

  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        // Rendered inside About's backdrop: don't let the click close About too.
        e.stopPropagation();
        onClose();
      }}
    >
      <div className="modal support-modal" onClick={(e) => e.stopPropagation()}>
        <div className="support-head">
          <h3>
            <Icon name="crown" size={18} /> Support BalauDeck
          </h3>
          <button className="icon" title="Close" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>

        <p className="support-intro">
          BalauDeck is free and every feature stays free. If it's useful to you, you can back its
          development — supporters get a few thank-you extras:
        </p>
        <ul className="support-perks">
          <li>
            <Icon name="crown" size={13} /> A crown next to BalauDeck and a badge in About
          </li>
          <li>
            <span className="support-icons">
              {[iconGold, iconMidnight, iconLight, iconMono].map((src) => (
                <img key={src} src={src} alt="" width={22} height={22} />
              ))}
            </span>
            Four alternate app icons
          </li>
          <li>
            <Icon name="palette" size={13} /> Extra accent colours and terminal themes
          </li>
        </ul>

        {loadError ? (
          <p className="support-note">The store isn't available right now ({loadError}).</p>
        ) : !products ? (
          <p className="support-note">Loading prices…</p>
        ) : null}

        <TierCard
          id={PRODUCTS.supporter}
          name="Supporter"
          blurb="All the extras above. One-time purchase."
          owned={tier !== null}
        />
        <TierCard
          id={PRODUCTS.monthly}
          name="Monthly Supporter"
          blurb="Back BalauDeck every month. You get the Supporter extras, and they stay yours even if you cancel."
          owned={false}
          suffix=" / month"
        />
        <p className="support-legal">
          Auto-renews monthly{product(PRODUCTS.monthly) ? ` at ${product(PRODUCTS.monthly)!.price}` : ""} until
          cancelled. Payment is charged to your {storeName} account; cancel any time in your {storeName}{" "}
          subscriptions, at least 24 hours before the renewal date.{" "}
          <a onClick={() => openUrl(MANAGE_SUBS_URL[platform]).catch(() => {})}>Manage subscription</a>
        </p>
        <TierCard
          id={PRODUCTS.patron}
          name="Patron"
          blurb="Everything in Supporter, with a Patron badge — for those who'd like to give a bit more."
          owned={tier === "patron"}
        />

        <div className="support-tips">
          <span>Or leave a tip</span>
          <div>
            {PRODUCTS.tips.map((id, i) => {
              const p = product(id);
              return (
                <button
                  key={id}
                  className="ghost sm"
                  title={TIP_LABELS[i]}
                  disabled={!p || !!busy}
                  onClick={() => buy(id)}
                >
                  {busy === id ? "…" : p ? p.price : TIP_LABELS[i]}
                </button>
              );
            })}
          </div>
        </div>

        {note && <p className={"support-note" + (note.ok ? " ok" : "")}>{note.text}</p>}

        <div className="support-foot">
          <button className="ghost sm" disabled={!!busy} onClick={restore}>
            {busy === "restore" ? "Restoring…" : "Restore purchases"}
          </button>
          <span>
            {apple && (
              <>
                <a onClick={() => openUrl(APPLE_EULA_URL).catch(() => {})}>Terms of Use</a> ·{" "}
              </>
            )}
            <a onClick={() => openUrl(PRIVACY_URL).catch(() => {})}>Privacy Policy</a>
          </span>
        </div>
      </div>
    </div>
  );
}
