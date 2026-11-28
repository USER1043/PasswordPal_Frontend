/// <reference types="node" />
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { webcrypto } from 'node:crypto';
import apiClient from '../api/axiosClient';
import {
  checkPasswordBreach,
  checkPasswordBreachStrict,
  getCachedBreach,
  clearBreachCache,
  BREACH_CACHE_TTL_MS,
} from './breachService';

vi.mock('../api/axiosClient', () => ({
  default: { get: vi.fn() },
}));

// SHA-1("password123") = CBFDA C6008F9CAB4083784CBD1874F76618D2A97
const PWD = 'password123';
const PREFIX = 'CBFDA';
const BREACHED_BODY = 'C6008F9CAB4083784CBD1874F76618D2A97:251682\r\nAAAA0000000000000000000000000000000:3';
const CLEAN_BODY = 'AAAA0000000000000000000000000000000:3';

const get = vi.mocked(apiClient.get);

describe('breachService cache', () => {
  beforeAll(() => {
    // The shared test setup stubs window.crypto without `subtle`; SHA-1 needs the real one
    Object.defineProperty(window.crypto, 'subtle', { value: webcrypto.subtle, configurable: true });
  });

  beforeEach(() => {
    clearBreachCache();
    get.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends only the 5-character hash prefix and parses the count', async () => {
    get.mockResolvedValue({ data: BREACHED_BODY });
    const result = await checkPasswordBreachStrict(PWD);
    expect(get).toHaveBeenCalledWith(`/api/breach/${PREFIX}`);
    expect(result).toEqual({ breached: true, count: 251682 });
  });

  it('reuses a cached result instead of asking again', async () => {
    get.mockResolvedValue({ data: BREACHED_BODY });
    await checkPasswordBreachStrict(PWD);
    await checkPasswordBreachStrict(PWD);
    expect(get).toHaveBeenCalledTimes(1);
    expect(await getCachedBreach(PWD)).toEqual({ breached: true, count: 251682 });
  });

  it('asks again when forced', async () => {
    get.mockResolvedValue({ data: CLEAN_BODY });
    await checkPasswordBreachStrict(PWD);
    await checkPasswordBreachStrict(PWD, { force: true });
    expect(get).toHaveBeenCalledTimes(2);
  });

  it('treats results older than the TTL as missing', async () => {
    vi.useFakeTimers();
    get.mockResolvedValue({ data: CLEAN_BODY });
    await checkPasswordBreachStrict(PWD);
    vi.advanceTimersByTime(BREACH_CACHE_TTL_MS + 1);
    expect(await getCachedBreach(PWD)).toBeNull();
  });

  it('never caches a failed check', async () => {
    get.mockRejectedValue(new Error('Network Error'));
    await expect(checkPasswordBreachStrict(PWD)).rejects.toThrow();
    expect(await getCachedBreach(PWD)).toBeNull();

    // The lenient version used by the add/edit dialog still reports "clean" without caching it
    expect(await checkPasswordBreach(PWD)).toEqual({ breached: false, count: 0 });
    expect(await getCachedBreach(PWD)).toBeNull();
  });

  it('shares results checked by the add/edit dialog', async () => {
    get.mockResolvedValue({ data: BREACHED_BODY });
    await checkPasswordBreach(PWD);
    expect(await getCachedBreach(PWD)).toEqual({ breached: true, count: 251682 });
  });

  it('clears when the vault locks', async () => {
    get.mockResolvedValue({ data: CLEAN_BODY });
    await checkPasswordBreachStrict(PWD);
    window.dispatchEvent(new Event('vault-locked'));
    expect(await getCachedBreach(PWD)).toBeNull();
  });
});
