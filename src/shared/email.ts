// Canonical form for comparison/storage/lookup: trimmed and lowercased.
export function canonicalEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function normalizeEmail(raw: string): string | null {
  const email = canonicalEmail(raw);
  return /^[^@\s]+@[^@\s]+$/u.test(email) ? email : null;
}
