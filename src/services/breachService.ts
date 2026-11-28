// ============================================================================
// Breach Service - HIBP k-Anonymity password check via backend proxy
// ============================================================================
import apiClient from "../api/axiosClient";

export interface BreachResult {
    breached: boolean;
    count: number;
}

/** How long a check result is reused before the password is checked again. */
export const BREACH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Results of successful checks, keyed by the password's SHA-1 hex.
 * Memory only (never written to disk) and cleared when the vault locks, so it
 * lives no longer than the decrypted passwords themselves. Failed checks are
 * never cached, so a network error can't mark a password as clean.
 */
const cache = new Map<string, BreachResult & { checkedAt: number }>();

if (typeof window !== "undefined") {
    window.addEventListener("vault-locked", () => cache.clear());
}

export function clearBreachCache(): void {
    cache.clear();
}

async function sha1Hex(password: string): Promise<string> {
    const hashBuffer = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(password));
    return Array.from(new Uint8Array(hashBuffer))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
        .toUpperCase();
}

/** Asks the backend proxy for the hash's 5-char prefix; throws if the request fails. */
async function lookup(hashHex: string): Promise<BreachResult> {
    const prefix = hashHex.substring(0, 5);
    const suffix = hashHex.substring(5);

    const response = await apiClient.get(`/api/breach/${prefix}`);
    const responseText: string = response.data;

    // Parse HIBP response: each line is "SUFFIX:COUNT"
    for (const line of responseText.split("\n")) {
        const [hashSuffix, countStr] = line.trim().split(":");
        if (hashSuffix && hashSuffix.toUpperCase() === suffix) {
            return { breached: true, count: parseInt(countStr, 10) || 0 };
        }
    }
    return { breached: false, count: 0 };
}

/** Returns a cached result younger than the TTL, or null if the password needs checking. */
export async function getCachedBreach(password: string): Promise<BreachResult | null> {
    const hit = cache.get(await sha1Hex(password));
    if (!hit || Date.now() - hit.checkedAt > BREACH_CACHE_TTL_MS) return null;
    return { breached: hit.breached, count: hit.count };
}

/**
 * Checks a password using the k-Anonymity model and caches the answer.
 * Uses a fresh cached result unless `force` is set. Throws if the check fails.
 */
export async function checkPasswordBreachStrict(
    password: string,
    { force = false }: { force?: boolean } = {},
): Promise<BreachResult> {
    const hashHex = await sha1Hex(password);
    if (!force) {
        const hit = cache.get(hashHex);
        if (hit && Date.now() - hit.checkedAt <= BREACH_CACHE_TTL_MS) {
            return { breached: hit.breached, count: hit.count };
        }
    }
    const result = await lookup(hashHex);
    cache.set(hashHex, { ...result, checkedAt: Date.now() });
    return result;
}

/**
 * Check if a password appears in known data breaches using HIBP k-Anonymity model.
 * 1. SHA-1 hash the password locally
 * 2. Send first 5 hex chars to backend proxy
 * 3. Compare remaining suffix against response
 * Never throws: a failed check reports "not breached" so saving isn't blocked.
 */
export async function checkPasswordBreach(password: string): Promise<BreachResult> {
    try {
        return await checkPasswordBreachStrict(password);
    } catch (error) {
        console.error("Breach check failed:", error);
        return { breached: false, count: 0 };
    }
}
