import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { getDb, schema as s } from "@/db";
import { fullName, vehicleLabel } from "@/lib/cn";
import { inItem } from "@/lib/schedule";
import type { AnnouncementAudience } from "@/lib/types";
import { waiverCounts } from "./clearance";
import { livePairings } from "./pairings";
import { getRoster } from "./queries";
import { onRoster } from "./roster";

/* Read models and helpers shared by the administrator screens. */

export type RosterEntry = {
  userId: string;
  regId: string;
  name: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string | null;
  groupId: string;
  carNumber: string | null;
  car: string;
  day1: boolean;
  day2: boolean;
  isInstructor: boolean;
  isAdmin: boolean;
  solo: boolean;
  /** "ride_along" | "check_in" when a solo driver is riding with an instructor anyway. */
  instructorRequest: string | null;
  instructorRequestNote: string | null;
  status: string;
  checkedIn: boolean;
  tshirt: string | null;
  /** Required waivers signed at their current version. */
  waiversSigned: number;
  techStatus: string;
  sticker: string | null;
  instructorName: string | null;
  studentCount: number;
};

export async function getRosterView(
  eventId: string,
  orgId: string,
): Promise<{ rows: RosterEntry[]; waiversTotal: number }> {
  const db = await getDb();
  const [roster, waivers, tech, assignments, members] = await Promise.all([
    getRoster(eventId),
    waiverCounts(orgId, eventId),
    db
      .select({
        userId: s.techInspections.userId,
        status: s.techInspections.status,
        sticker: s.techInspections.stickerNumber,
        issued: s.techInspections.stickerIssuedAt,
      })
      .from(s.techInspections)
      .where(eq(s.techInspections.eventId, eventId)),
    livePairings(eventId),
    db
      .select({
        userId: s.memberships.userId,
        isAdmin: s.memberships.isAdmin,
      })
      .from(s.memberships)
      .where(eq(s.memberships.orgId, orgId)),
  ]);
  const techBy = new Map(tech.map((t) => [t.userId, t]));
  const nameBy = new Map(roster.map((r) => [r.user.id, fullName(r.user)]));
  const instructorOf = new Map(
    assignments.map((a) => [a.studentId, a.instructorId]),
  );
  const studentCount = new Map<string, number>();
  for (const a of assignments)
    studentCount.set(
      a.instructorId,
      (studentCount.get(a.instructorId) ?? 0) + 1,
    );
  const admins = new Set(members.filter((m) => m.isAdmin).map((m) => m.userId));

  const rows = roster.map((r): RosterEntry => {
    const t = techBy.get(r.user.id);
    const inst = instructorOf.get(r.user.id);
    return {
      userId: r.user.id,
      regId: r.reg.id,
      name: fullName(r.user),
      firstName: r.user.firstName,
      lastName: r.user.lastName,
      email: r.user.email,
      phone: r.user.phone,
      groupId: r.group.id,
      carNumber: r.reg.carNumber,
      car: vehicleLabel(r.vehicle),
      day1: r.reg.attendsDay1,
      day2: r.reg.attendsDay2,
      isInstructor: r.reg.isInstructor,
      isAdmin: admins.has(r.user.id),
      solo: r.reg.solo,
      instructorRequest: r.reg.instructorRequest,
      instructorRequestNote: r.reg.instructorRequestNote,
      status: r.reg.status,
      checkedIn: Boolean(r.reg.checkedInAt),
      tshirt: r.reg.tshirtSize,
      waiversSigned: waivers.signedBy.get(r.user.id) ?? 0,
      techStatus: t?.status ?? "none",
      sticker: t?.issued ? (t.sticker ?? "Issued") : null,
      instructorName: inst ? (nameBy.get(inst) ?? null) : null,
      studentCount: studentCount.get(r.user.id) ?? 0,
    };
  });
  return { rows, waiversTotal: waivers.total };
}

/**
 * Why nothing can be announced to this event's roster, or null when it can.
 * A draft is the administrators' alone until it is published, and a finished
 * event's roster is history. An administrator can have either in focus without
 * meaning to (creating an event puts it in focus), and a message typed then
 * would reach next season's or last season's roster and not the drivers at the
 * track. The schedule editor holds its alerts back by the same rule.
 */
export function announcementsOff(event: {
  name: string;
  status: string;
}): { title: string; body: string } | null {
  if (event.status === "published") return null;
  return event.status === "draft"
    ? {
        title: `${event.name} is still a draft`,
        body: "Nobody on its roster can see it yet, so nothing can be announced to them. Publish the event first.",
      }
    : {
        title: `${event.name} is finished`,
        body: "Announcements to its roster are closed. To message the people who came, set the event back to Published.",
      };
}

/**
 * Resolve an announcement audience to the people registered for an event.
 * `dayIndex` (0 for the event's first day, 1 for its second) limits the answer
 * to people who attend that day. A change to Saturday's schedule is no business
 * of someone who is only coming on Sunday, and the session reminders already
 * leave them out.
 */
export async function audienceUserIds(
  eventId: string,
  orgId: string,
  audience: AnnouncementAudience,
  dayIndex?: number,
): Promise<string[]> {
  const db = await getDb();
  const regs = (
    await db
      .select({
        userId: s.registrations.userId,
        groupId: s.registrations.runGroupId,
        isInstructor: s.registrations.isInstructor,
        solo: s.registrations.solo,
        day1: s.registrations.attendsDay1,
        day2: s.registrations.attendsDay2,
      })
      .from(s.registrations)
      .where(and(eq(s.registrations.eventId, eventId), onRoster()))
  ).filter((r) => (dayIndex === 0 ? r.day1 : dayIndex === 1 ? r.day2 : true));
  switch (audience.kind) {
    case "all":
      return regs.map((r) => r.userId);
    case "groups":
      // A schedule change for "Blue Solo" goes to the solo half of Blue only.
      return regs
        .filter((r) =>
          inItem(
            {
              groupIds: audience.groupIds ?? [],
              groupParts: audience.groupParts ?? {},
            },
            r.groupId,
            r.solo,
          ),
        )
        .map((r) => r.userId);
    case "instructors":
      return regs.filter((r) => r.isInstructor).map((r) => r.userId);
    case "students":
      return (await livePairings(eventId)).map((x) => x.studentId);
    case "admins": {
      const m = await db
        .select({ userId: s.memberships.userId })
        .from(s.memberships)
        .where(
          and(eq(s.memberships.orgId, orgId), eq(s.memberships.isAdmin, true)),
        );
      return m.map((x) => x.userId);
    }
  }
}

export async function adminUserIds(orgId: string): Promise<string[]> {
  const db = await getDb();
  const m = await db
    .select({ userId: s.memberships.userId })
    .from(s.memberships)
    .where(
      and(eq(s.memberships.orgId, orgId), eq(s.memberships.isAdmin, true)),
    );
  return m.map((x) => x.userId);
}

/** Every schedule edit bumps the event's version; open apps notice within seconds and refresh. */
export async function bumpSchedule(eventId: string) {
  const db = await getDb();
  await db
    .update(s.events)
    .set({ scheduleVersion: sql`${s.events.scheduleVersion} + 1` })
    .where(eq(s.events.id, eventId));
}

/**
 * The delivery log for one region: every email, text and push about one of its
 * events, and messages tied to no event (a sign-in code) sent to one of its
 * members. Another region's messages, and the addresses in them, are never
 * returned. A message about an event belongs to that event's region, whoever
 * received it.
 */
export async function deliveryLog(orgId: string, limit = 150) {
  const db = await getDb();
  const events = db.select({ id: s.events.id }).from(s.events).where(eq(s.events.orgId, orgId));
  const members = db.select({ id: s.memberships.userId }).from(s.memberships).where(eq(s.memberships.orgId, orgId));
  return db
    .select()
    .from(s.messageLog)
    .where(or(inArray(s.messageLog.eventId, events), and(isNull(s.messageLog.eventId), inArray(s.messageLog.userId, members))))
    .orderBy(desc(s.messageLog.createdAt))
    .limit(limit);
}

export async function usersByIds(ids: string[]) {
  if (!ids.length) return new Map<string, typeof s.users.$inferSelect>();
  const db = await getDb();
  const rows = await db
    .select()
    .from(s.users)
    .where(inArray(s.users.id, [...new Set(ids)]));
  return new Map(rows.map((u) => [u.id, u]));
}

export async function orgEvents(orgId: string) {
  const db = await getDb();
  return db
    .select()
    .from(s.events)
    .where(eq(s.events.orgId, orgId))
    .orderBy(asc(s.events.startDate));
}
