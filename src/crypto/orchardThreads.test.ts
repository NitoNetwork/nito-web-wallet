import { afterEach, describe, expect, it, vi } from 'vitest';
import { orchardThreadBudget, orchardThreadCapacity } from './orchardThreads';
import { beginOrchardWork, clearOrchardThreadSettings, setOrchardThreadLimit } from './orchardThreadSettings';

afterEach(() => {
  clearOrchardThreadSettings();
  vi.unstubAllGlobals();
});

function device(properties: Partial<Navigator> & { deviceMemory?: number } = {}) {
  vi.stubGlobal('crossOriginIsolated', true);
  vi.stubGlobal('navigator', { hardwareConcurrency: 8, userAgent: 'Desktop', ...properties });
}

describe('Orchard proof thread limits', () => {
  it.each([
    { userAgent: 'Android' }, { userAgent: 'iPhone' },
    { userAgent: 'Macintosh', maxTouchPoints: 5 }, { deviceMemory: 4 },
  ])('starts conservatively on %o but permits a manual trial', properties => {
    device(properties);
    expect(orchardThreadCapacity()).toEqual({ automatic: 2, maximum: 8 });
    expect(orchardThreadBudget(4)).toBe(4);
    expect(orchardThreadBudget(0)).toBe(2);
    expect(orchardThreadBudget(-3)).toBe(2);
    expect(orchardThreadBudget(4.5)).toBe(2);
  });

  it('uses the available desktop CPUs up to the reviewed upper bound', () => {
    device({ hardwareConcurrency: 32, maxTouchPoints: 5 });
    expect(orchardThreadCapacity()).toEqual({ automatic: 16, maximum: 16 });
    expect(orchardThreadBudget(24)).toBe(16);
    expect(orchardThreadBudget(1)).toBe(1);
    device({ hardwareConcurrency: 3 });
    expect(orchardThreadBudget()).toBe(3);
  });

  it('requires both isolation and shared memory even for a manual override', () => {
    device();
    vi.stubGlobal('crossOriginIsolated', false);
    expect(orchardThreadBudget(8)).toBe(1);
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('SharedArrayBuffer', undefined);
    expect(orchardThreadBudget(8)).toBe(1);
  });

  it('freezes the selection for the entire batch and forgets it on exit', () => {
    device();
    setOrchardThreadLimit(3);
    const batch = beginOrchardWork();
    setOrchardThreadLimit(6);
    const first = beginOrchardWork();
    expect(first.threads).toBe(3);
    first.finish(2);
    setOrchardThreadLimit(1);
    const next = beginOrchardWork();
    expect(next.threads).toBe(3);
    next.finish();
    batch.finish();
    setOrchardThreadLimit(1);
    const last = beginOrchardWork();
    expect(last.threads).toBe(1);
    clearOrchardThreadSettings();
    last.finish(1);
    expect(beginOrchardWork().threads).toBe(8);
  });
});
