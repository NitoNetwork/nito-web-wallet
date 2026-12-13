import { useSyncExternalStore } from 'react';
import { orchardThreadBudget, orchardThreadCapacity } from './orchardThreads';

type Settings = { limit: number; effective?: number; busy: boolean };
const initial: Settings = { limit: 0, busy: false };
let settings = initial;
const listeners = new Set<() => void>();
const active = new Set<symbol>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function update(next: Settings) {
  settings = next;
  for (const listener of listeners) listener();
}

export function setOrchardThreadLimit(limit: number) {
  if (settings.busy || limit === settings.limit || !Number.isSafeInteger(limit) ||
      limit < 0 || limit > orchardThreadCapacity().maximum) return;
  update({ limit, busy: false });
}

export function useOrchardThreadSettings() {
  const snapshot = useSyncExternalStore(subscribe, () => settings, () => initial);
  return { ...snapshot, ...orchardThreadCapacity(), setLimit: setOrchardThreadLimit };
}

// A long scan takes the latest selection for each batch without locking the selector.
export function currentOrchardThreads() {
  return orchardThreadBudget(settings.limit);
}

// Keep this choice in memory only. An old request cannot update a new session.
export function beginOrchardWork() {
  const token = Symbol();
  const threads = currentOrchardThreads();
  active.add(token);
  if (!settings.busy) update({ ...settings, busy: true });
  return {
    threads,
    finish(effective?: number) {
      if (!active.delete(token)) return;
      const measured = effective && Number.isInteger(effective) && effective > 0 && effective <= threads;
      update({ ...settings, busy: active.size > 0, ...(measured ? { effective } : {}) });
    },
  };
}

export function clearOrchardThreadSettings() {
  active.clear();
  update(initial);
}
