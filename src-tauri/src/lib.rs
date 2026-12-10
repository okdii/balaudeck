mod ai;
mod applock;
mod appicon;
mod blobs;
mod bridge;
mod crashlog;
mod db;
mod engines;
mod ext_import;
mod gdrive;
mod http;
mod http_auth;
mod http_ws;
mod local;
mod netclient;
mod localfs;
mod mongo;
mod openfile;
mod rediskv;
mod preconnect;
mod spa;
mod sponsor;
mod profiles;
mod protect;
mod rdp;
#[cfg(not(target_os = "android"))]
mod rdp_audio;
mod vnc;
mod s3;
mod sftp;
mod ftp;
mod spreadsheet;
mod sql_import;
mod staging;
mod export;
mod xfer;
mod ssh;
mod storeupdate;
mod transfers;
mod tunnel;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Both ring and aws-lc-rs end up enabled through dependencies, so rustls
    // can't pick a process-wide provider by itself; drivers that use the
    // default (mysql_async TLS) would panic without this.
    let _ = rustls::crypto::ring::default_provider().install_default();
    // Windows gives threads far less stack than macOS/Linux (main thread 1 MB
    // vs 8 MB), and a Windows user hit a stack overflow (0xc00000fd) opening a
    // MySQL table that works elsewhere. Give the async runtime's workers 8 MB
    // there (the main thread gets 8 MB via /STACK in build.rs).
    #[cfg(windows)]
    {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .thread_stack_size(8 * 1024 * 1024)
            .build()
            .expect("tokio runtime");
        tauri::async_runtime::set(rt.handle().clone());
        // Lives for the whole process, like Tauri's own default runtime.
        std::mem::forget(rt);
    }
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        // Write the system clipboard from terminal output (OSC 52) and from the
        // terminal's copy shortcut. A plugin (Rust-side) write works without a
        // user gesture — which navigator.clipboard can't guarantee — and works
        // on iOS/Android too.
        .plugin(tauri_plugin_clipboard_manager::init());

    #[cfg(mobile)]
    let builder = builder
        .plugin(tauri_plugin_biometric::init())
        .plugin(tauri_plugin_iap::init())
        .plugin(tauri_plugin_deep_link::init());

    // Mac App Store build: same supporter tiers through StoreKit 2.
    #[cfg(target_os = "macos")]
    let builder = builder.plugin(tauri_plugin_iap::init());

    // Desktop self-updater (direct .dmg/.msi builds). The Mac App Store / Play
    // Store disallow self-updating, so the frontend never invokes it in store
    // builds (gated by BALAUDECK_STORE_BUILD at bundle time).
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init());

    builder
        .manage(ssh::SshState::default())
        .manage(sftp::SftpState::default())
        .manage(ftp::FtpState::default())
        .manage(tunnel::TunnelState::default())
        .manage(rdp::RdpState::default())
        .manage(vnc::VncState::default())
        .manage(local::LocalState::default())
        .manage(gdrive::GdriveState::default())
        .manage(openfile::OpenedState::default())
        .setup(|app| {
            crashlog::install(app.handle());
            staging::sweep_stale();
            profiles::init_secret_store(app.handle());
            protect::init(app.handle());
            // On mobile, the Google OAuth redirect returns via a custom URL
            // scheme; finish the exchange in gdrive when the app is opened by it.
            #[cfg(mobile)]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                let handle = app.handle().clone();
                app.deep_link().on_open_url(move |event| {
                    let handle = handle.clone();
                    let urls: Vec<String> = event.urls().iter().map(|u| u.to_string()).collect();
                    tauri::async_runtime::spawn(async move {
                        for url in urls {
                            gdrive::handle_deep_link(&handle, &url).await;
                        }
                    });
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ssh::ssh_open_shell,
            ssh::ssh_write,
            ssh::ssh_write_secret,
            ssh::ssh_resize,
            ssh::ssh_exec,
            ssh::ssh_close,
            ssh::ssh_forget_host,
            ssh::ssh_known_hosts,
            ssh::ssh_trust_host,
            ssh::ssh_set_ask_new_hosts,
            ssh::ssh_hostkey_answer,
            ssh::ssh_auth_answer,
            staging::stage_new,
            export::export_stage,
            export::export_write,
            export::export_cleanup,
            export::export_downloads_dir,
            ext_import::ext_import_scan,
            ext_import::ext_import_read_key,
            sftp::sftp_write_text,
            s3::s3_put_text,
            staging::stage_write,
            staging::stage_mkdir,
            staging::stage_cleanup,
            staging::stage_picked,
            profiles::local_network,
            appicon::app_icon_get,
            appicon::app_icon_set,
            db::db_query,
            db::db_query_multi,
            db::db_exec_batch,
            db::db_tx_begin,
            db::db_tx_exec,
            db::db_tx_commit,
            db::db_tx_rollback,
            db::db_disconnect,
            db::db_list_databases,
            db::db_primary_key,
            db::db_foreign_keys,
            db::db_exec_ddl,
            db::db_table_schema,
            db::db_list_users,
            db::db_user_detail,
            db::db_exec_user_sql,
            db::db_dump,
            db::db_job_control,
            db::db_import_file,
            db::db_transfer,
            xfer::db_transfer_cross,
            db::db_row_counts,
            spreadsheet::read_spreadsheet,
            spreadsheet::write_xlsx,
            db::db_schema_objects,
            ai::ai_complete,
            ai::ai_cancel,
            ai::ai_key_save,
            ai::ai_key_exists,
            applock::applock_pin_set,
            blobs::preview_blob_take,
            applock::applock_pin_exists,
            applock::applock_pin_verify,
            applock::applock_os_available,
            applock::applock_os_unlock,
            ai::ai_ollama_models,
            ai::ai_openai_models,
            ai::ai_anthropic_models,
            mongo::mongo_databases,
            mongo::mongo_collections,
            mongo::mongo_find,
            mongo::mongo_count,
            mongo::mongo_insert,
            mongo::mongo_delete,
            mongo::mongo_replace,
            rediskv::redis_scan,
            rediskv::redis_get,
            rediskv::redis_command,
            rediskv::redis_info,
            rediskv::redis_set,
            rediskv::redis_del,
            rediskv::redis_expire,
            s3::s3_list_buckets,
            s3::s3_create_bucket,
            s3::s3_delete_bucket,
            s3::s3_list_objects,
            s3::s3_upload,
            s3::s3_download,
            s3::s3_discard_partial,
            s3::s3_download_prefix,
            s3::s3_object_info,
            preconnect::preconnect_test,
            s3::s3_set_tags,
            s3::s3_set_metadata,
            s3::s3_get_text,
            s3::s3_list_files,
            bridge::bridge_sftp_to_s3,
            bridge::bridge_s3_to_sftp,
            s3::s3_delete_object,
            s3::s3_delete_prefix,
            s3::s3_create_folder,
            s3::s3_preview,
            s3::s3_copy_object,
            s3::s3_copy_prefix,
            profiles::profiles_load,
            profiles::read_text_file,
            openfile::opened_files_take,
            profiles::secret_exists,
            profiles::ssh_profile_save,
            profiles::ssh_profile_delete,
            profiles::db_profile_save,
            profiles::db_profile_delete,
            profiles::sftp_profile_save,
            profiles::sftp_profile_delete,
            profiles::tunnel_profile_save,
            profiles::tunnel_profile_delete,
            profiles::folder_create,
            profiles::folder_rename,
            profiles::folder_delete,
            profiles::folder_move,
            profiles::profile_set_folder,
            profiles::profile_duplicate,
            profiles::query_save,
            profiles::query_delete,
            profiles::note_save,
            profiles::note_delete,
            profiles::api_collection_save,
            profiles::api_collection_delete,
            profiles::drawing_save,
            profiles::drawing_delete,
            profiles::api_env_save,
            profiles::api_env_delete,
            profiles::api_env_set_var,
            profiles::connections_export,
            profiles::connections_import,
            profiles::write_text_file,
            profiles::local_listdir,
            profiles::current_platform,
            storeupdate::store_latest_version,
            http::http_send,
            http::http_cancel,
            http::http_stream,
            http_ws::ws_connect,
            http_ws::ws_send,
            http_ws::ws_close,
            http_auth::http_auth_clear,
            profiles::api_secret_set,
            sftp::sftp_connect,
            sftp::sftp_home,
            sftp::sftp_list,
            sftp::sftp_created,
            sftp::sftp_download,
            sftp::sftp_download_dir,
            sftp::sftp_preview,
            sftp::sftp_upload,
            sftp::sftp_upload_dir,
            sftp::sftp_mkdir,
            sftp::sftp_rename,
            sftp::sftp_copy,
            sftp::sftp_move,
            sftp::sftp_chmod,
            sftp::sftp_set_mtime,
            localfs::localfs_home,
            localfs::localfs_list,
            localfs::localfs_mkdir,
            localfs::localfs_rename,
            localfs::localfs_remove,
            localfs::localfs_set_mtime,
            sftp::sftp_remove,
            sftp::sftp_close,
            ftp::ftp_connect,
            ftp::ftp_home,
            ftp::ftp_list,
            ftp::ftp_download,
            ftp::ftp_download_dir,
            ftp::ftp_preview,
            ftp::ftp_upload,
            ftp::ftp_upload_dir,
            ftp::ftp_mkdir,
            ftp::ftp_write_text,
            ftp::ftp_rename,
            ftp::ftp_copy,
            ftp::ftp_move,
            ftp::ftp_chmod,
            ftp::ftp_set_mtime,
            ftp::ftp_remove,
            ftp::ftp_close,
            transfers::transfer_cancel,
            tunnel::tunnel_start,
            tunnel::tunnel_stop,
            tunnel::tunnel_list,
            profiles::rdp_profile_save,
            profiles::rdp_profile_delete,
            rdp::rdp_connect,
            rdp::rdp_input,
            rdp::keyboard_is_iso,
            rdp::rdp_frame_ack,
            rdp::rdp_resize,
            rdp::rdp_disconnect,
            rdp::rdp_audio_volume,
            rdp::rdp_clipboard_push,
            rdp::rdp_trust_cert,
            rdp::rdp_known_certs,
            rdp::rdp_forget_cert,
            rdp::rdp_parse_file,
            profiles::vnc_profile_save,
            profiles::vnc_profile_delete,
            vnc::vnc_connect,
            vnc::vnc_input,
            vnc::vnc_frame_ack,
            vnc::vnc_resize,
            vnc::vnc_disconnect,
            vnc::vnc_clipboard_push,
            local::local_open,
            local::list_shells,
            local::local_write,
            local::local_resize,
            local::local_close,
            local::local_exec,
            crashlog::crash_log_info,
            crashlog::crash_log_reveal,
            crashlog::crash_log_read,
            crashlog::crash_log_clear,
            sponsor::github_sponsor_available,
            sponsor::github_sponsor_start,
            sponsor::github_sponsor_poll,
            sponsor::github_sponsor_cancel,
            gdrive::gdrive_auth_status,
            gdrive::gdrive_auth_start,
            gdrive::gdrive_auth_disconnect,
            gdrive::gdrive_set_auto_sync,
            gdrive::gdrive_sync_push,
            gdrive::gdrive_sync_pull,
            gdrive::gdrive_auto_push,
            gdrive::gdrive_auto_pull,
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Opened { urls } = &_event {
                openfile::opened(_app, urls.iter().filter_map(|u| u.to_file_path().ok()));
            }
        });
}
