use crate::models::{VaultEntry, VaultRecord};
use crate::state::VaultState;
use rusqlite::{params, Connection, Result as SqlResult};
use serde::{Deserialize, Serialize};
use std::fs;
use std::sync::Mutex;
use tauri::{command, AppHandle, Manager, State};

pub struct DbState {
    pub conn: Mutex<Connection>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct SyncQueueItem {
    pub id: String,
    pub user_id: String,
    pub encrypted_data: String,
    pub nonce: String,
    pub version: i64,
    pub sync_status: String,
    pub record_type: String,
}

pub fn init_db(app_handle: &AppHandle) -> SqlResult<Connection> {
    let app_data_dir = app_handle
        .path()
        .app_data_dir()
        .expect("Failed to get app data dir");
    fs::create_dir_all(&app_data_dir).expect("Failed to create app data dir");
    let db_path = app_data_dir.join("passwordpal.db");

    let conn = Connection::open(db_path)?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS local_vault (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            encrypted_data TEXT NOT NULL,
            nonce TEXT NOT NULL,
            version INTEGER NOT NULL,
            sync_status TEXT NOT NULL,
            record_type TEXT NOT NULL
        )",
        [],
    )?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS auth_cache (
            email TEXT PRIMARY KEY,
            salt TEXT NOT NULL,
            wrapped_mek TEXT NOT NULL,
            local_password_hash TEXT NOT NULL
        )",
        [],
    )?;

    conn.execute(
        "CREATE TABLE IF NOT EXISTS local_config (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        )",
        [],
    )?;

    // Check if device_id exists
    let mut count: i64 = 0;
    if let Ok(c) = conn.query_row(
        "SELECT count(*) FROM local_config WHERE key = 'device_id'",
        [],
        |r| r.get(0),
    ) {
        count = c;
    }

    if count == 0 {
        // Random per-install device ID, generated once and kept in local_config
        // (which is never cleared on logout) so every login from this install
        // reports the same device to the backend.
        let uuid_str = uuid::Uuid::new_v4().to_string();
        let os_name = std::env::consts::OS; // e.g., "linux"
        let username = whoami::username().unwrap_or_else(|_| "UnknownUser".to_string());

        let device_name = format!("{}/{}", os_name, username);
        conn.execute(
            "INSERT INTO local_config (key, value) VALUES ('device_id', ?1)",
            params![uuid_str],
        )?;
        conn.execute(
            "INSERT INTO local_config (key, value) VALUES ('device_name', ?1)",
            params![device_name],
        )?;
    }

    Ok(conn)
}

fn split_blob(blob_b64: &str) -> Result<(String, String), String> {
    use base64::{engine::general_purpose, Engine as _};
    let payload = general_purpose::STANDARD
        .decode(blob_b64)
        .map_err(|_| "Invalid base64 payload")?;
    if payload.len() < 12 {
        return Err("Payload too short".into());
    }
    let (nonce_bytes, ciphertext_bytes) = payload.split_at(12);
    Ok((
        general_purpose::STANDARD.encode(nonce_bytes),
        general_purpose::STANDARD.encode(ciphertext_bytes),
    ))
}

fn combine_blob(nonce_b64: &str, ciphertext_b64: &str) -> Result<String, String> {
    use base64::{engine::general_purpose, Engine as _};
    let mut nonce = general_purpose::STANDARD
        .decode(nonce_b64)
        .map_err(|_| "Invalid nonce base64")?;
    let ciphertext = general_purpose::STANDARD
        .decode(ciphertext_b64)
        .map_err(|_| "Invalid ciphertext base64")?;
    nonce.extend_from_slice(&ciphertext);
    Ok(general_purpose::STANDARD.encode(nonce))
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct UpsertRecordPayload {
    pub id: String,
    pub user_id: String,
    pub entry: Option<VaultEntry>,
    pub encrypted_data: Option<String>,
    pub nonce: Option<String>,
    pub version: i64,
    pub sync_status: String,
    pub record_type: String,
}

#[command]
pub fn upsert_local_vault_record(
    db_state: State<'_, DbState>,
    vault_state: State<'_, Mutex<VaultState>>,
    payload: UpsertRecordPayload,
) -> Result<(), String> {
    let (final_nonce, final_encrypted_data) =
        match (payload.entry, payload.encrypted_data, payload.nonce) {
            (Some(entry), _, _) => {
                let st = vault_state.lock().map_err(|_| "VaultState corrupted")?;
                let blob_b64 = crate::commands::entry::encrypt_entry_logic(&st, &entry)?;
                let result = split_blob(&blob_b64)?;
                eprintln!(
                    "[upsert] entry path -> nonce_len={} enc_data_len={}",
                    result.0.len(),
                    result.1.len()
                );
                result
            }
            // Pass-through: caller already has split fields from the server.
            // Must return (nonce, enc_data) to match (final_nonce, final_encrypted_data).
            (None, Some(enc_data), Some(nonce)) => {
                eprintln!(
                    "[upsert] passthrough path -> nonce_len={} enc_data_len={}",
                    nonce.len(),
                    enc_data.len()
                );
                (nonce, enc_data)
            }
            _ => {
                return Err(
                    "Invalid payload: must provide either entry or encrypted_data + nonce".into(),
                )
            }
        };

    let conn = db_state.conn.lock().map_err(|_| "DbState corrupted")?;
    conn.execute(
        "INSERT INTO local_vault (id, user_id, encrypted_data, nonce, version, sync_status, record_type)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(id) DO UPDATE SET
         encrypted_data=excluded.encrypted_data,
         nonce=excluded.nonce,
         version=excluded.version,
         sync_status=excluded.sync_status,
         record_type=excluded.record_type",
        params![
            payload.id,
            payload.user_id,
            final_encrypted_data,
            final_nonce,
            payload.version,
            payload.sync_status,
            payload.record_type
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[command]
pub fn fetch_vault_local(
    db_state: State<'_, DbState>,
    vault_state: State<'_, Mutex<VaultState>>,
    user_id: String,
) -> Result<Vec<VaultRecord>, String> {
    let st = vault_state.lock().map_err(|_| "VaultState corrupted")?;
    if !st.is_unlocked() {
        return Err("Vault is locked".into());
    }

    let conn = db_state.conn.lock().map_err(|_| "DbState corrupted")?;
    let mut stmt = conn
        .prepare(
            "SELECT id, encrypted_data, nonce, version, sync_status, record_type 
         FROM local_vault 
         WHERE LOWER(user_id) = LOWER(?1) AND sync_status != 'pending_delete'",
        )
        .map_err(|e| e.to_string())?;

    let rows = stmt
        .query_map(params![user_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?,
                row.get::<_, String>(4)?,
                row.get::<_, String>(5)?,
            ))
        })
        .map_err(|e| e.to_string())?;

    let mut decrypted_vault = Vec::new();

    for (id, encrypted_data, nonce, version, sync_status, record_type) in rows.flatten() {
        eprintln!(
            "[fetch] id={} nonce_len={} enc_data_len={}",
            &id[..8],
            nonce.len(),
            encrypted_data.len()
        );
        // Decrypt entirely in Rust RAM. Send plaintext to frontend over IPC.
        match combine_blob(&nonce, &encrypted_data) {
            Ok(blob_b64) => match crate::commands::entry::decrypt_entry_logic(&st, &blob_b64) {
                Ok(plaintext_entry) => {
                    eprintln!("[fetch] id={} decrypt OK", &id[..8]);
                    decrypted_vault.push(VaultRecord {
                        id,
                        entry: plaintext_entry,
                        version,
                        sync_status,
                        record_type,
                    });
                }
                Err(e) => eprintln!("[fetch] id={} decrypt FAILED: {}", &id[..8], e),
            },
            Err(e) => eprintln!("[fetch] id={} combine_blob FAILED: {}", &id[..8], e),
        }
    }

    Ok(decrypted_vault)
}

#[command]
pub fn mark_deleted_local(
    state: State<'_, DbState>,
    id: String,
    hard_delete: bool,
) -> Result<(), String> {
    let conn = state.conn.lock().map_err(|_| "DbState corrupted")?;
    if hard_delete {
        conn.execute("DELETE FROM local_vault WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
    } else {
        conn.execute(
            "UPDATE local_vault SET sync_status = 'pending_delete' WHERE id = ?1",
            params![id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

/// Both sides of a sync conflict, decrypted for the conflict dialog.
#[derive(Serialize, Debug, Clone)]
pub struct ConflictEntries {
    pub local: VaultEntry,
    pub server: VaultEntry,
}

/// Decrypts a conflicting record for display. The local side is read from
/// SQLite by id (it must still have unsynced changes), so the frontend never
/// handles local ciphertext. Replaces the general-purpose decrypt_entry IPC.
#[command]
pub fn decrypt_conflict_entries(
    db_state: State<'_, DbState>,
    vault_state: State<'_, Mutex<VaultState>>,
    id: String,
    server_encrypted_data: String,
    server_nonce: String,
) -> Result<ConflictEntries, String> {
    let st = vault_state.lock().map_err(|_| "VaultState corrupted")?;
    if !st.is_unlocked() {
        return Err("Vault is locked".into());
    }

    let conn = db_state.conn.lock().map_err(|_| "DbState corrupted")?;
    let (local_enc, local_nonce): (String, String) = conn
        .query_row(
            "SELECT encrypted_data, nonce FROM local_vault WHERE id = ?1 AND sync_status != 'synced'",
            params![id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .map_err(|_| "No unsynced local record with this id")?;

    let local =
        crate::commands::entry::decrypt_entry_logic(&st, &combine_blob(&local_nonce, &local_enc)?)?;
    let server = crate::commands::entry::decrypt_entry_logic(
        &st,
        &combine_blob(&server_nonce, &server_encrypted_data)?,
    )?;

    Ok(ConflictEntries { local, server })
}

#[command]
pub fn get_pending_sync_queue(
    state: State<'_, DbState>,
    user_id: String,
) -> Result<Vec<SyncQueueItem>, String> {
    let conn = state.conn.lock().map_err(|_| "DbState corrupted")?;
    let mut stmt = conn
        .prepare(
            "SELECT id, encrypted_data, nonce, version, sync_status, record_type 
         FROM local_vault 
         WHERE LOWER(user_id) = LOWER(?1) AND sync_status != 'synced'",
        )
        .map_err(|e| e.to_string())?;

    let queue = stmt
        .query_map(params![user_id], |row| {
            Ok(SyncQueueItem {
                id: row.get(0)?,
                user_id: user_id.clone(),
                encrypted_data: row.get(1)?,
                nonce: row.get(2)?,
                version: row.get(3)?,
                sync_status: row.get(4)?,
                record_type: row.get(5)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();

    Ok(queue)
}

#[command]
pub fn mark_synced_local(
    state: State<'_, DbState>,
    id: String,
    new_version: Option<i64>,
) -> Result<(), String> {
    let conn = state.conn.lock().map_err(|_| "DbState corrupted")?;
    if let Some(v) = new_version {
        conn.execute(
            "UPDATE local_vault SET sync_status = 'synced', version = ?2 WHERE id = ?1",
            params![id, v],
        )
        .map_err(|e| e.to_string())?;
    } else {
        conn.execute(
            "UPDATE local_vault SET sync_status = 'synced' WHERE id = ?1",
            params![id],
        )
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct CachedAuthParams {
    pub salt: String,
    pub wrapped_mek: String,
    pub local_password_hash: String,
}

#[command]
pub fn cache_auth_params(
    state: State<'_, DbState>,
    email: String,
    salt: String,
    wrapped_mek: String,
    local_password_hash: String,
) -> Result<(), String> {
    let conn = state.conn.lock().map_err(|_| "DbState corrupted")?;
    conn.execute(
        "INSERT INTO auth_cache (email, salt, wrapped_mek, local_password_hash)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT(email) DO UPDATE SET
         salt=excluded.salt,
         wrapped_mek=excluded.wrapped_mek,
         local_password_hash=excluded.local_password_hash",
        params![email, salt, wrapped_mek, local_password_hash],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

#[command]
pub fn get_cached_auth_params(
    state: State<'_, DbState>,
    email: String,
) -> Result<Option<CachedAuthParams>, String> {
    let conn = state.conn.lock().map_err(|_| "DbState corrupted")?;
    let mut stmt = conn
        .prepare("SELECT salt, wrapped_mek, local_password_hash FROM auth_cache WHERE email = ?1")
        .map_err(|e| e.to_string())?;

    let mut rows = stmt.query(params![email]).map_err(|e| e.to_string())?;

    if let Some(row) = rows.next().map_err(|e| e.to_string())? {
        Ok(Some(CachedAuthParams {
            salt: row.get(0).map_err(|e| e.to_string())?,
            wrapped_mek: row.get(1).map_err(|e| e.to_string())?,
            local_password_hash: row.get(2).map_err(|e| e.to_string())?,
        }))
    } else {
        Ok(None)
    }
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct LocalIdentity {
    pub device_id: String,
    pub device_name: String,
}

#[command]
pub fn get_local_identity(state: State<'_, DbState>) -> Result<LocalIdentity, String> {
    let conn = state.conn.lock().map_err(|_| "DbState corrupted")?;
    let device_id: String = conn
        .query_row(
            "SELECT value FROM local_config WHERE key = 'device_id'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let device_name: String = conn
        .query_row(
            "SELECT value FROM local_config WHERE key = 'device_name'",
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    Ok(LocalIdentity {
        device_id,
        device_name,
    })
}

#[command]
pub fn clear_local_auth_cache(state: State<'_, DbState>) -> Result<(), String> {
    let conn = state.conn.lock().map_err(|_| "DbState corrupted")?;
    // Execute deletions to isolate account data natively
    conn.execute("DELETE FROM auth_cache", params![])
        .map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM local_vault", params![])
        .map_err(|e| e.to_string())?;
    // EXPLICITLY EXEMPT: local_config is kept to preserve persistent specific device identity (UUID + formatted device name)
    Ok(())
}
