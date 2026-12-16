import { useEffect, useRef, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Icon } from "./Icon";
import { forgetGithubSponsor, githubSponsor, githubSponsorApi, useSupporter } from "./supporter";

type Phase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "code"; code: string; uri: string; copied: boolean }
  | { kind: "none"; login: string }
  | { kind: "error"; message: string };

/** About → "Already sponsoring on GitHub?": verifies a GitHub Sponsors backer
 *  through GitHub's device flow and turns on the supporter perks. Direct desktop
 *  builds only; renders nothing where the check isn't available. */
export function GithubSponsorVerify() {
  useSupporter(); // re-render when the verified tier changes
  const [available, setAvailable] = useState(false);
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const timer = useRef<number | undefined>(undefined);
  const alive = useRef(true);
  const verified = githubSponsor();

  useEffect(() => {
    alive.current = true;
    githubSponsorApi.available().then((a) => alive.current && setAvailable(a));
    return () => {
      alive.current = false;
      window.clearTimeout(timer.current);
      githubSponsorApi.cancel();
    };
  }, []);

  if (!available) return null;

  const poll = (secs: number) => {
    timer.current = window.setTimeout(async () => {
      try {
        const r = await githubSponsorApi.poll();
        if (!alive.current) return;
        if (r.status === "pending") poll(r.interval);
        else if (r.status === "done") setPhase(r.tier || r.contributor ? { kind: "idle" } : { kind: "none", login: r.login });
        else if (r.status === "denied") setPhase({ kind: "error", message: "Sign-in was cancelled on GitHub." });
        else setPhase({ kind: "error", message: "The code expired. Try again." });
      } catch (e) {
        if (alive.current) setPhase({ kind: "error", message: String(e) });
      }
    }, secs * 1000);
  };

  const start = async () => {
    setPhase({ kind: "starting" });
    try {
      const s = await githubSponsorApi.start();
      let copied = false;
      try {
        await navigator.clipboard.writeText(s.user_code);
        copied = true;
      } catch {
        /* show the code; the user can type it */
      }
      setPhase({ kind: "code", code: s.user_code, uri: s.verification_uri, copied });
      openUrl(s.verification_uri).catch(() => {});
      poll(s.interval);
    } catch (e) {
      setPhase({ kind: "error", message: String(e) });
    }
  };

  const cancel = () => {
    window.clearTimeout(timer.current);
    githubSponsorApi.cancel();
    setPhase({ kind: "idle" });
  };

  if (verified && phase.kind === "idle") {
    return (
      <div className="gh-sponsor">
        <span className="gh-sponsor-note ok">
          <Icon name="crown" size={13} /> {verified.tier ? "GitHub sponsor" : "Contributor"} <b>@{verified.login}</b> — thank you!
        </span>
        <button className="ghost sm" onClick={forgetGithubSponsor} title="Remove the perks verified with GitHub on this device">
          Forget
        </button>
      </div>
    );
  }

  return (
    <div className="gh-sponsor">
      {(phase.kind === "idle" || phase.kind === "starting") && (
        <button className="ghost sm" onClick={start} disabled={phase.kind === "starting"}>
          <Icon name="crown" size={13} />
          {phase.kind === "starting" ? "Contacting GitHub…" : "Sponsor or contributor on GitHub? Get your supporter perks"}
        </button>
      )}
      {phase.kind === "code" && (
        <div className="gh-sponsor-code">
          <span className="gh-sponsor-note">
            Enter this code on GitHub{phase.copied ? " (copied)" : ""}:
          </span>
          <code className="gh-sponsor-usercode">{phase.code}</code>
          <div className="gh-sponsor-actions">
            <button className="ghost sm" onClick={() => openUrl(phase.uri).catch(() => {})}>
              Open {phase.uri.replace(/^https?:\/\//, "")}
            </button>
            <button className="ghost sm" onClick={cancel}>
              Cancel
            </button>
          </div>
          <span className="gh-sponsor-note">Waiting for GitHub…</span>
        </div>
      )}
      {phase.kind === "none" && (
        <div className="gh-sponsor-code">
          <span className="gh-sponsor-note">
            <b>@{phase.login}</b> hasn't sponsored or contributed to BalauDeck on GitHub yet. Sponsor with the link above, then
            check again.
          </span>
          <button className="ghost sm" onClick={start}>
            Check again
          </button>
        </div>
      )}
      {phase.kind === "error" && (
        <div className="gh-sponsor-code">
          <span className="gh-sponsor-note err">{phase.message}</span>
          <button className="ghost sm" onClick={start}>
            Try again
          </button>
        </div>
      )}
    </div>
  );
}
