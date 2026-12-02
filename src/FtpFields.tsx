import type { FtpSecurity } from "./types";

/** FTP-specific connection options: password, TLS mode, passive/active data
 *  connections and certificate trust. Shared by the file panel's manual form
 *  and the profile editor. */
export function FtpFields({
  password,
  onPassword,
  saved,
  security,
  onSecurity,
  passive,
  onPassive,
  insecure,
  onInsecure,
}: {
  password: string;
  onPassword: (v: string) => void;
  /** A password is already in the keychain: blank keeps it. */
  saved?: boolean;
  security: FtpSecurity;
  onSecurity: (v: FtpSecurity) => void;
  passive: boolean;
  onPassive: (v: boolean) => void;
  insecure: boolean;
  onInsecure: (v: boolean) => void;
}) {
  return (
    <div className="ftp-fields">
      <input
        type="password"
        placeholder={saved ? "password (blank = keep saved)" : "password"}
        value={password}
        onChange={(e) => onPassword(e.target.value)}
        autoComplete="off"
      />
      <label>
        Encryption
        <select value={security} onChange={(e) => onSecurity(e.target.value as FtpSecurity)}>
          <option value="explicit">Explicit TLS (FTPES, AUTH TLS) — recommended</option>
          <option value="implicit">Implicit TLS (FTPS, port 990)</option>
          <option value="none">None — plain FTP (password sent unencrypted)</option>
        </select>
      </label>
      <label className="check-row">
        <input type="checkbox" checked={passive} onChange={(e) => onPassive(e.target.checked)} />
        <span>
          Passive mode (PASV){" "}
          <small>— the client opens the data connection; works through NAT and firewalls. Untick for active (PORT).</small>
        </span>
      </label>
      {security !== "none" && (
        <label className="check-row">
          <input type="checkbox" checked={insecure} onChange={(e) => onInsecure(e.target.checked)} />
          <span>
            Accept self-signed certificate <small>— skips certificate verification</small>
          </span>
        </label>
      )}
    </div>
  );
}
