"use server";

import { and, eq } from "drizzle-orm";
import { refresh } from "next/cache";
import { getDb, schema as s } from "@/db";
import { canSignOffSolo, instructorNeed } from "@/lib/instruction";
import type { ActionResult } from "@/lib/types";
import { requireAdmin, type Viewer } from "@/server/auth";
import { notifyUsers } from "@/server/notify";
import { asFailure, bool, fail, ok, str } from "@/server/util";

/**
 * Make an approved promotion real: the driver's standing classification, and optionally this event's registration.
 * Returns true when the driver now drives solo at this event but is still paired with an instructor.
 * The pairing is left alone (the instructor often stays their contact for the weekend); the administrator is told.
 */
async function applyPromotion(
  v: Viewer,
  p: { userId: string; kind: string; toGroupId: string | null },
  applyNow: boolean,
): Promise<{ stillPaired: boolean; onRoster: boolean }> {
  const db = await getDb();
  const member = and(
    eq(s.memberships.orgId, v.org.id),
    eq(s.memberships.userId, p.userId),
  );
  if (p.kind === "solo")
    await db.update(s.memberships).set({ soloApproved: true }).where(member);
  else if (p.toGroupId)
    await db
      .update(s.memberships)
      .set({ runGroupId: p.toGroupId })
      .where(member);
  if (applyNow && v.event) {
    const reg = and(
      eq(s.registrations.eventId, v.event.id),
      eq(s.registrations.userId, p.userId),
    );
    if (p.kind === "solo")
      await db.update(s.registrations).set({ solo: true }).where(reg);
    else if (p.toGroupId)
      await db
        .update(s.registrations)
        .set({ runGroupId: p.toGroupId })
        .where(reg);
    const [now] = await db.select().from(s.registrations).where(reg).limit(1);
    // Not on this event's roster: there is nothing to change now, and everyone is told so.
    if (!now || now.status === "cancelled") return { stillPaired: false, onRoster: false };
    const policy = v.groups.find(
      (g) => g.id === now?.runGroupId,
    )?.instructorPolicy;
    if (now && instructorNeed(policy, now) === null) {
      const [paired] = await db
        .select({ id: s.instructorAssignments.id })
        .from(s.instructorAssignments)
        .where(
          and(
            eq(s.instructorAssignments.eventId, v.event.id),
            eq(s.instructorAssignments.studentId, p.userId),
          ),
        )
        .limit(1);
      return { stillPaired: Boolean(paired), onRoster: true };
    }
    return { stillPaired: false, onRoster: true };
  }
  return { stillPaired: false, onRoster: false };
}

/**
 * "Apply now" rewrites the roster of the event the administrator is working
 * on. That has to be the current event: applied while looking at a past one it
 * would change history and leave this weekend as it was, with the driver told
 * the opposite.
 */
function applyNowRefusal(v: Viewer, applyNow: boolean): string | null {
  if (!applyNow || !v.event) return null;
  if (!v.viewingOtherEvent && v.event.status !== "completed") return null;
  return `“Apply now” would change the roster of ${v.event.name}, which is ${v.event.status === "completed" ? "finished" : "not the current event"}. Switch back to the current event to apply it now, or untick the box and it takes effect from the driver's next event.`;
}

const NOT_ON_ROSTER = " They are not on this event's roster, so it takes effect from their next event.";

const STILL_PAIRED =
  " They are still paired with an instructor: end it under Instructor pairing if they will drive alone.";

export async function decidePromotion(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  try {
    const v = await requireAdmin();
    const db = await getDb();
    const approve = str(fd, "decision") === "approve";
    const note = str(fd, "note");
    if (!approve && note.length < 5)
      return fail(
        "Say why, so the instructor and the driver's file have the reason.",
      );
    const [p] = await db
      .select()
      .from(s.promotions)
      .where(
        and(
          eq(s.promotions.id, str(fd, "id")),
          eq(s.promotions.orgId, v.org.id),
        ),
      )
      .limit(1);
    if (!p) return fail("That recommendation no longer exists.");
    if (p.status !== "proposed")
      return fail("This recommendation has already been decided.");
    const applyNow = approve && bool(fd, "applyNow");
    const refusal = applyNowRefusal(v, applyNow);
    if (refusal) return fail(refusal);

    // The decision is claimed in one statement. If two administrators decide at the same moment,
    // only one of them changes the record, applies the change and sends the alerts.
    const [mine] = await db
      .update(s.promotions)
      .set({
        status: approve ? "approved" : "declined",
        decidedById: v.user.id,
        decidedAt: new Date(),
        decisionNote: note || null,
      })
      .where(and(eq(s.promotions.id, p.id), eq(s.promotions.status, "proposed")))
      .returning({ id: s.promotions.id });
    if (!mine) {
      refresh();
      return fail("Another administrator decided this recommendation a moment ago.");
    }
    const applied = approve
      ? await applyPromotion(v, p, applyNow)
      : { stillPaired: false, onRoster: false };
    const { stillPaired } = applied;
    // "Now" only if there was a registration at this event to change.
    const now = applyNow && applied.onRoster;

    const to =
      v.groups.find((g) => g.id === p.toGroupId)?.name ?? "the next run group";
    const what = p.kind === "solo" ? "solo sign-off" : `promotion to ${to}`;
    if (approve) {
      await notifyUsers({
        userIds: [p.userId],
        title:
          p.kind === "solo"
            ? "You are signed off to drive solo"
            : `You have been promoted to ${to}`,
        body: `${now ? "This takes effect now: check your schedule for your sessions." : "This takes effect from your next event."}${note ? ` Note from ${v.user.firstName}: ${note}` : ""}`,
        href: now ? "/schedule" : "/me",
        kind: "promotion",
        eventId: p.eventId,
        channels: ["inapp", "push", "email"],
      });
    }
    if (p.recommendedById && p.recommendedById !== v.user.id) {
      await notifyUsers({
        userIds: [p.recommendedById],
        title: `${approve ? "Approved" : "Declined"}: your recommendation for ${what}`,
        body:
          note ||
          (approve
            ? "Signed off as recommended."
            : "See the driver's file for details."),
        href: `/instructor/${p.userId}`,
        kind: "promotion",
        eventId: p.eventId,
        channels: ["inapp", "push"],
      });
    }
    refresh();
    return ok(
      approve
        ? `Approved and recorded.${stillPaired ? STILL_PAIRED : ""}${applyNow && !applied.onRoster ? NOT_ON_ROSTER : ""}`
        : "Declined and recorded",
    );
  } catch (err) {
    return asFailure(err);
  }
}

/** An administrator promoting someone directly: the sign-off and the record in one step. */
export async function promoteDirect(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  try {
    const v = await requireAdmin();
    const db = await getDb();
    const userId = str(fd, "userId");
    const kind = str(fd, "kind") === "solo" ? "solo" : "group";
    const rationale = str(fd, "rationale");
    if (!userId) return fail("Choose a driver.");
    if (rationale.length < 20)
      return fail(
        "Record the reason for this change (at least 20 characters).",
      );
    const [member] = await db
      .select()
      .from(s.memberships)
      .where(
        and(
          eq(s.memberships.orgId, v.org.id),
          eq(s.memberships.userId, userId),
        ),
      )
      .limit(1);
    if (!member) return fail("That person is not a member of this region.");
    const toGroupId =
      kind === "solo" ? member.runGroupId : str(fd, "toGroupId");
    if (kind === "group" && (!toGroupId || toGroupId === member.runGroupId))
      return fail("Choose a different run group to move this driver to.");
    if (
      kind === "group" &&
      !v.groups.some((g) => g.id === toGroupId && !g.isInstructorGroup)
    )
      return fail("Choose one of this region's run groups.");
    if (kind === "solo" && member.soloApproved)
      return fail("This driver is already signed off solo.");
    // A solo sign-off means something only where a group is instructed until signed off.
    const theirGroup = v.groups.find((g) => g.id === member.runGroupId);
    if (kind === "solo" && !canSignOffSolo(theirGroup?.instructorPolicy, { solo: member.soloApproved }))
      return fail(
        theirGroup?.instructorPolicy === "required"
          ? `${theirGroup.name} drivers always ride with an instructor, so there is no solo sign-off to record. Move them to the next run group instead.`
          : `${theirGroup?.name ?? "This run group's"} drivers already drive solo, so there is no sign-off to record.`,
      );
    const applyNow = bool(fd, "applyNow");
    const refusal = applyNowRefusal(v, applyNow);
    if (refusal) return fail(refusal);
    await db.insert(s.promotions).values({
      orgId: v.org.id,
      eventId: v.event?.id ?? null,
      userId,
      kind,
      fromGroupId: member.runGroupId,
      toGroupId,
      recommendedById: v.user.id,
      rationale,
      status: "approved",
      decidedById: v.user.id,
      decidedAt: new Date(),
    });
    const applied = await applyPromotion(
      v,
      { userId, kind, toGroupId },
      applyNow,
    );
    const { stillPaired } = applied;
    const now = applyNow && applied.onRoster;
    const to = v.groups.find((g) => g.id === toGroupId)?.name ?? "";
    await notifyUsers({
      userIds: [userId],
      title:
        kind === "solo"
          ? "You are signed off to drive solo"
          : `Your run group is now ${to}`,
      body: now
        ? "This takes effect now: check your schedule for your sessions."
        : "This takes effect from your next event.",
      href: now ? "/schedule" : "/me",
      kind: "promotion",
      eventId: v.event?.id ?? null,
      channels: ["inapp", "push", "email"],
    });
    refresh();
    return ok(`Recorded.${stillPaired ? STILL_PAIRED : ""}${applyNow && !applied.onRoster ? NOT_ON_ROSTER : ""}`);
  } catch (err) {
    return asFailure(err);
  }
}
