/**
 * Effective Verified Profile status.
 *
 * `users.verified_until` is the expiry timestamp behind the Verified
 * badge (kept in sync with `creator_subscriptions.expires_at` by every
 * activation path). A user is effectively verified while
 * `verified_until` is in the future relative to backend UTC time, so an
 * expired subscription loses the badge automatically — no cleanup job,
 * no client-supplied timestamps.
 *
 * When `verified_until` is NULL, `users.is_verified = true` means a
 * permanent (admin-granted) verification with no expiry. Unverified users
 * have `is_verified = false` and `verified_until = NULL`.
 */

export function isVerifiedUntilActive(
  verifiedUntil: Date | string | null | undefined,
  isVerifiedPermanent = false
): boolean {
  if (!verifiedUntil) return Boolean(isVerifiedPermanent);
  const time =
    verifiedUntil instanceof Date
      ? verifiedUntil.getTime()
      : new Date(verifiedUntil).getTime();
  return Number.isFinite(time) && time > Date.now();
}

export function verifiedUntilToIso(
  verifiedUntil: Date | string | null | undefined
): string | null {
  if (!verifiedUntil) return null;
  const date =
    verifiedUntil instanceof Date ? verifiedUntil : new Date(verifiedUntil);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** Whole days of validity remaining (ceil), 0 when expired/absent. */
export function verifiedDaysRemaining(
  verifiedUntil: Date | string | null | undefined
): number {
  if (!verifiedUntil) return 0;
  const time =
    verifiedUntil instanceof Date
      ? verifiedUntil.getTime()
      : new Date(verifiedUntil).getTime();
  if (!Number.isFinite(time) || time <= Date.now()) return 0;
  return Math.max(0, Math.ceil((time - Date.now()) / 86_400_000));
}
