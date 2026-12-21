import { createHash, randomUUID } from "node:crypto";
import type { ActionResult } from "@/lib/types";

export const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

/** Action results. */
export const ok = (message?: string): ActionResult => ({ ok: true, message });
export const fail = (error: string): ActionResult => ({ ok: false, error });

/** FormData readers that never return null. */
export const str = (fd: FormData, key: string) => String(fd.get(key) ?? "").trim();
export const bool = (fd: FormData, key: string) => {
  const v = fd.get(key);
  return v === "on" || v === "true" || v === "1" || v === "yes";
};
export const strs = (fd: FormData, key: string) => fd.getAll(key).map((v) => String(v)).filter(Boolean);
export const intOrNull = (fd: FormData, key: string) => {
  const v = str(fd, key);
  if (!v) return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
};

/** A unique-index refusal from Postgres, through either database driver and with or without Drizzle's wrapper. */
export function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown) => (e && typeof e === "object" && "code" in e ? (e as { code?: unknown }).code : undefined);
  return code(err) === "23505" || code((err as { cause?: unknown } | null)?.cause) === "23505";
}

/**
 * An error whose message is written for the person at the screen ("That person
 * is not a member of this region."). Only these messages are ever sent to a
 * browser. Any other error is a fault on our side, and its message can carry the
 * failed query and the values in it, so it is neither shown nor logged in full.
 */
export class UserFacingError extends Error {
  readonly userFacing = true;
}
const isUserFacing = (err: unknown): err is UserFacingError => Boolean(err && typeof err === "object" && (err as { userFacing?: unknown }).userFacing === true);

/** What a person is told when something failed that was not their doing. */
export const FAULT = "Something went wrong on our side. Try again.";

/**
 * Record a fault without the values that were in it: the kind of error, the
 * database's error code and its own one-line message, and for a failed query
 * the statement (which holds placeholders, never the parameters). Returns a
 * short reference that can be quoted to whoever looks at the logs.
 */
export function logFault(where: string, err: unknown): string {
  const ref = randomUUID().slice(0, 8);
  const e = (err ?? {}) as { name?: string; message?: string; code?: string; cause?: { code?: string; message?: string } };
  const firstLine = String(e.message ?? err).split("\n")[0].slice(0, 300);
  console.error(`[${where} ${ref}]`, e.name ?? "Error", e.cause?.code ?? e.code ?? "", e.cause?.message?.split("\n")[0].slice(0, 200) ?? "", firstLine);
  return ref;
}

/** What a caught error becomes for the person: its own message if it was written for them, otherwise the general one with a reference. */
export function messageFor(where: string, err: unknown): string {
  return isUserFacing(err) ? err.message : `${FAULT} (Reference ${logFault(where, err)}.)`;
}

/** Turn a thrown error from a Server Action into a result the form can show. */
export function asFailure(err: unknown): ActionResult {
  // Let Next.js redirects and not-found signals through untouched.
  if (err && typeof err === "object" && "digest" in err && typeof (err as { digest: unknown }).digest === "string" && String((err as { digest: string }).digest).startsWith("NEXT_")) throw err;
  return fail(messageFor("action", err));
}
