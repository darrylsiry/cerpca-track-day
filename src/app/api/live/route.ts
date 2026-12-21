import { and, desc, eq, isNotNull } from "drizzle-orm";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getDb, schema as s } from "@/db";
import { CLOCK_COOKIE, defaultEvent, demoMode, EVENT_COOKIE, getSessionUser } from "@/server/auth";
import { unreadCount } from "@/server/queries";

/**
 * A tiny fingerprint of "has anything changed for me?", polled by open apps.
 * v = schedule version, a = the newest announcement sent to this person (t is
 * its title), n = unread inbox count.
 * This is also the first endpoint a native app would call.
 */
export async function GET() {
  const user = await getSessionUser();
  if (!user) return NextResponse.json({ error: "Not signed in" }, { status: 401 });
  const db = await getDb();
  const [m] = await db
    .select({ isAdmin: s.memberships.isAdmin, org: s.organizations })
    .from(s.memberships)
    .innerJoin(s.organizations, eq(s.organizations.id, s.memberships.orgId))
    .where(eq(s.memberships.userId, user.id))
    .limit(1);
  if (!m) return NextResponse.json({ v: 0, a: null, n: 0 });

  // The version of the schedule this person is looking at, and of no other. An administrator
  // building next season's draft must not make every app at the track announce "the schedule was
  // updated" about a schedule its owner cannot see.
  const jar = await cookies();
  const clockOffsetMs = demoMode() ? Number(jar.get(CLOCK_COOKIE)?.value ?? 0) || 0 : 0;
  const event = await defaultEvent(m.org, m.isAdmin, Date.now() + clockOffsetMs);
  let v = event?.scheduleVersion ?? 0;
  const chosen = m.isAdmin ? jar.get(EVENT_COOKIE)?.value : undefined;
  if (chosen && chosen !== event?.id) {
    // An administrator who has switched to another event is looking at that one.
    const [other] = await db.select({ v: s.events.scheduleVersion }).from(s.events).where(and(eq(s.events.id, chosen), eq(s.events.orgId, m.org.id))).limit(1);
    v += other?.v ?? 0;
  }
  // The newest announcement in this person's own inbox. An announcement to administrators or to
  // one run group must not reach anyone else, not even as a title in a pop-up.
  const [a] = await db
    .select({ id: s.notifications.announcementId, title: s.notifications.title })
    .from(s.notifications)
    .where(and(eq(s.notifications.userId, user.id), isNotNull(s.notifications.announcementId)))
    .orderBy(desc(s.notifications.createdAt))
    .limit(1);
  const n = await unreadCount(user.id);
  return NextResponse.json({ v, a: a?.id ?? null, n, t: a?.title }, { headers: { "Cache-Control": "no-store" } });
}
