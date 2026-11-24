import { useSyncExternalStore } from 'react';

/** A value in localStorage that React can read. Shared between tabs. */
export function createStore<T>(key: string, empty: T) {
  const listeners = new Set<() => void>();
  let cached: { raw: string | null; value: T } | undefined;

  const read = () => {
    const raw = localStorage.getItem(key);
    if (cached?.raw !== raw) {
      let value = empty;
      try {
        value = raw === null ? empty : (JSON.parse(raw) as T);
      } catch {
        // Broken, so start over
      }
      cached = { raw, value };
    }
    return cached!.value;
  };

  const notify = () => listeners.forEach((listener) => listener());

  return {
    get: read,
    set(value: T) {
      localStorage.setItem(key, JSON.stringify(value));
      notify();
    },
    clear() {
      localStorage.removeItem(key);
      notify();
    },
    subscribe(listener: () => void) {
      const onStorage = (event: StorageEvent) => {
        // The key is null when another tab cleared everything
        if (event.key === key || event.key === null) {
          listener();
        }
      };
      listeners.add(listener);
      window.addEventListener('storage', onStorage);
      return () => {
        listeners.delete(listener);
        window.removeEventListener('storage', onStorage);
      };
    },
  };
}

export type Store<T> = ReturnType<typeof createStore<T>>;

export function useStore<T>(store: Store<T>) {
  return useSyncExternalStore(store.subscribe, store.get);
}
