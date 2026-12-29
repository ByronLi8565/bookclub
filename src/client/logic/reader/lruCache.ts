interface LruLimits<Value> {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  /** Releases what an evicted or replaced value holds. */
  readonly dispose?: (value: Value) => void;
}

/** Keeps the most recently used values that fit within its limits. */
export function makeLruCache<Value>({
  maxEntries = Infinity,
  maxBytes = Infinity,
  dispose = () => {},
}: LruLimits<Value>) {
  // A Map iterates in insertion order, so the first entry is the least recently used.
  const entries = new Map<string, { readonly value: Value; readonly bytes: number }>();
  let totalBytes = 0;

  const remove = (key: string): Value | null => {
    const entry = entries.get(key);
    if (entry === undefined) return null;
    entries.delete(key);
    totalBytes -= entry.bytes;
    return entry.value;
  };

  return {
    /** Reads without counting as a use. */
    peek: (key: string): Value | null => entries.get(key)?.value ?? null,
    get(key: string): Value | null {
      const entry = entries.get(key);
      if (entry === undefined) return null;
      entries.delete(key);
      entries.set(key, entry);
      return entry.value;
    },
    put(key: string, value: Value, bytes = 0): void {
      const replaced = remove(key);
      if (replaced !== null && replaced !== value) dispose(replaced);
      entries.set(key, { value, bytes });
      totalBytes += bytes;
      for (const [oldest, entry] of entries) {
        if (entries.size <= maxEntries && totalBytes <= maxBytes) return;
        remove(oldest);
        dispose(entry.value);
      }
    },
    clear(): void {
      for (const { value } of entries.values()) dispose(value);
      entries.clear();
      totalBytes = 0;
    },
  };
}
