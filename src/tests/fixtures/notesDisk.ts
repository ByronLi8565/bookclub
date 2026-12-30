/** The device's notes, by key. Importing this puts them behind an in-memory IndexedDB. */
export const disk = new Map<string, unknown>();

const settled = <T>(target: EventTarget, type: string, properties: T) => {
  queueMicrotask(() => target.dispatchEvent(new Event(type)));
  return Object.assign(target, properties);
};

/** Completes only once a write made from a read has been answered too. */
const transaction = () => {
  const target = Object.assign(new EventTarget(), { objectStore: () => store });
  queueMicrotask(() =>
    queueMicrotask(() => queueMicrotask(() => target.dispatchEvent(new Event("complete")))),
  );
  return target;
};

const store = {
  get: (key: string) => settled(new EventTarget(), "success", { result: disk.get(key) }),
  put: (value: unknown, key: string) => {
    disk.set(key, structuredClone(value));
    return settled(new EventTarget(), "success", { result: key });
  },
};

const database = Object.assign(new EventTarget(), { transaction });

Object.assign(globalThis, {
  indexedDB: { open: () => settled(new EventTarget(), "success", { result: database }) },
});
