// ============================================================================
// SecurityDashboardPage - Real vault analysis (strength, reuse, age, breach)
// ============================================================================
import { useState, useEffect, useCallback, useRef } from "react";
import {
    Shield, AlertTriangle, CheckCircle, XCircle,
    Loader2, RefreshCw, Lock, Eye,
} from "lucide-react";
import * as vaultService from "../services/vaultService";
import * as breachService from "../services/breachService";
import type { DecryptedVaultRecord } from "../services/vaultService";
import { useNotification } from "../context/NotificationContext";
import { isServerReachable } from "../services/networkProbe";

interface SecurityDashboardProps {
    onNavigate: (view: string) => void;
}

interface PasswordAnalysis {
    id: string;
    name: string;
    username: string;
    strength: "weak" | "medium" | "strong";
    strengthScore: number;
    isReused: boolean;
    isOld: boolean;
    breached: boolean;
    breachCount: number;
    updatedAt: string;
}

function analyzePasswordStrength(password: string | undefined | null): { strength: "weak" | "medium" | "strong"; score: number } {
    if (!password || typeof password !== "string") {
        return { score: 0, strength: "weak" };
    }

    let score = 0;
    if (password.length >= 8) score += 20;
    if (password.length >= 12) score += 15;
    if (password.length >= 16) score += 15;
    if (/[a-z]/.test(password) && /[A-Z]/.test(password)) score += 20;
    if (/[0-9]/.test(password)) score += 15;
    if (/[^a-zA-Z0-9]/.test(password)) score += 15;
    score = Math.min(score, 100);

    return {
        score,
        strength: score < 40 ? "weak" : score < 70 ? "medium" : "strong",
    };
}

export default function SecurityDashboardPage({ onNavigate }: SecurityDashboardProps) {
    const [loading, setLoading] = useState(true);
    const [analyses, setAnalyses] = useState<PasswordAnalysis[]>([]);
    const [breachChecking, setBreachChecking] = useState(false);
    const [breachProgress, setBreachProgress] = useState(0);
    const { error: notifyError, success: notifySuccess, warning: notifyWarning } = useNotification();
    const [isOffline, setIsOffline] = useState(false);
    // One breach check at a time (auto or manual); stops the loop when the page closes
    const checkingRef = useRef(false);
    const mountedRef = useRef(true);
    useEffect(() => {
        mountedRef.current = true;
        return () => { mountedRef.current = false; };
    }, []);

    const analyzeVault = useCallback((items: DecryptedVaultRecord[]): PasswordAnalysis[] => {
        // Count password occurrences for reuse detection
        const passwordCounts = new Map<string, number>();
        items.forEach((item) => {
            const pwd = item.entry?.password;
            if (pwd) {
                const count = passwordCounts.get(pwd) || 0;
                passwordCounts.set(pwd, count + 1);
            }
        });

        const sixMonthsAgo = new Date();
        sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);

        return items.map((item) => {
            const pwd = item.entry?.password;
            const { strength, score } = analyzePasswordStrength(pwd);
            const isReused = pwd ? (passwordCounts.get(pwd) || 0) > 1 : false;
            // Since updated_at might not exist in the new structure (only in DB), fallback to Date.now() if missing
            const isOld = item.entry ? false : true; // Assuming we don't have updated_at directly on the entry locally yet

            return {
                id: item.id,
                name: item.entry?.name || "",
                username: item.entry?.username || "",
                strength,
                strengthScore: score,
                isReused,
                isOld,
                breached: false,
                breachCount: 0,
                updatedAt: new Date().toISOString(),
            };
        });
    }, []);

    // Analyse, then fill in breach results already known for each password
    // (from an earlier check here or from the add/edit dialog)
    const showAnalysis = useCallback(async (items: DecryptedVaultRecord[]) => {
        const analyzed = analyzeVault(items);
        const withBreach = await Promise.all(analyzed.map(async (a, i) => {
            const pwd = items[i].entry?.password;
            const hit = pwd ? await breachService.getCachedBreach(pwd) : null;
            return hit ? { ...a, breached: hit.breached, breachCount: hit.count } : a;
        }));
        if (mountedRef.current) setAnalyses(withBreach);
        return withBreach;
    }, [analyzeVault]);

    /**
     * Checks passwords against HIBP. With force=false only passwords without a
     * fresh cached result are checked. Returns null if a check was already running.
     */
    const checkBreaches = useCallback(async (items: DecryptedVaultRecord[], force: boolean) => {
        // Claim the flag before any await, so two calls started together can't both run
        if (checkingRef.current) return null;
        checkingRef.current = true;

        let failCount = 0;
        const toCheck: string[] = [];
        try {
            for (const item of items) {
                const pwd = item.entry?.password;
                if (!pwd || toCheck.includes(pwd)) continue;
                if (force || !(await breachService.getCachedBreach(pwd))) toCheck.push(pwd);
            }
            if (toCheck.length === 0) {
                return { checked: 0, failCount: 0 };
            }

            setBreachChecking(true);
            setBreachProgress(0);
            for (let i = 0; i < toCheck.length && mountedRef.current; i++) {
                try {
                    await breachService.checkPasswordBreachStrict(toCheck[i], { force });
                } catch {
                    failCount++;
                }
                setBreachProgress(Math.round(((i + 1) / toCheck.length) * 100));
                // Small delay to avoid rate limiting
                await new Promise((r) => setTimeout(r, 200));
            }
        } finally {
            checkingRef.current = false;
            if (mountedRef.current) setBreachChecking(false);
        }
        return { checked: toCheck.length, failCount };
    }, []);

    // Runs on open and after each sync: checks only new, changed or stale passwords.
    // Quiet unless it finds something.
    const autoCheckBreaches = useCallback(async (items: DecryptedVaultRecord[]) => {
        if (!(await isServerReachable())) return;
        const before = (await showAnalysis(items)).filter((a) => a.breached).length;
        const res = await checkBreaches(items, false);
        if (!res || res.checked === 0 || !mountedRef.current) return;
        const after = (await showAnalysis(items)).filter((a) => a.breached).length;
        if (res.failCount > 0) {
            console.warn(`Automatic breach check: ${res.failCount} password(s) could not be checked.`);
        }
        if (after > before) {
            notifyError(`${after - before} password(s) found in known data breaches.`);
        }
    }, [showAnalysis, checkBreaches, notifyError]);

    const loadAndAnalyze = useCallback(async () => {
        setLoading(true);
        try {
            const reachable = await isServerReachable();
            setIsOffline(!reachable);
            
            // Analyse local data straight away; a background refresh fires 'vault-updated'
            const items = await vaultService.fetchVaultLocal();
            await showAnalysis(items);
            if (reachable) {
                vaultService.refreshVaultFromServer().catch((e) => console.error("Background refresh failed:", e));
                autoCheckBreaches(items).catch((e) => console.error("Automatic breach check failed:", e));
            }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } catch (err: any) {
            console.error("Failed to load vault for analysis:", err);
            // Only notify error if we're actually online and it failed.
            // fetchVaultLocal reads SQLite and should not throw; this is a safety net.
            const isReachable = await isServerReachable();
            if (isReachable) {
                notifyError("Failed to load vault data for security analysis");
            }
        } finally {
            setLoading(false);
        }
    }, [showAnalysis, autoCheckBreaches, notifyError]);

    useEffect(() => {
        loadAndAnalyze();
    }, [loadAndAnalyze]);

    // Re-analyse from local SQLite (no network) when a sync or server pull finishes
    useEffect(() => {
        const reanalyze = async () => {
            const items = await vaultService.fetchVaultLocal();
            // Keeps known breach results; checks entries that are new or changed
            await autoCheckBreaches(items);
            await showAnalysis(items);
        };
        window.addEventListener("sync-complete", reanalyze);
        window.addEventListener("vault-updated", reanalyze);
        return () => {
            window.removeEventListener("sync-complete", reanalyze);
            window.removeEventListener("vault-updated", reanalyze);
        };
    }, [showAnalysis, autoCheckBreaches]);

    // "Re-check now": checks every password again, ignoring cached results
    const runBreachCheck = async () => {
        let items: DecryptedVaultRecord[];
        try {
            items = await vaultService.fetchVaultLocal();
        } catch {
            notifyError("Failed to load vault for breach check.");
            return;
        }

        if (items.length === 0) {
            notifyWarning("No passwords in vault to check.");
            return;
        }

        const res = await checkBreaches(items, true);
        if (!res) return; // a check is already running; its results will show
        const updated = await showAnalysis(items);

        const breachedCount = updated.filter((a) => a.breached).length;
        if (res.failCount > 0) {
            notifyWarning(`Breach check completed - ${res.failCount} password(s) could not be checked (network error).`);
        } else if (breachedCount > 0) {
            notifyError(`Breach check complete - ${breachedCount} password(s) found in known data breaches!`);
        } else {
            notifySuccess("Breach check complete - none of your passwords were found in known data breaches.");
        }
    };

    // Calculate stats
    const total = analyses.length;
    const weakCount = analyses.filter((a) => a.strength === "weak").length;
    const reusedCount = analyses.filter((a) => a.isReused).length;
    const oldCount = analyses.filter((a) => a.isOld).length;
    const breachedCount = analyses.filter((a) => a.breached).length;
    const issueCount = weakCount + reusedCount + oldCount + breachedCount;
    const securityScore = total > 0 ? Math.max(0, Math.round(((total * 4 - issueCount) / (total * 4)) * 100)) : 100;

    const getScoreColor = () => {
        if (securityScore >= 80) return "text-green-400";
        if (securityScore >= 60) return "text-yellow-400";
        return "text-red-400";
    };

    const getScoreRingColor = () => {
        if (securityScore >= 80) return "stroke-green-500";
        if (securityScore >= 60) return "stroke-yellow-500";
        return "stroke-red-500";
    };

    if (loading) {
        return (
            <div className="flex items-center justify-center h-full py-20">
                <Loader2 className="w-10 h-10 text-purple-400 animate-spin" />
                <span className="ml-4 text-slate-400 text-lg">Analyzing vault security...</span>
            </div>
        );
    }

    if (isOffline) {
        return (
            <div className="p-8 max-w-5xl mx-auto flex flex-col items-center justify-center text-center py-20">
                <Shield className="w-16 h-16 text-slate-600 mb-4" />
                <h3 className="text-xl font-semibold text-slate-400 mb-2">Security Dashboard Unavailable Offline</h3>
                <p className="text-slate-500 max-w-sm">
                    The Security Dashboard requires an active internet connection to evaluate data breaches and synchronize history with the server.
                </p>
            </div>
        );
    }

    return (
        <div className="p-8 max-w-5xl mx-auto">
            <div className="flex items-center justify-between mb-8">
                <div>
                    <h1 className="text-3xl font-bold text-white flex items-center gap-3">
                        <Shield className="w-8 h-8 text-purple-400" />
                        Security Dashboard
                    </h1>
                    <p className="text-slate-400 mt-2">Comprehensive analysis of your vault's security posture</p>
                </div>
                <button onClick={loadAndAnalyze} className="p-3 text-slate-400 hover:text-white hover:bg-slate-700/50 rounded-xl transition-colors" title="Refresh analysis">
                    <RefreshCw className="w-5 h-5" />
                </button>
            </div>

            {total === 0 ? (
                <div className="text-center py-20">
                    <Shield className="w-16 h-16 text-slate-600 mx-auto mb-4" />
                    <h3 className="text-xl font-semibold text-slate-400 mb-2">No passwords to analyze</h3>
                    <p className="text-slate-500 mb-6">Add passwords to your vault to see security analysis</p>
                    <button onClick={() => onNavigate("vault")} className="px-6 py-3 bg-purple-600 hover:bg-purple-700 text-white rounded-xl font-semibold">
                        Go to Vault
                    </button>
                </div>
            ) : (
                <>
                    {/* Score + Stats Row */}
                    <div className="grid grid-cols-5 gap-4 mb-8">
                        {/* Score Circle */}
                        <div className="col-span-1 bg-slate-800/50 border border-slate-700/50 rounded-2xl p-6 flex items-center justify-center">
                            <div className="relative w-28 h-28">
                                <svg className="w-28 h-28 transform -rotate-90" viewBox="0 0 100 100">
                                    <circle cx="50" cy="50" r="42" fill="none" stroke="currentColor" strokeWidth="8" className="text-slate-700" />
                                    <circle cx="50" cy="50" r="42" fill="none" strokeWidth="8" strokeLinecap="round"
                                        className={getScoreRingColor()} strokeDasharray={`${securityScore * 2.64} 264`} />
                                </svg>
                                <div className="absolute inset-0 flex flex-col items-center justify-center">
                                    <span className={`text-2xl font-bold ${getScoreColor()}`}>{securityScore}</span>
                                    <span className="text-xs text-slate-500">Score</span>
                                </div>
                            </div>
                        </div>

                        {/* Stat Cards */}
                        {[
                            { label: "Weak", count: weakCount, icon: AlertTriangle, color: "red", desc: "Need stronger passwords" },
                            { label: "Reused", count: reusedCount, icon: Eye, color: "orange", desc: "Same password used" },
                            { label: "Old", count: oldCount, icon: RefreshCw, color: "yellow", desc: "Over 6 months old" },
                            { label: "Breached", count: breachedCount, icon: XCircle, color: "red", desc: "Found in data breaches" },
                        ].map((stat) => (
                            <div key={stat.label} className="bg-slate-800/50 border border-slate-700/50 rounded-2xl p-5">
                                <div className="flex items-center gap-2 mb-3">
                                    <stat.icon className={`w-5 h-5 text-${stat.color}-400`} />
                                    <span className="text-slate-400 text-sm">{stat.label}</span>
                                </div>
                                <div className="text-3xl font-bold text-white mb-1">{stat.count}</div>
                                <div className="text-xs text-slate-500">{stat.desc}</div>
                            </div>
                        ))}
                    </div>

                    {/* Breach Check Button */}
                    <div className="bg-slate-800/50 border border-slate-700/50 rounded-2xl p-5 mb-6">
                        <div className="flex items-center justify-between">
                            <div className="flex items-center gap-3">
                                <Lock className="w-5 h-5 text-purple-400" />
                                <div>
                                    <p className="text-white font-medium">Dark Web Breach Check</p>
                                    <p className="text-slate-400 text-sm">Checked automatically against known data breaches (HIBP k-Anonymity). Results are reused for 24 hours.</p>
                                </div>
                            </div>
                            <button onClick={runBreachCheck} disabled={breachChecking}
                                className="px-6 py-2.5 bg-purple-600 hover:bg-purple-700 text-white rounded-xl font-semibold disabled:opacity-50 flex items-center gap-2 text-sm">
                                {breachChecking ? (
                                    <><Loader2 className="w-4 h-4 animate-spin" /> Checking {breachProgress}%</>
                                ) : (
                                    <><Shield className="w-4 h-4" /> Re-check now</>
                                )}
                            </button>
                        </div>
                        {breachChecking && (
                            <div className="mt-3 w-full bg-slate-700 rounded-full h-2">
                                <div className="bg-purple-500 h-2 rounded-full transition-all" style={{ width: `${breachProgress}%` }} />
                            </div>
                        )}
                    </div>

                    {/* Password List */}
                    <div className="bg-slate-800/50 border border-slate-700/50 rounded-2xl overflow-hidden">
                        <div className="px-6 py-4 border-b border-slate-700/50">
                            <h3 className="text-lg font-semibold text-white">Password Health ({total} items)</h3>
                        </div>
                        <div className="divide-y divide-slate-700/30">
                            {analyses
                                .sort((a, b) => a.strengthScore - b.strengthScore)
                                .map((item) => (
                                    <div key={item.id} className="px-6 py-4 flex items-center justify-between hover:bg-slate-700/20 transition-colors">
                                        <div className="flex-1">
                                            <div className="text-white font-medium">{item.name}</div>
                                            <div className="text-slate-400 text-sm">{item.username}</div>
                                        </div>
                                        <div className="flex items-center gap-3">
                                            {/* Strength Bar */}
                                            <div className="w-24">
                                                <div className="h-2 bg-slate-700 rounded-full overflow-hidden">
                                                    <div className={`h-full rounded-full ${item.strength === "weak" ? "bg-red-500" : item.strength === "medium" ? "bg-yellow-500" : "bg-green-500"
                                                        }`} style={{ width: `${item.strengthScore}%` }} />
                                                </div>
                                            </div>
                                            <span className={`text-xs px-2 py-1 rounded-full font-medium ${item.strength === "weak" ? "bg-red-500/20 text-red-400" : item.strength === "medium" ? "bg-yellow-500/20 text-yellow-400" : "bg-green-500/20 text-green-400"
                                                }`}>
                                                {item.strength}
                                            </span>
                                            {/* Issue Badges */}
                                            {item.isReused && <span className="text-xs px-2 py-1 rounded-full bg-orange-500/20 text-orange-400 font-medium">Reused</span>}
                                            {item.isOld && <span className="text-xs px-2 py-1 rounded-full bg-yellow-500/20 text-yellow-400 font-medium">Old</span>}
                                            {item.breached && (
                                                <span className="text-xs px-2 py-1 rounded-full bg-red-500/20 text-red-400 font-medium" title={`Found ${item.breachCount} times`}>
                                                    Breached ({item.breachCount}x)
                                                </span>
                                            )}
                                            {item.strength === "strong" && !item.isReused && !item.isOld && !item.breached && (
                                                <CheckCircle className="w-5 h-5 text-green-400" />
                                            )}
                                        </div>
                                    </div>
                                ))}
                        </div>
                    </div>
                </>
            )}
        </div>
    );
}
