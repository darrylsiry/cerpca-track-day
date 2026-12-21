/*
 * The secret that protects /api/cron/*. Vercel Cron sends it as a Bearer token.
 * A secret that is missing, a placeholder or short enough to guess protects
 * nothing, so the reminder job does not run on one; the settings screen uses
 * the same test to say so.
 */

/** `openssl rand -hex 32` gives 64 characters; anything under 32 is treated as not set. */
export const MIN_CRON_SECRET = 32;
const PLACEHOLDERS = ["change-me", "changeme", "secret"];

/** "ok", or why the reminder job will not run. */
export function cronSecretState(secret = process.env.CRON_SECRET ?? ""): "ok" | "missing" | "weak" {
  if (!secret) return "missing";
  return secret.length < MIN_CRON_SECRET || PLACEHOLDERS.includes(secret.toLowerCase()) ? "weak" : "ok";
}
