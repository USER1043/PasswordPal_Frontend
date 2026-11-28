import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import DeviceManagement from '../components/DeviceManagement';
import * as deviceService from '../services/deviceService';
import * as totpService from '../services/totpService';

vi.mock('../services/deviceService', () => ({
    getDevices: vi.fn(),
    revokeDevice: vi.fn().mockResolvedValue(undefined),
    blockDevice: vi.fn().mockResolvedValue(undefined),
    unblockDevice: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/totpService', () => ({
    getStatus: vi.fn(),
}));

const now = new Date().toISOString();
const devices = [
    { id: 'd1', device_name: 'This laptop', last_login: now, isCurrent: true, is_blocked: false },
    { id: 'd2', device_name: 'Old phone', last_login: now, isCurrent: false, is_blocked: false },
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

describe('DeviceManagement', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('labels the actions as "Sign out" and "Block this install"', async () => {
        await setup(true);
        expect(screen.getByText('Sign out')).toBeDefined();
        expect(screen.getByText('Block this install')).toBeDefined();
        expect(screen.queryByText('Revoke')).toBeNull();
    });

    it('explains before blocking that a reinstall is not stopped', async () => {
        await setup(true);
        fireEvent.click(screen.getByText('Block this install'));
        expect(screen.getByText(/doesn't stop someone who knows your master password from reinstalling/)).toBeDefined();
        expect(screen.getByText('Confirm block')).toBeDefined();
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

    it('after blocking, offers to change the master password', async () => {
        const go = await setup(true);
        fireEvent.click(screen.getByText('Block this install'));
        fireEvent.click(screen.getByText('Confirm block'));

        await screen.findByText('Old phone was signed out and blocked');
        expect(deviceService.blockDevice).toHaveBeenCalledWith('d2');
        fireEvent.click(screen.getByText('Change master password'));
        expect(go).toHaveBeenCalledWith('change-password');
    });

    it('after signing out with two-factor off, offers both steps', async () => {
        await setup(false);
        await screen.findByText('Two-factor authentication is off');
        fireEvent.click(screen.getByText('Sign out'));
        fireEvent.click(screen.getByText('Confirm sign out'));

        await screen.findByText('Old phone was signed out');
        expect(deviceService.revokeDevice).toHaveBeenCalledWith('d2');
        expect(screen.getByText('Change master password')).toBeDefined();
        // one in the warning banner, one in the follow-up panel
        expect(screen.getAllByText('Turn on two-factor')).toHaveLength(2);
    });

    it('can dismiss the follow-up panel', async () => {
        await setup(true);
        fireEvent.click(screen.getByText('Sign out'));
        fireEvent.click(screen.getByText('Confirm sign out'));
        await screen.findByText('Old phone was signed out');

        fireEvent.click(screen.getByLabelText('Dismiss'));
        expect(screen.queryByText('Old phone was signed out')).toBeNull();
    });
});
