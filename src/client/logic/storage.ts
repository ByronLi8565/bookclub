/** Writes the device refused, kept for this visit: what is read back is often
 *  what gets synced, so dropping them would lose a reader's place or bookmark. */
const unsaved = new Map<string, string>();

// Any access throws when the browser blocks storage, and writes throw when it is full.
const attempt = <Value, Refused>(access: () => Value, refused: Refused): Value | Refused => {
  try {
    return access();
  } catch {
    return refused;
  }
};

export const readLocalText = (key: string): string | null =>
  unsaved.get(key) ?? attempt(() => localStorage.getItem(key), null);

/** Whether the value will outlive this visit. */
export const writeLocalText = (key: string, value: string): boolean => {
  const saved = attempt(() => {
    localStorage.setItem(key, value);
    return true;
  }, false);
  if (saved) unsaved.delete(key);
  else unsaved.set(key, value);
  return saved;
};

export function removeLocal(key: string): void {
  unsaved.delete(key);
  attempt(() => localStorage.removeItem(key), null);
}

export function readLocal(key: string) {
  const raw = readLocalText(key);
  try {
    const value: unknown = raw ? JSON.parse(raw) : null;
    return value;
  } catch {
    removeLocal(key);
    return null;
  }
}

export const writeLocal = (key: string, value: unknown): boolean =>
  writeLocalText(key, JSON.stringify(value));

export function readVersionedLocal(key: string, legacyKey: string) {
  const current = readLocal(key);
  if (current !== null) return current;
  const legacy = readLocal(legacyKey);
  if (legacy === null) return null;
  if (writeLocal(key, legacy)) removeLocal(legacyKey);
  return legacy;
}
