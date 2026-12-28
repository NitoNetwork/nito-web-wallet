import { describe, expect, it, vi } from 'vitest';

import {
  CACHE_CHOICE_STORAGE_KEY,
  readCacheChoice,
  rememberCacheChoice,
  LOCK_PREFERENCES_STORAGE_KEY,
  parseLockPreferences,
  readLockPreferences,
  writeLockPreferences,
} from './lockPreferenceStorage';

describe('sync preference', () => {
  it('remembers an explicit choice without wallet identifiers and expires both choices', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(2000);
    try {
      for (const grant of [crypto.randomUUID(), '']) {
        now.mockReturnValue(2000);
        const setItem = vi.fn();
        expect(rememberCacheChoice(grant, { setItem })).toBe(true);
        const [name, text] = setItem.mock.calls[0];
        expect(name).toBe(CACHE_CHOICE_STORAGE_KEY);
        const until = 2000 + 180 * 24 * 60 * 60 * 1000;
        expect(JSON.parse(text)).toEqual({ grant, until });
        const getItem = () => text;
        expect(readCacheChoice({ getItem })).toBe(grant);
        now.mockReturnValue(until);
        expect(readCacheChoice({ getItem })).toBeUndefined();
      }
    } finally {
      now.mockRestore();
    }
  });

  it('never infers permission from failed reads, malformed data or unexpected fields', () => {
    const invalid = { grant: crypto.randomUUID(), until: Date.now() + 10_000 };
    for (const raw of [
      null,
      '{}',
      'invalid',
      JSON.stringify({ ...invalid, address: 'unknown' }),
      JSON.stringify({ ...invalid, until: Number.MAX_SAFE_INTEGER }),
      JSON.stringify({ ...invalid, grant: true }),
    ]) {
      expect(readCacheChoice({ getItem: () => raw })).toBeUndefined();
    }
    const unavailable = () => {
      throw new Error('Forbidden');
    };
    expect(readCacheChoice({ getItem: unavailable })).toBeUndefined();
    expect(
      rememberCacheChoice(crypto.randomUUID(), { setItem: unavailable }),
    ).toBe(false);
    expect(rememberCacheChoice('invalid', { setItem: vi.fn() })).toBe(false);
  });
});

describe('lock preference storage', () => {
  it('accepts only the two validated lock settings', () => {
    expect(
      parseLockPreferences(
        JSON.stringify({ autoLockMinutes: 8, backgroundLockSeconds: 50 }),
      ),
    ).toEqual({ autoLockMinutes: 8, backgroundLockSeconds: 50 });
    expect(
      parseLockPreferences(
        JSON.stringify({ autoLockMinutes: 0, backgroundLockSeconds: 0 }),
      ),
    ).toEqual({ autoLockMinutes: 0, backgroundLockSeconds: 0 });

    for (const rejected of [
      null,
      'invalid-json',
      JSON.stringify({ autoLockMinutes: -1, backgroundLockSeconds: 30 }),
      JSON.stringify({ autoLockMinutes: 5, backgroundLockSeconds: 5 }),
      JSON.stringify({ autoLockMinutes: '5', backgroundLockSeconds: 30 }),
      JSON.stringify({
        autoLockMinutes: 5,
        backgroundLockSeconds: 30,
        email: 'must-not-be-stored@example.invalid',
      }),
    ]) {
      expect(parseLockPreferences(rejected)).toBeUndefined();
    }
  });

  it('writes exactly one versioned entry containing only the two settings', () => {
    const setItem = vi.fn();

    expect(
      writeLockPreferences(
        { getItem: vi.fn(), setItem },
        { autoLockMinutes: 10, backgroundLockSeconds: 60 },
      ),
    ).toBe(true);
    expect(setItem).toHaveBeenCalledOnce();
    expect(setItem).toHaveBeenCalledWith(
      LOCK_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ autoLockMinutes: 10, backgroundLockSeconds: 60 }),
    );
  });

  it('fails closed when browser storage is unavailable or corrupted', () => {
    const unavailable = {
      getItem: vi.fn(() => {
        throw new Error('storage unavailable');
      }),
      setItem: vi.fn(() => {
        throw new Error('storage unavailable');
      }),
    };

    expect(readLockPreferences(unavailable)).toBeUndefined();
    expect(
      writeLockPreferences(unavailable, {
        autoLockMinutes: 5,
        backgroundLockSeconds: 30,
      }),
    ).toBe(false);
  });
});
