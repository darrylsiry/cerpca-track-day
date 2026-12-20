"use server";

import { and, eq } from "drizzle-orm";
import { refresh } from "next/cache";
import { z } from "zod";
import { getDb, schema as s } from "@/db";
import type { ActionResult } from "@/lib/types";
import { MAX_SIGNATURE_CHARS } from "@/lib/uploads";
import { clientIp, clientUserAgent, getViewer } from "@/server/auth";
import { asFailure, bool, fail, ok, str } from "@/server/util";
import { keepWording, wordingHash } from "@/server/waivers";

const Signing = z.object({
  templateId: z.string().min(1),
  signedName: z
    .string()
    .trim()
    .min(3, "Type your full legal name, first and last.")
    .max(120, "That name is too long.")
    .regex(/\S\s+\S/, "Type your full legal name, first and last."),
  signature: z.string().startsWith("data:image/", "Draw your signature in the box.").max(MAX_SIGNATURE_CHARS, "The signature could not be read. Clear it and sign again."),
  // The fingerprint of the wording the page showed, sent back so the signature is for the text that was read.
  bodyHash: z.string().regex(/^[0-9a-f]{64}$/, "Reload the page and sign again."),
});

/** Sign one document for the event in focus. Signing again replaces the earlier signature. */
export async function signWaiver(formData: FormData): Promise<ActionResult> {
  const v = await getViewer();
  try {
    if (!v.event) return fail("There is no event to sign for yet.");
    if (!bool(formData, "agree")) return fail("Tick the box to confirm you have read and understand the document.");
    const parsed = Signing.safeParse({ templateId: str(formData, "templateId"), signedName: str(formData, "signedName"), signature: str(formData, "signature"), bodyHash: str(formData, "bodyHash") });
    if (!parsed.success) return fail(parsed.error.issues[0]?.message ?? "Check your name and signature.");

    const db = await getDb();
    const [template] = await db
      .select()
      .from(s.waiverTemplates)
      .where(and(eq(s.waiverTemplates.id, parsed.data.templateId), eq(s.waiverTemplates.orgId, v.org.id), eq(s.waiverTemplates.active, true)))
      .limit(1);
    if (!template) return fail("That document is no longer in use. Go back to the list of waivers.");
    // The wording was edited between this page loading and the signature: what was read is not what is in use.
    if (parsed.data.bodyHash !== wordingHash(template.body)) {
      refresh();
      return fail("This document was changed while you had it open. Read the wording as it is now, then sign.");
    }
    await keepWording(template);

    const signed = {
      templateVersion: template.version,
      signedName: parsed.data.signedName,
      signatureData: parsed.data.signature,
      // Fingerprint of the exact wording on screen. The wording itself is kept (keepWording), so a later
      // edit cannot change what was agreed to and the text as signed can always be shown.
      bodyHash: parsed.data.bodyHash,
      ip: await clientIp(),
      userAgent: await clientUserAgent(),
      signedAt: new Date(),
    };
    await db
      .insert(s.waiverSignatures)
      .values({ templateId: template.id, eventId: v.event.id, userId: v.user.id, ...signed })
      .onConflictDoUpdate({ target: [s.waiverSignatures.templateId, s.waiverSignatures.eventId, s.waiverSignatures.userId], set: signed });
  } catch (err) {
    return asFailure(err);
  }
  refresh();
  return ok("Waiver signed");
}
