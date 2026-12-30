/** The device's notes, by key. Importing this puts them behind an in-memory IndexedDB. */
export const disk = new Map<string, unknown>();

const settled = <T>(target: EventTarget, type: string, properties: T) => {
  queueMicrotask(() => target.dispatchEvent(new Event(type)));
  return Object.assign(target, properties);
};

const store = {
  get: (key: string) => settled(new EventTarget(), "success", { result: disk.get(key) }),
  put: (value: unknown, key: string) => {
    disk.set(key, structuredClone(value));
    return settled(new EventTarget(), "success", { result: key });
  },
};

const database = Object.assign(new EventTarget(), {
  transaction: () => settled(new EventTarget(), "complete", { objectStore: () => store }),
});

Object.assign(globalThis, {
  indexedDB: { open: () => settled(new EventTarget(), "success", { result: database }) },
});
