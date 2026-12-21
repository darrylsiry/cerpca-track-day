import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { and, asc, desc, eq, gt, gte, inArray, isNull, lt, ne } from "drizzle-orm";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { after, connection } from "next/server";
import { cache } from "react";
import { getDb, schema as s } from "@/db";
import type { EventRow, Membership, Organization, Registration, RunGroup, Track, User } from "@/db/schema";
import { zoned, type ZonedNow } from "@/lib/time";
import { channelStatus, notifyUsers, sendEmail } from "./notify";
import { countUse, withinLimit } from "./rate-limit";
import { UserFacingError } from "./util";
import { isOnRoster } from "./roster";

export const SESSION_COOKIE = "td_session";
export const EVENT_COOKIE = "td_event";
export const CLOCK_COOKIE = "td_clock";

const SESSION_DAYS = 30;
const sha = (v: string) => createHash("sha256").update(v).digest("hex");

/** Demo mode shows one-tap sample accounts and the simulated clock. Never enable it in production. */
export const demoMode = () => process.env.DEMO_MODE === "1";

/* ───────────── Sessions ───────────── */

export async function createSession(userId: string) {
  const db = await getDb();
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86400000);
  const ua = (await headers()).get("user-agent")?.slice(0, 250) ?? null;
  await db.insert(s.sessions).values({ id: sha(token), userId, expiresAt, userAgent: ua });
  (await cookies()).set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: SESSION_DAYS * 86400,
  });
}

export async function destroySession() {
  const jar = await cookies();
  const token = jar.get(SESSION_COOKIE)?.value;
  if (token) {
    const db = await getDb();
    await db.delete(s.sessions).where(eq(s.sessions.id, sha(token)));
  }
  jar.delete(SESSION_COOKIE);
  jar.delete(EVENT_COOKIE);
  jar.delete(CLOCK_COOKIE);
}

export const getSessionUser = cache(async (): Promise<User | null> => {
  // Everything behind sign-in is live, per-person data: always render it at request time
  // rather than letting it be captured in a prefetched shell.
  await connection();
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  const db = await getDb();
  const [row] = await db
    .select({ user: s.users })
    .from(s.sessions)
    .innerJoin(s.users, eq(s.users.id, s.sessions.userId))
    .where(and(eq(s.sessions.id, sha(token)), gt(s.sessions.expiresAt, new Date())))
    .limit(1);
  return row?.user ?? null;
});

/* ───────────── One-time sign-in codes ───────────── */

const CODE_MINUTES = 10;
/** How many of the newest unused codes for an address are honoured. */
const LIVE_CODES = 3;
/*
 * Limits on asking for codes and on guessing them. Each use is counted in one
 * statement before anything else happens (see ./rate-limit), so a burst of
 * requests cannot share a budget.
 *
 * The limits are kept per person per place, so that somebody else hammering a
 * member's address cannot use up the member's own allowance and lock them out:
 *
 *  - Per email from one network address: 5 codes in 15 minutes and 10 guesses
 *    an hour. At 10 guesses an hour a 6-digit code cannot be found by guessing.
 *  - Per email from everywhere together: a ceiling three times that, so many
 *    machines working on one address are still held to a rate at which a code
 *    cannot be guessed. When the guess ceiling is reached the region's
 *    administrators are told, because by then the member is shut out too.
 *  - Per network address: generous, because a whole paddock can share one
 *    address on the track's Wi-Fi on the morning of an event. It stops one
 *    machine from working through many accounts, and is checked first, so a
 *    machine that is already refused adds nothing to anyone's count.
 */
const LIMIT = {
  code: { pair: 5, email: 15, address: 100, minutes: 15, addressMinutes: 15 },
  try: { pair: 10, email: 30, address: 300, minutes: 60, addressMinutes: 15 },
};

/** Count this request against its network address, its email from that address, and its email overall. False when any is over its limit. */
async function allowed(kind: "code" | "try", email: string): Promise<boolean> {
  const limit = LIMIT[kind];
  const ip = await clientIp();
  // Without a proxy in front there is no address to count by; the per-email limits still apply.
  if (ip && !(await withinLimit(`signin:${kind}:address`, ip, limit.address, limit.addressMinutes))) return false;
  if (!(await withinLimit(`signin:${kind}:pair`, `${email}|${ip ?? ""}`, limit.pair, limit.minutes))) return false;
  const everywhere = await countUse(`signin:${kind}:email`, email, limit.minutes);
  // Told once, by the request that crosses the line.
  if (kind === "try" && everywhere === limit.email + 1) after(() => warnOfGuessing(email, limit.email));
  return everywhere <= limit.email;
}

/** Tell a member's administrators that sign-in for their address has been paused by guessing from several places. */
async function warnOfGuessing(email: string, guesses: number) {
  const db = await getDb();
  const [user] = await db.select().from(s.users).where(eq(s.users.email, email)).limit(1);
  if (!user) return;
  const regions = db.select({ id: s.memberships.orgId }).from(s.memberships).where(eq(s.memberships.userId, user.id));
  const admins = await db
    .select({ id: s.memberships.userId })
    .from(s.memberships)
    .where(and(inArray(s.memberships.orgId, regions), eq(s.memberships.isAdmin, true)));
  if (!admins.length) return;
  await notifyUsers({
    userIds: [...new Set(admins.map((a) => a.id))],
    title: `Sign-in is paused for ${user.firstName} ${user.lastName}`,
    body: `More than ${guesses} wrong sign-in codes were entered for ${email} within an hour, from more than one place. Their sign-in by code is paused until the hour is up. Nobody got into the account. If they need to get in sooner, they are still signed in on any device they already used.`,
    href: `/admin/roster/${user.id}`,
    kind: "account",
    channels: ["inapp"],
  });
}

/** The same for everyone, and never contains the code. Migration 0003 rewrote older log rows to this. */
const SIGN_IN_SUBJECT = "Your Track Day sign-in code";

export async function issueSignInCode(rawEmail: string): Promise<{ devCode?: string; limited?: boolean }> {
  const email = rawEmail.trim().toLowerCase();
  if (!(await allowed("code", email))) return { limited: true };
  const db = await getDb();
  const [user] = await db.select().from(s.users).where(eq(s.users.email, email)).limit(1);

  // The same work is done whether or not the address is on a roster, so neither the answer nor how
  // long it takes can be used to probe for members. An address that is not gets a code nobody knows.
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  await db.delete(s.otpCodes).where(lt(s.otpCodes.expiresAt, new Date(Date.now() - 86_400_000)));
  await db.insert(s.otpCodes).values({
    email,
    codeHash: user ? sha(`${email}:${code}`) : sha(randomBytes(32).toString("hex")),
    expiresAt: new Date(Date.now() + CODE_MINUTES * 60000),
  });
  if (!user) return {};

  // The email goes out after the answer has been sent, for the same reason.
  // The code is in the body only: subjects are kept in the delivery log, which
  // administrators can read, and a code there would let them sign in as someone else.
  after(async () => {
    await sendEmail({
      to: email,
      subject: SIGN_IN_SUBJECT,
      text: `Your sign-in code is ${code}. It expires in ${CODE_MINUTES} minutes.\n\nIf you did not ask for this, you can ignore this email.`,
      userId: user.id,
      kind: "signin",
      redactBody: true,
    });
  });
  // With no email provider configured, demo mode shows the code on screen instead.
  return !channelStatus().email && demoMode() ? { devCode: code } : {};
}

/** Check a sign-in code. `limited` means too many guesses were made and this one was not looked at. */
export async function verifySignInCode(rawEmail: string, code: string): Promise<{ user: User | null; limited: boolean }> {
  const email = rawEmail.trim().toLowerCase();
  if (!(await allowed("try", email))) return { user: null, limited: true };
  const wrong = { user: null, limited: false };
  const db = await getDb();
  const now = new Date();
  // Any of the newest few codes will do, so a code somebody else asks for does not make the one
  // already in the member's inbox useless. Guessing is held back by the limits above, which count
  // every attempt before it is looked at; there is no per-code count for a stranger to run out.
  const recent = await db
    .select({ id: s.otpCodes.id, codeHash: s.otpCodes.codeHash })
    .from(s.otpCodes)
    .where(and(eq(s.otpCodes.email, email), isNull(s.otpCodes.consumedAt), gt(s.otpCodes.expiresAt, now)))
    .orderBy(desc(s.otpCodes.createdAt))
    .limit(LIVE_CODES);
  const given = Buffer.from(sha(`${email}:${code.trim()}`), "hex");
  let match: string | null = null;
  // Every candidate is compared, in constant time, whether or not an earlier one matched.
  for (const c of recent) {
    const stored = Buffer.from(c.codeHash, "hex");
    if (stored.length === given.length && timingSafeEqual(given, stored)) match = c.id;
  }
  if (!match) return wrong;

  // A code opens one session: only the request that marks it used goes on.
  const [used] = await db
    .update(s.otpCodes)
    .set({ consumedAt: now })
    .where(and(eq(s.otpCodes.id, match), isNull(s.otpCodes.consumedAt)))
    .returning({ id: s.otpCodes.id });
  if (!used) return wrong;
  const [user] = await db.select().from(s.users).where(eq(s.users.email, email)).limit(1);
  return { user: user ?? null, limited: false };
}

/**
 * The event a member is shown when they have not chosen one: the next published
 * event that has not ended, or failing that the most recent event. A draft is
 * the administrators' work in progress, so only they fall back to one; everyone
 * else gets the latest event that has been published (or none), and never sees
 * a draft's schedule, waivers or tech form.
 */
export async function defaultEvent(org: Pick<Organization, "id" | "timezone">, isAdmin: boolean, nowMs: number): Promise<EventRow | null> {
  const db = await getDb();
  const today = zoned(new Date(nowMs), org.timezone).day;
  const [upcoming] = await db
    .select()
    .from(s.events)
    .where(and(eq(s.events.orgId, org.id), eq(s.events.status, "published"), gte(s.events.endDate, today)))
    .orderBy(asc(s.events.startDate))
    .limit(1);
  if (upcoming) return upcoming;
  const [latest] = await db
    .select()
    .from(s.events)
    .where(isAdmin ? eq(s.events.orgId, org.id) : and(eq(s.events.orgId, org.id), ne(s.events.status, "draft")))
    .orderBy(desc(s.events.startDate))
    .limit(1);
  return latest ?? null;
}

/**
 * The region a person acts in. Someone can belong to more than one, and every
 * screen and endpoint has to agree on which, or one part of the app follows a
 * schedule the rest is not showing. It is the region they joined first.
 */
export async function primaryMembership(userId: string): Promise<{ membership: Membership; org: Organization } | null> {
  const db = await getDb();
  const [m] = await db
    .select({ membership: s.memberships, org: s.organizations })
    .from(s.memberships)
    .innerJoin(s.organizations, eq(s.organizations.id, s.memberships.orgId))
    .where(eq(s.memberships.userId, userId))
    .orderBy(asc(s.memberships.createdAt), asc(s.memberships.orgId))
    .limit(1);
  return m ?? null;
}

/**
 * The event in focus: the default one, or the one an administrator has switched
 * to (`chosen`, from their cookie). `defaultId` is the default event's id, for
 * telling the two apart.
 */
export async function eventInFocus(
  org: Pick<Organization, "id" | "timezone">,
  isAdmin: boolean,
  nowMs: number,
  chosen: string | undefined,
): Promise<{ event: EventRow | null; defaultId: string | null }> {
  let event = await defaultEvent(org, isAdmin, nowMs);
  const defaultId = event?.id ?? null;
  if (chosen && isAdmin && chosen !== defaultId) {
    const db = await getDb();
    const [other] = await db.select().from(s.events).where(and(eq(s.events.id, chosen), eq(s.events.orgId, org.id))).limit(1);
    if (other) event = other;
  }
  return { event, defaultId };
}

/* ───────────── The viewer: who is looking, at which event, in what role ───────────── */

export type Viewer = {
  user: User;
  org: Organization;
  membership: Membership;
  isAdmin: boolean;
  /** An instructor of the region, or instructing at the event in focus. */
  isInstructor: boolean;
  groups: RunGroup[];
  /** The event in focus: this weekend's by default; administrators can switch to any other. */
  event: EventRow | null;
  track: Track | null;
  registration: Registration | null;
  group: RunGroup | null;
  tz: string;
  /** Demo-only clock shift, so a schedule can be explored at any time of day. */
  clockOffsetMs: number;
  nowMs: number;
  now: ZonedNow;
  viewingOtherEvent: boolean;
};

export const getViewer = cache(async (): Promise<Viewer> => {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  const db = await getDb();
  const jar = await cookies();

  const m = await primaryMembership(user.id);
  if (!m) redirect("/login?error=no-region");
  const { membership, org } = m;

  const clockOffsetMs = demoMode() ? Number(jar.get(CLOCK_COOKIE)?.value ?? 0) || 0 : 0;
  const nowMs = Date.now() + clockOffsetMs;

  const groups = await db.select().from(s.runGroups).where(eq(s.runGroups.orgId, org.id)).orderBy(asc(s.runGroups.sortOrder));

  const { event, defaultId: defaultEventId } = await eventInFocus(org, membership.isAdmin, nowMs, jar.get(EVENT_COOKIE)?.value);

  let track: Track | null = null;
  let registration: Registration | null = null;
  if (event) {
    [track] = await db.select().from(s.tracks).where(eq(s.tracks.id, event.trackId)).limit(1);
    const [reg] = await db
      .select()
      .from(s.registrations)
      .where(and(eq(s.registrations.eventId, event.id), eq(s.registrations.userId, user.id)))
      .limit(1);
    registration = isOnRoster(reg) ? reg : null;
  }
  const groupId = registration?.runGroupId ?? membership.runGroupId;
  const tz = track?.timezone ?? org.timezone;

  return {
    user,
    org,
    membership,
    isAdmin: membership.isAdmin,
    // A standing instructor of the region, or someone marked as instructing at this event: either way
    // they can be paired with students, so they get the instructor screens.
    isInstructor: membership.isInstructor || Boolean(registration?.isInstructor),
    groups,
    event,
    track: track ?? null,
    registration,
    group: groups.find((g) => g.id === groupId) ?? null,
    tz,
    clockOffsetMs,
    nowMs,
    now: zoned(new Date(nowMs), tz),
    viewingOtherEvent: Boolean(event && defaultEventId && event.id !== defaultEventId),
  };
});

/** Props for <ClockProvider>, for any screen that shows live times. */
export const clockProps = (v: Viewer) => ({ tz: v.tz, offsetMs: v.clockOffsetMs, serverNowMs: v.nowMs });

export async function requireAdmin(): Promise<Viewer> {
  const v = await getViewer();
  if (!v.isAdmin) redirect("/home");
  return v;
}

export async function requireInstructor(): Promise<Viewer> {
  const v = await getViewer();
  if (!v.isInstructor && !v.isAdmin) redirect("/home");
  return v;
}

/** For Server Actions: the viewer plus a guaranteed event. */
export async function requireEvent(role: "any" | "admin" | "instructor" = "any") {
  const v = role === "admin" ? await requireAdmin() : role === "instructor" ? await requireInstructor() : await getViewer();
  if (!v.event) throw new UserFacingError("There is no event to work with yet.");
  return v as Viewer & { event: EventRow };
}

export async function clientIp(): Promise<string | null> {
  const h = await headers();
  return h.get("x-forwarded-for")?.split(",")[0]?.trim() ?? h.get("x-real-ip") ?? null;
}

export async function clientUserAgent(): Promise<string | null> {
  return (await headers()).get("user-agent")?.slice(0, 300) ?? null;
}
