const dayMs = 24 * 60 * 60 * 1_000;

export function membershipGrantExpiry(startsAt: Date, grantDays: number): Date | undefined {
  if (!Number.isSafeInteger(grantDays) || grantDays < 1) return undefined;
  const expiresAt = new Date(startsAt.getTime() + grantDays * dayMs);
  // The public receipt uses RFC 3339 timestamps, which allow four-digit years.
  return expiresAt.getUTCFullYear() <= 9999 ? expiresAt : undefined;
}
