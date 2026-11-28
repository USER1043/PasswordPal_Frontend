import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import DeviceManagement from '../components/DeviceManagement';
import * as deviceService from '../services/deviceService';
import * as totpService from '../services/totpService';

vi.mock('../services/deviceService', () => ({
    getDevices: vi.fn(),
    revokeDevice: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/totpService', () => ({
    getStatus: vi.fn(),
}));

const now = new Date().toISOString();
const devices = [
    { id: 'd1', device_name: 'This laptop', last_login: now, isCurrent: true },
    { id: 'd2', device_name: 'Old phone', last_login: now, isCurrent: false },
] as unknown as deviceService.Device[];

const setup = async (twoFactorOn: boolean | 'error') => {
    vi.mocked(deviceService.getDevices).mockResolvedValue(devices);
    if (twoFactorOn === 'error') vi.mocked(totpService.getStatus).mockRejectedValue(new Error('offline'));
    else vi.mocked(totpService.getStatus).mockResolvedValue({ enabled: twoFactorOn });
    const onGoToSecuritySection = vi.fn();
    render(<DeviceManagement onGoToSecuritySection={onGoToSecuritySection} />);
    await screen.findByText('Old phone');
    return onGoToSecuritySection;
};

const signOutOldPhone = async () => {
    fireEvent.click(screen.getByText('Sign out'));
    fireEvent.click(screen.getByText('Confirm sign out'));
    await screen.findByText('Old phone was signed out');
};

describe('DeviceManagement', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('offers "Sign out" for other devices only, and no blocking', async () => {
        await setup(true);
        expect(screen.getAllByText('Sign out')).toHaveLength(1);
        expect(screen.queryByText(/block/i)).toBeNull();
        expect(screen.queryByText('Revoke')).toBeNull();
    });

    it('explains before signing out that the device can sign in again', async () => {
        await setup(true);
        fireEvent.click(screen.getByText('Sign out'));
        expect(screen.getByText(/can sign in again with your master password/)).toBeDefined();
        expect(screen.getByText('Confirm sign out')).toBeDefined();
    });

    it('warns when two-factor is off and links to it', async () => {
        const go = await setup(false);
        await screen.findByText('Two-factor authentication is off');
        fireEvent.click(screen.getByText('Turn on two-factor'));
        expect(go).toHaveBeenCalledWith('two-factor');
    });

    it('shows no two-factor warning when it is on', async () => {
        await setup(true);
        await waitFor(() => expect(totpService.getStatus).toHaveBeenCalled());
        expect(screen.queryByText('Two-factor authentication is off')).toBeNull();
    });

    it('shows no two-factor warning when the status cannot be loaded', async () => {
        await setup('error');
        await waitFor(() => expect(totpService.getStatus).toHaveBeenCalled());
        expect(screen.queryByText('Two-factor authentication is off')).toBeNull();
    });

    it('after signing out, offers to change the master password', async () => {
        const go = await setup(true);
        await signOutOldPhone();

        expect(deviceService.revokeDevice).toHaveBeenCalledWith('d2');
        expect(screen.queryByText('Turn on two-factor')).toBeNull();
        fireEvent.click(screen.getByText('Change master password'));
        expect(go).toHaveBeenCalledWith('change-password');
    });

    it('after signing out with two-factor off, offers both steps', async () => {
        await setup(false);
        await screen.findByText('Two-factor authentication is off');
        await signOutOldPhone();

        expect(screen.getByText('Change master password')).toBeDefined();
        // one in the warning banner, one in the follow-up panel
        expect(screen.getAllByText('Turn on two-factor')).toHaveLength(2);
    });

    it('can dismiss the follow-up panel', async () => {
        await setup(true);
        await signOutOldPhone();

        fireEvent.click(screen.getByLabelText('Dismiss'));
        expect(screen.queryByText('Old phone was signed out')).toBeNull();
    });
});
