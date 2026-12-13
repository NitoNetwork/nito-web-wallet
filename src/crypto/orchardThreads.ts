// The threaded WASM module and the two-prover scheduler share this budget.
export const MAX_ORCHARD_THREADS = 16;

export function orchardThreadCapacity() {
  const device = globalThis.navigator as (Navigator & {
    deviceMemory?: number;
    userAgentData?: { mobile?: boolean };
  }) | undefined;
  const cores = device?.hardwareConcurrency;
  if (!device || !cores || !Number.isSafeInteger(cores) || cores < 2 ||
      !globalThis.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
    return { maximum: 1, automatic: 1 };
  }
  const maximum = Math.min(cores, MAX_ORCHARD_THREADS);
  // iPadOS may report a desktop user agent. Touch alone also includes laptops.
  const mobile = device.userAgentData?.mobile || /Android|iPhone|iPad|iPod|Mobile/i.test(device.userAgent) ||
    (device.maxTouchPoints > 1 && /Macintosh/i.test(device.userAgent));
  const constrained = mobile || (device.deviceMemory ?? Infinity) <= 4;
  return { maximum, automatic: constrained ? Math.min(maximum, 2) : maximum };
}

export function orchardThreadBudget(limit?: number): number {
  const { maximum, automatic } = orchardThreadCapacity();
  return limit && Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, maximum) : automatic;
}

export function smallerPool(count: number) {
  return Math.ceil(count / 2);
}
