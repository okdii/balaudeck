import { api, type DbConnParams } from "./api";
import { DB_ENGINES, type DbProfile, type SshProfile } from "./types";

/** Is "Protect data" on for this saved connection? Read afresh: it may have been
 *  changed while the pane was open. The backend (protect.rs) checks it too. */
export async function isDataProtected(profileId: string | null | undefined): Promise<boolean> {
  if (!profileId) return false; // ad-hoc connection
  return api
    .profilesLoad()
    .then((s) => {
      const p = s.db.find((x) => x.id === profileId);
      return !!p && p.protect_data !== false;
    })
    .catch(() => true);
}

/**
 * Build the backend connection params for a DB profile, starting an SSH tunnel
 * first when the profile routes through one (the backend then only ever sees
 * 127.0.0.1:<local_port>). Shared by the Mongo + Redis panels; the SQL DbPanel
 * has its own copy woven into its richer connect flow.
 *
 * `password`, when given, is sent inline (ad-hoc / manual connections that were
 * never saved to a profile). Omitting it keeps today's behaviour: the backend
 * looks the secret up in the keychain by `profile_id`.
 */
export async function openDbConnection(
  prefill: DbProfile,
  sshProfiles: SshProfile[],
  password?: string | null,
): Promise<{ params: DbConnParams; tunnelId: string | null }> {
  let host = prefill.host;
  let port = prefill.port;
  let tunnelId: string | null = null;
  const fileBased = DB_ENGINES[prefill.engine]?.fileBased ?? false;
  const viaSsh = prefill.via_ssh_profile_id ?? null;

  if (viaSsh && !fileBased) {
    const ssh = sshProfiles.find((s) => s.id === viaSsh);
    if (!ssh) throw new Error("SSH profile for tunnel not found");
    const t = await api.tunnelStart({
      host: ssh.host,
      port: ssh.port,
      user: ssh.user,
      auth: ssh.auth,
      profile_id: ssh.id,
      remote_host: prefill.host,
      remote_port: prefill.port,
      local_port: 0,
    });
    host = "127.0.0.1";
    port = t.local_port;
    tunnelId = t.id;
  }

  return {
    params: {
      engine: prefill.engine,
      host,
      port,
      user: prefill.user,
      password: password ?? null,
      database: prefill.database,
      file: prefill.file ?? null,
      profile_id: prefill.id,
      region: prefill.region ?? null,
      path_style: prefill.path_style ?? null,
      tls: prefill.tls ?? null,
      ssl_mode: prefill.ssl_mode ?? null,
      ssl_ca: prefill.ssl_ca ?? null,
      ssl_cert: prefill.ssl_cert ?? null,
      // Through a tunnel `host` is 127.0.0.1; certificate checks need the real name.
      tls_host: tunnelId ? prefill.host : null,
    },
    tunnelId,
  };
}
