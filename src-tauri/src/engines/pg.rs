//! PostgreSQL driver via `tokio-postgres`. Uses the simple-query protocol so
//! every column value comes back as its text representation — no per-type
//! decoding needed for a generic display grid. Connections are made per call
//! (no pool yet); fine for v1 and identical behaviour over a tunnel (the
//! frontend redirects to 127.0.0.1:<local_port>).

use crate::db::{
    DbConnectParams, DumpProgress, ImportProgress, ImportResult, InsertBudget, JobCtl, QueryResult,
    Routine, SchemaObjects, TableSel,
};
use crate::engines::ImportReader;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::Duration;
use tauri::ipc::Channel;
use tokio_postgres::{Config, NoTls, SimpleQueryMessage};

#[cfg(test)]
mod tls_tests {
    use super::*;

    /// Live: `BD_PGSSL_TEST="<ssl-only port>:<plain port>:<ca.pem path>"` against
    /// a server whose pg_hba only allows hostssl, cert for DNS:pg.test, signed by ca.pem.
    #[tokio::test]
    #[ignore]
    async fn pg_sslmodes_live() {
        let env = std::env::var("BD_PGSSL_TEST").expect("BD_PGSSL_TEST");
        let v: Vec<&str> = env.splitn(3, ':').collect();
        let (ssl_port, plain_port) = (v[0].parse::<u16>().unwrap(), v[1].parse::<u16>().unwrap());
        let ca = std::fs::read_to_string(v[2]).unwrap();
        let mk = |port: u16, mode: Option<&str>, ca: Option<&str>, name: Option<&str>| DbConnectParams {
            engine: "postgres".into(), host: "127.0.0.1".into(), port, user: "postgres".into(),
            password: Some("demopass".into()), database: None, file: None, profile_id: None,
            region: None, path_style: None, tls: None,
            ssl_mode: mode.map(str::to_string), ssl_ca: ca.map(str::to_string), tls_host: name.map(str::to_string),
            ssl_cert: None, ssl_key: None,
        };
        let ok = |r: Result<tokio_postgres::Client, String>, what: &str| match r {
            Ok(_) => println!("OK   {what}"),
            Err(e) => panic!("{what}: expected success, got {e}"),
        };
        let bad = |r: Result<tokio_postgres::Client, String>, what: &str| match r {
            Ok(_) => panic!("{what}: expected failure"),
            Err(e) => println!("FAIL {what} (expected): {e}"),
        };
        ok(connect(&mk(ssl_port, None, None, None), None).await, "ssl-only server, default (prefer)");
        bad(connect(&mk(ssl_port, Some("disable"), None, None), None).await, "ssl-only server, disable");
        ok(connect(&mk(ssl_port, Some("require"), None, None), None).await, "ssl-only server, require");
        bad(connect(&mk(ssl_port, Some("verify-full"), None, Some("pg.test")), None).await, "verify-full, CA not trusted");
        ok(connect(&mk(ssl_port, Some("verify-full"), Some(&ca), Some("pg.test")), None).await, "verify-full, CA + real name");
        bad(connect(&mk(ssl_port, Some("verify-full"), Some(&ca), None), None).await, "verify-full, name mismatch");
        ok(connect(&mk(ssl_port, Some("verify-ca"), Some(&ca), None), None).await, "verify-ca, CA, name ignored");
        ok(connect(&mk(plain_port, None, None, None), None).await, "plain server, default (prefer)");
        bad(connect(&mk(plain_port, Some("require"), None, None), None).await, "plain server, require");
        // TLS really in use on the ssl server:
        let c = connect(&mk(ssl_port, Some("require"), None, None), None).await.unwrap();
        let r = c.simple_query("SELECT ssl::text FROM pg_stat_ssl WHERE pid = pg_backend_pid()").await.unwrap();
        let on = r.iter().find_map(|m| if let SimpleQueryMessage::Row(row) = m { row.get(0).map(str::to_string) } else { None });
        assert_eq!(on.as_deref(), Some("true"), "pg_stat_ssl says TLS");
        println!("OK   pg_stat_ssl.ssl = true");
    }

    /// Live: `BD_PGMTLS_TEST="<port>:<dir>"` — server requires clientcert=verify-full;
    /// <dir> holds ca.pem, client.pem/client.key.pem (CA-signed, CN=postgres) and
    /// rogue.pem/rogue.key.pem (self-signed).
    #[tokio::test]
    #[ignore]
    async fn pg_client_cert_live() {
        let env = std::env::var("BD_PGMTLS_TEST").expect("BD_PGMTLS_TEST");
        let (port, dir) = env.split_once(':').unwrap();
        let port: u16 = port.parse().unwrap();
        let rd = |f: &str| std::fs::read_to_string(format!("{dir}/{f}")).unwrap();
        let mk = |mode: &str, cert: Option<String>, key: Option<String>| DbConnectParams {
            engine: "postgres".into(), host: "127.0.0.1".into(), port, user: "postgres".into(),
            password: Some("demopass".into()), database: None, file: None, profile_id: None,
            region: None, path_style: None, tls: None,
            ssl_mode: Some(mode.into()), ssl_ca: Some(rd("ca.pem")), tls_host: Some("pg.test".into()),
            ssl_cert: cert, ssl_key: key,
        };
        let r = connect(&mk("verify-full", None, None), None).await;
        println!("no client cert -> {:?}", r.as_ref().err());
        assert!(r.is_err(), "server must refuse without a client cert");
        let r = connect(&mk("verify-full", Some(rd("client.pem")), Some(rd("client.key.pem"))), None).await;
        assert!(r.is_ok(), "CA-signed client cert: {:?}", r.err());
        println!("OK   verify-full + client cert");
        let r = connect(&mk("require", Some(rd("client.pem")), Some(rd("client.key.pem"))), None).await;
        assert!(r.is_ok(), "require + client cert: {:?}", r.err());
        println!("OK   require + client cert");
        let r = connect(&mk("verify-full", Some(rd("rogue.pem")), Some(rd("rogue.key.pem"))), None).await;
        println!("rogue cert -> {:?}", r.as_ref().err());
        assert!(r.is_err(), "self-signed client cert must be refused");
        let r = connect(&mk("verify-full", Some(rd("client.pem")), None), None).await;
        println!("cert w/o key -> {:?}", r.as_ref().err());
        assert!(r.is_err());
        let r = connect(&mk("verify-full", Some(rd("client.pem")), Some(rd("rogue.key.pem"))), None).await;
        println!("mismatched key -> {:?}", r.as_ref().err());
        assert!(r.is_err());
    }

    #[test]
    fn sslmode_parse() {
        assert_eq!(tls::Mode::parse(None).unwrap(), tls::Mode::Prefer);
        assert_eq!(tls::Mode::parse(Some("Verify-Full")).unwrap(), tls::Mode::VerifyFull);
        assert!(tls::Mode::parse(Some("bogus")).is_err());
        assert!(tls::roots(Some("not a pem")).is_err());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(db: Option<&str>) -> DbConnectParams {
        DbConnectParams {
            engine: "postgres".into(),
            host: "127.0.0.1".into(),
            port: 55432,
            user: "postgres".into(),
            password: Some("demopass".into()),
            database: db.map(|s| s.to_string()),
            file: None,
            profile_id: None,
            region: None,
            path_style: None,
            tls: None, ssl_mode: None, ssl_ca: None, tls_host: None, ssl_cert: None, ssl_key: None,
        }
    }

    // Run against the balaudeck-demo-pg container:
    //   cargo test --lib engines::pg -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn pg_smoke() {
        let p = params(Some("demo"));
        let dbs = list_databases(&p).await.expect("list_databases");
        println!("DATABASES: {dbs:?}");
        assert!(dbs.iter().any(|d| d == "demo"));

        let objs = schema_objects(&p, "demo").await.expect("schema_objects");
        println!("TABLES: {:?}  VIEWS: {:?}", objs.tables, objs.views);
        assert!(objs.tables.iter().any(|t| t == "widgets"));
        assert!(objs.views.iter().any(|v| v == "cheap"));

        let q = query(&p, "SELECT * FROM widgets ORDER BY id", Some(200))
            .await
            .expect("query");
        println!("COLUMNS: {:?}", q.columns);
        for row in &q.rows {
            println!("ROW: {row:?}");
        }
        assert_eq!(q.columns, vec!["id", "name", "qty", "price"]);
        assert_eq!(q.rows.len(), 3);
        assert_eq!(q.rows[0][1].as_deref(), Some("bolt"));

        // Editing: primary key + a parameterized UPDATE.
        let pk = primary_key(&p, "demo", "widgets").await.expect("primary_key");
        println!("PK: {pk:?}");
        assert_eq!(pk, vec!["id"]);
        let stmts = vec![crate::db::ExecStatement {
            sql: "UPDATE \"widgets\" SET \"qty\" = ? WHERE \"id\" = ?".into(),
            values: vec![Some("999".into()), Some("1".into())],
        }];
        let aff = exec_batch(&p, &stmts, true).await.expect("exec_batch");
        assert_eq!(aff, vec![1]);
        let after = query(&p, "SELECT qty FROM widgets WHERE id = 1", Some(1))
            .await
            .expect("verify");
        assert_eq!(after.rows[0][0].as_deref(), Some("999"));
    }

    // Seeds its own parent/child tables, then verifies FK introspection.
    //   cargo test --lib engines::pg::tests::fk_smoke -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn fk_smoke() {
        let p = params(Some("demo"));
        for sql in [
            "DROP TABLE IF EXISTS fk_book",
            "DROP TABLE IF EXISTS fk_author",
            "CREATE TABLE fk_author(id INT PRIMARY KEY, name TEXT)",
            "CREATE TABLE fk_book(id INT PRIMARY KEY, author_id INT REFERENCES fk_author(id), title TEXT)",
            "INSERT INTO fk_author(id, name) VALUES (1, 'ada')",
            "INSERT INTO fk_book(id, author_id, title) VALUES (1, 1, 'algorithms')",
        ] {
            query(&p, sql, None).await.expect(sql);
        }
        let fks = foreign_keys(&p, "demo", "fk_book").await.expect("foreign_keys");
        println!("FKS: {:?}", fks.iter().map(|f| (&f.column, &f.ref_table, &f.ref_column)).collect::<Vec<_>>());
        assert_eq!(fks.len(), 1);
        assert_eq!(fks[0].column, "author_id");
        assert_eq!(fks[0].ref_table, "fk_author");
        assert_eq!(fks[0].ref_column, "id");
        // Parent has no outgoing FK.
        let none = foreign_keys(&p, "demo", "fk_author").await.expect("foreign_keys");
        assert!(none.is_empty());

        // Source detection: a plain single-table SELECT is editable...
        let editable = query(&p, "SELECT * FROM fk_book ORDER BY id", None)
            .await
            .expect("query");
        assert_eq!(editable.source_db.as_deref(), Some("demo"));
        assert_eq!(editable.source_table.as_deref(), Some("fk_book"));
        // ...but a join is not.
        let joined = query(
            &p,
            "SELECT fk_book.id FROM fk_book JOIN fk_author ON fk_book.author_id = fk_author.id",
            None,
        )
        .await
        .expect("query");
        assert_eq!(joined.source_table, None);
    }

    // cargo test --lib engines::pg::tests::schema_smoke -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn schema_smoke() {
        let p = params(Some("demo"));
        for sql in [
            "DROP TABLE IF EXISTS sc_child",
            "DROP TABLE IF EXISTS sc_parent",
            "CREATE TABLE sc_parent(id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, name varchar(100))",
            "CREATE TABLE sc_child(id int PRIMARY KEY, parent_id bigint, \
               note varchar(255) NOT NULL DEFAULT 'x', \
               CONSTRAINT fk_p FOREIGN KEY (parent_id) REFERENCES sc_parent(id) ON DELETE CASCADE)",
            "CREATE INDEX idx_note ON sc_child(note)",
        ] {
            query(&p, sql, None).await.expect(sql);
        }
        let s = table_schema(&p, "demo", "sc_child").await.expect("schema");
        println!("CHILD COLS: {:?}", s.columns.iter().map(|c| (&c.name, &c.data_type, &c.length, c.pk, c.nullable)).collect::<Vec<_>>());
        let note = s.columns.iter().find(|c| c.name == "note").expect("note col");
        assert_eq!(note.length, "255");
        assert!(!note.nullable);
        assert!(note.default.contains('x'));
        assert!(s.columns.iter().find(|c| c.name == "id").unwrap().pk);
        assert_eq!(s.foreign_keys.len(), 1);
        assert_eq!(s.foreign_keys[0].ref_table, "sc_parent");
        assert_eq!(s.foreign_keys[0].on_delete, "CASCADE");
        assert!(s.indexes.iter().any(|i| i.name == "idx_note" && i.columns == vec!["note".to_string()]));

        let sp = table_schema(&p, "demo", "sc_parent").await.expect("schema");
        let pid = sp.columns.iter().find(|c| c.name == "id").unwrap();
        assert!(pid.pk && pid.auto_increment, "parent id should be identity PK");
    }

    // cargo test --lib engines::pg::tests::user_mgmt_smoke -- --ignored --nocapture
    #[tokio::test]
    #[ignore]
    async fn user_mgmt_smoke() {
        let p = params(Some("demo"));
        // Clean slate: drop the table first so its grants don't block DROP ROLE.
        let _ = query(&p, "DROP TABLE IF EXISTS um_t", None).await;
        let _ = exec_user_sql(&p, &["DROP ROLE IF EXISTS bdk_role".into()]).await;
        query(&p, "CREATE TABLE um_t(id int)", None).await.expect("create table");
        exec_user_sql(&p, &[
            "CREATE ROLE bdk_role WITH LOGIN CREATEDB CONNECTION LIMIT 5 PASSWORD 'pw'".into(),
            "GRANT SELECT, INSERT ON TABLE um_t TO bdk_role".into(),
        ]).await.expect("create + grant");

        let users = list_users(&p).await.expect("list");
        assert!(users.iter().any(|u| u.name == "bdk_role" && !u.is_role), "bdk_role listed as login user");

        let d = user_detail(&p, "bdk_role", "").await.expect("detail");
        assert!(d.attributes.can_create_db, "createdb");
        assert!(d.attributes.can_login, "login");
        assert_eq!(d.attributes.max_user_connections, 5, "connection limit");
        println!("PG GRANTS: {:?}", d.grants);
        assert!(d.grants.iter().any(|g| g.contains("um_t") && g.contains("SELECT")), "table grant present");

        // Rollback on a bad statement (pg role DDL is transactional).
        let bad = exec_user_sql(&p, &[
            "ALTER ROLE bdk_role WITH NOCREATEDB".into(),
            "ALTER ROLE bdk_role WITH BOGUS".into(),
        ]).await;
        assert!(bad.is_err(), "bad statement errors");
        let d2 = user_detail(&p, "bdk_role", "").await.expect("detail2");
        assert!(d2.attributes.can_create_db, "createdb still set (whole batch rolled back)");

        let _ = query(&p, "DROP TABLE um_t", None).await;
        exec_user_sql(&p, &["DROP ROLE bdk_role".into()]).await.expect("drop");
        let after = list_users(&p).await.expect("list2");
        assert!(!after.iter().any(|u| u.name == "bdk_role"), "dropped");
    }
}

async fn connect(
    p: &DbConnectParams,
    dbname: Option<&str>,
) -> Result<tokio_postgres::Client, String> {
    if let Some(db) = dbname
        .map(|s| s.to_string())
        .or_else(|| p.database.clone().filter(|s| !s.is_empty()))
    {
        return connect_to(p, &db).await;
    }
    // No database named: use the `postgres` maintenance database. Managed
    // servers (e.g. OVH) may not have one, so fall back to `template1`, and
    // report the original error if that fails too.
    match connect_to(p, "postgres").await {
        Err(e) if e.contains("database \"postgres\" does not exist") => {
            connect_to(p, "template1").await.map_err(|_| e)
        }
        r => r,
    }
}

async fn connect_to(p: &DbConnectParams, db: &str) -> Result<tokio_postgres::Client, String> {
    let mut cfg = Config::new();
    cfg.host(&p.host).port(p.port).user(&p.user);
    let pw = crate::db::resolve_password(p);
    if !pw.is_empty() {
        cfg.password(pw);
    }
    cfg.dbname(db);
    cfg.connect_timeout(std::time::Duration::from_secs(15));

    let mode = tls::Mode::parse(p.ssl_mode.as_deref())?;
    if mode == tls::Mode::Disable {
        return spawn_conn(cfg.connect(NoTls).await);
    }
    let verify = matches!(mode, tls::Mode::VerifyCa | tls::Mode::VerifyFull);
    let client_key = crate::db::resolve_ssl_key(p);
    let client = tls::client_auth(p.ssl_cert.as_deref(), client_key.as_deref())?;
    let connector = tls::connector(verify, mode == tls::Mode::VerifyFull, p.ssl_ca.as_deref(), p.tls_host.as_deref(), client)?;
    cfg.ssl_mode(if mode == tls::Mode::Prefer {
        tokio_postgres::config::SslMode::Prefer
    } else {
        tokio_postgres::config::SslMode::Require
    });
    match cfg.connect(connector).await {
        Ok(c) => spawn_conn(Ok(c)),
        // libpq's "prefer" falls back to plaintext when TLS can't be set up;
        // tokio-postgres only falls back when the server says no, so retry
        // here when the handshake itself failed.
        Err(e) if mode == tls::Mode::Prefer && tls::is_tls_error(&e) => {
            cfg.ssl_mode(tokio_postgres::config::SslMode::Disable);
            spawn_conn(cfg.connect(NoTls).await)
        }
        Err(e) => spawn_conn::<tokio_postgres::Socket, NoTlsStream>(Err(e)),
    }
}

type NoTlsStream = tokio_postgres::tls::NoTlsStream;

fn spawn_conn<S, T>(
    r: Result<(tokio_postgres::Client, tokio_postgres::Connection<S, T>), tokio_postgres::Error>,
) -> Result<tokio_postgres::Client, String>
where
    S: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
    T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Unpin + Send + 'static,
{
    let (client, connection) = r.map_err(|e| format!("connect failed: {}", describe(&e)))?;
    // Drive the connection in the background; it ends when the client drops.
    tokio::spawn(async move {
        let _ = connection.await;
    });
    Ok(client)
}

/// tokio-postgres' Display for server errors is just "db error"; show the
/// server's actual message (e.g. "no pg_hba.conf entry … no encryption").
fn describe(e: &tokio_postgres::Error) -> String {
    if let Some(db) = e.as_db_error() {
        let mut s = format!("{}: {}", db.severity(), db.message());
        if let Some(h) = db.hint() {
            s.push_str(&format!(" (hint: {h})"));
        }
        return s;
    }
    let mut s = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(inner) = src {
        let t = inner.to_string();
        if !s.contains(&t) {
            s.push_str(": ");
            s.push_str(&t);
        }
        src = inner.source();
    }
    s
}

/// TLS for Postgres connections (rustls, ring provider, Mozilla root store).
pub(crate) mod tls {
    use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
    use rustls::pki_types::pem::PemObject;
    use rustls::pki_types::{CertificateDer, PrivateKeyDer, ServerName, UnixTime};
    use rustls::{ClientConfig, DigitallySignedStruct, RootCertStore, SignatureScheme};
    use std::sync::Arc;
    use tokio::io::{AsyncRead, AsyncWrite};
    use tokio_postgres::tls::MakeTlsConnect;
    use tokio_postgres_rustls::MakeRustlsConnect;

    #[derive(Clone, Copy, PartialEq, Eq, Debug)]
    pub enum Mode {
        Disable,
        Prefer,
        Require,
        VerifyCa,
        VerifyFull,
    }

    impl Mode {
        pub fn parse(s: Option<&str>) -> Result<Mode, String> {
            Ok(match s.map(|x| x.trim().to_ascii_lowercase()).as_deref() {
                None | Some("") | Some("prefer") | Some("allow") => Mode::Prefer,
                Some("disable") => Mode::Disable,
                Some("require") => Mode::Require,
                Some("verify-ca") => Mode::VerifyCa,
                Some("verify-full") => Mode::VerifyFull,
                Some(other) => return Err(format!("unknown sslmode \"{other}\"")),
            })
        }
    }

    /// Plain rustls client config for other protocols (FTPS): Mozilla roots,
    /// or — when `verify` is off — accept any certificate (self-signed servers).
    pub(crate) fn basic_client_config(verify: bool) -> Result<ClientConfig, String> {
        let builder = ClientConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?;
        let config = if verify {
            builder.with_root_certificates(roots(None)?).with_no_client_auth()
        } else {
            builder
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(NoVerify(provider())))
                .with_no_client_auth()
        };
        Ok(config)
    }

    /// HTTP API WebSocket (wss://): Mozilla roots + extra CAs, or no checks
    /// when `insecure`; optional client certificate (the key may sit in the
    /// certificate PEM).
    pub(crate) fn ws_client_config(
        insecure: bool,
        extra_ca: Option<&str>,
        cert_pem: Option<&str>,
        key_pem: Option<&str>,
    ) -> Result<ClientConfig, String> {
        let builder = ClientConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?;
        let verifier: Arc<dyn ServerCertVerifier> = if insecure {
            Arc::new(NoVerify(provider()))
        } else {
            rustls::client::WebPkiServerVerifier::builder_with_provider(Arc::new(roots(extra_ca)?), provider())
                .build()
                .map_err(|e| e.to_string())?
        };
        let key_pem = key_pem
            .filter(|k| !k.trim().is_empty())
            .or_else(|| cert_pem.filter(|c| c.contains("PRIVATE KEY-----")));
        let wants = builder.dangerous().with_custom_certificate_verifier(verifier);
        Ok(match client_auth(cert_pem, key_pem)? {
            None => wants.with_no_client_auth(),
            Some((certs, key)) => wants
                .with_client_auth_cert(certs, key)
                .map_err(|e| format!("Client certificate/key: {e}"))?,
        })
    }

    fn provider() -> Arc<rustls::crypto::CryptoProvider> {
        Arc::new(rustls::crypto::ring::default_provider())
    }

    /// Mozilla roots plus any PEM certificates the profile adds.
    pub fn roots(extra_pem: Option<&str>) -> Result<RootCertStore, String> {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        if let Some(pem) = extra_pem.filter(|s| !s.trim().is_empty()) {
            let mut n = 0;
            for c in CertificateDer::pem_slice_iter(pem.as_bytes()) {
                let c = c.map_err(|e| format!("CA certificate: {e}"))?;
                roots.add(c).map_err(|e| format!("CA certificate: {e}"))?;
                n += 1;
            }
            if n == 0 {
                return Err("CA certificate: no PEM \"BEGIN CERTIFICATE\" block found".into());
            }
        }
        Ok(roots)
    }

    pub type ClientAuth = Option<(Vec<CertificateDer<'static>>, PrivateKeyDer<'static>)>;

    /// Client certificate + key for mutual TLS. Both or neither.
    pub fn client_auth(cert_pem: Option<&str>, key_pem: Option<&str>) -> Result<ClientAuth, String> {
        let cert_pem = cert_pem.filter(|s| !s.trim().is_empty());
        let key_pem = key_pem.filter(|s| !s.trim().is_empty());
        let (cert_pem, key_pem) = match (cert_pem, key_pem) {
            (None, None) => return Ok(None),
            (Some(_), None) => return Err("Client certificate is set but its private key is missing".into()),
            (None, Some(_)) => return Err("Client key is set but the client certificate is missing".into()),
            (Some(c), Some(k)) => (c, k),
        };
        let certs: Vec<CertificateDer<'static>> = CertificateDer::pem_slice_iter(cert_pem.as_bytes())
            .collect::<Result<_, _>>()
            .map_err(|e| format!("Client certificate: {e}"))?;
        if certs.is_empty() {
            return Err("Client certificate: no PEM \"BEGIN CERTIFICATE\" block found".into());
        }
        if key_pem.contains("ENCRYPTED PRIVATE KEY") || key_pem.contains("Proc-Type: 4,ENCRYPTED") {
            return Err("Client key is passphrase-protected; export it without a passphrase \
                        (openssl pkey -in key.pem -out plain.pem)".into());
        }
        let key = PrivateKeyDer::from_pem_slice(key_pem.as_bytes())
            .map_err(|e| format!("Client key: {e} (expected a PEM private key)"))?;
        Ok(Some((certs, key)))
    }

    /// `verify` = check the chain against the roots; `check_name` = also the host
    /// name (verify-full). `server_name` overrides the host that tokio-postgres
    /// hands us (127.0.0.1 when tunnelled) for SNI + name checks.
    pub fn connector(
        verify: bool,
        check_name: bool,
        extra_ca: Option<&str>,
        server_name: Option<&str>,
        client: ClientAuth,
    ) -> Result<Connector, String> {
        let builder = ClientConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?;
        let config: Arc<dyn ServerCertVerifier> = if verify {
            let roots = Arc::new(roots(extra_ca)?);
            let webpki = rustls::client::WebPkiServerVerifier::builder_with_provider(roots, provider())
                .build()
                .map_err(|e| e.to_string())?;
            let v: Arc<dyn ServerCertVerifier> =
                if check_name { webpki } else { Arc::new(ChainOnly(webpki)) };
            v
        } else {
            Arc::new(NoVerify(provider()))
        };
        let wants = builder.dangerous().with_custom_certificate_verifier(config);
        let config = match client {
            None => wants.with_no_client_auth(),
            Some((certs, key)) => wants
                .with_client_auth_cert(certs, key)
                .map_err(|e| format!("Client certificate/key: {e}"))?,
        };
        Ok(Connector {
            inner: MakeRustlsConnect::new(config),
            server_name: server_name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        })
    }

    /// MakeRustlsConnect, but SNI/name checks use the real server name.
    #[derive(Clone)]
    pub struct Connector {
        inner: MakeRustlsConnect,
        server_name: Option<String>,
    }

    impl<S> MakeTlsConnect<S> for Connector
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        type Stream = <MakeRustlsConnect as MakeTlsConnect<S>>::Stream;
        type TlsConnect = <MakeRustlsConnect as MakeTlsConnect<S>>::TlsConnect;
        type Error = <MakeRustlsConnect as MakeTlsConnect<S>>::Error;

        fn make_tls_connect(&mut self, hostname: &str) -> Result<Self::TlsConnect, Self::Error> {
            let name = self.server_name.clone().unwrap_or_else(|| hostname.to_string());
            MakeTlsConnect::<S>::make_tls_connect(&mut self.inner, &name)
        }
    }

    pub fn is_tls_error(e: &tokio_postgres::Error) -> bool {
        if e.as_db_error().is_some() {
            return false;
        }
        let mut src = std::error::Error::source(e);
        while let Some(inner) = src {
            if inner.downcast_ref::<std::io::Error>().is_some_and(|io| {
                io.get_ref().is_some_and(|r| r.downcast_ref::<rustls::Error>().is_some())
                    || io.kind() == std::io::ErrorKind::InvalidData
            }) || inner.downcast_ref::<rustls::Error>().is_some()
            {
                return true;
            }
            src = inner.source();
        }
        e.to_string().contains("error performing TLS handshake")
    }

    /// sslmode=require/prefer: encrypt, but accept any certificate (libpq semantics).
    #[derive(Debug)]
    struct NoVerify(Arc<rustls::crypto::CryptoProvider>);

    impl ServerCertVerifier for NoVerify {
        fn verify_server_cert(
            &self,
            _: &CertificateDer<'_>,
            _: &[CertificateDer<'_>],
            _: &ServerName<'_>,
            _: &[u8],
            _: UnixTime,
        ) -> Result<ServerCertVerified, rustls::Error> {
            Ok(ServerCertVerified::assertion())
        }
        fn verify_tls12_signature(
            &self,
            m: &[u8],
            c: &CertificateDer<'_>,
            d: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            rustls::crypto::verify_tls12_signature(m, c, d, &self.0.signature_verification_algorithms)
        }
        fn verify_tls13_signature(
            &self,
            m: &[u8],
            c: &CertificateDer<'_>,
            d: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            rustls::crypto::verify_tls13_signature(m, c, d, &self.0.signature_verification_algorithms)
        }
        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            self.0.signature_verification_algorithms.supported_schemes()
        }
    }

    /// sslmode=verify-ca: chain must be trusted, host name is not checked.
    #[derive(Debug)]
    struct ChainOnly(Arc<rustls::client::WebPkiServerVerifier>);

    impl ServerCertVerifier for ChainOnly {
        fn verify_server_cert(
            &self,
            end: &CertificateDer<'_>,
            inter: &[CertificateDer<'_>],
            name: &ServerName<'_>,
            ocsp: &[u8],
            now: UnixTime,
        ) -> Result<ServerCertVerified, rustls::Error> {
            match self.0.verify_server_cert(end, inter, name, ocsp, now) {
                Err(rustls::Error::InvalidCertificate(
                    rustls::CertificateError::NotValidForName
                    | rustls::CertificateError::NotValidForNameContext { .. },
                )) => Ok(ServerCertVerified::assertion()),
                other => other,
            }
        }
        fn verify_tls12_signature(
            &self,
            m: &[u8],
            c: &CertificateDer<'_>,
            d: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            self.0.verify_tls12_signature(m, c, d)
        }
        fn verify_tls13_signature(
            &self,
            m: &[u8],
            c: &CertificateDer<'_>,
            d: &DigitallySignedStruct,
        ) -> Result<HandshakeSignatureValid, rustls::Error> {
            self.0.verify_tls13_signature(m, c, d)
        }
        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            self.0.supported_verify_schemes()
        }
    }
}

pub async fn query(
    p: &DbConnectParams,
    sql: &str,
    max_rows: Option<usize>,
) -> Result<QueryResult, String> {
    let started = std::time::Instant::now();
    let client = connect(p, None).await?;
    run_query(&client, p, sql, max_rows, started).await
}

/// `query` that a Stop can cancel: the server is told to cancel the backend
/// through the connection's CancelToken (same host and TLS settings), so the
/// statement really stops. `None` when cancelled.
pub async fn query_ctl(
    p: &DbConnectParams,
    sql: &str,
    max_rows: Option<usize>,
    ctl: &crate::db::JobCtl,
) -> Result<Option<QueryResult>, String> {
    let started = std::time::Instant::now();
    let client = match crate::db::race_cancel(connect(p, None), Some(ctl), || async {}, std::time::Duration::ZERO).await {
        (Some(c), false) => c?,
        _ => return Ok(None),
    };
    let token = client.cancel_token();
    let (r, cancelled) = crate::db::race_cancel(
        run_query(&client, p, sql, max_rows, started),
        Some(ctl),
        || async move {
            let _ = cancel_backend(p, &token).await;
        },
        std::time::Duration::from_secs(5),
    )
    .await;
    if cancelled {
        return Ok(None);
    }
    r.expect("finished without cancel").map(Some)
}

/// Send a cancel request for the backend behind `token`, over a new connection
/// using the same TLS settings as `connect_to`.
async fn cancel_backend(p: &DbConnectParams, token: &tokio_postgres::CancelToken) -> Result<(), String> {
    let mode = tls::Mode::parse(p.ssl_mode.as_deref())?;
    let r = if mode == tls::Mode::Disable {
        token.cancel_query(NoTls).await
    } else {
        let verify = matches!(mode, tls::Mode::VerifyCa | tls::Mode::VerifyFull);
        let client_key = crate::db::resolve_ssl_key(p);
        let client = tls::client_auth(p.ssl_cert.as_deref(), client_key.as_deref())?;
        let connector =
            tls::connector(verify, mode == tls::Mode::VerifyFull, p.ssl_ca.as_deref(), p.tls_host.as_deref(), client)?;
        token.cancel_query(connector).await
    };
    r.map_err(|e| format!("cancel failed: {}", describe(&e)))
}

async fn run_query(
    client: &tokio_postgres::Client,
    p: &DbConnectParams,
    sql: &str,
    max_rows: Option<usize>,
    started: std::time::Instant,
) -> Result<QueryResult, String> {
    let msgs = client
        .simple_query(sql)
        .await
        .map_err(|e| format!("query failed: {e}"))?;

    let mut columns: Vec<String> = Vec::new();
    let mut rows: Vec<Vec<Option<String>>> = Vec::new();
    let mut rows_affected: u64 = 0;
    let cap = max_rows.unwrap_or(usize::MAX);
    let mut truncated = false;

    for m in msgs {
        match m {
            SimpleQueryMessage::Row(r) => {
                if columns.is_empty() {
                    columns = r.columns().iter().map(|c| c.name().to_string()).collect();
                }
                if rows.len() >= cap {
                    truncated = true;
                    continue;
                }
                let row = (0..r.len()).map(|i| r.get(i).map(|s| s.to_string())).collect();
                rows.push(row);
            }
            SimpleQueryMessage::CommandComplete(n) => rows_affected = n,
            _ => {}
        }
    }

    // A single-table SELECT stays editable: name its base table so the grid can
    // arm pk-based editing (the frontend re-checks the pk columns are present).
    let (source_db, source_table) = if columns.is_empty() {
        (None, None)
    } else {
        match super::single_table_source(sql) {
            Some(t) => (
                Some(
                    p.database
                        .clone()
                        .filter(|s| !s.is_empty())
                        .unwrap_or_else(|| "postgres".into()),
                ),
                Some(t),
            ),
            None => (None, None),
        }
    };

    Ok(QueryResult {
        binary_cols: vec![false; columns.len()],
        columns,
        rows,
        rows_affected,
        elapsed_ms: started.elapsed().as_millis(),
        truncated,
        source_db,
        source_table,
    })
}

pub async fn list_databases(p: &DbConnectParams) -> Result<Vec<String>, String> {
    let client = connect(p, None).await?;
    let msgs = client
        .simple_query(
            "SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname",
        )
        .await
        .map_err(|e| format!("list databases failed: {e}"))?;
    Ok(msgs
        .into_iter()
        .filter_map(|m| match m {
            SimpleQueryMessage::Row(r) => r.get(0).map(|s| s.to_string()),
            _ => None,
        })
        .collect())
}

pub async fn schema_objects(
    p: &DbConnectParams,
    database: &str,
) -> Result<SchemaObjects, String> {
    // Postgres can't query objects in another database over one connection, so
    // connect directly to the requested database.
    let client = connect(p, Some(database)).await?;

    let mut tables = Vec::new();
    let mut views = Vec::new();
    let msgs = client
        .simple_query(
            "SELECT table_name, table_type FROM information_schema.tables \
             WHERE table_schema NOT IN ('pg_catalog','information_schema') \
             ORDER BY table_name",
        )
        .await
        .map_err(|e| format!("list tables failed: {e}"))?;
    for m in msgs {
        if let SimpleQueryMessage::Row(r) = m {
            if let Some(name) = r.get(0) {
                if r.get(1).unwrap_or("").eq_ignore_ascii_case("VIEW") {
                    views.push(name.to_string());
                } else {
                    tables.push(name.to_string());
                }
            }
        }
    }

    let mut routines = Vec::new();
    let msgs = client
        .simple_query(
            "SELECT routine_name, routine_type FROM information_schema.routines \
             WHERE routine_schema NOT IN ('pg_catalog','information_schema') \
             ORDER BY routine_name",
        )
        .await
        .map_err(|e| format!("list routines failed: {e}"))?;
    for m in msgs {
        if let SimpleQueryMessage::Row(r) = m {
            if let Some(name) = r.get(0) {
                routines.push(Routine {
                    name: name.to_string(),
                    kind: r.get(1).unwrap_or("FUNCTION").to_string(),
                });
            }
        }
    }

    Ok(SchemaObjects {
        tables,
        views,
        routines,
    })
}

pub async fn primary_key(
    p: &DbConnectParams,
    database: &str,
    table: &str,
) -> Result<Vec<String>, String> {
    // Connect to the BROWSED database (Postgres can't cross-DB on one
    // connection); connecting to the default DB returned an empty PK — and thus
    // a silently read-only grid — whenever you browsed any other database.
    let client = connect(p, Some(database)).await?;
    let esc = table.replace('\'', "''");
    // Restrict to schemas on the search_path so the PK matches the same table the
    // unqualified browse `SELECT * FROM "t"` reads, and same-named tables in other
    // schemas don't merge into a bogus multi-column key.
    let sql = format!(
        "SELECT kcu.column_name FROM information_schema.table_constraints tc \
         JOIN information_schema.key_column_usage kcu \
           ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema \
         WHERE tc.table_name = '{esc}' AND tc.constraint_type = 'PRIMARY KEY' \
           AND tc.table_schema = ANY(current_schemas(true)) \
         ORDER BY kcu.ordinal_position"
    );
    let msgs = client
        .simple_query(&sql)
        .await
        .map_err(|e| format!("primary key failed: {e}"))?;
    Ok(msgs
        .into_iter()
        .filter_map(|m| match m {
            SimpleQueryMessage::Row(r) => r.get(0).map(|s| s.to_string()),
            _ => None,
        })
        .collect())
}

pub async fn foreign_keys(
    p: &DbConnectParams,
    database: &str,
    table: &str,
) -> Result<Vec<crate::db::ForeignKeyRef>, String> {
    // Connect to the BROWSED database (same reasoning as primary_key).
    let client = connect(p, Some(database)).await?;
    let esc = table.replace('\'', "''");
    // Join the constraint chain: referential_constraints ties each FK to the
    // unique/PK constraint it references; key_column_usage gives the local column
    // (ordered), constraint_column_usage gives the referenced table/column.
    // Restricted to search_path schemas so it matches the unqualified browse.
    let sql = format!(
        "SELECT kcu.column_name, ccu.table_name, ccu.column_name \
         FROM information_schema.table_constraints tc \
         JOIN information_schema.key_column_usage kcu \
           ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema \
         JOIN information_schema.referential_constraints rc \
           ON rc.constraint_name = tc.constraint_name AND rc.constraint_schema = tc.table_schema \
         JOIN information_schema.constraint_column_usage ccu \
           ON ccu.constraint_name = rc.unique_constraint_name \
          AND ccu.constraint_schema = rc.unique_constraint_schema \
         WHERE tc.table_name = '{esc}' AND tc.constraint_type = 'FOREIGN KEY' \
           AND tc.table_schema = ANY(current_schemas(true)) \
         ORDER BY kcu.constraint_name, kcu.ordinal_position"
    );
    let msgs = client
        .simple_query(&sql)
        .await
        .map_err(|e| format!("foreign keys failed: {e}"))?;
    Ok(msgs
        .into_iter()
        .filter_map(|m| match m {
            SimpleQueryMessage::Row(r) => {
                match (r.get(0), r.get(1), r.get(2)) {
                    (Some(column), Some(ref_table), Some(ref_column))
                        if !column.is_empty() && !ref_table.is_empty() && !ref_column.is_empty() =>
                    {
                        Some(crate::db::ForeignKeyRef {
                            column: column.to_string(),
                            ref_table: ref_table.to_string(),
                            ref_column: ref_column.to_string(),
                        })
                    }
                    _ => None,
                }
            }
            _ => None,
        })
        .collect())
}

pub async fn table_schema(
    p: &DbConnectParams,
    database: &str,
    table: &str,
) -> Result<crate::db::TableSchema, String> {
    use crate::db::{ColumnInfo, FkInfo, TableSchema};
    let client = connect(p, Some(database)).await?;
    let esc = table.replace('\'', "''");

    // Columns, with PK membership and identity/serial detection.
    let col_sql = format!(
        "SELECT c.column_name, c.data_type, \
                COALESCE(c.character_maximum_length::text, \
                  CASE WHEN c.data_type IN ('numeric','decimal') AND c.numeric_precision IS NOT NULL \
                    THEN c.numeric_precision || ',' || COALESCE(c.numeric_scale, 0) ELSE '' END, '') AS len, \
                c.is_nullable, COALESCE(c.column_default, ''), \
                CASE WHEN c.is_identity = 'YES' OR c.column_default LIKE 'nextval(%' THEN 't' ELSE 'f' END AS ai, \
                CASE WHEN pk.column_name IS NOT NULL THEN 't' ELSE 'f' END AS is_pk \
         FROM information_schema.columns c \
         LEFT JOIN ( \
           SELECT kcu.column_name FROM information_schema.table_constraints tc \
           JOIN information_schema.key_column_usage kcu \
             ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema \
           WHERE tc.table_name = '{esc}' AND tc.constraint_type = 'PRIMARY KEY' \
             AND tc.table_schema = ANY(current_schemas(true)) \
         ) pk ON pk.column_name = c.column_name \
         WHERE c.table_name = '{esc}' AND c.table_schema = ANY(current_schemas(true)) \
         ORDER BY c.ordinal_position"
    );
    let mut columns = Vec::new();
    for m in client
        .simple_query(&col_sql)
        .await
        .map_err(|e| format!("columns failed: {e}"))?
    {
        if let SimpleQueryMessage::Row(r) = m {
            let default = r.get(4).unwrap_or("").to_string();
            // A serial/identity default is implementation noise in the designer.
            let default = if r.get(5) == Some("t") { String::new() } else { default };
            columns.push(ColumnInfo {
                name: r.get(0).unwrap_or("").to_string(),
                data_type: r.get(1).unwrap_or("").to_string(),
                length: r.get(2).unwrap_or("").to_string(),
                nullable: r.get(3).unwrap_or("") == "YES",
                default,
                pk: r.get(6) == Some("t"),
                auto_increment: r.get(5) == Some("t"),
            });
        }
    }

    // Foreign keys with referential actions.
    let fk_sql = format!(
        "SELECT tc.constraint_name, kcu.column_name, ccu.table_name, ccu.column_name, \
                rc.delete_rule, rc.update_rule \
         FROM information_schema.table_constraints tc \
         JOIN information_schema.key_column_usage kcu \
           ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema \
         JOIN information_schema.referential_constraints rc \
           ON rc.constraint_name = tc.constraint_name AND rc.constraint_schema = tc.table_schema \
         JOIN information_schema.constraint_column_usage ccu \
           ON ccu.constraint_name = rc.unique_constraint_name \
          AND ccu.constraint_schema = rc.unique_constraint_schema \
         WHERE tc.table_name = '{esc}' AND tc.constraint_type = 'FOREIGN KEY' \
           AND tc.table_schema = ANY(current_schemas(true)) \
         ORDER BY tc.constraint_name, kcu.ordinal_position"
    );
    let mut foreign_keys = Vec::new();
    for m in client
        .simple_query(&fk_sql)
        .await
        .map_err(|e| format!("foreign keys failed: {e}"))?
    {
        if let SimpleQueryMessage::Row(r) = m {
            foreign_keys.push(FkInfo {
                name: r.get(0).unwrap_or("").to_string(),
                column: r.get(1).unwrap_or("").to_string(),
                ref_table: r.get(2).unwrap_or("").to_string(),
                ref_column: r.get(3).unwrap_or("").to_string(),
                on_delete: r.get(4).unwrap_or("").to_string(),
                on_update: r.get(5).unwrap_or("").to_string(),
            });
        }
    }

    // Non-primary indexes, ordered by their position in the index key.
    let idx_sql = format!(
        "SELECT i.relname, a.attname, ix.indisunique \
         FROM pg_class t \
         JOIN pg_index ix ON t.oid = ix.indrelid \
         JOIN pg_class i ON i.oid = ix.indexrelid \
         JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey) \
         WHERE t.relname = '{esc}' AND NOT ix.indisprimary \
           AND t.relnamespace = ANY(current_schemas(true)::regnamespace[]) \
         ORDER BY i.relname, array_position(ix.indkey, a.attnum)"
    );
    let mut idx_rows: Vec<(String, String, bool)> = Vec::new();
    for m in client
        .simple_query(&idx_sql)
        .await
        .map_err(|e| format!("indexes failed: {e}"))?
    {
        if let SimpleQueryMessage::Row(r) = m {
            idx_rows.push((
                r.get(0).unwrap_or("").to_string(),
                r.get(1).unwrap_or("").to_string(),
                r.get(2) == Some("t"),
            ));
        }
    }

    Ok(TableSchema {
        columns,
        foreign_keys,
        indexes: crate::db::group_indexes(idx_rows),
    })
}

/// List cluster roles. NOLOGIN roles are shown as "roles" (group roles); a role
/// with `rolvaliduntil` in the past is flagged expired. pg has no account lock.
pub async fn list_users(p: &DbConnectParams) -> Result<Vec<crate::db::DbUser>, String> {
    use crate::db::DbUser;
    let client = connect(p, None).await?;
    let sql = "SELECT rolname, \
                 CASE WHEN rolcanlogin THEN 't' ELSE 'f' END, \
                 CASE WHEN rolvaliduntil IS NOT NULL AND rolvaliduntil < now() THEN 't' ELSE 'f' END \
               FROM pg_roles WHERE rolname NOT LIKE 'pg\\_%' ORDER BY rolcanlogin DESC, rolname";
    let msgs = client
        .simple_query(sql)
        .await
        .map_err(|e| format!("list users failed: {e}"))?;
    Ok(msgs
        .into_iter()
        .filter_map(|m| match m {
            SimpleQueryMessage::Row(r) => {
                let name = r.get(0).unwrap_or("").to_string();
                if name.is_empty() {
                    return None;
                }
                let can_login = r.get(1) == Some("t");
                Some(DbUser {
                    name,
                    host: String::new(),
                    is_role: !can_login,
                    locked: false,
                    expired: r.get(2) == Some("t"),
                })
            }
            _ => None,
        })
        .collect())
}

pub async fn user_detail(
    p: &DbConnectParams,
    user: &str,
    _host: &str,
) -> Result<crate::db::UserDetail, String> {
    use crate::db::{UserAttributes, UserDetail};
    let client = connect(p, None).await?;
    let esc = user.replace('\'', "''");

    // Role attributes.
    let a_sql = format!(
        "SELECT rolsuper, rolcreatedb, rolcreaterole, rolcanlogin, rolconnlimit, \
                COALESCE(rolvaliduntil::text, '') FROM pg_roles WHERE rolname = '{esc}'"
    );
    let a_msgs = client
        .simple_query(&a_sql)
        .await
        .map_err(|e| format!("role attributes failed: {e}"))?;
    let arow = a_msgs.into_iter().find_map(|m| match m {
        SimpleQueryMessage::Row(r) => Some(r),
        _ => None,
    });
    let arow = arow.ok_or_else(|| format!("role '{user}' not found"))?;
    let conn_limit: i64 = arow.get(4).and_then(|s| s.parse().ok()).unwrap_or(-1);
    let valid_until = arow.get(5).filter(|s| !s.is_empty()).map(|s| s.to_string());
    let attributes = UserAttributes {
        auth_plugin: String::new(),
        require_ssl: String::new(),
        max_queries_per_hour: 0,
        max_connections_per_hour: 0,
        max_updates_per_hour: 0,
        max_user_connections: if conn_limit < 0 { 0 } else { conn_limit },
        account_locked: false,
        password_expired: false,
        password_lifetime: None,
        is_superuser: arow.get(0) == Some("t"),
        can_create_db: arow.get(1) == Some("t"),
        can_create_role: arow.get(2) == Some("t"),
        can_login: arow.get(3) == Some("t"),
        valid_until,
    };

    let mut grants: Vec<String> = Vec::new();

    // Database-level privileges on the connected database.
    let db_sql = format!(
        "SELECT current_database(), \
                has_database_privilege('{esc}', current_database(), 'CONNECT'), \
                has_database_privilege('{esc}', current_database(), 'CREATE'), \
                has_database_privilege('{esc}', current_database(), 'TEMP')"
    );
    if let Ok(msgs) = client.simple_query(&db_sql).await {
        for m in msgs {
            if let SimpleQueryMessage::Row(r) = m {
                let db = r.get(0).unwrap_or("");
                let mut privs: Vec<&str> = Vec::new();
                if r.get(1) == Some("t") {
                    privs.push("CONNECT");
                }
                if r.get(2) == Some("t") {
                    privs.push("CREATE");
                }
                if r.get(3) == Some("t") {
                    privs.push("TEMPORARY");
                }
                if !privs.is_empty() {
                    grants.push(format!(
                        "GRANT {} ON DATABASE \"{}\" TO \"{}\"",
                        privs.join(", "),
                        db.replace('"', "\"\""),
                        user.replace('"', "\"\"")
                    ));
                }
            }
        }
    }

    // Table-level privileges in the connected database.
    let g_sql = format!(
        "SELECT table_schema, table_name, privilege_type, is_grantable \
         FROM information_schema.role_table_grants \
         WHERE grantee = '{esc}' AND table_schema NOT IN ('pg_catalog','information_schema') \
         ORDER BY table_schema, table_name, privilege_type"
    );
    // (schema, table) -> (privs, grantable)
    let mut tbl: std::collections::HashMap<(String, String), (Vec<String>, bool)> =
        std::collections::HashMap::new();
    let mut order: Vec<(String, String)> = Vec::new();
    if let Ok(msgs) = client.simple_query(&g_sql).await {
        for m in msgs {
            if let SimpleQueryMessage::Row(r) = m {
                let schema = r.get(0).unwrap_or("").to_string();
                let table = r.get(1).unwrap_or("").to_string();
                let priv_ = r.get(2).unwrap_or("").to_string();
                let grantable = r.get(3) == Some("YES");
                if table.is_empty() || priv_.is_empty() {
                    continue;
                }
                let key = (schema, table);
                let e = tbl.entry(key.clone()).or_insert_with(|| {
                    order.push(key.clone());
                    (Vec::new(), false)
                });
                e.0.push(priv_);
                if grantable {
                    e.1 = true;
                }
            }
        }
    }
    for key in order {
        let (privs, grantable) = tbl.remove(&key).unwrap();
        let mut s = format!(
            "GRANT {} ON TABLE \"{}\".\"{}\" TO \"{}\"",
            privs.join(", "),
            key.0.replace('"', "\"\""),
            key.1.replace('"', "\"\""),
            user.replace('"', "\"\"")
        );
        if grantable {
            s.push_str(" WITH GRANT OPTION");
        }
        grants.push(s);
    }

    // Role memberships.
    let r_sql = format!(
        "SELECT g.rolname FROM pg_auth_members m \
         JOIN pg_roles g ON g.oid = m.roleid \
         JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = '{esc}' ORDER BY g.rolname"
    );
    let mut roles: Vec<String> = Vec::new();
    if let Ok(msgs) = client.simple_query(&r_sql).await {
        for m in msgs {
            if let SimpleQueryMessage::Row(r) = m {
                if let Some(n) = r.get(0) {
                    roles.push(n.to_string());
                }
            }
        }
    }

    Ok(UserDetail {
        name: user.to_string(),
        host: String::new(),
        attributes,
        grants,
        roles,
    })
}

/// Run role/GRANT statements in one transaction (pg role + privilege DDL is
/// transactional, so a mid-batch failure rolls the whole thing back).
pub async fn exec_user_sql(p: &DbConnectParams, statements: &[String]) -> Result<(), String> {
    let mut client = connect(p, None).await?;
    let tx = client
        .transaction()
        .await
        .map_err(|e| format!("begin failed: {e}"))?;
    for (i, sql) in statements.iter().enumerate() {
        tx.batch_execute(sql)
            .await
            .map_err(|e| format!("statement {} failed: {e}", i + 1))?;
    }
    tx.commit().await.map_err(|e| format!("commit failed: {e}"))
}

pub async fn exec_ddl(
    p: &DbConnectParams,
    database: &str,
    statements: &[String],
) -> Result<(), String> {
    // Postgres DDL is transactional, so a failed statement rolls the whole thing
    // back. Connect to the BROWSED database (can't cross-DB on one connection).
    let mut client = connect(p, Some(database)).await?;
    let tx = client
        .transaction()
        .await
        .map_err(|e| format!("begin failed: {e}"))?;
    for (i, sql) in statements.iter().enumerate() {
        tx.batch_execute(sql)
            .await
            .map_err(|e| format!("statement {} failed: {e}", i + 1))?;
    }
    tx.commit().await.map_err(|e| format!("commit failed: {e}"))
}

/// Streaming import (see `crate::engines::import_stream`). Atomic mode runs one
/// transaction, `;`-batching statements via `batch_execute` (which itself runs a
/// multi-statement string) under a ~1 MiB budget. Non-atomic runs each statement
/// in autocommit — pg aborts a transaction on the first error, so per-statement
/// isolation for continue-on-error must NOT be inside a transaction.
#[allow(clippy::too_many_arguments)]
pub async fn import_stream(
    p: &DbConnectParams,
    database: &str,
    mut reader: ImportReader,
    ctl: &Arc<JobCtl>,
    continue_on_error: bool,
    autocommit_off: bool,
    on_progress: &Channel<ImportProgress>,
    total_bytes: u64,
) -> Result<ImportResult, String> {
    let mut client = connect(p, Some(database)).await?;
    let atomic = autocommit_off && !continue_on_error;
    let mut executed = 0usize;
    let mut failed = 0usize;
    let mut last_report = 0usize;
    const BATCH_BYTES: usize = 1 << 20;

    if atomic {
        let tx = client
            .transaction()
            .await
            .map_err(|e| format!("begin failed: {e}"))?;
        let mut batch: Vec<String> = Vec::new();
        let mut eof = false;
        while !eof {
            while ctl.paused.load(Ordering::Relaxed) && !ctl.cancelled.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            if ctl.cancelled.load(Ordering::Relaxed) {
                let _ = tx.rollback().await;
                on_progress.send(ImportProgress::Cancelled { executed, failed }).ok();
                return Ok(ImportResult { executed, failed, error: None });
            }
            batch.clear();
            let mut bytes = 0usize;
            while bytes < BATCH_BYTES {
                match reader.next() {
                    None => {
                        eof = true;
                        break;
                    }
                    Some(Err(e)) => {
                        let _ = tx.rollback().await;
                        let msg = format!("read file failed: {e}");
                        on_progress.send(ImportProgress::Failed { executed, error: msg.clone() }).ok();
                        return Ok(ImportResult { executed, failed, error: Some(msg) });
                    }
                    Some(Ok(s)) => {
                        bytes += s.len();
                        batch.push(s);
                    }
                }
            }
            if batch.is_empty() {
                break;
            }
            let n = batch.len();
            if let Err(e) = tx.batch_execute(&batch.join(";\n")).await {
                let msg = format!("statement ~{}: {e}", executed + 1);
                let _ = tx.rollback().await;
                on_progress.send(ImportProgress::Failed { executed, error: msg.clone() }).ok();
                return Ok(ImportResult { executed, failed, error: Some(msg) });
            }
            executed += n;
            if eof || executed - last_report >= 20 {
                last_report = executed;
                on_progress
                    .send(ImportProgress::Progress { executed, failed, bytes: reader.bytes_read(), total_bytes })
                    .ok();
            }
        }
        tx.commit().await.map_err(|e| format!("commit failed: {e}"))?;
    } else {
        loop {
            while ctl.paused.load(Ordering::Relaxed) && !ctl.cancelled.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            if ctl.cancelled.load(Ordering::Relaxed) {
                on_progress.send(ImportProgress::Cancelled { executed, failed }).ok();
                return Ok(ImportResult { executed, failed, error: None });
            }
            let stmt = match reader.next() {
                None => break,
                Some(Err(e)) => {
                    let msg = format!("read file failed: {e}");
                    on_progress.send(ImportProgress::Failed { executed, error: msg.clone() }).ok();
                    return Ok(ImportResult { executed, failed, error: Some(msg) });
                }
                Some(Ok(s)) => s,
            };
            match client.batch_execute(&stmt).await {
                Ok(()) => executed += 1,
                Err(e) => {
                    if continue_on_error {
                        failed += 1;
                        on_progress
                            .send(ImportProgress::StmtError { index: executed + failed, error: format!("{e}") })
                            .ok();
                    } else {
                        let msg = format!("statement {}: {e}", executed + failed + 1);
                        on_progress.send(ImportProgress::Failed { executed, error: msg.clone() }).ok();
                        return Ok(ImportResult { executed, failed, error: Some(msg) });
                    }
                }
            }
            if (executed + failed) - last_report >= 20 {
                last_report = executed + failed;
                on_progress
                    .send(ImportProgress::Progress { executed, failed, bytes: reader.bytes_read(), total_bytes })
                    .ok();
            }
        }
    }

    on_progress.send(ImportProgress::Done { executed, failed }).ok();
    Ok(ImportResult { executed, failed, error: None })
}

/// Fused streaming Data Transfer for PostgreSQL → PostgreSQL. The source is read
/// through a server-side cursor (`DECLARE … CURSOR` + `FETCH FORWARD n`) so rows
/// arrive in pages, never the whole table at once; each page is packed into
/// batched multi-row INSERTs on the target (held in a transaction with periodic
/// commits). Structure comes from `table_schema` + `build_create_native`, and
/// `session_replication_role = replica` (best-effort) skips FK/trigger cost.
#[allow(clippy::too_many_arguments)]
pub async fn transfer_streaming(
    source: &DbConnectParams,
    source_db: &str,
    target: &DbConnectParams,
    target_db: &str,
    selection: &[TableSel],
    budget: InsertBudget,
    continue_on_error: bool,
    ctl: &Arc<JobCtl>,
    on_dump: &Channel<DumpProgress>,
    on_import: &Channel<ImportProgress>,
) -> Result<ImportResult, String> {
    const FETCH_N: usize = 2000;
    const COMMIT_EVERY_BYTES: usize = 128 * 1024 * 1024;

    let plan = crate::engines::transfer_plan(source, source_db, selection).await?;
    let total_tables = plan.len();
    let mut sclient = connect(source, Some(source_db)).await?;
    let tclient = connect(target, Some(target_db)).await?;

    // Skip FK/trigger enforcement while loading (needs privilege; ignore if denied).
    let _ = tclient.batch_execute("SET session_replication_role = replica").await;
    on_import.send(ImportProgress::Start { total_bytes: 0 }).ok();
    tclient
        .batch_execute("BEGIN")
        .await
        .map_err(|e| format!("begin failed: {e}"))?;

    let mut executed: u64 = 0;
    let mut failed = 0usize;
    let mut since_commit = 0usize;
    let mut last_report: u64 = 0;

    for (ti, (t, want_struct, want_data)) in plan.iter().enumerate() {
        if ctl.cancelled.load(Ordering::Relaxed) {
            let _ = tclient.batch_execute("ROLLBACK").await;
            on_import.send(ImportProgress::Cancelled { executed: executed as usize, failed }).ok();
            return Ok(ImportResult { executed: executed as usize, failed, error: None });
        }
        on_dump
            .send(DumpProgress::Table { name: t.clone(), index: ti + 1, total: total_tables, rows: 0 })
            .ok();
        let qt = crate::db::q_ident("postgres", t);

        if *want_struct {
            let schema = crate::engines::table_schema(source, source_db, t).await?;
            let mut stmts = vec![format!("DROP TABLE IF EXISTS {qt} CASCADE")];
            stmts.extend(crate::db::build_create_native("postgres", t, &schema));
            for stmt in stmts {
                if let Err(e) = tclient.batch_execute(&stmt).await {
                    if continue_on_error {
                        failed += 1;
                        on_import.send(ImportProgress::StmtError { index: 0, error: format!("{t}: {e}") }).ok();
                    } else {
                        let _ = tclient.batch_execute("ROLLBACK").await;
                        let msg = format!("create {t} failed: {e}");
                        on_import.send(ImportProgress::Failed { executed: executed as usize, error: msg.clone() }).ok();
                        return Ok(ImportResult { executed: executed as usize, failed, error: Some(msg) });
                    }
                }
            }
        }
        if !*want_data {
            continue;
        }

        // Server-side cursor on the source, inside a read-only transaction.
        let stx = sclient
            .transaction()
            .await
            .map_err(|e| format!("source tx failed: {e}"))?;
        stx.batch_execute(&format!("DECLARE bdk_xfer NO SCROLL CURSOR FOR SELECT * FROM {qt}"))
            .await
            .map_err(|e| format!("declare cursor failed for {t}: {e}"))?;
        let mut head: Option<String> = None;
        let mut buf = String::new();
        let mut rows_in = 0usize;
        let mut aborted: Option<String> = None;
        'fetch: loop {
            while ctl.paused.load(Ordering::Relaxed) && !ctl.cancelled.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
            if ctl.cancelled.load(Ordering::Relaxed) {
                break;
            }
            let msgs = match stx.simple_query(&format!("FETCH FORWARD {FETCH_N} FROM bdk_xfer")).await {
                Ok(m) => m,
                Err(e) => {
                    aborted = Some(format!("fetch failed for {t}: {e}"));
                    break;
                }
            };
            let mut got = 0usize;
            for m in &msgs {
                if let SimpleQueryMessage::Row(r) = m {
                    got += 1;
                    if head.is_none() {
                        let cols = r
                            .columns()
                            .iter()
                            .map(|c| crate::db::q_ident("postgres", c.name()))
                            .collect::<Vec<_>>()
                            .join(", ");
                        head = Some(format!("INSERT INTO {qt} ({cols}) VALUES "));
                    }
                    let vals: Vec<Option<String>> =
                        (0..r.len()).map(|i| r.get(i).map(|s| s.to_string())).collect();
                    if rows_in > 0 {
                        buf.push(',');
                    }
                    buf.push('(');
                    buf.push_str(&vals.iter().map(crate::db::dump_literal).collect::<Vec<_>>().join(", "));
                    buf.push(')');
                    rows_in += 1;
                    if rows_in >= budget.rows || buf.len() >= budget.bytes {
                        let bytes = buf.len();
                        let sql = format!("{}{}", head.as_deref().unwrap_or(""), buf);
                        match tclient.batch_execute(&sql).await {
                            Ok(()) => executed += rows_in as u64,
                            Err(e) => {
                                if continue_on_error {
                                    failed += 1;
                                    on_import.send(ImportProgress::StmtError { index: 0, error: format!("{t}: {e}") }).ok();
                                } else {
                                    aborted = Some(format!("insert into {t} failed: {e}"));
                                    break;
                                }
                            }
                        }
                        buf.clear();
                        rows_in = 0;
                        since_commit += bytes;
                        if since_commit >= COMMIT_EVERY_BYTES {
                            let _ = tclient.batch_execute("COMMIT; BEGIN").await;
                            since_commit = 0;
                        }
                        if executed - last_report >= 2000 {
                            last_report = executed;
                            on_import
                                .send(ImportProgress::Progress { executed: executed as usize, failed, bytes: executed, total_bytes: executed })
                                .ok();
                        }
                    }
                }
            }
            if aborted.is_some() || got == 0 {
                break 'fetch;
            }
        }
        if aborted.is_none() && rows_in > 0 {
            if let Some(h) = head.as_deref() {
                let sql = format!("{h}{buf}");
                match tclient.batch_execute(&sql).await {
                    Ok(()) => executed += rows_in as u64,
                    Err(e) => {
                        if continue_on_error {
                            failed += 1;
                            on_import.send(ImportProgress::StmtError { index: 0, error: format!("{t}: {e}") }).ok();
                        } else {
                            aborted = Some(format!("insert into {t} failed: {e}"));
                        }
                    }
                }
            }
        }
        let _ = stx.batch_execute("CLOSE bdk_xfer").await;
        drop(stx); // read-only source tx — released
        if let Some(msg) = aborted {
            let _ = tclient.batch_execute("ROLLBACK").await;
            on_import.send(ImportProgress::Failed { executed: executed as usize, error: msg.clone() }).ok();
            return Ok(ImportResult { executed: executed as usize, failed, error: Some(msg) });
        }
        on_import
            .send(ImportProgress::Progress { executed: executed as usize, failed, bytes: executed, total_bytes: executed })
            .ok();
    }

    tclient
        .batch_execute("COMMIT")
        .await
        .map_err(|e| format!("commit failed: {e}"))?;
    on_import.send(ImportProgress::Done { executed: executed as usize, failed }).ok();
    Ok(ImportResult { executed: executed as usize, failed, error: None })
}

pub async fn exec_batch(
    p: &DbConnectParams,
    statements: &[crate::db::ExecStatement],
    require_single: bool,
) -> Result<Vec<u64>, String> {
    let mut client = connect(p, None).await?;
    let tx = client
        .transaction()
        .await
        .map_err(|e| format!("begin failed: {e}"))?;
    let mut affected = Vec::with_capacity(statements.len());
    for (i, st) in statements.iter().enumerate() {
        let sql = super::inline_sql(&st.sql, &st.values);
        let n = tx
            .execute(&sql, &[])
            .await
            .map_err(|e| format!("statement {} failed: {e}", i + 1))?;
        if require_single && n != 1 {
            tx.rollback().await.ok();
            return Err(format!(
                "row {} matched {n} rows (expected exactly 1) — nothing was saved",
                i + 1
            ));
        }
        affected.push(n);
    }
    tx.commit().await.map_err(|e| format!("commit failed: {e}"))?;
    Ok(affected)
}

#[cfg(test)]
mod no_postgres_db_tests {
    use super::*;

    /// Live: `BD_PG_NODEFAULT="<port>:<user>:<password>:<database>"` against a
    /// server with no `postgres` database (managed hosts such as OVH).
    #[tokio::test]
    #[ignore]
    async fn pg_without_postgres_database_live() {
        let env = std::env::var("BD_PG_NODEFAULT").expect("BD_PG_NODEFAULT");
        let v: Vec<&str> = env.splitn(4, ':').collect();
        let p = |db: Option<&str>| DbConnectParams {
            engine: "postgres".into(), host: "127.0.0.1".into(), port: v[0].parse().unwrap(),
            user: v[1].into(), password: Some(v[2].into()), database: db.map(Into::into),
            file: None, profile_id: None, region: None, path_style: None,
            tls: None, ssl_mode: Some("disable".into()), ssl_ca: None, tls_host: None,
            ssl_cert: None, ssl_key: None,
        };
        // Listing from the profile's database works without a `postgres` one.
        let dbs = list_databases(&p(Some(v[3]))).await.expect("list from profile db");
        assert!(dbs.iter().any(|d| d == v[3]), "{dbs:?}");
        let r = query(&p(Some(v[3])), "SELECT current_database()", None).await.expect("query");
        assert_eq!(r.rows[0][0].as_deref(), Some(v[3]));
        // No database at all: the postgres → template1 fallback either connects
        // or keeps the original "postgres does not exist" error.
        match list_databases(&p(None)).await {
            Ok(dbs) => println!("fallback listed: {dbs:?}"),
            Err(e) => assert!(e.contains("database \"postgres\" does not exist"), "{e}"),
        }
    }
}
