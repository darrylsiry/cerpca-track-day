import { and, desc, eq, isNotNull } from "drizzle-orm";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { getDb, schema as s } from "@/db";
import { CLOCK_COOKIE, demoMode, EVENT_COOKIE, eventInFocus, getSessionUser, primaryMembership } from "@/server/auth";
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
  // The same region, and the same event, as every screen shows this person: both are chosen by the
  // helpers the screens use.
  const m = await primaryMembership(user.id);
  if (!m) return NextResponse.json({ v: 0, a: null, n: 0 });

  // The version of the schedule this person is looking at, and of no other. An administrator
  // building next season's draft must not make every app at the track announce "the schedule was
  // updated" about a schedule its owner cannot see; nor is an administrator who has switched to
  // another event told about changes to the one they left.
  const jar = await cookies();
  const clockOffsetMs = demoMode() ? Number(jar.get(CLOCK_COOKIE)?.value ?? 0) || 0 : 0;
  const { event } = await eventInFocus(m.org, m.membership.isAdmin, Date.now() + clockOffsetMs, jar.get(EVENT_COOKIE)?.value);
  const v = event?.scheduleVersion ?? 0;
  // The newest announcement in this person's own inbox. An announcement to administrators or to
  // one run group must not reach anyone else, not even as a title in a pop-up.
  const db = await getDb();
  const [a] = await db
    .select({ id: s.notifications.announcementId, title: s.notifications.title })
    .from(s.notifications)
    .where(and(eq(s.notifications.userId, user.id), isNotNull(s.notifications.announcementId)))
    .orderBy(desc(s.notifications.createdAt))
    .limit(1);
  const n = await unreadCount(user.id);
  return NextResponse.json({ v, a: a?.id ?? null, n, t: a?.title }, { headers: { "Cache-Control": "no-store" } });
}
