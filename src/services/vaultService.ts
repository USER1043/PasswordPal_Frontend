import apiClient from "../api/axiosClient";
import { invoke } from "@tauri-apps/api/core";
import { isServerReachable } from "./networkProbe";

export interface VaultEntry {
    name: string;
    username: string;
    folder_name: string;
    website_url: string;
    tags: string[];
    password: string;
    notes: string;
}

export interface DecryptedVaultRecord {
    id: string;
    entry: VaultEntry;
    version: number;
    sync_status: 'synced' | 'pending_insert' | 'pending_update' | 'pending_delete';
    record_type: string;
}

export interface SyncQueueItem {
    id: string;
    user_id: string;
    encrypted_data: string;
    nonce: string;
    version: number;
    sync_status: string;
    record_type: string;
}

function getActiveUserEmail(): string {
    // Lowercased so "User@x.com" and "user@x.com" share one local vault
    return (localStorage.getItem("active_user") || "unknown").trim().toLowerCase();
}

export let isSyncing = false;
let syncRequested = false;

/**
 * Pushes any pending SQLite modifications to the backend server.
 * Offline sync queue is driven by encrypted blobs safely extracted via Rust specifically for transmission.
 */
export async function syncOfflineVault(): Promise<void> {
    if (isSyncing) {
        syncRequested = true;
        return;
    }

    isSyncing = true;
    window.dispatchEvent(new Event('sync-start'));
    const userId = getActiveUserEmail();

    try {
        do {
            syncRequested = false;
            const pendingItems: SyncQueueItem[] = await invoke("get_pending_sync_queue", { userId });

            if (pendingItems.length === 0) break;

            console.log(`Syncing ${pendingItems.length} offline changes...`);

            for (const item of pendingItems) {
                const reachable = await isServerReachable();
                if (!reachable) {
                    console.warn("Network offline during sync. Breaking loop.");
                    syncRequested = false;
                    break;
                }

                try {
                    if (item.sync_status === 'pending_delete') {
                        try {
                            await apiClient.delete(`/api/vault/${item.id}`);
                        } catch (delErr: unknown) {
                            // eslint-disable-next-line @typescript-eslint/no-explicit-any
                            const status = (delErr as any)?.response?.status;
                            if (status !== 404) {
                                throw delErr;
                            }
                        }
                        await invoke("mark_deleted_local", { id: item.id, hardDelete: true });
                    } else {
                        const payload = {
                            id: item.id,
                            encrypted_data: item.encrypted_data,
                            nonce: item.nonce,
                            version: item.sync_status === 'pending_insert' ? 0 : item.version,
                            record_type: item.record_type,
                        };

                        const response = await apiClient.post("/api/vault", payload);
                        // eslint-disable-next-line @typescript-eslint/no-explicit-any
                        const resData = response.data as any;
                        const serverVersion = resData?.item?.version ?? resData?.data?.version ?? resData?.version;
                        await invoke("mark_synced_local", { id: item.id, newVersion: serverVersion });
                    }
                } catch (err: unknown) {
                    const error = err as { message?: string; response?: { status?: number } };
                    if (error.message === "Network Error" || !error.response || error.response?.status === 503) {
                        console.warn("Network lost during sync (503/Backend DB Down). Aborting.");
                        syncRequested = false; // break outer loop if offline
                        break;
                    } else if (error.response?.status === 409) {
                        console.warn(`Version conflict syncing item ${item.id}. Awaiting manual resolution.`);

                        // 1. Download the server's version of the record
                        const serverRes = await apiClient.get(`/api/vault/${item.id}`);
                        const serverRecord = serverRes.data.item || serverRes.data.data || serverRes.data;

                        // 2. Decrypt both sides in Rust (the local copy is read from SQLite by id)
                        const { local: localEntry, server: serverEntry } = await invoke<{ local: VaultEntry; server: VaultEntry }>(
                            "decrypt_conflict_entries",
                            {
                                id: item.id,
                                serverEncryptedData: serverRecord.encrypted_data,
                                serverNonce: serverRecord.nonce,
                            }
                        );

                        // 4. Pause the sync and wait for manual user resolution via ConflictContext overlay
                        const choice = await new Promise<'local' | 'server'>((resolve) => {
                            window.dispatchEvent(new CustomEvent('sync-conflict', {
                                detail: {
                                    serverData: serverEntry,
                                    localData: localEntry,
                                    recordId: item.id,
                                    serverVersion: serverRecord.version,
                                    resolve
                                }
                            }));
                        });

                        // 5. Resolution Logic
                        if (choice === 'local') {
                            // Re-submit against the version the server has now. The server only
                            // accepts an update whose version equals the stored one, then increments it.
                            const localPayload = {
                                id: item.id,
                                encrypted_data: item.encrypted_data,
                                nonce: item.nonce,
                                version: serverRecord.version,
                                record_type: item.record_type,
                            };
                            const resolved = await apiClient.post("/api/vault", localPayload);
                            const newVersion: number = resolved.data?.item?.version ?? serverRecord.version + 1;

                            // Update local DB to reflect the new version (same ciphertext the server now holds)
                            await invoke("upsert_local_vault_record", {
                                payload: {
                                    id: item.id,
                                    user_id: userId,
                                    encrypted_data: item.encrypted_data,
                                    nonce: item.nonce,
                                    version: newVersion,
                                    sync_status: "synced",
                                    record_type: item.record_type
                                }
                            });
                        } else {
                            // Overwrite the local SQLite record with the server's data
                            await invoke("upsert_local_vault_record", {
                                payload: {
                                    id: item.id,
                                    user_id: userId,
                                    encrypted_data: serverRecord.encrypted_data,
                                    nonce: serverRecord.nonce,
                                    version: serverRecord.version,
                                    sync_status: "synced",
                                    record_type: serverRecord.record_type || 'credential'
                                }
                            });
                        }
                    } else {
                        console.error(`Failed to sync item ${item.id}:`, err);
                    }
                }
            }
        } while (syncRequested);
    } finally {
        isSyncing = false;
        window.dispatchEvent(new Event('sync-complete'));
    }
}

/**
 * Downloads the server's vault into local SQLite.
 * Records with unsynced local edits are skipped so a pull never overwrites them.
 */
async function pullServerRecords(userId: string): Promise<void> {
    const pendingItems: SyncQueueItem[] = await invoke("get_pending_sync_queue", { userId });
    const pendingIds = new Set(pendingItems.map((item) => item.id));

    const response = await apiClient.get("/api/vault");
    const serverRecords = response.data.items || response.data.data || response.data;
    if (!Array.isArray(serverRecords)) return;

    for (const record of serverRecords) {
        if (pendingIds.has(record.id)) continue;

        if (record.is_deleted) {
            await invoke("mark_deleted_local", { id: record.id, hardDelete: true });
            continue;
        }

        // Push synced items down to Rust local vault to bypass React crypto
        await invoke("upsert_local_vault_record", {
            payload: {
                id: record.id,
                user_id: userId,
                encrypted_data: record.encrypted_data,
                nonce: record.nonce,
                version: record.version,
                sync_status: "synced",
                record_type: record.record_type || 'credential'
            }
        });
    }
}

function isOfflineError(err: unknown): boolean {
    const e = err as { message?: string; code?: string; response?: { status?: number } };
    return e.message === "Network Error" || e.code === "ERR_NETWORK" || !e.response || e.response?.status === 503;
}

/**
 * Reads the decrypted vault from local SQLite only. No network.
 */
export async function fetchVaultLocal(): Promise<DecryptedVaultRecord[]> {
    try {
        return await invoke("fetch_vault_local", { userId: getActiveUserEmail() });
    } catch (e) {
        console.error("Failed to fetch from local Rust DB:", e);
        return [];
    }
}

/**
 * Pulls the server's vault into SQLite, then pushes pending local changes.
 * Pulling first means a conflict dialog during the push never delays other
 * devices' changes; the pull skips records with unsynced local edits, so it
 * cannot overwrite them. Fires 'vault-updated' after a successful pull so
 * pages can re-read local data.
 */
export async function refreshVaultFromServer(): Promise<void> {
    if (!localStorage.getItem("active_user")) return; // nobody signed in
    const userId = getActiveUserEmail();

    // Fired before the first await so the status indicator switches to "syncing"
    // in the same tick (App.tsx relies on this to avoid a "Cloud Synced" flicker).
    // syncOfflineVault() fires the matching 'sync-complete' when the push ends.
    window.dispatchEvent(new Event('sync-start'));

    try {
        await pullServerRecords(userId);
        window.dispatchEvent(new Event('vault-updated'));
    } catch (err: unknown) {
        if (isOfflineError(err)) {
            console.warn("Offline mode: skipping server pull.");
        } else {
            console.error("Vault pull error:", err);
        }
    }

    // Push even if the pull failed; syncOfflineVault checks reachability itself
    try {
        await syncOfflineVault();
    } catch (err: unknown) {
        console.error("Vault push error:", err);
    }
}

/**
 * Fetch all records representing the user's vault, after syncing with the server.
 * Use this when the caller needs up-to-date data (the vault export).
 * For instant UI, use fetchVaultLocal() plus refreshVaultFromServer().
 */
export async function fetchVault(): Promise<DecryptedVaultRecord[]> {
    await refreshVaultFromServer();
    return fetchVaultLocal();
}

/**
 * Directs pure plaintext to backend Rust, where it is instantly encrypted in memory bounds.
 */
export async function saveEntry(
    data: VaultEntry,
    existingId?: string,
    version?: number,
    recordType: string = "credential",
): Promise<void> {
    const userId = getActiveUserEmail();
    const id = existingId || crypto.randomUUID();
    const activeVersion = version ?? 1;
    const syncStatus = existingId ? 'pending_update' : 'pending_insert';

    try {
        // 1. Instantly defer to Rust. Never encrypt in TS.
        await invoke("upsert_local_vault_record", {
            payload: {
                id,
                user_id: userId,
                entry: data,
                version: activeVersion,
                sync_status: syncStatus,
                record_type: recordType
            }
        });

        // 2. Trigger async sync process
        syncOfflineVault().catch((e) => console.error("Sync failed:", e));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (err: any) {
        console.error("Local database error:", err);
        // Alert the user instead of unhandled promise rejection crashing React
        alert(`Failed to save to local vault:\n${err.message || String(err)}`);
        throw err; // Re-throw so callers (e.g. React Query) can handle state properly
    }
}

/**
 * Soft-deletes vault securely in Rust first.
 */
export async function deleteEntry(id: string): Promise<void> {
    // 1. Rust logic ensures pending_delete sync status
    await invoke("mark_deleted_local", { id, hardDelete: false });

    // 2. Trigger sync process and await completion
    await syncOfflineVault();
}
