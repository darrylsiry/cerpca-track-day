import { ne } from "drizzle-orm";
import { schema as s } from "@/db";

/*
 * Who counts as being on an event's roster. One definition, used wherever
 * people are listed, shown the schedule as theirs, alerted or reminded:
 * everyone whose registration is not cancelled. A pending or waitlisted driver
 * is on the roster (the administrators can see and change their status), so
 * they are treated the same way everywhere rather than seeing sessions as
 * theirs and then hearing nothing about them.
 */

/** For a query's `where`: this registration is on the roster. */
export const onRoster = () => ne(s.registrations.status, "cancelled");

/** The same test for a row already loaded. */
export const isOnRoster = (reg: { status: string } | null | undefined): boolean => Boolean(reg && reg.status !== "cancelled");
