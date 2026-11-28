# TODO: Local-First Migration Plan

> **Status:** done. The vault and security pages read SQLite first and refresh from the server in the background, reconnecting pulls then pushes, and `encrypt_entry`/`decrypt_entry` are no longer exposed over IPC (conflicts use `decrypt_conflict_entries`). `fetchVault()` still syncs before reading, on purpose, for the vault export.

This document outlines the architectural plan for migrating PasswordPal to a **Local-First (Offline-First)** model on a future dedicated branch.

---

## Migration Objectives

1. **Local SQLite as Single Source of Truth**:
   - All user mutations (`create`, `edit`, `delete`) write **instantly** to local SQLite (`upsert_local_vault_record` / `mark_deleted_local`) for 0ms UI latency.
   - `fetchVault()` reads directly from local SQLite (`fetch_vault_local`) to render UI immediately without waiting for HTTP network calls.

2. **Decoupled Background Sync Engine**:
   - The sync engine reads pending queue items (`get_pending_sync_queue`) from SQLite.
   - Queue items already contain pre-encrypted payloads (`encrypted_data`, `nonce`), so the sync engine pushes them directly to `/api/vault/sync` without doing any frontend encryption/decryption.
   - Pulled server changes are saved directly into SQLite (`upsert_local_vault_record` with `sync_status = 'synced'`).

3. **Complete Un-exposure of `encrypt_entry` & `decrypt_entry`**:
   - Remove `encrypt_entry` and `decrypt_entry` IPC endpoints from `lib.rs`.
   - All encryption and decryption occurs natively inside Rust RAM during SQLite reads/writes.

---

## Planned Implementation Steps

- [x] Create a new branch: `feature/local-first-vault`
- [x] Read `fetch_vault_local` immediately (`fetchVaultLocal()`) and refresh in the background (`refreshVaultFromServer()`).
- [x] Pull server records straight into `upsert_local_vault_record`, skipping records with unsynced local edits. (`syncService.ts` was unused and is removed.)
- [x] Push pre-encrypted queue items directly without invoking `encrypt_entry`.
- [x] Remove `encrypt_entry` and `decrypt_entry` from `lib.rs` (`generate_handler![]`).
- [x] Pull and push automatically on reconnect (the 10-second reachability check in `App.tsx`).
