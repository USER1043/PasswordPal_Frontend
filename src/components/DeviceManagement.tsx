// ============================================================================
// src/components/DeviceManagement.tsx - Device Management Component
// ============================================================================
// Signing a device out ends that installation's session. Anyone who knows the
// master password can sign in again (or reinstall and sign in), unless
// two-factor is on. So after a sign-out, and whenever two-factor is off, this
// screen points to the steps that actually keep someone out.
import { useState, useEffect } from "react";
import { Monitor, LogOut, AlertCircle, AlertTriangle, Loader2, KeyRound, ShieldCheck, X } from "lucide-react";
import { getDevices, revokeDevice, type Device } from "../services/deviceService";
import * as totpService from "../services/totpService";
import type { SecuritySection } from "../pages/SettingsPage";

interface DeviceManagementProps {
    /** Opens a section of the Settings > Security tab. */
    onGoToSecuritySection?: (section: SecuritySection) => void;
}

export default function DeviceManagement({ onGoToSecuritySection }: DeviceManagementProps) {
    const [devices, setDevices] = useState<Device[]>([]);
    const [loading, setLoading] = useState(true);
    const [pending, setPending] = useState<string | null>(null);
    // Device whose sign-out is waiting for confirmation
    const [confirmId, setConfirmId] = useState<string | null>(null);
    // null = unknown (status could not be loaded), so no 2FA warning is shown
    const [twoFactorOn, setTwoFactorOn] = useState<boolean | null>(null);
    // Name of the device just signed out, for the follow-up panel
    const [signedOut, setSignedOut] = useState<string | null>(null);

    useEffect(() => {
        loadDevices();
        totpService.getStatus()
            .then((status) => setTwoFactorOn(status.enabled))
            .catch(() => setTwoFactorOn(null));
    }, []);

    const loadDevices = async () => {
        setLoading(true);
        try {
            const deviceList = await getDevices();
            setDevices(deviceList);
        } catch (error) {
            console.error("Failed to load devices:", error);
        } finally {
            setLoading(false);
        }
    };

    const signOutDevice = async (device: Device) => {
        setPending(device.id);
        try {
            await revokeDevice(device.id);
            await loadDevices();
            setConfirmId(null);
            setSignedOut(device.device_name);
        } catch (error) {
            console.error("Failed to sign out device:", error);
        } finally {
            setPending(null);
        }
    };

    const formatDate = (dateString: string) => {
        const date = new Date(dateString);
        const now = new Date();
        const diffMs = now.getTime() - date.getTime();
        const diffMins = Math.floor(diffMs / 60000);
        const diffHours = Math.floor(diffMs / 3600000);
        const diffDays = Math.floor(diffMs / 86400000);

        if (diffMins < 1) return "Just now";
        if (diffMins < 60) return `${diffMins} minutes ago`;
        if (diffHours < 24) return `${diffHours} hours ago`;
        if (diffDays < 7) return `${diffDays} days ago`;
        return date.toLocaleDateString();
    };

    if (loading) {
        return (
            <div className="flex items-center justify-center py-12">
                <Loader2 className="w-8 h-8 text-purple-400 animate-spin" />
            </div>
        );
    }

    return (
        <div className="space-y-6">
            <div>
                <h2 className="text-2xl font-bold text-white mb-2">Active Devices</h2>
                <p className="text-slate-400">
                    Each entry is one installation of PasswordPal that signed in to your account
                </p>
            </div>

            {/* Two-factor off: signing devices out can't keep out someone who knows the password */}
            {twoFactorOn === false && (
                <div className="bg-amber-500/10 border border-amber-500/30 rounded-xl p-4" role="alert">
                    <div className="flex items-start gap-3">
                        <AlertTriangle className="w-5 h-5 text-amber-400 flex-shrink-0 mt-0.5" />
                        <div className="text-sm flex-1">
                            <p className="text-amber-400 font-semibold mb-1">Two-factor authentication is off</p>
                            <p className="text-amber-200/90 leading-relaxed">
                                Anyone who knows your master password can sign in, from a signed-out device or a new
                                install. Signing devices out here won't stop them. With two-factor on, every device that
                                signs in also needs a code from your authenticator app.
                            </p>
                            {onGoToSecuritySection && (
                                <button
                                    onClick={() => onGoToSecuritySection("two-factor")}
                                    className="mt-3 inline-flex items-center gap-2 bg-amber-500/20 hover:bg-amber-500/30 text-amber-200 px-3 py-1.5 rounded-lg font-medium transition-colors"
                                >
                                    <ShieldCheck className="w-4 h-4" />
                                    Turn on two-factor
                                </button>
                            )}
                        </div>
                    </div>
                </div>
            )}

            {/* After a sign-out: the steps that actually lock someone out */}
            {signedOut && (
                <div className="bg-purple-500/10 border border-purple-500/30 rounded-xl p-4" role="status">
                    <div className="flex items-start gap-3">
                        <ShieldCheck className="w-5 h-5 text-purple-400 flex-shrink-0 mt-0.5" />
                        <div className="text-sm flex-1">
                            <p className="text-purple-300 font-semibold mb-1">
                                {signedOut} was signed out
                            </p>
                            <p className="text-purple-200/90 leading-relaxed">
                                If this device was lost, stolen or isn't yours, also change your master password
                                {twoFactorOn === false ? " and turn on two-factor" : ""}. Otherwise whoever has it can
                                sign in again.
                            </p>
                            {onGoToSecuritySection && (
                                <div className="mt-3 flex flex-wrap gap-2">
                                    <button
                                        onClick={() => onGoToSecuritySection("change-password")}
                                        className="inline-flex items-center gap-2 bg-purple-600 hover:bg-purple-700 text-white px-3 py-1.5 rounded-lg font-medium transition-colors"
                                    >
                                        <KeyRound className="w-4 h-4" />
                                        Change master password
                                    </button>
                                    {twoFactorOn === false && (
                                        <button
                                            onClick={() => onGoToSecuritySection("two-factor")}
                                            className="inline-flex items-center gap-2 bg-slate-700 hover:bg-slate-600 text-white px-3 py-1.5 rounded-lg font-medium transition-colors"
                                        >
                                            <ShieldCheck className="w-4 h-4" />
                                            Turn on two-factor
                                        </button>
                                    )}
                                </div>
                            )}
                        </div>
                        <button
                            onClick={() => setSignedOut(null)}
                            className="text-purple-300/70 hover:text-purple-200"
                            aria-label="Dismiss"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </div>
                </div>
            )}

            <div className="space-y-3">
                {devices.map((device) => {
                    const confirming = confirmId === device.id;
                    return (
                        <div
                            key={device.id}
                            className="bg-slate-800/50 border border-slate-700/50 rounded-xl p-5 hover:border-slate-600 transition-all"
                        >
                            <div className="flex items-center justify-between">
                                <div className="flex items-center gap-4">
                                    <div className="bg-purple-500/10 border border-purple-500/20 rounded-lg p-3">
                                        <Monitor className="w-6 h-6 text-purple-400" />
                                    </div>
                                    <div>
                                        <div className="flex items-center gap-2">
                                            <h3 className="text-white font-semibold">
                                                {device.device_name}
                                            </h3>
                                            {device.isCurrent && (
                                                <span className="bg-green-500/20 text-green-400 text-xs px-2 py-1 rounded-full">
                                                    Current Device
                                                </span>
                                            )}
                                        </div>
                                        <p className="text-slate-400 text-sm mt-1">
                                            Last active: {formatDate(device.last_login)}
                                        </p>
                                    </div>
                                </div>

                                {!device.isCurrent && (
                                    <div>
                                        {confirming ? (
                                            <div className="flex items-center gap-2">
                                                <button
                                                    onClick={() => signOutDevice(device)}
                                                    disabled={pending === device.id}
                                                    className="bg-red-600 hover:bg-red-700 disabled:bg-red-600/50 text-white px-4 py-2 rounded-lg text-sm font-medium transition-all"
                                                >
                                                    {pending === device.id ? (
                                                        <Loader2 className="w-4 h-4 animate-spin" />
                                                    ) : (
                                                        "Confirm sign out"
                                                    )}
                                                </button>
                                                <button
                                                    onClick={() => setConfirmId(null)}
                                                    className="text-slate-400 hover:text-white px-4 py-2 rounded-lg text-sm font-medium transition-colors"
                                                >
                                                    Cancel
                                                </button>
                                            </div>
                                        ) : (
                                            <button
                                                onClick={() => setConfirmId(device.id)}
                                                className="text-red-400 hover:text-red-300 px-4 py-2 rounded-lg transition-colors flex items-center gap-2"
                                                title="End this device's session. It can sign in again with your master password."
                                            >
                                                <LogOut className="w-4 h-4" />
                                                Sign out
                                            </button>
                                        )}
                                    </div>
                                )}
                            </div>

                            {/* What signing out does and doesn't do */}
                            {confirming && (
                                <p className="mt-3 text-sm text-slate-400 leading-relaxed">
                                    Ends this device's session. Whoever has it can sign in again with your master password,
                                    so if it isn't yours, change your master password too.
                                </p>
                            )}
                        </div>
                    );
                })}
            </div>

            <div className="bg-blue-500/10 border border-blue-500/30 rounded-xl p-4">
                <div className="flex items-start gap-3">
                    <AlertCircle className="w-5 h-5 text-blue-400 flex-shrink-0 mt-0.5" />
                    <div className="text-sm">
                        <p className="text-blue-400 font-semibold mb-1">Security Tip</p>
                        <p className="text-blue-300/90 leading-relaxed">
                            Sign out devices you no longer use. If you see one you don't recognise, sign it out, change your
                            master password and keep two-factor on: those are what stop someone who knows your password.
                        </p>
                    </div>
                </div>
            </div>
        </div>
    );
}
