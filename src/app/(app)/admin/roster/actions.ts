"use server";

import { and, eq, inArray, ne } from "drizzle-orm";
import { refresh } from "next/cache";
import { getDb, schema as s } from "@/db";
import type { RunGroup } from "@/db/schema";
import { plural } from "@/lib/cn";
import type { ActionResult } from "@/lib/types";
import { requireAdmin, requireEvent } from "@/server/auth";
import {
  afterEmailChange,
  emailChangeRefusal,
  isMember,
  requireMember,
} from "@/server/members";
import { endPairings } from "@/server/pairings";
import { parseRosterFile, type ImportPreview } from "@/server/roster-import";
import { asFailure, bool, fail, intOrNull, ok, str, messageFor } from "@/server/util";

const emailOk = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

/** What ending someone's pairings means for the administrator, as the tail of a confirmation. */
function pairingsEnded(ended: Awaited<ReturnType<typeof endPairings>>): string {
  const parts: string[] = [];
  if (ended.needInstructor)
    parts.push(
      `${plural(ended.needInstructor, "student")} now ${ended.needInstructor === 1 ? "needs" : "need"} a new instructor: pair them under Instructor pairing`,
    );
  else if (ended.students) parts.push("their students have been told");
  if (ended.instructors) parts.push("their instructor has been told");
  return parts.length ? `. ${parts.join(", and ")}` : "";
}

export async function setCheckedIn(
  regId: string,
  on: boolean,
): Promise<ActionResult> {
  try {
    const v = await requireEvent("admin");
    const db = await getDb();
    await db
      .update(s.registrations)
      .set({ checkedInAt: on ? new Date() : null })
      .where(
        and(
          eq(s.registrations.id, regId),
          eq(s.registrations.eventId, v.event.id),
        ),
      );
    refresh();
    return ok(on ? "Checked in" : "Check-in undone");
  } catch (err) {
    return asFailure(err);
  }
}

const OTHER_REGION =
  "Someone with that email address already belongs to another region, so they cannot be added here from the roster. Ask whoever runs the app to add them to this region.";

/** Whether a person who is not one of this region's members belongs to some other region. */
async function belongsElsewhere(orgId: string, userId: string): Promise<boolean> {
  const db = await getDb();
  const rows = await db
    .select({ orgId: s.memberships.orgId })
    .from(s.memberships)
    .where(eq(s.memberships.userId, userId));
  return rows.some((m) => m.orgId !== orgId) && !rows.some((m) => m.orgId === orgId);
}

/** The people in an import file who belong to another region and not to this one, by the name the file gives them. */
async function otherRegionNames(orgId: string, preview: ImportPreview): Promise<string[]> {
  const emails = [...new Set(preview.rows.filter((r) => r.email && r.status !== "cancelled").map((r) => r.email))];
  if (!emails.length) return [];
  const db = await getDb();
  const rows = await db
    .select({ email: s.users.email, orgId: s.memberships.orgId })
    .from(s.users)
    .innerJoin(s.memberships, eq(s.memberships.userId, s.users.id))
    .where(inArray(s.users.email, emails));
  const here = new Set(rows.filter((r) => r.orgId === orgId).map((r) => r.email));
  const outside = new Set(rows.filter((r) => !here.has(r.email)).map((r) => r.email));
  return preview.rows
    .filter((r) => outside.has(r.email))
    .map((r) => `${r.firstName} ${r.lastName}`.trim())
    .sort();
}

/**
 * The people an import file lists as registered whose registration for this
 * event is cancelled here, by an administrator or by an earlier import. A
 * cancellation here stands until an administrator lifts it: the file does not
 * put anyone back on its own, so a removal made in the app is never undone by
 * an export that has not caught up.
 */
async function cancelledHere(eventId: string, preview: ImportPreview): Promise<string[]> {
  const emails = [...new Set(preview.rows.filter((r) => r.email && r.groupId && r.status !== "cancelled").map((r) => r.email))];
  if (!emails.length) return [];
  const db = await getDb();
  const rows = await db
    .select({ first: s.users.firstName, last: s.users.lastName })
    .from(s.registrations)
    .innerJoin(s.users, eq(s.users.id, s.registrations.userId))
    .where(and(eq(s.registrations.eventId, eventId), inArray(s.users.email, emails), eq(s.registrations.status, "cancelled")));
  return rows.map((r) => `${r.first} ${r.last}`).sort();
}

/** Add someone to the event, or update their contact details, car and registration. */
export async function savePerson(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  try {
    const v = await requireEvent("admin");
    const db = await getDb();
    const userId = str(fd, "userId");
    const email = str(fd, "email").toLowerCase();
    const firstName = str(fd, "firstName");
    const lastName = str(fd, "lastName");
    if (!firstName || !lastName) return fail("Enter a first and last name.");
    if (!emailOk(email))
      return fail(
        "Enter a valid email address. It is how this person signs in.",
      );
    const groupId = str(fd, "groupId");
    const group = v.groups.find((g) => g.id === groupId);
    if (!group) return fail("Choose a run group.");

    const person = {
      email,
      firstName,
      lastName,
      phone: str(fd, "phone") || null,
      address1: str(fd, "address1") || null,
      city: str(fd, "city") || null,
      state: str(fd, "state") || null,
      zip: str(fd, "zip") || null,
      emergencyName: str(fd, "emergencyName") || null,
      emergencyPhone: str(fd, "emergencyPhone") || null,
      pcaMemberNumber: str(fd, "pcaMemberNumber") || null,
      tshirtSize: str(fd, "tshirtSize") || null,
    };

    let id = userId;
    const [existing] = await db
      .select()
      .from(s.users)
      .where(eq(s.users.email, email))
      .limit(1);
    let emailWas: string | null = null;
    if (id) {
      // Only this region's own members can be edited from its roster.
      const [target] = await db
        .select()
        .from(s.users)
        .where(eq(s.users.id, id))
        .limit(1);
      if (!target || !(await isMember(v.org.id, id)))
        return fail("That person is not a member of this region.");
      if (existing && existing.id !== id)
        return fail("Another person already uses that email address.");
      if (target.email.toLowerCase() !== email) {
        // The address is the whole of how someone signs in, so changing it is changing who can be them.
        const refusal =
          id === v.user.id ? null : await emailChangeRefusal(v.org.id, id);
        if (refusal) return fail(refusal);
        emailWas = target.email;
      }
      await db.update(s.users).set(person).where(eq(s.users.id, id));
      if (emailWas)
        await afterEmailChange({
          orgId: v.org.id,
          actor: v.user,
          user: { id, firstName },
          from: emailWas,
          to: email,
          keepSessions: id === v.user.id,
        });
    } else if (existing) {
      id = existing.id;
      if (await isMember(v.org.id, id)) {
        // Someone this region already knows: their details are updated.
        await db.update(s.users).set(person).where(eq(s.users.id, id));
      } else if (await belongsElsewhere(v.org.id, id)) {
        // Adding them would put another region's member, with their address and emergency contact,
        // on this region's roster just because someone here knew their email address.
        return fail(OTHER_REGION);
      }
      // Otherwise the address is on file but belongs to no region: they join as they are.
    } else {
      const [created] = await db.insert(s.users).values(person).returning();
      id = created.id;
    }

    const instructor = bool(fd, "isInstructor");
    const solo = bool(fd, "solo") || instructor;
    const [member] = await db
      .select()
      .from(s.memberships)
      .where(
        and(eq(s.memberships.orgId, v.org.id), eq(s.memberships.userId, id)),
      )
      .limit(1);
    if (!member) {
      await db
        .insert(s.memberships)
        .values({
          orgId: v.org.id,
          userId: id,
          runGroupId: group.id,
          isInstructor: instructor,
          soloApproved: solo,
          experience: str(fd, "experience") || null,
        });
    } else if (fd.has("experience")) {
      await db
        .update(s.memberships)
        .set({ experience: str(fd, "experience") || null })
        .where(eq(s.memberships.id, member.id));
    }

    const make = str(fd, "make");
    const model = str(fd, "model");
    const carNumber = str(fd, "carNumber") || null;
    let vehicleId: string | null = null;
    const [vehicle] = await db
      .select()
      .from(s.vehicles)
      .where(and(eq(s.vehicles.userId, id), eq(s.vehicles.isPrimary, true)))
      .limit(1);
    if (make || model) {
      const car = {
        year: intOrNull(fd, "year"),
        make: make || "Unknown",
        model: model || "",
        color: str(fd, "color") || null,
        carNumber,
      };
      if (vehicle) {
        await db
          .update(s.vehicles)
          .set(car)
          .where(eq(s.vehicles.id, vehicle.id));
        vehicleId = vehicle.id;
      } else {
        const [nv] = await db
          .insert(s.vehicles)
          .values({ userId: id, ...car })
          .returning();
        vehicleId = nv.id;
      }
    } else {
      vehicleId = vehicle?.id ?? null;
    }

    const days = str(fd, "days") || "both";
    const regValues = {
      runGroupId: group.id,
      vehicleId,
      carNumber,
      attendsDay1: days !== "day2",
      attendsDay2: days !== "day1",
      isInstructor: instructor,
      solo,
      status: str(fd, "status") || "confirmed",
      tshirtSize: person.tshirtSize,
    };
    const [reg] = await db
      .select()
      .from(s.registrations)
      .where(
        and(
          eq(s.registrations.eventId, v.event.id),
          eq(s.registrations.userId, id),
        ),
      )
      .limit(1);
    let pairingNote = "";
    if (reg) {
      await db
        .update(s.registrations)
        .set(regValues)
        .where(eq(s.registrations.id, reg.id));
      // Someone who leaves the event, or stops instructing at it, cannot stay paired.
      const left = regValues.status === "cancelled" && reg.status !== "cancelled";
      const ended = await endPairings(v.event.id, id, {
        asInstructor: left || (reg.isInstructor && !instructor),
        asStudent: left || (!reg.isInstructor && instructor),
      });
      pairingNote = pairingsEnded(ended);
    } else
      await db
        .insert(s.registrations)
        .values({
          eventId: v.event.id,
          userId: id,
          ...regValues,
          source: "manual",
        });

    refresh();
    return ok(
      userId
        ? `Saved${pairingNote}${
            emailWas && userId !== v.user.id
              ? `. ${firstName} now signs in with the new address, has been signed out, and the old address was told`
              : ""
          }`
        : `${firstName} ${lastName} added to the roster`,
    );
  } catch (err) {
    return asFailure(err);
  }
}

export async function removeFromEvent(regId: string): Promise<ActionResult> {
  try {
    const v = await requireEvent("admin");
    const db = await getDb();
    const [reg] = await db
      .update(s.registrations)
      .set({ status: "cancelled" })
      .where(
        and(
          eq(s.registrations.id, regId),
          eq(s.registrations.eventId, v.event.id),
        ),
      )
      .returning({ userId: s.registrations.userId });
    if (!reg) return fail("That registration could not be found.");
    // Their students need a new instructor, and their instructor should stop expecting them.
    const ended = await endPairings(v.event.id, reg.userId, {
      asInstructor: true,
      asStudent: true,
    });
    refresh();
    return ok(`Registration cancelled${pairingsEnded(ended)}`);
  } catch (err) {
    return asFailure(err);
  }
}

export async function setRoles(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  try {
    const v = await requireAdmin();
    const userId = str(fd, "userId");
    const isAdmin = bool(fd, "isAdmin");
    if (userId === v.user.id && !isAdmin)
      return fail(
        "You cannot remove your own administrator access. Ask another administrator to do it.",
      );
    const db = await getDb();
    await db
      .update(s.memberships)
      .set({
        isAdmin,
        adminTitle: isAdmin ? str(fd, "adminTitle") || null : null,
        isInstructor: bool(fd, "isInstructor"),
        instructorCredential: bool(fd, "isInstructor")
          ? str(fd, "instructorCredential") || null
          : null,
      })
      .where(
        and(
          eq(s.memberships.orgId, v.org.id),
          eq(s.memberships.userId, userId),
        ),
      );
    refresh();
    return ok("Roles updated");
  } catch (err) {
    return asFailure(err);
  }
}

export async function addDriverNote(
  _prev: ActionResult | null,
  fd: FormData,
): Promise<ActionResult> {
  try {
    const v = await requireAdmin();
    const body = str(fd, "body");
    if (body.length < 3) return fail("Write the note first.");
    const userId = str(fd, "userId");
    await requireMember(v.org.id, userId);
    const db = await getDb();
    await db.insert(s.driverNotes).values({
      orgId: v.org.id,
      userId,
      authorId: v.user.id,
      eventId: v.event?.id ?? null,
      category: str(fd, "category") || "general",
      body,
    });
    refresh();
    return ok("Note added");
  } catch (err) {
    return asFailure(err);
  }
}

export async function deleteDriverNote(noteId: string): Promise<ActionResult> {
  try {
    const v = await requireAdmin();
    const db = await getDb();
    await db
      .delete(s.driverNotes)
      .where(
        and(eq(s.driverNotes.id, noteId), eq(s.driverNotes.orgId, v.org.id)),
      );
    refresh();
    return ok("Note removed");
  } catch (err) {
    return asFailure(err);
  }
}

/* ───────────── Import from ClubRegistration.net (or any CSV) ───────────── */

/** Someone whose run group in the app differs from the one in the file. */
export type GroupDifference = {
  name: string;
  fileGroup: string;
  appGroup: string;
  /** "roster": already on this event's roster · "member": new to this event, classified higher in the app. */
  where: "roster" | "member";
};

export type ImportState =
  | { step: "choose"; error?: string }
  | {
      step: "preview";
      preview: ImportPreview;
      differences: GroupDifference[];
      /** People on the roster now whom the file marks as cancelled. */
      cancellations: string[];
      /** People in the file who belong to another region and will be left out. */
      elsewhere: string[];
      /** People the file lists as registered whose registration was cancelled here. They stay off unless the administrator says otherwise. */
      reinstatements: string[];
      error?: string;
    }
  | {
      step: "done";
      created: number;
      updated: number;
      skipped: number;
      /** People whose run group in the app was kept over the file's. */
      kept: number;
      /** Registrations the file marked as cancelled, now cancelled here too. */
      cancelled: number;
      /** People left out because they belong to another region. */
      elsewhere: number;
      /** People who stayed off the roster because their registration was cancelled here. */
      keptOut: number;
    };

/**
 * The run group a person imports into. Promotions and group changes are made
 * in the app, so the app wins over the registration export:
 *  - already on this event's roster: keep the group they have here;
 *  - new to this event but classified higher in the app (promoted "from the
 *    next event"): use that classification.
 * `preferFile` lets the administrator take the file's group instead.
 */
function importGroup(
  groups: RunGroup[],
  fileGroupId: string,
  current: { regGroupId?: string | null; memberGroupId?: string | null },
  preferFile: boolean,
): { groupId: string; where: "roster" | "member" | null } {
  if (current.regGroupId)
    return current.regGroupId === fileGroupId
      ? { groupId: fileGroupId, where: null }
      : {
          groupId: preferFile ? fileGroupId : current.regGroupId,
          where: "roster",
        };
  const rank = (id: string | null | undefined) => {
    const g = groups.find((x) => x.id === id);
    return g && !g.isInstructorGroup ? g.sortOrder : null;
  };
  const inFile = rank(fileGroupId);
  const inApp = rank(current.memberGroupId);
  if (inFile !== null && inApp !== null && inApp > inFile)
    return {
      groupId: preferFile ? fileGroupId : current.memberGroupId!,
      where: "member",
    };
  return { groupId: fileGroupId, where: null };
}

export async function importRoster(
  _prev: ImportState,
  fd: FormData,
): Promise<ImportState> {
  try {
    const v = await requireEvent("admin");
    // The browser reads the file and posts its text, so the same content can be previewed and then committed.
    const content = String(fd.get("content") ?? "");
    if (!content.trim())
      return { step: "choose", error: "Choose the file you exported." };
    if (content.length > 5_000_000)
      return {
        step: "choose",
        error:
          "That file is larger than 5 MB. Export just the registrant report.",
      };
    const preview = parseRosterFile(content, v.groups);
    if (!preview.rows.length)
      return {
        step: "choose",
        error: preview.problems[0] ?? "No registrants were found in that file.",
      };
    const db = await getDb();
    const preferFile = bool(fd, "fileGroups");
    if (str(fd, "intent") !== "commit") {
      // Show where the file disagrees with run groups set in the app, before anything is written.
      const emails = [
        ...new Set(
          preview.rows
            .filter((r) => r.email && r.groupId && r.status !== "cancelled")
            .map((r) => r.email),
        ),
      ];
      const known = emails.length
        ? await db
            .select({
              email: s.users.email,
              regGroupId: s.registrations.runGroupId,
              memberGroupId: s.memberships.runGroupId,
            })
            .from(s.users)
            .leftJoin(
              s.registrations,
              and(
                eq(s.registrations.userId, s.users.id),
                eq(s.registrations.eventId, v.event.id),
              ),
            )
            .leftJoin(
              s.memberships,
              and(
                eq(s.memberships.userId, s.users.id),
                eq(s.memberships.orgId, v.org.id),
              ),
            )
            .where(inArray(s.users.email, emails))
        : [];
      const byEmail = new Map(known.map((k) => [k.email, k]));
      const groupName = (id: string) =>
        v.groups.find((g) => g.id === id)?.name ?? "";
      const differences: GroupDifference[] = [];
      for (const row of preview.rows) {
        const current = byEmail.get(row.email);
        if (!current || !row.groupId || row.status === "cancelled") continue;
        const pick = importGroup(v.groups, row.groupId, current, false);
        if (pick.where)
          differences.push({
            name: `${row.firstName} ${row.lastName}`.trim(),
            fileGroup: row.groupLabel || groupName(row.groupId),
            appGroup: groupName(pick.groupId),
            where: pick.where,
          });
      }
      // People the file marks as cancelled who are on the roster now: committing takes them off it.
      const goneEmails = [
        ...new Set(
          preview.rows
            .filter((r) => r.email && r.status === "cancelled")
            .map((r) => r.email),
        ),
      ];
      const going = goneEmails.length
        ? await db
            .select({ first: s.users.firstName, last: s.users.lastName })
            .from(s.registrations)
            .innerJoin(s.users, eq(s.users.id, s.registrations.userId))
            .where(
              and(
                eq(s.registrations.eventId, v.event.id),
                inArray(s.users.email, goneEmails),
                ne(s.registrations.status, "cancelled"),
              ),
            )
        : [];
      return {
        step: "preview",
        preview,
        differences,
        cancellations: going.map((g) => `${g.first} ${g.last}`).sort(),
        elsewhere: await otherRegionNames(v.org.id, preview),
        reinstatements: await cancelledHere(v.event.id, preview),
      };
    }

    let created = 0;
    let updated = 0;
    let skipped = 0;
    let kept = 0;
    // People the export says have cancelled. Their pairings are ended, and the people affected told,
    // once the import itself is safely saved.
    const left: string[] = [];
    // People the file newly marks as instructing, and people skipped because they belong to another region.
    const nowInstructing: string[] = [];
    let elsewhere = 0;
    // People cancelled in the app whom the file still lists: they stay off unless the administrator ticked "put them back".
    const reinstate = bool(fd, "reinstate");
    let keptOut = 0;
    // One transaction: either the whole file is applied or none of it is, so a failure part-way
    // never leaves half a roster behind.
    await db.transaction(async (tx) => {
      for (const row of preview.rows) {
        if (!row.email) {
          skipped += 1;
          continue;
        }
        if (row.status === "cancelled") {
          // A cancellation applies to someone already on the roster; it is no reason to add anyone.
          const [gone] = await tx
            .select({ regId: s.registrations.id, userId: s.registrations.userId })
            .from(s.registrations)
            .innerJoin(s.users, eq(s.users.id, s.registrations.userId))
            .where(
              and(
                eq(s.registrations.eventId, v.event.id),
                eq(s.users.email, row.email),
                ne(s.registrations.status, "cancelled"),
              ),
            )
            .limit(1);
          if (!gone) {
            skipped += 1;
            continue;
          }
          await tx
            .update(s.registrations)
            .set({ status: "cancelled" })
            .where(eq(s.registrations.id, gone.regId));
          left.push(gone.userId);
          continue;
        }
        if (!row.groupId) {
          skipped += 1;
          continue;
        }
        const [existing] = await tx
          .select()
          .from(s.users)
          .where(eq(s.users.email, row.email))
          .limit(1);
        const contact = {
          phone: row.phone,
          address1: row.address1,
          city: row.city,
          state: row.state,
          zip: row.zip,
          emergencyName: row.emergencyName,
          emergencyPhone: row.emergencyPhone,
          pcaMemberNumber: row.pcaMemberNumber,
          tshirtSize: row.tshirtSize,
        };
        let userId: string;
        if (existing) {
          userId = existing.id;
          const theirs = await tx
            .select({ orgId: s.memberships.orgId })
            .from(s.memberships)
            .where(eq(s.memberships.userId, userId));
          if (theirs.some((m) => m.orgId === v.org.id)) {
            // Already one of this region's: fill gaps only. What the member has since edited in the app wins over the export.
            const patch = Object.fromEntries(
              Object.entries(contact).filter(
                ([k, val]) => val && !existing[k as keyof typeof contact],
              ),
            );
            if (Object.keys(patch).length)
              await tx.update(s.users).set(patch).where(eq(s.users.id, userId));
          } else if (theirs.length) {
            // Another region's member. A file must not enrol them here or write to their profile.
            elsewhere += 1;
            continue;
          }
        } else {
          const [u] = await tx
            .insert(s.users)
            .values({
              email: row.email,
              firstName: row.firstName,
              lastName: row.lastName,
              ...contact,
            })
            .returning();
          userId = u.id;
        }
        const [member] = await tx
          .select()
          .from(s.memberships)
          .where(
            and(
              eq(s.memberships.orgId, v.org.id),
              eq(s.memberships.userId, userId),
            ),
          )
          .limit(1);
        if (!member)
          await tx
            .insert(s.memberships)
            .values({
              orgId: v.org.id,
              userId,
              runGroupId: row.groupId,
              isInstructor: row.isInstructor,
              soloApproved: row.isInstructor || row.solo,
            });

        let [vehicle] = await tx
          .select()
          .from(s.vehicles)
          .where(
            and(eq(s.vehicles.userId, userId), eq(s.vehicles.isPrimary, true)),
          )
          .limit(1);
        if (!vehicle && (row.make || row.model)) {
          [vehicle] = await tx
            .insert(s.vehicles)
            .values({
              userId,
              year: row.year,
              make: row.make || "Unknown",
              model: row.model || "",
              color: row.color,
              carNumber: row.carNumber,
            })
            .returning();
        }
        const [reg] = await tx
          .select()
          .from(s.registrations)
          .where(
            and(
              eq(s.registrations.eventId, v.event.id),
              eq(s.registrations.userId, userId),
            ),
          )
          .limit(1);
        // Nor a cancellation: someone off the event here is put back only when the administrator says so.
        if (reg?.status === "cancelled" && !reinstate) {
          keptOut += 1;
          continue;
        }
        // A re-import must not undo a promotion or a group change made in the app.
        const group = importGroup(
          v.groups,
          row.groupId,
          { regGroupId: reg?.runGroupId, memberGroupId: member?.runGroupId },
          preferFile,
        );
        if (group.where && !preferFile) kept += 1;
        const values = {
          runGroupId: group.groupId,
          vehicleId: vehicle?.id ?? null,
          carNumber: row.carNumber ?? vehicle?.carNumber ?? null,
          // "Instructing at this event" ticked in the app stays ticked: like run groups, changes made
          // in the app win over the file. The file can turn it on, never off.
          isInstructor:
            Boolean(reg?.isInstructor) ||
            row.isInstructor ||
            Boolean(member?.isInstructor),
          status: row.status,
          tshirtSize: row.tshirtSize,
          source: "import",
          externalId: row.externalId,
        };
        if (reg) {
          await tx
            .update(s.registrations)
            .set(values)
            .where(eq(s.registrations.id, reg.id));
          // Someone the file newly marks as instructing cannot stay paired as a student.
          if (!reg.isInstructor && values.isInstructor) nowInstructing.push(userId);
          updated += 1;
        } else {
          await tx
            .insert(s.registrations)
            .values({
              eventId: v.event.id,
              userId,
              solo: Boolean(member?.soloApproved) || row.isInstructor || row.solo,
              ...values,
            });
          created += 1;
        }
      }
    });
    for (const userId of left)
      await endPairings(v.event.id, userId, {
        asInstructor: true,
        asStudent: true,
      });
    for (const userId of nowInstructing)
      await endPairings(v.event.id, userId, {
        asInstructor: false,
        asStudent: true,
      });
    refresh();
    return {
      step: "done",
      created,
      updated,
      skipped,
      kept,
      cancelled: left.length,
      elsewhere,
      keptOut,
    };
  } catch (err) {
    return {
      step: "choose",
      // True as written: the import runs in one transaction. The reason is given only when it was
      // written for the reader; a database error's own message can hold members' details.
      error: `The import failed and nothing was changed. ${messageFor("import", err)}`,
    };
  }
}
