import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, isNull } from "drizzle-orm";
import { headers } from "next/headers";
import { getDb, schema as s } from "@/db";
import type { EventRow, Organization, Shop, TechInspection } from "@/db/schema";
import { TECH_ITEMS, techFlags, type TechFlag } from "@/lib/tech-form";
import { addDays } from "@/lib/time";
import type { TechFormData } from "@/lib/types";
import { isUniqueViolation, sha256 } from "./util";

/* Reads and rules for tech inspection, shared by the driver flow, the shop page and the admin screens. */

export const SHOP_LINK_DAYS = 21;

export async function getInspection(eventId: string, userId: string): Promise<TechInspection | null> {
  const db = await getDb();
  const [row] = await db
    .select()
    .from(s.techInspections)
    .where(and(eq(s.techInspections.eventId, eventId), eq(s.techInspections.userId, userId)))
    .limit(1);
  return row ?? null;
}

export async function getInspectionById(id: string): Promise<TechInspection | null> {
  const db = await getDb();
  const [row] = await db.select().from(s.techInspections).where(eq(s.techInspections.id, id)).limit(1);
  return row ?? null;
}

export async function listInspections(eventId: string): Promise<TechInspection[]> {
  const db = await getDb();
  return db.select().from(s.techInspections).where(eq(s.techInspections.eventId, eventId));
}

export async function listShops(orgId: string): Promise<Shop[]> {
  const db = await getDb();
  return db.select().from(s.shops).where(eq(s.shops.orgId, orgId)).orderBy(desc(s.shops.verified), asc(s.shops.name));
}

/** The registry entry a form's shop corresponds to, by id or by email. */
export function matchShop(insp: Pick<TechInspection, "shopId" | "shopEmail">, shops: Shop[]): Shop | null {
  const byId = insp.shopId ? shops.find((x) => x.id === insp.shopId) : undefined;
  if (byId) return byId;
  const email = insp.shopEmail?.trim().toLowerCase();
  return (email && shops.find((x) => x.email && x.email.trim().toLowerCase() === email)) || null;
}

/** null for paper forms (nothing to verify online). */
export function shopVerified(insp: Pick<TechInspection, "shopId" | "shopEmail" | "method">, shops: Shop[]): boolean | null {
  if (insp.method !== "online") return null;
  return Boolean(matchShop(insp, shops)?.verified);
}

/** The shop's part is on file: the technician signed online, or a paper form was uploaded. */
export const shopPartDone = (insp: Pick<TechInspection, "status">) => ["shop_signed", "submitted", "changes_requested", "approved"].includes(insp.status);

export function flagsFor(insp: TechInspection, event: Pick<EventRow, "startDate">, org: Pick<Organization, "settings">, shops: Shop[]): TechFlag[] {
  if (insp.method === "online" && !insp.mechanicSignedAt) return [];
  if (insp.method === "paper" && !insp.paperFile) return [];
  return techFlags({
    form: insp.form,
    inspectionDate: insp.inspectionDate,
    eventStart: event.startDate,
    window: org.settings.techWindow,
    method: insp.method,
    shopVerified: shopVerified(insp, shops),
    shopLinkWithDriver: insp.shopLinkWithDriver,
  });
}

/** The dates between which the shop inspection should be done. */
export function inspectionWindow(event: Pick<EventRow, "startDate">, org: Pick<Organization, "settings">) {
  const w = org.settings.techWindow;
  return { earliest: addDays(event.startDate, -w.earliestDays), latest: addDays(event.startDate, -w.latestDays) };
}

export function newShopToken() {
  const token = randomBytes(24).toString("base64url");
  return { token, hash: sha256(token), expires: new Date(Date.now() + SHOP_LINK_DAYS * 86400000) };
}

/**
 * The exact text the seal is taken over: the checklist in form order, the
 * measurements, the inspection date and who signed. Any later change to one of
 * these no longer matches the stored seal.
 */
export function sealPayload(input: { form: TechFormData; inspectionDate: string | null; mechanicName: string | null; shopName: string | null }): string {
  const f = input.form;
  const items = Object.fromEntries(TECH_ITEMS.filter((it) => f.items[it.key]).map((it) => [it.key, f.items[it.key]]));
  const itemNotes = Object.fromEntries(TECH_ITEMS.filter((it) => f.itemNotes?.[it.key]).map((it) => [it.key, f.itemNotes![it.key]]));
  const form = {
    items,
    itemNotes,
    tireDates: { lf: f.tireDates.lf, rf: f.tireDates.rf, lr: f.tireDates.lr, rr: f.tireDates.rr },
    brakeFluidDate: f.brakeFluidDate,
    helmet: f.helmet ?? "",
    notes: f.notes ?? "",
  };
  return JSON.stringify([form, input.inspectionDate, input.mechanicName, input.shopName]);
}

export const sealOf = (input: Parameters<typeof sealPayload>[0]) => sha256(sealPayload(input));

/** true = record still matches what the technician signed; null = nothing to check. */
export function sealIntact(insp: TechInspection): boolean | null {
  if (!insp.sealHash || !insp.mechanicSignedAt) return null;
  return sealOf(insp) === insp.sealHash;
}

/** Short code the shop sees on its confirmation screen and the reviewer sees on the form. */
export const sealCode = (seal: string | null | undefined) => (seal ? seal.slice(0, 12).toUpperCase().replace(/(.{4})(?=.)/g, "$1 ") : "");

/**
 * Next sticker number for the event, continuing whatever sequence is already in
 * use. Numbers that were issued and later revoked count too, so a number that
 * has been on a windshield is never given to another car.
 *
 * Two people issuing at once can be handed the same number; the unique index on
 * (event, sticker number) refuses the second, and `issueSticker` asks again.
 */
export async function nextStickerNumber(event: Pick<EventRow, "id" | "name" | "startDate">): Promise<string> {
  const db = await getDb();
  const rows = await db
    .select({ n: s.techInspections.stickerNumber, revoked: s.techInspections.revokedStickers })
    .from(s.techInspections)
    .where(eq(s.techInspections.eventId, event.id));
  let prefix = `${(event.name.trim()[0] ?? "T").toUpperCase()}${event.startDate.slice(2, 4)}-`;
  let max = 0;
  for (const used of rows.flatMap((r) => [r.n, ...r.revoked])) {
    const m = /^(.*?)(\d+)$/.exec(used ?? "");
    if (!m) continue;
    const n = Number(m[2]);
    if (n >= max) {
      max = n;
      prefix = m[1];
    }
  }
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}

/**
 * Put the event's next sticker number on an inspection, with whatever else is
 * saved at the same moment. Returns the number, or null when the car already
 * has a sticker because someone else issued it a moment ago.
 */
export async function issueSticker(
  event: Pick<EventRow, "id" | "name" | "startDate">,
  inspectionId: string,
  also: Partial<typeof s.techInspections.$inferInsert>,
  now: Date,
): Promise<string | null> {
  const db = await getDb();
  for (let attempt = 1; ; attempt++) {
    const number = await nextStickerNumber(event);
    try {
      const [row] = await db
        .update(s.techInspections)
        .set({ ...also, stickerIssuedAt: now, stickerNumber: number })
        .where(and(eq(s.techInspections.id, inspectionId), isNull(s.techInspections.stickerIssuedAt)))
        .returning({ id: s.techInspections.id });
      return row ? number : null;
    } catch (err) {
      // Another car took that number between the read and the write: read again and take the next one.
      if (!isUniqueViolation(err) || attempt >= 6) throw err;
    }
  }
}

export async function adminUserIds(orgId: string): Promise<string[]> {
  const db = await getDb();
  const rows = await db
    .select({ id: s.memberships.userId })
    .from(s.memberships)
    .where(and(eq(s.memberships.orgId, orgId), eq(s.memberships.isAdmin, true)));
  return rows.map((r) => r.id);
}

/** Absolute origin of this deployment, for links that leave the app (the shop's email). */
export async function publicOrigin(): Promise<string> {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, "");
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "localhost:3000";
  const local = /^(localhost|127\.|\[::1\])/.test(host);
  const proto = h.get("x-forwarded-proto")?.split(",")[0] ?? (local ? "http" : "https");
  return `${proto}://${host}`;
}

export const carLabel = (i: Pick<TechInspection, "vehicleYear" | "vehicleMake" | "vehicleModel">) =>
  [i.vehicleYear, i.vehicleMake, i.vehicleModel].filter(Boolean).join(" ");
