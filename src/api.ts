import { invoke, Channel } from "@tauri-apps/api/core";
import { readTextFile as fsReadTextFile } from "@tauri-apps/plugin-fs";
import type { AiCompleteReq, AiEvent, AiProvider, AiTurn } from "./ai/types";
import type { TableSchemaInfo } from "./ddl";
import type {
  ConnKind,
  DbProfile,
  DbUser,
  DumpProgress,
  UserDetail,
  Folder,
  GdriveStatus,
  ImportProgress,
  ImportSummary,
  JumpHostParam,
  Note,
  ProfileStore,
  QueryResult,
  StmtResult,
  S3Bucket,
  S3Listing,
  S3Preview,
  S3ObjectInfo,
  PreConnect,
  SpaKeys,
  S3Entry,
  KeyValue,
  SavedQuery,
  SchemaObjects,
  SftpEntry,
  FtpSecurity,
  SftpProfile,
  SshProfile,
  TunnelInfo,
  TunnelProfile,
  RdpProfile,
  VncProfile,
} from "./types";

/** What a Remote Desktop pane asks `rdp_connect` for. */
export type RdpConnectRequest = {
  session_id: string;
  profile_id?: string | null;
  /** Ad-hoc connection typed in the pane (no saved profile). */
  adhoc?: RdpProfile | null;
  password?: string | null;
  gateway_password?: string | null;
  width: number;
  height: number;
  scale?: number | null;
  /** Local volume for remote sound, 0–100 (default 100). */
  audio_volume?: number | null;
};

/** What a VNC pane asks `vnc_connect` for. */
export type VncConnectRequest = {
  session_id: string;
  profile_id?: string | null;
  adhoc?: VncProfile | null;
  password?: string | null;
  width: number;
  height: number;
};

/** Events a Remote Desktop session reports to its pane. */
export type RdpEvent =
  | { type: "status"; text: string }
  | { type: "connected"; reconnected?: boolean }
  | { type: "reconnecting"; attempt: number; max: number }
  | { type: "auth"; kerberos: boolean }
  | { type: "size"; width: number; height: number }
  | { type: "stats"; fps: number; ups: number; kbps: number }
  /** RDP only: what the sound channel is doing (see rdp_audio.rs). */
  | { type: "audio"; stage: "waiting" | "formats" | "playing" | "muted" | "error"; text: string }
  /** VNC only: where the time goes (see VncTrace in vnc.rs). */
  | {
      type: "trace";
      req_s: number;
      rects_s: number;
      mpx_s: number;
      jpeg: number;
      copies: number;
      max_drain: number;
      max_gap_ms: number;
      ack_avg_ms: number;
      ack_max_ms: number;
      ack_timeouts: number;
      input_s: number;
      input_wait_max_ms: number;
    }
  | { type: "pointer"; mode: "default" | "hidden" }
  | { type: "pointer"; mode: "bitmap"; width: number; height: number; hx: number; hy: number; rgba: string }
  | { type: "clipboard"; chars: number }
  | { type: "locks"; value: string }
  | { type: "notice"; text: string }
  | { type: "cert"; host_key: string; fingerprint: string; previous: string | null; detail: string }
  | { type: "error"; message: string }
  | { type: "closed"; reason: string };

/** One input event for `rdp_input` (keys are PC/AT set-1 scancodes, 0xE0xx = extended). */
export type RdpInputEv =
  /** `k`: KeyboardEvent.key, used by VNC to send the typed character's keysym;
   *  `pos` (VNC): send the key's position instead. */
  | { t: "key"; code: number; down: boolean; k?: string; pos?: boolean }
  | { t: "uni"; ch: string; down: boolean }
  | { t: "move"; x: number; y: number }
  | { t: "btn"; b: number; down: boolean }
  | { t: "wheel"; v: boolean; n: number }
  | { t: "release" };

/** Connection params sent to every DB/Mongo/Redis/S3 command. */
export type DbConnParams = {
  engine?: string;
  host: string;
  port: number;
  user: string;
  password?: string | null;
  database?: string | null;
  file?: string | null;
  profile_id?: string | null;
  /** S3 only: signing region (default "us-east-1"). */
  region?: string | null;
  /** S3 only: path-style addressing — keep on for MinIO/RustFS/IP endpoints. */
  path_style?: boolean | null;
  /** S3 only: connect over HTTPS instead of plain HTTP. */
  tls?: boolean | null;
  /** Postgres sslmode / extra CA PEM / real host name when tunnelled. */
  ssl_mode?: string | null;
  ssl_ca?: string | null;
  tls_host?: string | null;
  ssl_cert?: string | null;
  /** Client key PEM sent inline (unsaved form); else read from the keychain. */
  ssl_key?: string | null;
};

/** Optional S3 destination for `dbDump` — the finished dump is uploaded to
 *  `bucket`/`key` over this S3 connection instead of staying at the local
 *  `path`. With `transfer_job_id` set, the upload streams `transfer://progress`
 *  events (see transfers.ts) and honors transferCancel. */
export type DumpS3Target = {
  /** The S3 connection (engine "s3"). */
  params: DbConnParams;
  bucket: string;
  key: string;
  transfer_job_id?: string | null;
};

/** File-panel sessions: "ftp:…" ids are served by the ftp_* commands, the
 *  rest by sftp_* — so the panel calls one API for both protocols. */
const fileCmd = (id: string, op: string) => (id.startsWith("ftp:") ? `ftp_${op}` : `sftp_${op}`);

export const api = {
  profilesLoad: () => invoke<ProfileStore>("profiles_load"),
  /** Android 17 local-network permission (0 n/a, 1 granted, 2 denied). "request"
   *  returns 0 when Android won't show the dialog again (use "openSettings"). */
  localNetwork: (action: "status" | "request" | "openSettings") => invoke<number>("local_network", { action }),
  /** Supporter app icon. Get: the OS's current icon on iOS/Android, null on desktop. */
  appIconGet: () => invoke<string | null>("app_icon_get"),
  appIconSet: (id: string) => invoke<void>("app_icon_set", { id }),
  /** Read a text file the user picked. Android's picker returns a SAF
   *  `content://` URI and iOS a security-scoped `file://` URL, which std::fs
   *  can't open — plugin-fs can. Plain desktop paths go through Rust. */
  /** A picked file as a real local path: Android/iOS picker URIs are copied
   *  into the staging dir under their real name (see staging.rs); desktop
   *  paths pass through. Use before handing a picked file to a Rust command. */
  localPath: (path: string) =>
    /^[a-z][a-z0-9+.-]*:\/\//i.test(path) ? invoke<string>("stage_picked", { path }) : Promise.resolve(path),
  readTextFile: (path: string) =>
    /^[a-z][a-z0-9+.-]*:\/\//i.test(path) ? fsReadTextFile(path) : invoke<string>("read_text_file", { path }),

  /** Read one sheet of a spreadsheet (.xlsx/.xls/.xlsb/.ods) for the Import
   *  Wizard: header + data rows as strings, plus all sheet names. */
  readSpreadsheet: (path: string, sheet: string | null, hasHeader: boolean) =>
    invoke<{ sheets: string[]; sheet: string; header: string[]; rows: (string | null)[][] }>(
      "read_spreadsheet",
      { path, sheet, hasHeader },
    ),

  /** Write a result grid to an `.xlsx` file (bold header + typed cells). */
  writeXlsx: (path: string, columns: string[], rows: (string | null)[][], sheet?: string | null) =>
    invoke<void>("write_xlsx", { path, columns, rows, sheet: sheet ?? null }),

  sshProfileSave: (
    profile: SshProfile,
    password?: string | null,
    key?: string | null,
    passphrase?: string | null,
    jump?: { password?: string | null; key?: string | null; passphrase?: string | null },
    escalatePassword?: string | null,
    spa?: SpaKeys,
  ) =>
    invoke<SshProfile>("ssh_profile_save", {
      profile,
      password: password ?? null,
      key: key ?? null,
      passphrase: passphrase ?? null,
      jumpPassword: jump?.password ?? null,
      jumpKey: jump?.key ?? null,
      jumpPassphrase: jump?.passphrase ?? null,
      escalatePassword: escalatePassword ?? null,
      spaKey: spa?.key ?? null,
      spaHmacKey: spa?.hmac_key ?? null,
    }),
  sshProfileDelete: (id: string) => invoke<void>("ssh_profile_delete", { id }),
  secretExists: (kind: string, id: string, slot: string) =>
    invoke<boolean>("secret_exists", { kind, id, slot }),

  /** `sslKey`: PEM client key to store in the keychain; "" removes it; omit to keep. */
  dbProfileSave: (profile: DbProfile, password?: string | null, sslKey?: string | null) =>
    invoke<DbProfile>("db_profile_save", { profile, password: password ?? null, sslKey: sslKey ?? null }),
  dbProfileDelete: (id: string) => invoke<void>("db_profile_delete", { id }),

  sftpProfileSave: (
    profile: SftpProfile,
    password?: string | null,
    key?: string | null,
    passphrase?: string | null,
    jump?: { password?: string | null; key?: string | null; passphrase?: string | null },
    copySecretFrom?: string | null,
    sudoPassword?: string | null,
    spa?: SpaKeys,
  ) =>
    invoke<SftpProfile>("sftp_profile_save", {
      profile,
      password: password ?? null,
      key: key ?? null,
      passphrase: passphrase ?? null,
      jumpPassword: jump?.password ?? null,
      jumpKey: jump?.key ?? null,
      jumpPassphrase: jump?.passphrase ?? null,
      copySecretFrom: copySecretFrom ?? null,
      sudoPassword: sudoPassword ?? null,
      spaKey: spa?.key ?? null,
      spaHmacKey: spa?.hmac_key ?? null,
    }),
  sftpProfileDelete: (id: string) => invoke<void>("sftp_profile_delete", { id }),

  tunnelProfileSave: (
    profile: TunnelProfile,
    password?: string | null,
    key?: string | null,
    passphrase?: string | null,
    jump?: { password?: string | null; key?: string | null; passphrase?: string | null },
  ) =>
    invoke<TunnelProfile>("tunnel_profile_save", {
      profile,
      password: password ?? null,
      key: key ?? null,
      passphrase: passphrase ?? null,
      jumpPassword: jump?.password ?? null,
      jumpKey: jump?.key ?? null,
      jumpPassphrase: jump?.passphrase ?? null,
    }),
  tunnelProfileDelete: (id: string) => invoke<void>("tunnel_profile_delete", { id }),

  /** Remote Desktop. `password` / `gatewayPassword`: "" removes, omit to keep. */
  rdpProfileSave: (profile: RdpProfile, password?: string | null, gatewayPassword?: string | null) =>
    invoke<RdpProfile>("rdp_profile_save", {
      profile,
      password: password ?? null,
      gatewayPassword: gatewayPassword ?? null,
    }),
  rdpProfileDelete: (id: string) => invoke<void>("rdp_profile_delete", { id }),
  /** Start a session. Frames arrive as ArrayBuffers on `onFrame` (see rdp.rs for
   *  the layout); status / pointer / errors as JSON on `onEvent`. */
  rdpConnect: (
    req: RdpConnectRequest,
    onFrame: (buf: ArrayBuffer) => void,
    onEvent: (ev: RdpEvent) => void,
  ) => {
    const frames = new Channel<ArrayBuffer>();
    frames.onmessage = onFrame;
    const events = new Channel<RdpEvent>();
    events.onmessage = onEvent;
    return invoke<{ session_id: string; label: string; via: string | null }>("rdp_connect", { req, frames, events });
  },
  rdpInput: (sessionId: string, events: RdpInputEv[]) => invoke<void>("rdp_input", { sessionId, events }),
  /** macOS: the keyboard in use is an ISO (European) one, see setIsoMac. */
  keyboardIsIso: () => invoke<boolean>("keyboard_is_iso"),
  rdpFrameAck: (sessionId: string) => invoke<void>("rdp_frame_ack", { sessionId }),
  rdpResize: (sessionId: string, width: number, height: number, scale?: number | null) =>
    invoke<void>("rdp_resize", { sessionId, width, height, scale: scale ?? null }),
  rdpDisconnect: (sessionId: string) => invoke<void>("rdp_disconnect", { sessionId }),
  rdpAudioVolume: (sessionId: string, percent: number) => invoke<void>("rdp_audio_volume", { sessionId, percent }),
  /** Offer text to the remote clipboard: `text`, or the system clipboard when omitted. */
  rdpClipboardPush: (sessionId: string, text?: string | null) =>
    invoke<boolean>("rdp_clipboard_push", { sessionId, text: text ?? null }),
  rdpTrustCert: (hostKey: string, fingerprint: string) => invoke<void>("rdp_trust_cert", { hostKey, fingerprint }),
  rdpKnownCerts: () => invoke<Record<string, string>>("rdp_known_certs"),
  rdpForgetCert: (hostKey: string) => invoke<void>("rdp_forget_cert", { hostKey }),
  rdpParseFile: (text: string, fileName?: string | null) =>
    invoke<RdpProfile>("rdp_parse_file", { text, fileName: fileName ?? null }),

  // ---- VNC (vnc.rs) — same pane, frame format and input events as RDP ----
  vncProfileSave: (profile: VncProfile, password?: string | null) =>
    invoke<VncProfile>("vnc_profile_save", { profile, password: password ?? null }),
  vncProfileDelete: (id: string) => invoke<void>("vnc_profile_delete", { id }),
  vncConnect: (
    req: VncConnectRequest,
    onFrame: (buf: ArrayBuffer) => void,
    onEvent: (ev: RdpEvent) => void,
  ) => {
    const frames = new Channel<ArrayBuffer>();
    frames.onmessage = onFrame;
    const events = new Channel<RdpEvent>();
    events.onmessage = onEvent;
    return invoke<{ session_id: string; label: string; via: string | null; desktop: string }>("vnc_connect", { req, frames, events });
  },
  vncInput: (sessionId: string, events: RdpInputEv[]) => invoke<void>("vnc_input", { sessionId, events }),
  vncFrameAck: (sessionId: string) => invoke<void>("vnc_frame_ack", { sessionId }),
  vncResize: (sessionId: string, width: number, height: number) => invoke<void>("vnc_resize", { sessionId, width, height }),
  vncDisconnect: (sessionId: string) => invoke<void>("vnc_disconnect", { sessionId }),
  vncClipboardPush: (sessionId: string, text?: string | null) =>
    invoke<boolean>("vnc_clipboard_push", { sessionId, text: text ?? null }),

  folderCreate: (name: string) => invoke<Folder>("folder_create", { name, kind: "all" }),
  folderRename: (id: string, name: string) => invoke<void>("folder_rename", { id, name }),
  folderDelete: (id: string) => invoke<void>("folder_delete", { id }),
  folderMove: (id: string, parentId: string | null, beforeId: string | null) =>
    invoke<void>("folder_move", { id, parentId, beforeId }),
  profileSetFolder: (kind: ConnKind, id: string, folderId: string | null) =>
    invoke<void>("profile_set_folder", { kind, id, folderId }),
  profileDuplicate: (kind: ConnKind, id: string) =>
    invoke<ProfileStore>("profile_duplicate", { kind, id }),

  dbQuery: (
    params: {
      engine?: string;
      host: string;
      port: number;
      user: string;
      password?: string | null;
      database?: string | null;
      file?: string | null;
      profile_id?: string | null;
    },
    sql: string,
    maxRows?: number | null,
  ) => invoke<QueryResult>("db_query", { params, sql, maxRows: maxRows ?? null }),

  /** Run every ;-separated statement on one connection; one result grid each.
   *  With `jobId` the Run is stoppable via dbJobControl(jobId, "cancel"): the
   *  running statement is cancelled on the server and the list ends with a
   *  `cancelled` entry for it. */
  dbQueryMulti: (
    params: {
      engine?: string;
      host: string;
      port: number;
      user: string;
      password?: string | null;
      database?: string | null;
      file?: string | null;
      profile_id?: string | null;
    },
    sql: string,
    maxRows?: number | null,
    jobId?: string | null,
  ) => invoke<StmtResult[]>("db_query_multi", { params, sql, maxRows: maxRows ?? null, jobId: jobId ?? null }),

  dbExecBatch: (
    params: {
      engine?: string;
      host: string;
      port: number;
      user: string;
      password?: string | null;
      database?: string | null;
      file?: string | null;
      profile_id?: string | null;
    },
    statements: { sql: string; values: (string | null)[] }[],
    /** Grid edits require each statement to touch exactly one row (default).
     *  The Import Wizard passes false so DELETE (copy) and upsert-updates pass. */
    requireSingle?: boolean,
  ) => invoke<number[]>("db_exec_batch", { params, statements, requireSingle }),

  // Manual transactions (MySQL/MariaDB): pin a connection across statements.
  // The client owns `sessionId` (a UUID) and passes it to every follow-up call.
  dbTxBegin: (params: DbConnParams, sessionId: string) =>
    invoke<void>("db_tx_begin", { params, sessionId }),
  /** One statement on the pinned connection; stoppable like dbQueryMulti (a
   *  Stop ends the statement only — the transaction stays open). */
  dbTxExec: (sessionId: string, sql: string, maxRows?: number | null, jobId?: string | null) =>
    invoke<StmtResult[]>("db_tx_exec", { sessionId, sql, maxRows: maxRows ?? null, jobId: jobId ?? null }),
  dbTxCommit: (sessionId: string) => invoke<void>("db_tx_commit", { sessionId }),
  dbTxRollback: (sessionId: string) => invoke<void>("db_tx_rollback", { sessionId }),

  dbDisconnect: (params: {
    engine?: string;
    host: string;
    port: number;
    user: string;
    database?: string | null;
    file?: string | null;
  }) => invoke<void>("db_disconnect", { params }),

  /** Engine-aware list of databases (replaces the frontend's SHOW DATABASES). */
  dbListDatabases: (params: DbConnParams) =>
    invoke<string[]>("db_list_databases", { params }),

  /** Engine-aware primary-key columns of a table (enables the grid row-editor). */
  dbPrimaryKey: (params: DbConnParams, database: string, table: string) =>
    invoke<string[]>("db_primary_key", { params, database, table }),

  /** Engine-aware outgoing foreign keys of a table (powers grid FK click-through).
   *  Each entry: local `column` -> (`refTable`, `refColumn`). */
  dbForeignKeys: (params: DbConnParams, database: string, table: string) =>
    invoke<{ column: string; refTable: string; refColumn: string }[]>("db_foreign_keys", {
      params,
      database,
      table,
    }),

  /** Run designer DDL statements (CREATE/ALTER/DROP, incl. SQLite rebuild) in one
   *  transaction against `database`. Engine-aware on the backend. */
  dbExecDdl: (params: DbConnParams, database: string, statements: string[]) =>
    invoke<void>("db_exec_ddl", { params, database, statements }),

  /** Introspect an existing table's columns/FKs/indexes (drives the designer's
   *  Design mode + Show DDL). Engine-aware on the backend. */
  dbTableSchema: (params: DbConnParams, database: string, table: string) =>
    invoke<TableSchemaInfo>("db_table_schema", { params, database, table }),

  /** User-management: list accounts/roles, engine-aware. */
  dbListUsers: (params: DbConnParams) => invoke<DbUser[]>("db_list_users", { params }),
  /** One account's attributes + raw grants + memberships. */
  dbUserDetail: (params: DbConnParams, user: string, host: string) =>
    invoke<UserDetail>("db_user_detail", { params, user, host }),
  /** Run account-management statements (CREATE/ALTER/DROP USER, GRANT/REVOKE). */
  dbExecUserSql: (params: DbConnParams, statements: string[]) =>
    invoke<void>("db_exec_user_sql", { params, statements }),

  // MongoDB (document store — MongoPanel).
  mongoDatabases: (params: DbConnParams) => invoke<string[]>("mongo_databases", { params }),
  mongoCollections: (params: DbConnParams, database: string) =>
    invoke<string[]>("mongo_collections", { params, database }),
  mongoFind: (
    params: DbConnParams,
    database: string,
    collection: string,
    filter: string,
    limit?: number | null,
  ) => invoke<string[]>("mongo_find", { params, database, collection, filter, limit: limit ?? null }),
  mongoCount: (params: DbConnParams, database: string, collection: string, filter: string) =>
    invoke<number>("mongo_count", { params, database, collection, filter }),
  mongoInsert: (params: DbConnParams, database: string, collection: string, docJson: string) =>
    invoke<string>("mongo_insert", { params, database, collection, docJson }),
  mongoDelete: (params: DbConnParams, database: string, collection: string, idHex: string) =>
    invoke<number>("mongo_delete", { params, database, collection, idHex }),
  mongoReplace: (
    params: DbConnParams,
    database: string,
    collection: string,
    idHex: string,
    docJson: string,
  ) => invoke<number>("mongo_replace", { params, database, collection, idHex, docJson }),

  // Redis (key-value — RedisPanel).
  redisScan: (params: DbConnParams, pattern: string, cursor: number, count?: number | null) =>
    invoke<{ cursor: number; keys: { name: string; kind: string; ttl: number }[] }>("redis_scan", {
      params,
      pattern,
      cursor,
      count: count ?? null,
    }),
  redisGet: (params: DbConnParams, key: string) =>
    invoke<{ kind: string; value: string }>("redis_get", { params, key }),
  redisCommand: (params: DbConnParams, argv: string[]) =>
    invoke<string>("redis_command", { params, argv }),
  redisInfo: (params: DbConnParams) => invoke<string>("redis_info", { params }),
  redisSet: (params: DbConnParams, key: string, value: string) =>
    invoke<void>("redis_set", { params, key, value }),
  redisDel: (params: DbConnParams, key: string) => invoke<number>("redis_del", { params, key }),
  redisExpire: (params: DbConnParams, key: string, seconds: number) =>
    invoke<void>("redis_expire", { params, key, seconds }),

  // S3-compatible object storage (S3Panel).
  s3ListBuckets: (params: DbConnParams) => invoke<S3Bucket[]>("s3_list_buckets", { params }),
  s3CreateBucket: (params: DbConnParams, bucket: string) =>
    invoke<void>("s3_create_bucket", { params, bucket }),
  s3DeleteBucket: (params: DbConnParams, bucket: string) =>
    invoke<void>("s3_delete_bucket", { params, bucket }),
  s3ListObjects: (params: DbConnParams, bucket: string, prefix: string, token?: string | null) =>
    invoke<S3Listing>("s3_list_objects", { params, bucket, prefix, token: token ?? null }),
  /** With a `jobId`, streams `transfer://progress` events (see transfers.ts)
   *  and honors transferCancel; without one it behaves as a plain await. */
  s3Upload: (params: DbConnParams, bucket: string, key: string, localPath: string, jobId?: string) =>
    invoke<void>("s3_upload", { params, bucket, key, localPath, jobId: jobId ?? null }),
  /** Resolves to false when cancelled. The partial file stays, so the same call
   *  again continues it. */
  s3Download: (
    params: DbConnParams,
    bucket: string,
    key: string,
    localPath: string,
    jobId?: string,
  ) => invoke<boolean>("s3_download", { params, bucket, key, localPath, jobId: jobId ?? null }),
  /** Everything under a folder prefix into `<localDir>/<folder>/…`, as one
   *  transfer job. The same call again continues a stopped download. */
  s3DownloadPrefix: (params: DbConnParams, bucket: string, prefix: string, localDir: string, jobId?: string) =>
    invoke<{ files: number; skipped: number; complete: boolean }>("s3_download_prefix", {
      params,
      bucket,
      prefix,
      localDir,
      jobId: jobId ?? null,
    }),
  /** Delete what a stopped s3Download/s3DownloadPrefix kept for Resume. */
  s3DiscardPartial: (jobId: string) => invoke<void>("s3_discard_partial", { jobId }),
  /** Run a profile's "before connecting" steps without connecting (editor Test). */
  preconnectTest: (
    pc: PreConnect,
    host: string,
    port: number,
    user: string,
    spaKeys?: SpaKeys,
    profileId?: string | null,
  ) => invoke<void>("preconnect_test", { pc, host, port, user, spaKeys: spaKeys ?? null, profileId: profileId ?? null }),
  s3ObjectInfo: (params: DbConnParams, bucket: string, key: string) =>
    invoke<S3ObjectInfo>("s3_object_info", { params, bucket, key }),
  /** Replace the tag set (empty removes all). */
  s3SetTags: (params: DbConnParams, bucket: string, key: string, tags: KeyValue[]) =>
    invoke<void>("s3_set_tags", { params, bucket, key, tags }),
  /** Rewrite headers + user metadata (CopyObject onto itself, tags kept). */
  s3SetMetadata: (
    params: DbConnParams,
    bucket: string,
    key: string,
    m: {
      contentType: string;
      cacheControl: string;
      contentDisposition: string;
      contentEncoding: string;
      metadata: KeyValue[];
    },
  ) => invoke<void>("s3_set_metadata", { params, bucket, key, ...m }),
  s3GetText: (params: DbConnParams, bucket: string, key: string) =>
    invoke<string>("s3_get_text", { params, bucket, key, maxBytes: null }),
  /** Files (no folders) directly under `prefix`, newest first. */
  s3ListFiles: (params: DbConnParams, bucket: string, prefix: string) =>
    invoke<S3Entry[]>("s3_list_files", { params, bucket, prefix }),
  /** Stream a file/folder from an open SFTP session into S3 (one transfer job). */
  bridgeSftpToS3: (
    id: string,
    remotePath: string,
    isDir: boolean,
    params: DbConnParams,
    bucket: string,
    prefix: string,
    jobId?: string,
  ) =>
    invoke<void>("bridge_sftp_to_s3", { id, remotePath, isDir, params, bucket, prefix, jobId: jobId ?? null }),
  /** Stream an object, or a whole prefix (key ending "/"), into an SFTP folder. */
  bridgeS3ToSftp: (
    params: DbConnParams,
    bucket: string,
    key: string,
    id: string,
    remoteDir: string,
    jobId?: string,
  ) => invoke<void>("bridge_s3_to_sftp", { params, bucket, key, id, remoteDir, jobId: jobId ?? null }),
  s3DeleteObject: (params: DbConnParams, bucket: string, key: string) =>
    invoke<void>("s3_delete_object", { params, bucket, key }),
  /** Recursively delete everything under `prefix`; returns the object count. */
  s3DeletePrefix: (params: DbConnParams, bucket: string, prefix: string) =>
    invoke<number>("s3_delete_prefix", { params, bucket, prefix }),
  s3CreateFolder: (params: DbConnParams, bucket: string, prefix: string) =>
    invoke<void>("s3_create_folder", { params, bucket, prefix }),
  /** Server-side copy of one object; `deleteSource` turns it into a move/rename. */
  s3CopyObject: (
    params: DbConnParams,
    bucket: string,
    key: string,
    destBucket: string,
    destKey: string,
    deleteSource: boolean,
  ) =>
    invoke<void>("s3_copy_object", { params, bucket, key, destBucket, destKey, deleteSource }),
  /** Recursively copy everything under `prefix` (move when `deleteSource`);
   *  returns the object count. */
  s3CopyPrefix: (
    params: DbConnParams,
    bucket: string,
    prefix: string,
    destBucket: string,
    destPrefix: string,
    deleteSource: boolean,
  ) =>
    invoke<number>("s3_copy_prefix", {
      params,
      bucket,
      prefix,
      destBucket,
      destPrefix,
      deleteSource,
    }),
  s3Preview: (params: DbConnParams, bucket: string, key: string) =>
    invoke<S3Preview>("s3_preview", { params, bucket, key }),
  s3PutText: (params: DbConnParams, bucket: string, key: string, content: string, contentType?: string | null) =>
    invoke<void>("s3_put_text", { params, bucket, key, content, contentType: contentType ?? null }),

  /** With an `s3` target the dump is uploaded to the bucket instead of kept
   *  at `path` (which is then ignored, but still required by the command). */
  dbDump: (
    params: {
      engine?: string;
      host: string;
      port: number;
      user: string;
      password?: string | null;
      database?: string | null;
      file?: string | null;
      profile_id?: string | null;
    },
    database: string,
    table: string | null,
    path: string,
    exportId: string,
    onProgress: Channel<DumpProgress>,
    s3?: DumpS3Target | null,
    /** Throughput cap as a percent of the server's delivered rate (100 = full
     *  speed; lower eases load on a live DB). MySQL/MariaDB streaming path only. */
    throttlePct?: number,
  ) =>
    invoke<number>("db_dump", {
      params,
      database,
      table,
      path,
      exportId,
      onProgress,
      s3: s3 ?? null,
      throttlePct: throttlePct ?? 100,
    }),

  dbJobControl: (jobId: string, action: "pause" | "resume" | "cancel") =>
    invoke<void>("db_job_control", { jobId, action }),

  dbSchemaObjects: (
    params: {
      engine?: string;
      host: string;
      port: number;
      user: string;
      password?: string | null;
      database?: string | null;
      file?: string | null;
      profile_id?: string | null;
    },
    database: string,
  ) => invoke<SchemaObjects>("db_schema_objects", { params, database }),

  /** One AI turn: stream text deltas over `onEvent`, resolve with the finished
   *  assistant turn (text + tool_use blocks). The API key stays in the keychain
   *  — only the provider/model/messages/tools cross the IPC boundary. */
  aiComplete: (req: AiCompleteReq, onEvent: Channel<AiEvent>, requestId?: string) =>
    invoke<AiTurn>("ai_complete", {
      requestId: requestId ?? null,
      provider: req.provider,
      model: req.model,
      baseUrl: req.baseUrl ?? null,
      system: req.system ?? null,
      messages: req.messages,
      tools: req.tools,
      maxTokens: req.maxTokens ?? null,
      onEvent,
    }),
  /** Save (non-empty) or clear (null/"") a provider's API key in the keychain. */
  aiKeySave: (provider: AiProvider, key: string | null) =>
    invoke<void>("ai_key_save", { provider, key }),
  /** Abort an in-flight `aiComplete` started with this `requestId`. */
  aiCancel: (requestId: string) => invoke<boolean>("ai_cancel", { requestId }),
  aiKeyExists: (provider: AiProvider) => invoke<boolean>("ai_key_exists", { provider }),
  /** Models installed on a local Ollama server (for the model picker). */
  aiOllamaModels: (baseUrl: string) => invoke<string[]>("ai_ollama_models", { baseUrl }),
  /** Models an OpenAI-compatible endpoint lists at GET {base}/models (saved key). */
  aiOpenaiModels: (baseUrl: string) => invoke<string[]>("ai_openai_models", { baseUrl }),
  /** Claude models the saved key can use (newest first) + what "auto" resolves to. */
  aiAnthropicModels: (refresh = false) =>
    invoke<{ models: { id: string; display_name: string; created_at: string }[]; latest: string }>(
      "ai_anthropic_models",
      { refresh },
    ),

  querySave: (query: SavedQuery) => invoke<SavedQuery>("query_save", { query }),
  queryDelete: (id: string) => invoke<void>("query_delete", { id }),

  noteSave: (note: Note) => invoke<Note>("note_save", { note }),
  noteDelete: (id: string) => invoke<void>("note_delete", { id }),
  apiCollectionSave: (collection: import("./types").ApiCollectionRec) =>
    invoke<import("./types").ApiCollectionRec>("api_collection_save", { collection }),
  apiCollectionDelete: (id: string) => invoke<void>("api_collection_delete", { id }),
  drawingSave: (drawing: import("./types").DrawingRec) =>
    invoke<import("./types").DrawingRec>("drawing_save", { drawing }),
  /** Files opened from Finder since the last call. */
  openedFilesTake: () => invoke<{ path: string; name: string; text: string | null; error: string | null }[]>("opened_files_take"),
  drawingDelete: (id: string) => invoke<void>("drawing_delete", { id }),
  /** `secrets`: new values for secret vars (key → value, "" clears); omitted keys keep theirs. */
  apiEnvSave: (env: import("./types").ApiEnv, secrets: Record<string, string>) =>
    invoke<import("./types").ApiEnv>("api_env_save", { env, secrets }),
  apiEnvDelete: (id: string) => invoke<void>("api_env_delete", { id }),
  apiEnvSetVar: (envId: string, key: string, value: string) =>
    invoke<void>("api_env_set_var", { envId, key, value }),

  dbImportFile: (
    params: {
      engine?: string;
      host: string;
      port: number;
      user: string;
      password?: string | null;
      database?: string | null;
      file?: string | null;
      profile_id?: string | null;
    },
    path: string,
    database: string | null,
    importId: string,
    continueOnError: boolean,
    dropFirst: boolean,
    autocommitOff: boolean,
    multiQuery: boolean,
    encoding: string | null,
    preSql: string | null,
    onProgress: Channel<ImportProgress>,
  ) =>
    invoke<{ executed: number; failed: number; error: string | null }>("db_import_file", {
      params,
      path,
      database,
      importId,
      continueOnError,
      dropFirst,
      autocommitOff,
      multiQuery,
      encoding,
      preSql,
      onProgress,
    }),

  /** Data Transfer: copy selected tables — structure and/or data, chosen
   *  independently per table — from `source`/`sourceDb` to `target`/`targetDb`
   *  (same engine, v1). Two phases stream over two channels: `onDump` while
   *  reading the source, then `onImport` while writing the target. `transferId`
   *  drives pause/resume/cancel via dbJobControl. No intermediate file the user
   *  keeps; the import stays memory-bounded. */
  /** Cross-engine Data Transfer: rows only — the target DDL (`create`) and the
   *  after-load statements (`post`: FKs, sequence resets) come from
   *  crossTransfer.buildCrossPlan. */
  dbTransferCross: (
    source: DbConnParams,
    sourceDb: string,
    target: DbConnParams,
    targetDb: string,
    tables: import("./crossTransfer").XTable[],
    post: string[],
    totalRows: number,
    continueOnError: boolean,
    transferId: string,
    onDump: Channel<DumpProgress>,
    onImport: Channel<ImportProgress>,
  ) =>
    invoke<{ executed: number; failed: number; error: string | null }>("db_transfer_cross", {
      source,
      sourceDb,
      target,
      targetDb,
      tables,
      post,
      totalRows,
      continueOnError,
      transferId,
      onDump,
      onImport,
    }),
  dbTransfer: (
    source: DbConnParams,
    sourceDb: string,
    target: DbConnParams,
    targetDb: string,
    tables: { table: string; structure: boolean; data: boolean }[],
    routines: { name: string; kind: string }[],
    continueOnError: boolean,
    transferId: string,
    onDump: Channel<DumpProgress>,
    onImport: Channel<ImportProgress>,
  ) =>
    invoke<{ executed: number; failed: number; error: string | null }>("db_transfer", {
      source,
      sourceDb,
      target,
      targetDb,
      tables,
      routines,
      continueOnError,
      transferId,
      onDump,
      onImport,
    }),

  /** Approximate row count per base table in `database` (catalogue estimate for
   *  MySQL/pg/mssql, exact COUNT for SQLite) as a { table: rows } map. Instant
   *  even on large schemas; used by the Data Transfer picker. */
  dbRowCounts: (params: DbConnParams, database: string) =>
    invoke<Record<string, number>>("db_row_counts", { params, database }),

  sftpConnect: (params: {
    host: string;
    port: number;
    user: string;
    auth?: string;
    password?: string | null;
    key?: string | null;
    passphrase?: string | null;
    profile_id?: string | null;
    jump?: JumpHostParam;
    sftp_command?: string | null;
    pre_connect?: PreConnect | null;
    spa_keys?: SpaKeys | null;
  }) => invoke<string>("sftp_connect", { params }),
  /** FTP/FTPS session for the file panel. Its id starts with "ftp:", and the
   *  sftp* calls below route such ids to the matching ftp_* commands. */
  ftpConnect: (params: {
    host: string;
    port: number;
    user: string;
    password?: string | null;
    profile_id?: string | null;
    security?: FtpSecurity;
    passive?: boolean;
    insecure_tls?: boolean;
    pre_connect?: PreConnect | null;
    spa_keys?: SpaKeys | null;
  }) => invoke<string>("ftp_connect", { params }),
  sftpHome: (id: string) => invoke<string>(fileCmd(id, "home"), { id }),
  sftpList: (id: string, path: string) => invoke<SftpEntry[]>(fileCmd(id, "list"), { id, path }),
  /** SFTP only: creation times (name → epoch s) via the server's `stat`; best effort. */
  sftpCreated: (id: string, path: string) =>
    invoke<Record<string, number>>("sftp_created", { id, path }),
  /** With a `jobId`, streams `transfer://progress` events (see transfers.ts)
   *  and honors transferCancel; without one it behaves as a plain await. */
  sftpDownload: (id: string, remotePath: string, localPath: string, jobId?: string) =>
    invoke<void>(fileCmd(id, "download"), { id, remotePath, localPath, jobId: jobId ?? null }),
  /** Resolves with the paths it had to skip (unreadable on the server), each
   *  as "relative/path: reason" — empty when everything came down. */
  sftpDownloadDir: (id: string, remoteDir: string, localDir: string, jobId?: string) =>
    invoke<string[]>(fileCmd(id, "download_dir"), { id, remoteDir, localDir, jobId: jobId ?? null }),
  sftpPreview: (id: string, remotePath: string) =>
    invoke<S3Preview>(fileCmd(id, "preview"), { id, remotePath }),
  sftpWriteText: (id: string, remotePath: string, content: string) =>
    invoke<void>(fileCmd(id, "write_text"), { id, remotePath, content }),
  sftpUpload: (id: string, localPath: string, remotePath: string, jobId?: string) =>
    invoke<void>(fileCmd(id, "upload"), { id, localPath, remotePath, jobId: jobId ?? null }),
  sftpUploadDir: (id: string, localDir: string, remoteDir: string, jobId?: string) =>
    invoke<void>(fileCmd(id, "upload_dir"), { id, localDir, remoteDir, jobId: jobId ?? null }),
  sftpMkdir: (id: string, path: string) => invoke<void>(fileCmd(id, "mkdir"), { id, path }),
  sftpRename: (id: string, from: string, to: string) => invoke<void>(fileCmd(id, "rename"), { id, from, to }),
  /** Copy / move on the server itself; refuses to overwrite. */
  sftpCopy: (id: string, from: string, to: string, jobId?: string) =>
    invoke<void>(fileCmd(id, "copy"), { id, from, to, jobId: jobId ?? null }),
  sftpMove: (id: string, from: string, to: string, jobId?: string) =>
    invoke<void>(fileCmd(id, "move"), { id, from, to, jobId: jobId ?? null }),
  sftpChmod: (id: string, path: string, mode: number) =>
    invoke<void>(fileCmd(id, "chmod"), { id, path, mode }),
  sftpRemove: (id: string, path: string, isDir: boolean) =>
    invoke<void>(fileCmd(id, "remove"), { id, path, isDir }),
  sftpClose: (id: string) => invoke<void>(fileCmd(id, "close"), { id }),
  /** Stamp a remote file's modified time (epoch s) — folder sync uses it. */
  sftpSetMtime: (id: string, path: string, mtime: number) =>
    invoke<void>(fileCmd(id, "set_mtime"), { id, path, mtime }),

  /** This device's files, for the file panel's local pane and folder sync. */
  localHome: () => invoke<string>("localfs_home"),
  localList: (path: string) => invoke<SftpEntry[]>("localfs_list", { path }),
  localMkdir: (path: string) => invoke<void>("localfs_mkdir", { path }),
  localRename: (from: string, to: string) => invoke<void>("localfs_rename", { from, to }),
  localRemove: (path: string, isDir: boolean) => invoke<void>("localfs_remove", { path, isDir }),
  localSetMtime: (path: string, mtime: number) => invoke<void>("localfs_set_mtime", { path, mtime }),

  /** Flag a running job-id transfer for cancellation (cooperative — the
   *  backend cleans up and ends the job with a "cancelled" event, not an error). */
  transferCancel: (id: string) => invoke<void>("transfer_cancel", { id }),

  tunnelStart: (params: {
    host: string;
    port: number;
    user: string;
    auth?: string;
    password?: string | null;
    key?: string | null;
    passphrase?: string | null;
    profile_id?: string | null;
    jump?: JumpHostParam;
    mode?: string;
    remote_host: string;
    remote_port: number;
    local_port?: number;
  }) => invoke<TunnelInfo>("tunnel_start", { params }),
  tunnelStop: (id: string) => invoke<void>("tunnel_stop", { id }),
  tunnelList: () => invoke<TunnelInfo[]>("tunnel_list"),

  connectionsExport: (passphrase: string) =>
    invoke<string>("connections_export", { passphrase }),
  connectionsImport: (passphrase: string, bundle: string) =>
    invoke<ImportSummary>("connections_import", { passphrase, bundle }),
  writeTextFile: (path: string, contents: string) =>
    invoke<void>("write_text_file", { path, contents }),
  currentPlatform: () => invoke<string>("current_platform"),
  /** File/dir names in `dir` (dirs get a trailing "/"), capped at 500. */
  listDir: (dir: string, cwd: string | null = null) =>
    invoke<string[]>("local_listdir", { cwd, dir }),
  // Shells installed on this machine, for the Settings → Local terminal picker.
  listShells: () => invoke<{ path: string; label: string }[]>("list_shells"),
  // Store builds only: latest version + a store deep link (App Store lookup for
  // iOS/macOS, latest.json for Android). Null on error / up-to-date-unknown.
  storeLatestVersion: (platform: string) =>
    invoke<{ version: string; url: string } | null>("store_latest_version", { platform }),

  // Google Drive sync (desktop). Push/pull reuse the encrypted export bundle;
  // the passphrase is cached in the keychain so auto-sync can run unattended.
  gdriveStatus: () => invoke<GdriveStatus>("gdrive_auth_status"),
  gdriveConnect: () => invoke<GdriveStatus>("gdrive_auth_start"),
  gdriveDisconnect: () => invoke<void>("gdrive_auth_disconnect"),
  gdriveSetAutoSync: (enabled: boolean) =>
    invoke<void>("gdrive_set_auto_sync", { enabled }),
  gdrivePush: (passphrase: string) => invoke<number>("gdrive_sync_push", { passphrase }),
  gdrivePull: (passphrase: string) =>
    invoke<ImportSummary>("gdrive_sync_pull", { passphrase }),
  /** Unattended push using the cached passphrase; null if not eligible. */
  gdriveAutoPush: () => invoke<number | null>("gdrive_auto_push"),
  /** Unattended, throttled pull using the cached passphrase; null if it didn't run. */
  gdriveAutoPull: () => invoke<ImportSummary | null>("gdrive_auto_pull"),
};
