type Listener = (...args: unknown[]) => void;
const listeners = new Map<string, Set<Listener>>();
export const matrixEvents = {
  on(name: string, listener: Listener) {
    if (!listeners.has(name)) listeners.set(name, new Set());
    listeners.get(name)!.add(listener);
  },
  removeListener(name: string, listener: Listener) { listeners.get(name)?.delete(listener); },
  removeAllListeners() { listeners.clear(); },
  emit(name: string, ...args: unknown[]) {
    for (const listener of listeners.get(name) ?? []) listener(...args);
  },
};
