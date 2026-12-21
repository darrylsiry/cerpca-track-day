import { and, eq } from "drizzle-orm";
import { getDb, schema as s } from "@/db";
import type { User } from "@/db/schema";
import { sendEmail } from "./notify";
import { UserFacingError } from "./util";

/*
 * Who an administrator may act on. A region's administrators manage that
 * region's members and nobody else's, and a person's email address gets extra
 * care because it is the whole of how they sign in.
 */

/** Whether this person is one of the region's members. Every administrator write about a person checks this first. */
export async function isMember(orgId: string, userId: string): Promise<boolean> {
  if (!userId) return false;
  const db = await getDb();
  const [row] = await db
    .select({ id: s.memberships.id })
    .from(s.memberships)
    .where(and(eq(s.memberships.orgId, orgId), eq(s.memberships.userId, userId)))
    .limit(1);
  return Boolean(row);
}

/** Throws unless the person is one of the region's members. */
export async function requireMember(orgId: string, userId: string): Promise<void> {
  if (!(await isMember(orgId, userId))) throw new UserFacingError("That person is not a member of this region.");
}

/**
 * Why an administrator may not change this person's sign-in address, or null
 * when they may. Whoever holds the address can sign in as the person, so an
 * administrator's account, and an account another region also relies on, are
 * not this region's to redirect.
 */
export async function emailChangeRefusal(orgId: string, userId: string): Promise<string | null> {
  const db = await getDb();
  const all = await db.select({ orgId: s.memberships.orgId, isAdmin: s.memberships.isAdmin }).from(s.memberships).where(eq(s.memberships.userId, userId));
  if (all.some((m) => m.isAdmin))
    return "This person is an administrator, and their email address is how they sign in, so it cannot be changed from the roster. They can ask whoever runs the app to change it.";
  if (all.some((m) => m.orgId !== orgId))
    return "This person also belongs to another region, and their email address is how they sign in to both, so it cannot be changed from this roster.";
  return null;
}

/**
 * What follows a change of someone's sign-in address by an administrator: the
 * change is recorded, the old address is told, and every device signed in with
 * the old address is signed out. `keepSessions` is for a person changing their
 * own address, who is the one at the keyboard.
 */
export async function afterEmailChange(input: { orgId: string; actor: Pick<User, "id" | "firstName" | "lastName">; user: Pick<User, "id" | "firstName">; from: string; to: string; keepSessions?: boolean }) {
  const db = await getDb();
  await db.insert(s.auditLog).values({ orgId: input.orgId, actorId: input.actor.id, subjectUserId: input.user.id, action: "email_changed", detail: { from: input.from, to: input.to } });
  if (!input.keepSessions) await db.delete(s.sessions).where(eq(s.sessions.userId, input.user.id));
  await db.delete(s.otpCodes).where(eq(s.otpCodes.email, input.from.toLowerCase()));
  await sendEmail({
    to: input.from,
    subject: "Your Track Day sign-in email address was changed",
    text: [
      `Hello ${input.user.firstName},`,
      `${input.actor.firstName} ${input.actor.lastName}, an administrator, changed the email address you sign in to Track Day with. Sign-in codes now go to the new address, and this address no longer works.`,
      "You have been signed out everywhere. If you did not ask for this change, contact your region's event chair straight away.",
    ].join("\n\n"),
    userId: input.user.id,
    kind: "account",
  });
}
