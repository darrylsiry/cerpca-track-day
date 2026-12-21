import type { BrowserContext, Locator, Page } from "@playwright/test";
import fs from "node:fs";
import { test as base, expect, signIn, sql, val, openBrowser, PEOPLE, T } from "./fixtures";
import { clashesIfPaired, clashShort, clashText, isDoubleBooking, pairingClashes, type PairedStudent, type PairingPerson } from "../../../src/lib/pairing";
import { relevance, studentsIn } from "../../../src/lib/schedule";

// Things that must not slip through at an event:
//  - a sign-in code cannot be found by guessing, however fast or however many codes are asked for;
//  - a student whose instructor leaves the event is unpaired again, and is told;
//  - a session moved to another run group tells the group that lost it;
//  - an urgent alert, a cancelled session and a moved session are all visible on the Now screen;
//  - importing the registration export again does not undo a run group set in the app.
//  - a sign-in code is never kept where an administrator can read it, and the delivery log shows one region only;
//  - an instructor is never quietly given two students who are on track at the same time.
//
// House rules for this file:
//  - It runs last. Tessa Nakamura, Arjun Mehta and Owen Gallagher are still left alone, and so are the
//    sample accounts' pairings. People to work on are picked from the roster at run time.
//  - The seeded sessions stay as they are. The schedule tests add one late-evening item of their own
//    on the first day (named by its note) and only move or cancel that.

// ───── helpers

const SAMPLE: string[] = Object.values(PEOPLE).map((p) => p.email);
const inList = (emails: string[]) => emails.map((e) => `'${e}'`).join(",");
const q = (v: string) => v.replace(/'/g, "''");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const count = (query: string) => Number(val(query));

/** The event everyone is working on: the seeded "Fall Driver Education" on the coming weekend. */
const event = () => {
  const [row] = sql(`select id, name, start_date, end_date from events where slug = 'fall-de'`);
  return { id: row[0], name: row[1], start: row[2], end: row[3] };
};
const weekday = (day: string) => new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" }).format(new Date(`${day}T12:00:00Z`));

type Person = { id: string; first: string; last: string; name: string; email: string; regId: string; group: string };
/** Drivers on the roster who are not administrators, instructors or sample accounts, by a condition on their registration (r) or run group (g). */
const drivers = (where = "true", order = "u.last_name desc, u.first_name"): Person[] =>
  sql(
    `select u.id, u.first_name, u.last_name, u.email, r.id, g.name
       from registrations r join users u on u.id = r.user_id join run_groups g on g.id = r.run_group_id join memberships m on m.user_id = u.id
      where r.event_id = '${event().id}' and r.status <> 'cancelled' and not m.is_admin and not m.is_instructor and not r.is_instructor
        and u.email not in (${inList(SAMPLE)}) and (${where})
      order by ${order}`,
  ).map((r) => ({ id: r[0], first: r[1], last: r[2], name: `${r[1]} ${r[2]}`, email: r[3], regId: r[4], group: r[5] }));
/** Emails of everyone registered for the event who matches a condition on their registration (r) or run group (g). */
const audience = (cond: string) =>
  sql(
    `select u.email from registrations r join users u on u.id = r.user_id join run_groups g on g.id = r.run_group_id
      where r.event_id = '${event().id}' and r.status <> 'cancelled' and (${cond}) order by 1`,
  ).map((r) => r[0]);
/** The newest announcement with this title whose message contains a phrase, and who actually got the alert. */
function sentAlert(title: string, phrase: string) {
  const [row] = sql(`select id, urgent from announcements where title = '${q(title)}' and body like '%${q(phrase)}%' order by created_at desc limit 1`);
  if (!row) return null;
  return { id: row[0], urgent: row[1] === "t", to: sql(`select u.email from notifications n join users u on u.id = n.user_id where n.announcement_id = '${row[0]}' order by 1`).map((r) => r[0]) };
}

/** Sign in the way a member without a sample-account button does: the emailed one-time code (shown on screen in demo mode). */
async function signInWithCode(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: /Email me a code/ }).click();
  const notice = page.getByText(/Your code is/);
  await expect(notice).toBeVisible();
  await page.getByLabel("Sign-in code").fill(((await notice.textContent()) ?? "").match(/\d{6}/)?.[0] ?? "");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await page.waitForURL("**/home", { timeout: 30_000 });
}

// One sign-in per person per run, shared with the administrator spec files: nobody is asked for more
// one-time codes than the app allows in a quarter of an hour.
type Cookies = Awaited<ReturnType<BrowserContext["cookies"]>>;
const SESSIONS = `.work/admin-sessions-${T}.json`;
const knownSessions = (): Record<string, Cookies> => {
  try { return JSON.parse(fs.readFileSync(SESSIONS, "utf8")); } catch { return {}; }
};
function rememberSession(email: string, cookies: Cookies) {
  fs.mkdirSync(".work", { recursive: true });
  fs.writeFileSync(SESSIONS, JSON.stringify({ ...knownSessions(), [email]: cookies.filter((c) => c.name === "td_session") }));
}

const test = base.extend<{ asEmail: (email: string, opts?: { phone?: boolean }) => Promise<Page> }>({
  /** A signed-in page for any seeded person, by email, in their own browser. */
  asEmail: async ({ browser, problems }, use) => {
    const open: BrowserContext[] = [];
    await use(async (email, opts) => {
      const ctx = await openBrowser(browser, problems, opts?.phone ? { viewport: { width: 375, height: 812 } } : {});
      open.push(ctx);
      const page = await ctx.newPage();
      const known = knownSessions()[email];
      if (known?.length) {
        await ctx.addCookies(known);
        await page.goto("/home");
      }
      if (!known?.length || new URL(page.url()).pathname !== "/home") {
        await signInWithCode(page, email);
        rememberSession(email, await ctx.cookies());
      }
      await expect(page.locator("main h1").filter({ visible: true }).first()).toBeVisible();
      return page;
    });
    for (const ctx of open) await ctx.close();
  },
});

/** Open a screen and wait until its content has arrived (every screen paints a grey placeholder first). */
async function go(page: Page, path: string) {
  await page.goto(path);
  await expect(page.locator("main h1").filter({ visible: true }).first()).toBeVisible();
}
const sheet = (page: Page) => page.getByRole("dialog");
/** A brief confirmation at the bottom of the screen. */
const toast = (page: Page, text: string | RegExp) => page.locator("[aria-live='polite']").getByText(text).first();
/** Tap one of the pill-shaped choices (the real radio or checkbox sits hidden inside its label). */
const pick = (input: Locator) => input.locator("xpath=ancestor::label[1]").click();
/** One of the numbers at the top of a screen, by its label. */
const stat = (page: Page, label: string) => page.locator("main").getByText(label, { exact: true }).filter({ visible: true }).first().locator("..");
const clock = (min: number) => `${Math.floor(min / 60) % 12 === 0 ? 12 : Math.floor(min / 60) % 12}:${String(min % 60).padStart(2, "0")} ${min < 720 ? "AM" : "PM"}`;

/** Demo mode lets anyone move the app's clock to a moment of the weekend, so no test depends on today's date. */
async function setClock(page: Page, day: string, minutes: number) {
  await page.getByRole("button", { name: "Set clock" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Day").selectOption({ label: weekday(day) });
  await dialog.getByLabel("Time").fill(`${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`);
  await dialog.getByRole("button", { name: "Set clock" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByText("simulated")).toBeVisible();
}

/** Record the request a Server Action makes, so a test can send copies of it. */
async function captureAction(page: Page, trigger: () => Promise<unknown>) {
  const [req] = await Promise.all([page.waitForRequest((r) => r.method() === "POST" && Boolean(r.headers()["next-action"])), trigger()]);
  const h = await req.allHeaders();
  return { url: req.url(), body: req.postDataBuffer() ?? Buffer.from(""), headers: { "next-action": h["next-action"], "content-type": h["content-type"], accept: h["accept"] ?? "text/x-component", origin: new URL(req.url()).origin } };
}
/** A recorded request. Its headers can be added to, to send a copy as if from another network address. */
type Captured = Omit<Awaited<ReturnType<typeof captureAction>>, "headers"> & { headers: Record<string, string> };
const replay = (as: Page, a: Captured) => as.context().request.post(a.url, { headers: a.headers, data: a.body, maxRedirects: 0, failOnStatusCode: false });

/** Limits are counted in fixed windows. Wait out the last moments of one, so a test's requests all land in the same window. */
async function clearOfWindowEnd(minutes: number, margin = 40_000) {
  const left = minutes * 60_000 - (Date.now() % (minutes * 60_000));
  if (left < margin) await new Promise((r) => setTimeout(r, left + 1500));
}

// ───── sign-in codes

/** The White driver a later test marks as instructing and signs in as. The sign-in tests must not use them up. */
const whiteToInstruct = () => drivers("g.key = 'white'", "u.first_name desc, u.last_name")[0];

test.describe("sign-in codes cannot be found by guessing", () => {
  const latestCode = (email: string) => {
    const [r] = sql(`select consumed_at is not null from otp_codes where email = '${q(email)}' order by created_at desc limit 1`);
    return { used: r?.[0] === "t" };
  };
  const sessions = (userId: string) => count(`select count(*) from sessions where user_id = '${userId}'`);
  /**
   * Drivers to guess codes for. Nobody has asked a code for them in the last hour, so the hourly limit starts
   * from nothing; and they are not people the later tests sign in as (a student, or the White and Blue drivers
   * those tests pick), because these tests leave an address unable to sign in for the rest of the hour.
   */
  const fresh = () => {
    const later = [drivers("g.key = 'white' and r.attends_day1")[0], drivers("g.key = 'blue'")[0], whiteToInstruct()].filter(Boolean).map((p) => p.email);
    return drivers(
      `not exists (select 1 from otp_codes o where o.email = u.email and o.created_at > now() - interval '61 minutes')
       and not exists (select 1 from instructor_assignments a where a.event_id = r.event_id and a.student_id = u.id)
       and u.email not in (${inList(["", ...later])})`,
      "u.last_name, u.first_name",
    );
  };
  /** The answer to the next sign-in form post. A step is only read or typed into once its answer is back. */
  const posted = (page: Page) => page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/login");
  /** Ask for a code, read it off the screen (demo mode shows it), and make one wrong guess, keeping a recording of that request. */
  async function wrongGuess(page: Page, email: string) {
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await page.getByRole("button", { name: /Email me a code/ }).click();
    const notice = page.getByText(/Your code is/);
    await expect(notice).toBeVisible();
    const code = ((await notice.textContent()) ?? "").match(/\d{6}/)?.[0] ?? "";
    expect(code, "a 6-digit code on screen").toMatch(/^\d{6}$/);
    const wrong = code === "135790" ? "246801" : "135790";
    await page.getByLabel("Sign-in code").fill(wrong);
    const guess = await captureAction(page, () => page.getByRole("button", { name: "Sign in", exact: true }).click());
    await expect(page.getByText(/wrong or has expired/)).toBeVisible();
    expect(guess.body.toString("latin1"), "the recorded request carries the guess").toContain(wrong);
    return { code, wrong, guess };
  }

  test("guesses that arrive together are each counted; after ten in an hour from one place the right code is refused there, but not from elsewhere", async ({ page }) => {
    const who = fresh()[0];
    test.skip(!who, "needs a driver who has not signed in with a code in the last hour");
    await clearOfWindowEnd(60);
    const before = sessions(who.id);
    const { code, wrong, guess } = await wrongGuess(page, who.email);

    // Twelve more copies of that wrong guess, all at once. Each is counted before it is looked at: if
    // they could all read the count before any of them wrote it, more than ten would be let through.
    const answers = await Promise.all(Array.from({ length: 12 }, () => replay(page, guess)));
    for (const a of answers) expect(a.status(), "a refused guess is an ordinary answer, not an error").toBeLessThan(500);
    expect(count(`select count(*) from rate_limits where key like 'signin:try:pair:%' and count = 13`), "a count of exactly thirteen guesses for this person from this place").toBe(1);
    expect(sessions(who.id), "sessions opened by wrong guesses").toBe(before);

    // Over ten in the hour: from here even the right answer opens nothing.
    await page.getByLabel("Sign-in code").fill(code);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByText("Too many attempts. Wait a while, then send a new code.")).toBeVisible();
    await expect(page).toHaveURL(/\/login/);
    expect(sessions(who.id), "sessions opened from the place that did the guessing").toBe(before);
    expect(latestCode(who.email).used, "the code is still unused").toBe(false);

    // The count is kept per person per place, so a stranger's guessing does not lock the member out:
    // the same code, entered from another network address, signs them in.
    const elsewhere: Captured = {
      ...guess,
      body: Buffer.from(guess.body.toString("latin1").split(wrong).join(code), "latin1"),
      headers: { ...guess.headers, "x-forwarded-for": "203.0.113.77" },
    };
    expect((await replay(page, elsewhere)).status()).toBeLessThan(500);
    expect(sessions(who.id) - before, "a session for the right code entered from another address").toBe(1);
    expect(latestCode(who.email).used, "the code is used up").toBe(true);
  });

  test("a code that somebody else asks for does not cancel the one the member already has", async ({ page }) => {
    const who = fresh()[0];
    test.skip(!who, "needs a driver who has not signed in with a code in the last hour");
    const before = sessions(who.id);
    await page.goto("/login");
    await page.getByLabel("Email").fill(who.email);
    const ask = await captureAction(page, () => page.getByRole("button", { name: /Email me a code/ }).click());
    const notice = page.getByText(/Your code is/);
    await expect(notice).toBeVisible();
    const code = ((await notice.textContent()) ?? "").match(/\d{6}/)?.[0] ?? "";

    // Somebody else, somewhere else, asks for a code for the same address.
    expect((await replay(page, { ...ask, headers: { ...ask.headers, "x-forwarded-for": "203.0.113.88" } })).status()).toBeLessThan(500);
    expect(count(`select count(*) from otp_codes where email = '${q(who.email)}' and consumed_at is null and expires_at > now()`), "live codes for the address").toBe(2);

    // The member's own code, now the older of the two, still signs them in.
    await page.getByLabel("Sign-in code").fill(code);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await page.waitForURL("**/home", { timeout: 30_000 });
    expect(sessions(who.id) - before, "sessions opened by the member's own code").toBe(1);
  });

  test("the right code opens one session, even when it is sent twice at once", async ({ page }) => {
    const who = fresh()[0];
    test.skip(!who, "needs a driver who has not signed in with a code in the last hour");
    const before = sessions(who.id);
    const { code, wrong, guess } = await wrongGuess(page, who.email);
    // The same request with the right code in place of the wrong one, sent twice together.
    const right: Captured = { ...guess, body: Buffer.from(guess.body.toString("latin1").split(wrong).join(code), "latin1") };
    const answers = await Promise.all([replay(page, right), replay(page, right)]);
    for (const a of answers) expect(a.status()).toBeLessThan(500);
    expect(latestCode(who.email).used, "the code is used up").toBe(true);
    expect(sessions(who.id) - before, "sessions opened by one code").toBe(1);
  });

  test("asking for code after code stops at five in a quarter of an hour, for any address", async ({ page }) => {
    // An address that is not on any roster is counted the same way as a member's.
    const email = `uat-limit-${T}@example.com`;
    await clearOfWindowEnd(15);
    await page.goto("/login");
    await page.getByLabel("Email").fill(email);
    await Promise.all([posted(page), page.getByRole("button", { name: /Email me a code/ }).click()]);
    await expect(page.getByLabel("Sign-in code")).toBeVisible();
    for (let n = 2; n <= 5; n++) {
      await Promise.all([posted(page), page.getByRole("button", { name: "Send a new code" }).click()]);
      await expect(page.getByText(/Too many/), `request ${n} of 5`).toHaveCount(0);
    }
    await Promise.all([posted(page), page.getByRole("button", { name: "Send a new code" }).click()]);
    await expect(page.getByText("Too many sign-in codes have been requested. Wait 15 minutes, then try again.")).toBeVisible();
    expect(count(`select count(*) from otp_codes where email = '${email}'`), "codes stored for the address").toBe(5);
    expect(count(`select count(*) from message_log where to_address = '${email}'`), "emails sent to an address that is on no roster").toBe(0);
  });
});

// ───── pairings

test.describe("when an instructor leaves the event", () => {
  test("their students are unpaired again, are told, and show as needing an instructor", async ({ page, asEmail }) => {
    const e = event();
    // An instructor who is not a sample account or an administrator, with a student who has to ride with one.
    const needsOne = `(g.instructor_policy = 'required' or (g.instructor_policy = 'optional' and not rs.solo))`;
    const [row] = sql(
      `select i.id, i.first_name, i.last_name, s.id, s.first_name, s.last_name, s.email
         from instructor_assignments a
         join users i on i.id = a.instructor_id join registrations ri on ri.event_id = a.event_id and ri.user_id = i.id join memberships m on m.user_id = i.id
         join users s on s.id = a.student_id join registrations rs on rs.event_id = a.event_id and rs.user_id = s.id join run_groups g on g.id = rs.run_group_id
        where a.event_id = '${e.id}' and ri.status <> 'cancelled' and ri.is_instructor and rs.status <> 'cancelled' and not m.is_admin
          and i.email not in (${inList(SAMPLE)}) and s.email not in (${inList(SAMPLE)}) and ${needsOne}
        order by i.last_name, s.last_name limit 1`,
    );
    test.skip(!row, "needs an instructor, other than the sample accounts, with a student who must ride with one");
    const instructor = { id: row[0], first: row[1], name: `${row[1]} ${row[2]}` };
    const student = { id: row[3], name: `${row[4]} ${row[5]}`, email: row[6] };
    const students = count(`select count(*) from instructor_assignments where event_id = '${e.id}' and instructor_id = '${instructor.id}'`);
    const mustRide = count(
      `select count(*) from instructor_assignments a join registrations rs on rs.event_id = a.event_id and rs.user_id = a.student_id join run_groups g on g.id = rs.run_group_id
        where a.event_id = '${e.id}' and a.instructor_id = '${instructor.id}' and rs.status <> 'cancelled' and ${needsOne}`,
    );

    // The student sees their instructor on the Now screen to begin with.
    const theirs = await asEmail(student.email);
    await go(theirs, "/home");
    await expect(theirs.locator("main")).toContainText(instructor.name);

    await signIn(page, "marian");
    await go(page, "/admin/instructors");
    const unpairedBefore = Number((await stat(page, "Not paired yet").locator("p").nth(1).textContent()) ?? "x");
    expect(Number.isNaN(unpairedBefore), "a number under “Not paired yet”").toBe(false);

    await go(page, `/admin/roster/${instructor.id}`);
    await page.getByRole("button", { name: "Cancel registration" }).click();
    await expect(toast(page, `Registration cancelled. ${plural(mustRide, "student")} now ${mustRide === 1 ? "needs" : "need"} a new instructor: pair them under Instructor pairing`)).toBeVisible();
    expect(count(`select count(*) from instructor_assignments where event_id = '${e.id}' and instructor_id = '${instructor.id}'`), "pairings left with someone who is no longer at the event").toBe(0);
    expect(students).toBeGreaterThan(0);

    // The pairing page counts them as unpaired again, and offers to pair them.
    await go(page, "/admin/instructors");
    await expect(stat(page, "Not paired yet").locator("p").nth(1)).toHaveText(String(unpairedBefore + mustRide));
    await expect(page.getByRole("button", { name: "Pair the rest for me" })).toBeVisible();

    // The student is told, urgently, and their Now screen no longer names the instructor.
    const alert = sql(`select body, urgent from notifications where user_id = '${student.id}' and title = '${q(`${instructor.name} is no longer your instructor`)}' order by created_at desc limit 1`)[0];
    expect(alert, "an alert to the student").toBeTruthy();
    expect(alert[1], "the alert is urgent").toBe("t");
    expect(alert[0]).toContain("The administrators will pair you with another instructor");
    await go(theirs, "/home");
    await expect(theirs.getByRole("region", { name: "Urgent alerts" })).toContainText(`${instructor.name} is no longer your instructor`);
    await expect(theirs.locator("main")).toContainText("Not paired yet.");

    // Put it right: "Pair the rest for me" gives each of them an instructor who is still here.
    await page.getByRole("button", { name: "Pair the rest for me" }).click();
    await expect(toast(page, /\d+ paired/)).toBeVisible();
    const now = sql(
      `select ri.status, ri.is_instructor from instructor_assignments a join registrations ri on ri.event_id = a.event_id and ri.user_id = a.instructor_id
        where a.event_id = '${e.id}' and a.student_id = '${student.id}'`,
    )[0];
    if (now) expect(now, "the student's new instructor is on the roster and instructing").toEqual(["confirmed", "t"]);
  });
});

// ───── schedule changes

const NOTE = `UAT ${T} safeguards`;
const myItem = () => {
  const [r] = sql(`select id, title, day, start_min, end_min, cancelled, moved_from_min from schedule_items where event_id = '${event().id}' and note = '${q(NOTE)}'`);
  return r ? { id: r[0], title: r[1], day: r[2], start: Number(r[3]), end: Number(r[4]), cancelled: r[5] === "t", movedFrom: r[6] === "" ? null : Number(r[6]) } : null;
};
const editorRow = (page: Page) => page.getByRole("listitem").filter({ hasText: NOTE }).filter({ visible: true });
const NOTIFY = "Send an alert about this change to the people it affects";
/** The rows of the driver's own day on the Now screen. */
const myDayRows = (page: Page, day: string) => page.locator("section").filter({ has: page.getByRole("heading", { name: `Your ${day}` }) }).filter({ visible: true }).getByRole("listitem");

test.describe("schedule changes on the day", () => {
  test.beforeEach(async ({ page }) => {
    await signIn(page, "marian");
  });

  test("moving a session to another run group tells the group that lost it as well as the group that gained it", async ({ page }) => {
    const e = event();
    const day = weekday(e.start);
    expect(count(`select count(*) from schedule_items where event_id = '${e.id}' and day = '${e.start}' and start_min >= ${20 * 60 + 55}`), `other late-evening items on ${day}`).toBe(0);

    // A late session for Green, added quietly.
    await go(page, `/admin/schedule?day=${e.start}`);
    await page.getByRole("button", { name: "Add item" }).click();
    const form = sheet(page);
    await form.getByLabel("Starts").fill("21:00");
    await form.getByLabel("Ends").fill("21:20");
    await pick(form.getByRole("checkbox", { name: "Green", exact: true }));
    await form.getByLabel("Note").fill(NOTE);
    await form.getByRole("checkbox", { name: NOTIFY }).uncheck();
    await form.getByRole("button", { name: "Add to schedule" }).click();
    await expect(toast(page, "Added to the schedule")).toBeVisible();
    await expect(sheet(page)).toHaveCount(0);
    expect(myItem()?.title).toBe("Green");

    // Now it becomes White's session instead, with the alert on.
    await editorRow(page).getByRole("button", { name: "Edit Green" }).click();
    await pick(form.getByRole("checkbox", { name: "Green", exact: true }));
    await pick(form.getByRole("checkbox", { name: "White", exact: true }));
    await form.getByLabel("Title").fill("");
    await form.getByRole("checkbox", { name: NOTIFY }).check();
    await form.getByRole("button", { name: "Save changes" }).click();
    // The session is on the first day, so the alerts go to the people who are there that day.
    const green = audience("g.key = 'green' and r.attends_day1");
    const white = audience("g.key = 'white' and r.attends_day1");
    await expect(toast(page, `Schedule updated, and ${plural(green.length + white.length, "person", "people")} alerted`)).toBeVisible();
    expect(myItem()?.title).toBe("White");

    // White is told about the session; Green is told it is no longer theirs. Nobody gets both.
    const gained = sentAlert("Schedule change", "White at 9:00 PM was updated.");
    expect(gained, "an alert to the group that gained the session").not.toBeNull();
    expect(gained!.to).toEqual(white);
    const lost = sentAlert("Schedule change", `Green on ${day} at 9:00 PM is no longer on your schedule.`);
    expect(lost, "an alert to the group that lost the session").not.toBeNull();
    expect(lost!.urgent).toBe(true);
    expect(lost!.to).toEqual(green);
  });

  test("an urgent alert stays at the top of the Now screen until the driver taps “Got it”", async ({ asEmail }) => {
    test.skip(!myItem(), "needs the session added in the previous test");
    const driver = drivers("g.key = 'white' and r.attends_day1")[0];
    test.skip(!driver, "needs a White driver attending the first day");
    const phone = await asEmail(driver.email, { phone: true });
    await go(phone, "/home");
    const strip = phone.getByRole("region", { name: "Urgent alerts" });
    const mine = strip.locator("> div").filter({ hasText: "White at 9:00 PM was updated." });
    await expect(mine).toContainText("Schedule change");
    await expect(mine).toContainText("Urgent");
    // It comes before the board and the driver's own day, not below them.
    const top = (await mine.boundingBox())!.y;
    const board = (await phone.locator("main section[aria-live='off']").first().boundingBox())!.y;
    expect(top, "the alert sits above the pit board").toBeLessThan(board);
    // Still there after looking away and coming back.
    await go(phone, "/schedule");
    await go(phone, "/home");
    await expect(mine).toBeVisible();

    await mine.getByRole("button", { name: /^Got it/ }).click();
    await expect(mine).toHaveCount(0);
    expect(val(`select n.read_at is not null from notifications n join announcements a on a.id = n.announcement_id where n.user_id = '${driver.id}' and a.body like '%White at 9:00 PM was updated.%' order by n.created_at desc limit 1`), "the alert is marked read").toBe("t");
    // It has left the top of the screen for good; it is still in Announcements and Alerts, marked read.
    await go(phone, "/home");
    await expect(phone.getByRole("region", { name: "Urgent alerts" }).getByText("White at 9:00 PM was updated.")).toHaveCount(0);
  });

  test("a delayed session says what time it moved from, and a cancelled one is shown as cancelled rather than removed", async ({ page, asEmail }) => {
    const e = event();
    const item = myItem();
    test.skip(!item, "needs the session added earlier in this file");
    const driver = drivers("g.key = 'white' and r.attends_day1")[0];
    test.skip(!driver, "needs a White driver attending the first day");
    const day = weekday(e.start);

    // Ten minutes later from 8:55 PM. Only this file's session is that late.
    await go(page, `/admin/schedule?day=${e.start}`);
    await page.getByRole("button", { name: "Delay or advance" }).click();
    const form = sheet(page);
    await form.getByLabel("Starting from").fill("20:55");
    await form.getByLabel("Move by (minutes)").fill("10");
    await form.getByLabel("Direction").selectOption({ label: "Later" });
    await form.getByRole("button", { name: "Move the schedule" }).click();
    await expect(toast(page, /^1 items? moved 10 minutes later$/)).toBeVisible();
    expect(myItem()).toMatchObject({ start: item!.start + 10, movedFrom: item!.start });

    const phone = await asEmail(driver.email, { phone: true });
    await go(phone, "/home");
    // The Now screen lists today. Put this driver's clock on the first evening, so the check does not
    // depend on which day of the week the tests run.
    await setClock(phone, e.start, 20 * 60);
    const mine = myDayRows(phone, day).filter({ hasText: clock(item!.start + 10) }).filter({ hasText: "White" });
    await expect(mine).toContainText(`moved from ${clock(item!.start)}`);
    await go(phone, `/schedule?day=${e.start}`);
    await expect(phone.getByRole("region", { name: new RegExp(`^${day}`) }).getByRole("listitem").filter({ hasText: NOTE })).toContainText(`moved from ${clock(item!.start)}`);

    // Moving it back to where it started takes the note away again.
    await page.getByRole("button", { name: "Delay or advance" }).click();
    await form.getByLabel("Starting from").fill("20:55");
    await form.getByLabel("Move by (minutes)").fill("10");
    await form.getByLabel("Direction").selectOption({ label: "Earlier" });
    await form.getByRole("button", { name: "Move the schedule" }).click();
    await expect(toast(page, /^1 items? moved 10 minutes earlier$/)).toBeVisible();
    expect(myItem()).toMatchObject({ start: item!.start, movedFrom: null });

    // Cancelled: it stays in the driver's day, struck through and marked, instead of disappearing.
    await go(page, `/admin/schedule?day=${e.start}`);
    await editorRow(page).getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(editorRow(page).getByText("Cancelled", { exact: true })).toBeVisible();
    await go(phone, "/home");
    const off = myDayRows(phone, day).filter({ hasText: clock(item!.start) }).filter({ hasText: "White" });
    await expect(off.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(off).not.toContainText("moved from");
    await expect(phone.getByRole("region", { name: "Urgent alerts" })).toContainText(`Cancelled: White, ${clock(item!.start)}`);
    // "Mine only" on the schedule keeps it too.
    await go(phone, `/schedule?day=${e.start}&show=mine`);
    await expect(phone.getByRole("region", { name: new RegExp(`^${day}`) }).getByRole("listitem").filter({ hasText: NOTE }).getByText("Cancelled", { exact: true })).toBeVisible();
  });
});

// ───── importing registrations again

test.describe("importing the registration export again", () => {
  test("keeps a run group that was changed in the app, says so before importing, and can be told to use the file's instead", async ({ page }) => {
    const e = event();
    const driver = drivers("g.key = 'blue'")[0];
    test.skip(!driver, "needs a Blue driver");
    const group = () => val(`select g.name from registrations r join run_groups g on g.id = r.run_group_id where r.id = '${driver.regId}'`);
    const total = count(`select count(*) from registrations where event_id = '${e.id}' and status <> 'cancelled'`);
    const csv = (label: string) => ["First Name,Last Name,Email,Run Group,Status", `${driver.first},${driver.last},${driver.email},${label},Confirmed`].join("\r\n");

    await signIn(page, "marian");
    const preview = async (label: string) => {
      await go(page, "/admin/roster");
      await page.getByRole("button", { name: "Import" }).click();
      const panel = sheet(page);
      await panel.getByLabel("Export file (.csv or .xls)").setInputFiles({ name: "clubregistration-export.csv", mimeType: "text/csv", buffer: Buffer.from(csv(label)) });
      await expect(panel.getByText("clubregistration-export.csv")).toBeVisible();
      await panel.getByRole("button", { name: "Preview import" }).click();
      await expect(panel.getByText("1 row read, 1 ready to import")).toBeVisible();
      return panel;
    };

    // The export still says Green; the app has them in Blue (as after a promotion).
    let panel = await preview("Green - Novice");
    await expect(panel.getByText("1 person is in a different run group in the app")).toBeVisible();
    await expect(panel).toContainText(`${driver.name}: file says Green - Novice, app has Blue`);
    await expect(panel.getByRole("checkbox", { name: "Use the file's run group for them instead" })).not.toBeChecked();
    await panel.getByRole("button", { name: "Import 1 person" }).click();
    await expect(panel.getByText("Import finished")).toBeVisible();
    await expect(panel).toContainText("0 people added, 1 updated.");
    await expect(panel).toContainText("1 person kept the run group they have in the app.");
    expect(group(), "their run group after the import").toBe("Blue");
    expect(count(`select count(*) from registrations where event_id = '${e.id}' and status <> 'cancelled'`)).toBe(total);
    await panel.getByRole("button", { name: "Close" }).click();

    // When the file is the one that is right, the administrator can say so.
    panel = await preview("Green - Novice");
    await panel.getByRole("checkbox", { name: "Use the file's run group for them instead" }).check();
    await panel.getByRole("button", { name: "Import 1 person" }).click();
    await expect(panel.getByText("Import finished")).toBeVisible();
    await expect(panel).not.toContainText("kept the run group");
    expect(group()).toBe("Green");
    await panel.getByRole("button", { name: "Close" }).click();

    // Back to how it was. A file that agrees with the app raises nothing.
    panel = await preview("Blue");
    await panel.getByRole("checkbox", { name: "Use the file's run group for them instead" }).check();
    await panel.getByRole("button", { name: "Import 1 person" }).click();
    await expect(panel.getByText("Import finished")).toBeVisible();
    expect(group()).toBe("Blue");
    await panel.getByRole("button", { name: "Close" }).click();
    panel = await preview("Blue");
    await expect(panel.getByText(/different run group in the app/)).toHaveCount(0);
  });
});

// ───── sign-in codes and the delivery log

test.describe("the delivery log keeps sign-in codes and other regions out", () => {
  test("a sign-in code is in the email only: not in its subject, and not in the log administrators read", async ({ page, browser, problems }) => {
    // Someone no earlier test has asked a code for in the last hour, so the limits start from nothing.
    const who = drivers(`not exists (select 1 from otp_codes o where o.email = u.email and o.created_at > now() - interval '61 minutes')`, "u.last_name, u.first_name")[0];
    expect(who, "a driver who has not asked for a code in the last hour").toBeTruthy();
    await clearOfWindowEnd(15);
    await page.goto("/login");
    await page.getByLabel("Email").fill(who.email);
    await page.getByRole("button", { name: /Email me a code/ }).click();
    const notice = page.getByText(/Your code is/);
    await expect(notice).toBeVisible();
    const code = ((await notice.textContent()) ?? "").match(/\d{6}/)?.[0] ?? "";
    expect(code).toMatch(/^\d{6}$/);

    // The email is written to the log just after the page answers.
    const logged = () => sql(`select coalesce(subject, ''), body from message_log where kind = 'signin' and to_address = '${who.email}' order by created_at desc limit 1`)[0];
    await expect.poll(() => logged()?.[0], { message: "the subject of the sign-in email in the log" }).toBe("Your Track Day sign-in code");
    expect(logged()[1], "the body kept in the log").toBe("(contents withheld from the log)");
    expect(count(`select count(*) from message_log where kind = 'signin' and (subject ~ '[0-9]{6}' or body ~ '[0-9]{6}')`), "sign-in rows in the log that hold a six-digit code").toBe(0);

    // An administrator reading the delivery log sees that a code was sent to her, and not the code.
    const ctx = await openBrowser(browser, problems);
    const admin = await ctx.newPage();
    await signIn(admin, "marian");
    await go(admin, "/admin/announcements?tab=log");
    const row = admin.getByRole("main").getByRole("listitem").filter({ hasText: `to ${who.email}` }).first();
    await expect(row).toContainText("Your Track Day sign-in code");
    await expect(admin.getByRole("main")).not.toContainText(code);
    await ctx.close();
  });

  test("the delivery log lists this region's messages only", async ({ page }) => {
    // No screen can create a second region, so this one test writes rows straight into the sandbox's
    // database: a message to someone who is in no region here, and one tied to nobody. Both are removed afterwards.
    const stranger = `uat-other-region-${T}@example.com`;
    const ids = [`uat-log-a-${T}`, `uat-log-b-${T}`];
    sql(`insert into message_log (id, user_id, event_id, channel, to_address, subject, body, status, kind)
         values ('${ids[0]}', 'uat-nobody-${T}', null, 'email', '${stranger}', 'UAT ${T} another region', 'x', 'simulated', 'announcement'),
                ('${ids[1]}', null, null, 'email', '${stranger}', 'UAT ${T} tied to nobody', 'x', 'simulated', 'announcement')`);
    try {
      await signIn(page, "marian");
      await go(page, "/admin/announcements?tab=log");
      // The log is there and has this region's own messages in it.
      await expect(page.getByRole("main").getByRole("listitem").first()).toBeVisible();
      await expect(page.getByRole("main")).not.toContainText(stranger);
      await expect(page.getByRole("main")).not.toContainText(`UAT ${T} another region`);
      await expect(page.getByRole("main")).not.toContainText(`UAT ${T} tied to nobody`);
    } finally {
      sql(`delete from message_log where id in (${ids.map((i) => `'${i}'`).join(",")})`);
    }
  });
});

// ───── pairing clashes are judged from the schedule

// The rule itself, checked directly: it is a plain function of the schedule and who is paired with whom
// (src/lib/pairing.ts). The pairing page and "Pair the rest for me" both use it; 30-pairing-promotions
// checks what they show.
test.describe("an instructor's double bookings are worked out from the schedule", () => {
  const SAT = "2026-11-21";
  const SUN = "2026-11-22";
  let n = 0;
  const session = (day: string, startMin: number, title: string, groupIds: string[], more: { groupParts?: Record<string, "instructed" | "solo">; cancelled?: boolean } = {}) => ({
    id: `s${++n}`, day, startMin, endMin: startMin + 25, kind: "track", title, groupIds, groupParts: more.groupParts ?? {}, cancelled: more.cancelled ?? false,
  });
  const both = [SAT, SUN];
  const instructor: PairingPerson = { userId: "rosalind", groupId: "red", solo: true, days: both };
  const student = (name: string, groupId: string, need: PairedStudent["need"], more: Partial<PairedStudent> = {}): PairedStudent => ({ userId: name.toLowerCase(), name, groupId, solo: need === "ride_along" || need === "check_in", days: both, need, ...more });
  const owen = student("Owen", "green", "required");
  const simone = student("Simone", "blue", "instructed");
  // Saturday keeps the groups apart; Sunday ends with a combined Green and Blue session.
  const weekend = [
    session(SAT, 8 * 60, "Green", ["green"]),
    session(SAT, 9 * 60 + 45, "Blue", ["blue"]),
    session(SAT, 13 * 60 + 20, "Red", ["red"]),
    session(SUN, 10 * 60, "Green", ["green"]),
    session(SUN, 12 * 60 + 50, "Blue", ["blue"]),
    session(SUN, 14 * 60 + 45, "White", ["white"]),
    session(SUN, 15 * 60 + 10, "Green and Blue", ["green", "blue"]),
  ];
  const doubleBookings = (schedule: typeof weekend, students: PairedStudent[], who = instructor) => pairingClashes(schedule, who, students).filter(isDoubleBooking);

  test("two students in different run groups clash when one combined session puts them on track together", () => {
    const [clash, ...rest] = doubleBookings(weekend, [owen, simone]);
    expect(rest).toEqual([]);
    expect(clash.kind).toBe("together");
    expect(clash.sessions.map((s) => s.title)).toEqual(["Green and Blue"]);
    expect(clashText(clash)).toBe("Owen and Simone are on track at the same time: Sun 3:10 PM, Green and Blue.");
    expect(clashShort(clash)).toBe("clash Sun 3:10 PM");
    // Without that session there is nothing wrong with the pairing.
    expect(doubleBookings(weekend.filter((s) => s.title !== "Green and Blue"), [owen, simone])).toEqual([]);
    // Nor when it is cancelled, or when one of them is not there that day.
    expect(doubleBookings(weekend.map((s) => (s.title === "Green and Blue" ? { ...s, cancelled: true } : s)), [owen, simone])).toEqual([]);
    expect(doubleBookings(weekend, [owen, { ...simone, days: [SAT] }])).toEqual([]);
    // An instructor who is away on Sunday is not double-booked by that session; being away is its own problem.
    expect(doubleBookings(weekend, [owen, simone], { ...instructor, days: [SAT] }).map((c) => c.kind)).toEqual(["absent", "absent"]);
  });

  test("two students in one run group clash in every session, and before there is a schedule at all", () => {
    const tessa = student("Tessa", "green", "required");
    const [clash] = doubleBookings(weekend, [owen, tessa]);
    expect(clash.sameGroup).toBe(true);
    expect(clash.sessions).toHaveLength(3);
    expect(clashText(clash)).toBe("Owen and Tessa are in the same run group, so they are on track at the same time.");
    expect(clashShort(clash)).toBe("same group clash");
    expect(doubleBookings([], [owen, tessa]).map((c) => c.kind)).toEqual(["together"]);
    // Unless they come on different days.
    expect(doubleBookings(weekend, [{ ...owen, days: [SAT] }, { ...tessa, days: [SUN] }])).toEqual([]);
    expect(doubleBookings([], [{ ...owen, days: [SAT] }, { ...tessa, days: [SUN] }])).toEqual([]);
  });

  test("a split session keeps the two halves of a run group apart", () => {
    const split = [
      session(SAT, 12 * 60 + 45, "Green and Blue Instructed", ["green", "blue"], { groupParts: { blue: "instructed" } }),
      session(SAT, 13 * 60 + 15, "Blue Solo and White", ["blue", "white"], { groupParts: { blue: "solo" } }),
    ];
    const naomi = student("Naomi", "blue", "ride_along");
    // Simone (Blue Instructed) and Naomi (Blue Solo, a ride-along) are in one run group but never out together.
    expect(doubleBookings(split, [simone, naomi])).toEqual([]);
    // Owen (Green) and Simone are out together in the instructed session.
    expect(doubleBookings(split, [owen, simone]).map((c) => c.sessions.map((s) => s.title))).toEqual([["Green and Blue Instructed"]]);
  });

  test("a ride-along or check-in is a clash only when no session of theirs is left free", () => {
    const wendell = student("Wendell", "white", "check_in");
    const naomi = student("Naomi", "blue", "ride_along");
    // Wendell's White session is free, so pairing him with Owen and Simone's instructor adds nothing.
    expect(doubleBookings(weekend, [owen, simone, wendell]).map((c) => c.kind)).toEqual(["together"]);
    // Naomi is in Blue with Simone: Simone is out in every session Naomi has.
    const clashes = doubleBookings(weekend, [simone, naomi]);
    expect(clashes.map((c) => c.kind)).toEqual(["no_session"]);
    expect(clashText(clashes[0])).toBe("No session is free to ride with Naomi: this instructor's other students are on track in every one.");
    expect(clashShort(clashes[0])).toBe("no session free");
    // Two drivers who each need one session never block each other.
    expect(doubleBookings(weekend, [naomi, student("Victor", "blue", "ride_along")])).toEqual([]);
  });

  test("the instructor's own session is reported but is not a double booking", () => {
    const shared = [...weekend, session(SUN, 16 * 60, "Green and Red", ["green", "red"])];
    const all = pairingClashes(shared, instructor, [owen]);
    expect(all.map((c) => c.kind)).toEqual(["own"]);
    expect(clashText(all[0])).toBe("Owen is on track during this instructor's own session: Sun 4:00 PM, Green and Red.");
    expect(all.filter(isDoubleBooking)).toEqual([]);
    expect(clashesIfPaired(shared, instructor, [], owen)).toEqual([]);
  });

  test("an instructor who is not at the event on a day the student drives cannot be their instructor that day", () => {
    const saturdayOnly: PairingPerson = { ...instructor, days: [SAT] };
    // Owen drives both days. On Sunday nobody would be in the car.
    const [clash, ...rest] = doubleBookings(weekend, [owen], saturdayOnly);
    expect(rest).toEqual([]);
    expect(clash.kind).toBe("absent");
    expect(clash.days).toEqual([SUN]);
    expect(clash.sessions.map((s) => s.title)).toEqual(["Green", "Green and Blue"]);
    expect(clashText(clash)).toBe("Not at the event on Sunday, when Owen is on track: Sun 10:00 AM, Green, and 1 more session.");
    expect(clashShort(clash)).toBe("not here Sun");
    expect(clashesIfPaired(weekend, saturdayOnly, [], owen).map((c) => c.kind)).toEqual(["absent"]);
    // A student who comes on Saturday only is fine with a Saturday-only instructor.
    expect(doubleBookings(weekend, [{ ...owen, days: [SAT] }], saturdayOnly)).toEqual([]);
    // Before there is a schedule, the days alone decide.
    expect(doubleBookings([], [owen], saturdayOnly).map((c) => [c.kind, c.days])).toEqual([["absent", [SUN]]]);
    // A check-in needs one session, so one day in common is enough; none in common is not.
    const wendell = student("Wendell", "white", "check_in");
    expect(doubleBookings(weekend, [wendell], saturdayOnly)).toEqual([]);
    const sundayOnly = { ...wendell, days: [SUN] };
    const none = doubleBookings(weekend, [sundayOnly], saturdayOnly);
    expect(none.map((c) => c.kind)).toEqual(["absent"]);
    expect(clashText(none[0])).toBe("Not at the event on any day Wendell is: Wendell is here on Sunday only.");
  });

  test("pairing reports only the double bookings it would add", () => {
    const tessa = student("Tessa", "green", "required");
    // Owen and Simone already clash. Adding Wendell's check-in adds nothing; adding Tessa adds her clashes only.
    expect(clashesIfPaired(weekend, instructor, [owen, simone], student("Wendell", "white", "check_in"))).toEqual([]);
    const added = clashesIfPaired(weekend, instructor, [owen, simone], tessa);
    expect(added.map((c) => c.students.map((s) => s.name).join("+")).sort()).toEqual(["Owen+Tessa", "Simone+Tessa"]);
    // An instructor with nobody yet can take either student.
    expect(clashesIfPaired(weekend, instructor, [], simone)).toEqual([]);
    // Asking about someone they already have does not count them twice.
    expect(clashesIfPaired(weekend, instructor, [owen], owen)).toEqual([]);
  });
});

// ───── hardening: what one person or one region is shown stays with them

/** An administrator's own browser, with confirmation dialogs accepted as they come up. */
async function office(browser: Parameters<typeof openBrowser>[0], problems: string[], who: "marian" | "hank" = "marian") {
  const ctx = await openBrowser(browser, problems);
  const page = await ctx.newPage();
  await signIn(page, who);
  return { ctx, page };
}

test.describe("what is sent to some people is not shown to others", () => {
  test("an announcement to administrators is not revealed to a driver by the live-update check", async ({ page, browser, problems }) => {
    await signIn(page, "owen");
    const live = async (p: Page) => (await (await p.context().request.get("/api/live")).json()) as { a: string | null; t?: string };
    const before = await live(page);

    const { ctx, page: admin } = await office(browser, problems);
    const title = `UAT ${T} event team only`;
    await go(admin, "/admin/announcements");
    await admin.getByLabel("Title").fill(title);
    await admin.getByRole("textbox", { name: "Message" }).fill("For the event team, not for drivers.");
    await pick(admin.getByRole("radio", { name: /^Administrators/ }));
    await admin.getByRole("button", { name: /^Send to \d+ (person|people)$/ }).click();
    await expect(toast(admin, /^Sent to \d+ (person|people)$/)).toBeVisible();

    // The administrator who received it is told about it; the driver's answer has not changed at all.
    expect((await live(admin)).t, "the newest announcement in the administrator's own inbox").toBe(title);
    const after = await live(page);
    expect(after.t ?? null, "the title a driver's app is given").not.toBe(title);
    expect(after.a, "the newest announcement a driver's app knows of").toBe(before.a);
    await ctx.close();
  });
});

test.describe("an administrator manages their own region's people, and nobody else's", () => {
  test("a person from outside the region cannot be edited by sending their id with the roster form", async ({ browser, problems }) => {
    // No screen can create someone outside the region, so this test writes one person straight into the
    // sandbox's database, and removes them afterwards.
    const outsider = { id: `uat-outsider-${T}`, email: `uat-outsider-${T}@example.com` };
    sql(`insert into users (id, email, first_name, last_name) values ('${outsider.id}', '${outsider.email}', 'Outside', 'Region')`);
    const { ctx, page } = await office(browser, problems);
    try {
      const someone = drivers("true", "u.last_name, u.first_name")[0];
      await go(page, `/admin/roster/${someone.id}`);
      await page.getByRole("button", { name: "Edit" }).click();
      const form = sheet(page);
      await expect(form.getByLabel("Email")).toHaveValue(someone.email);
      // The form carries the person's id in a hidden field. Swap it for the outsider's, as a tampered request would.
      await form.locator("input[name=userId]").evaluate((el, id) => ((el as HTMLInputElement).value = id), outsider.id);
      await form.getByLabel("Email").fill(`uat-taken-over-${T}@example.com`);
      await form.getByRole("button", { name: "Save changes" }).click();
      await expect(form.getByText("That person is not a member of this region.")).toBeVisible();
      expect(sql(`select email, first_name from users where id = '${outsider.id}'`)[0], "the outsider's record").toEqual([outsider.email, "Outside"]);
      expect(val(`select email from users where id = '${someone.id}'`), "the driver whose form it was").toBe(someone.email);
    } finally {
      sql(`delete from users where id = '${outsider.id}'`);
      await ctx.close();
    }
  });

  test("changing a member's sign-in address signs them out, tells the old address and is recorded; an administrator's cannot be changed", async ({ browser, problems, asEmail }) => {
    // Someone no earlier test has asked a code for, so signing in as them is within the limits.
    const who = drivers(`not exists (select 1 from otp_codes o where o.email = u.email and o.created_at > now() - interval '61 minutes')`, "u.first_name, u.last_name")[0];
    expect(who, "a driver to work on").toBeTruthy();
    const theirs = await asEmail(who.email);
    expect(count(`select count(*) from sessions where user_id = '${who.id}'`), "their sessions before the change").toBeGreaterThan(0);

    const { ctx, page } = await office(browser, problems);
    const changed = `uat-moved-${T}@example.com`;
    const setEmail = async (id: string, to: string) => {
      await go(page, `/admin/roster/${id}`);
      await page.getByRole("button", { name: "Edit" }).click();
      await sheet(page).getByLabel("Email").fill(to);
      await sheet(page).getByRole("button", { name: "Save changes" }).click();
    };
    await setEmail(who.id, changed);
    await expect(toast(page, new RegExp(`^Saved.*${who.first} now signs in with the new address, has been signed out, and the old address was told$`))).toBeVisible();

    expect(val(`select email from users where id = '${who.id}'`)).toBe(changed);
    expect(count(`select count(*) from sessions where user_id = '${who.id}'`), "their sessions after the change").toBe(0);
    expect(sql(`select action, detail->>'from', detail->>'to' from audit_log where subject_user_id = '${who.id}' order by created_at desc limit 1`)[0], "the record of the change").toEqual(["email_changed", who.email, changed]);
    expect(val(`select subject from message_log where to_address = '${who.email}' and kind = 'account' order by created_at desc limit 1`), "the email to the old address").toBe("Your Track Day sign-in email address was changed");
    // The browser they were signed in on is signed out.
    await theirs.goto("/home");
    await expect(theirs).toHaveURL(/\/login/);

    // An administrator's address is not the roster's to change: whoever holds it can sign in as them.
    const hank = val(`select id from users where email = '${PEOPLE.hank.email}'`);
    await setEmail(hank, `uat-not-hank-${T}@example.com`);
    await expect(sheet(page).getByText(/^This person is an administrator, and their email address is how they sign in, so it cannot be changed from the roster\./)).toBeVisible();
    expect(val(`select email from users where id = '${hank}'`)).toBe(PEOPLE.hank.email);
    await page.keyboard.press("Escape");

    // Put the driver's address back.
    await setEmail(who.id, who.email);
    await expect(toast(page, /^Saved/)).toBeVisible();
    expect(val(`select email from users where id = '${who.id}'`)).toBe(who.email);
    await ctx.close();
  });
});

test.describe("tech forms: the shop's link, and stickers", () => {
  test("a form whose shop link was shown to the driver says so to the reviewer", async ({ browser, problems }) => {
    // With no email service connected (as here, and in any demonstration) the link is shown to the driver.
    // The form is marked, so the tech team knows the shop's part did not arrive by the shop's own inbox.
    const id = val(`select id from tech_inspections where event_id = '${event().id}' and shop_link_with_driver and method = 'online' and mechanic_signed_at is not null limit 1`);
    expect(id, "a form the shop signed after the driver was shown the link").toBeTruthy();
    const { ctx, page } = await office(browser, problems);
    await go(page, `/admin/tech/${id}`);
    await expect(page.getByRole("main")).toContainText("The shop's link was shown to the driver, not emailed to the shop: confirm with the shop that they filled this in");
    await ctx.close();
  });

  test("a revoked sticker number is never issued again, and two cars cannot hold the same number", async ({ browser, problems }) => {
    const e = event();
    // The car holding the highest number at the event: revoking it must not free that number.
    const [car] = sql(`select t.user_id, t.sticker_number, u.first_name from tech_inspections t join users u on u.id = t.user_id
                        where t.event_id = '${e.id}' and t.sticker_issued_at is not null and t.status = 'approved' order by t.sticker_number desc limit 1`);
    expect(car, "a car with a sticker").toBeTruthy();
    const [userId, number] = car;
    // The highest number ever used at the event, on a car now or revoked earlier.
    const highest = Math.max(
      ...sql(`select sticker_number from tech_inspections where event_id = '${e.id}' and sticker_number is not null
              union all select jsonb_array_elements_text(revoked_stickers) from tech_inspections where event_id = '${e.id}'`).map((r) => Number(r[0].match(/(\d+)$/)?.[1] ?? 0)),
    );
    const { ctx, page } = await office(browser, problems);
    await go(page, `/admin/tech/grid?u=${userId}`);
    await page.getByRole("button", { name: "Revoke sticker" }).click();
    await expect(toast(page, `Sticker ${number} revoked`)).toBeVisible();
    expect(val(`select revoked_stickers::text from tech_inspections where event_id = '${e.id}' and user_id = '${userId}'`), "numbers this car has had").toContain(number);

    // The ten checks made before the first sticker are still ticked; tick them if they are not.
    const issue = page.getByRole("button", { name: "Issue sticker" });
    await expect(issue).toBeVisible();
    if (await issue.isDisabled()) await page.getByRole("button", { name: "Check all 10" }).click();
    await issue.click();
    await expect(toast(page, /^Sticker \S+ issued/)).toBeVisible();
    const again = val(`select sticker_number from tech_inspections where event_id = '${e.id}' and user_id = '${userId}'`);
    expect(again, "the number issued after the revoke").not.toBe(number);
    expect(Number(again.match(/(\d+)$/)?.[1]), "it continues the sequence past every number used so far, revoked ones included").toBe(highest + 1);

    // The database itself refuses a second car with the same number at the event.
    const other = val(`select id from tech_inspections where event_id = '${e.id}' and sticker_number is null limit 1`);
    expect(other, "a car without a sticker").toBeTruthy();
    expect(() => sql(`update tech_inspections set sticker_number = '${again}' where id = '${other}'`), "giving a second car the same number").toThrow(/tech_event_sticker/);
    await ctx.close();
  });
});

test.describe("the roster import applies cancellations", () => {
  test("someone marked as cancelled in the file is listed before importing, and comes off the roster", async ({ browser, problems }) => {
    const e = event();
    const driver = drivers("r.status = 'confirmed' and not exists (select 1 from instructor_assignments a where a.event_id = r.event_id and a.student_id = u.id)", "u.last_name desc, u.first_name")[0];
    expect(driver, "a confirmed driver").toBeTruthy();
    const status = () => val(`select status from registrations where id = '${driver.regId}'`);
    const csv = (state: string) => ["First Name,Last Name,Email,Run Group,Status", `${driver.first},${driver.last},${driver.email},${driver.group},${state}`].join("\r\n");
    const { ctx, page } = await office(browser, problems);
    const preview = async (state: string) => {
      await go(page, "/admin/roster");
      await page.getByRole("button", { name: "Import" }).click();
      const panel = sheet(page);
      await panel.getByLabel("Export file (.csv or .xls)").setInputFiles({ name: "clubregistration-export.csv", mimeType: "text/csv", buffer: Buffer.from(csv(state)) });
      await panel.getByRole("button", { name: "Preview import" }).click();
      return panel;
    };

    const panel = await preview("Cancelled");
    await expect(panel.getByText("1 registration will be cancelled")).toBeVisible();
    await expect(panel).toContainText(driver.name);
    expect(status(), "nothing changes at the preview").toBe("confirmed");
    await panel.getByRole("button", { name: "Cancel 1 registration" }).click();
    await expect(panel.getByText("Import finished")).toBeVisible();
    await expect(panel).toContainText("1 registration was cancelled, as the file says");
    expect(status()).toBe("cancelled");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("main").getByRole("link", { name: `${driver.last}, ${driver.first}` })).toHaveCount(0);
    expect(count(`select count(*) from registrations where event_id = '${e.id}' and user_id = '${driver.id}'`), "their registration is kept, as cancelled").toBe(1);

    // The same file with the cancellation withdrawn does not put them back on its own: a cancellation
    // here stands until the administrator lifts it, which the preview offers.
    const back = await preview("Confirmed");
    await expect(back.getByText("1 person's registration is cancelled here")).toBeVisible();
    await expect(back.getByRole("button", { name: "Import 0 people" })).toBeDisabled();
    await back.getByRole("checkbox", { name: "Put them back on the roster" }).check();
    await back.getByRole("button", { name: "Import 1 person" }).click();
    await expect(back.getByText("Import finished")).toBeVisible();
    expect(status()).toBe("confirmed");
    await ctx.close();
  });
});

test.describe("the roster import does not undo a removal made in the app", () => {
  test("someone removed from the event stays off the roster when the file still lists them, unless they are put back", async ({ browser, problems }) => {
    const [gone, other] = drivers("r.status = 'confirmed' and not exists (select 1 from instructor_assignments a where a.event_id = r.event_id and a.student_id = u.id)", "u.first_name desc, u.last_name");
    expect(other, "two confirmed drivers").toBeTruthy();
    const status = (d: Person) => val(`select status from registrations where id = '${d.regId}'`);
    const csv = ["First Name,Last Name,Email,Run Group,Status", ...[gone, other].map((d) => `${d.first},${d.last},${d.email},${d.group},Confirmed`)].join("\r\n");
    const { ctx, page } = await office(browser, problems);
    const preview = async () => {
      await go(page, "/admin/roster");
      await page.getByRole("button", { name: "Import" }).click();
      const panel = sheet(page);
      await panel.getByLabel("Export file (.csv or .xls)").setInputFiles({ name: "clubregistration-export.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
      await panel.getByRole("button", { name: "Preview import" }).click();
      return panel;
    };
    try {
      // Removed in the app.
      await go(page, `/admin/roster/${gone.id}`);
      await page.getByRole("button", { name: "Cancel registration" }).click();
      await expect(toast(page, /^Registration cancelled/)).toBeVisible();
      expect(status(gone)).toBe("cancelled");

      // The export still lists them. The preview names them, and by default they stay off.
      let panel = await preview();
      await expect(panel.getByText("1 person's registration is cancelled here")).toBeVisible();
      await expect(panel).toContainText(gone.name);
      const putBack = panel.getByRole("checkbox", { name: "Put them back on the roster" });
      await expect(putBack).not.toBeChecked();
      await panel.getByRole("button", { name: "Import 1 person" }).click();
      await expect(panel.getByText("Import finished")).toBeVisible();
      await expect(panel).toContainText("1 person stayed off the roster because their registration is cancelled here.");
      expect(status(gone), "the removed driver after the import").toBe("cancelled");
      expect(status(other), "the other driver in the file").toBe("confirmed");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("main").getByRole("link", { name: `${gone.last}, ${gone.first}` })).toHaveCount(0);

      // Choosing to put them back does so, and the button counts them.
      panel = await preview();
      await panel.getByRole("checkbox", { name: "Put them back on the roster" }).check();
      await panel.getByRole("button", { name: "Import 2 people" }).click();
      await expect(panel.getByText("Import finished")).toBeVisible();
      await expect(panel).not.toContainText("stayed off the roster");
      expect(status(gone), "the removed driver once put back").toBe("confirmed");
    } finally {
      sql(`update registrations set status = 'confirmed' where id = '${gone.regId}'`);
      await ctx.close();
    }
  });
});

test.describe("changes made at the same moment each count once", () => {
  test("two delays sent together both apply, one after the other", async ({ browser, problems }) => {
    const e = event();
    const NOTE2 = `UAT ${T} concurrency`;
    const mine = () => {
      const [r] = sql(`select start_min, end_min from schedule_items where event_id = '${e.id}' and note = '${q(NOTE2)}'`);
      return r ? { start: Number(r[0]), end: Number(r[1]) } : null;
    };
    expect(count(`select count(*) from schedule_items where event_id = '${e.id}' and day = '${e.start}' and start_min >= ${21 * 60 + 55}`), "other items after 9:55 PM on the first day").toBe(0);
    const { ctx, page } = await office(browser, problems);
    await go(page, `/admin/schedule?day=${e.start}`);
    await page.getByRole("button", { name: "Add item" }).click();
    const form = sheet(page);
    await form.getByLabel("Starts").fill("22:00");
    await form.getByLabel("Ends").fill("22:20");
    await pick(form.getByRole("checkbox", { name: "Green", exact: true }));
    await form.getByLabel("Note").fill(NOTE2);
    await form.getByRole("checkbox", { name: NOTIFY }).uncheck();
    await form.getByRole("button", { name: "Add to schedule" }).click();
    await expect(toast(page, "Added to the schedule")).toBeVisible();
    expect(mine()).toEqual({ start: 22 * 60, end: 22 * 60 + 20 });

    // One delay of five minutes through the screen, recorded; then two more copies of it at the same instant.
    await page.getByRole("button", { name: "Delay or advance" }).click();
    const delay = sheet(page);
    await delay.getByLabel("Starting from").fill("21:55");
    await delay.getByLabel("Move by (minutes)").fill("5");
    await delay.getByLabel("Direction").selectOption({ label: "Later" });
    const alert = delay.getByRole("checkbox", { name: /alert/i });
    if (await alert.count()) await alert.first().uncheck();
    const sent = await captureAction(page, () => delay.getByRole("button", { name: "Move the schedule" }).click());
    await expect(toast(page, /^1 items? moved 5 minutes later$/)).toBeVisible();
    expect(mine()).toEqual({ start: 22 * 60 + 5, end: 22 * 60 + 25 });
    const answers = await Promise.all([replay(page, sent), replay(page, sent)]);
    for (const a of answers) expect(a.status()).toBeLessThan(500);
    // Fifteen minutes in all. If the two had both read the old time before either wrote, it would be ten.
    expect(mine(), "after three delays of five minutes").toEqual({ start: 22 * 60 + 15, end: 22 * 60 + 35 });
    await ctx.close();
  });
});

test.describe("the wording someone signed is kept", () => {
  test("a document corrected after signing still shows each signer the wording they signed", async ({ browser, problems, page }) => {
    const e = event();
    // A document Owen has signed in its current version. He is only looked at, not changed.
    const owen = val(`select id from users where email = '${PEOPLE.owen.email}'`);
    // The wording runs over several lines, so it is read as hex and decoded here.
    const [doc] = sql(`select t.id, t.title, encode(convert_to(t.body, 'UTF8'), 'hex') from waiver_templates t join waiver_signatures g on g.template_id = t.id
                        where g.event_id = '${e.id}' and g.user_id = '${owen}' and g.template_version = t.version and t.active order by t.sort_order limit 1`);
    expect(doc, "a document Owen has signed").toBeTruthy();
    const [docId, title] = doc;
    const original = Buffer.from(doc[2], "hex").toString("utf8");
    const stored = () => Buffer.from(val(`select encode(convert_to(body, 'UTF8'), 'hex') from waiver_templates where id = '${docId}'`), "hex").toString("utf8");
    const correction = `Corrected for UAT ${T}: the paddock speed limit is 5 mph.`;
    const { ctx, page: admin } = await office(browser, problems);
    const setWording = async (body: string) => {
      await go(admin, "/admin/waivers?tab=documents");
      await admin.locator("main").getByRole("listitem").filter({ has: admin.getByText(title, { exact: true }) }).filter({ visible: true }).getByRole("button", { name: "Edit" }).click();
      await sheet(admin).getByLabel("Wording").fill(body);
      await sheet(admin).getByRole("button", { name: "Save document" }).click();
      await expect(toast(admin, "Document saved")).toBeVisible();
    };
    try {
      // A correction that does not ask anyone to sign again.
      await setWording(`${original}\n\n${correction}`);
      expect(count(`select count(*) from waiver_template_versions where template_id = '${docId}'`), "wordings kept for the document").toBeGreaterThanOrEqual(2);

      // Owen still sees it as signed, in the wording he signed.
      await signIn(page, "owen");
      await go(page, `/me/waivers/${docId}`);
      await expect(page.getByRole("heading", { name: "The document as you signed it" })).toBeVisible();
      await expect(page.getByRole("main")).not.toContainText(correction);
      await expect(page.getByRole("main")).toContainText("This is the wording you signed.");

      // The administrator's record of his signature offers the wording as signed.
      await go(admin, `/admin/waivers/person/${owen}`);
      const card = admin.locator("main").getByRole("listitem").filter({ has: admin.getByRole("heading", { name: title, exact: true }) });
      await expect(card).toContainText("Signed different wording from what is in use today (shown below)");
      await card.getByText("The wording as signed").click();
      await expect(card.locator("details")).not.toContainText(correction);
      await expect(card.locator("details")).toContainText(original.split("\n")[0].slice(0, 60));
    } finally {
      await setWording(original);
      await ctx.close();
    }
    // Put back exactly as it was, his signature is again for the wording in use.
    expect(stored(), "the wording after it is put back").toBe(original);
    await go(page, `/me/waivers/${docId}`);
    await expect(page.getByRole("heading", { name: "The document", exact: true })).toBeVisible();
  });
});

test.describe("instructing at one event", () => {
  test("a driver marked as instructing at this event gets the instructor screens and sees the student paired with them", async ({ browser, problems, asEmail }) => {
    const e = event();
    // A White driver with no instructor role. The sign-in tests leave this one alone, so signing in
    // as them here is within the limits.
    const who = whiteToInstruct();
    expect(who, "a White driver who is not an instructor").toBeTruthy();
    const student = drivers("g.key = 'green' and r.attends_day1", "u.first_name, u.last_name")[0];
    expect(student, "a Green driver").toBeTruthy();
    const was = val(`select instructor_id from instructor_assignments where event_id = '${e.id}' and student_id = '${student.id}'`);

    const { ctx, page } = await office(browser, problems);
    const setInstructing = async (on: boolean) => {
      await go(page, `/admin/roster/${who.id}`);
      await page.getByRole("button", { name: "Edit" }).click();
      const box = sheet(page).getByRole("checkbox", { name: "Instructing at this event" });
      if (on) await box.check();
      else await box.uncheck();
      await sheet(page).getByRole("button", { name: "Save changes" }).click();
      await expect(toast(page, /^Saved/)).toBeVisible();
    };
    try {
      await setInstructing(true);
      expect(val(`select is_instructor from memberships where user_id = '${who.id}'`), "their standing role in the region is unchanged").toBe("f");
      await go(page, "/admin/instructors");
      const select = page.getByLabel(`Instructor for ${student.name}`);
      await select.selectOption((await select.locator("option", { hasText: who.name }).getAttribute("value"))!);
      await expect(toast(page, /^Paired, and both have been told/)).toBeVisible();

      const theirs = await asEmail(who.email);
      await theirs.goto("/instructor");
      await expect(theirs.getByRole("heading", { level: 1, name: "My students" })).toBeVisible();
      await expect(theirs.getByRole("main").getByRole("link", { name: new RegExp(`^${student.name}`) })).toBeVisible();

      // Importing the registration export again, where they are a plain White driver, does not undo the
      // tick made in the app, so the student keeps their instructor.
      await go(page, "/admin/roster");
      await page.getByRole("button", { name: "Import" }).click();
      const panel = sheet(page);
      const csv = ["First Name,Last Name,Email,Run Group,Status", `${who.first},${who.last},${who.email},White,Confirmed`].join("\r\n");
      await panel.getByLabel("Export file (.csv or .xls)").setInputFiles({ name: "clubregistration-export.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
      await panel.getByRole("button", { name: "Preview import" }).click();
      await panel.getByRole("button", { name: "Import 1 person" }).click();
      await expect(panel.getByText("Import finished")).toBeVisible();
      await page.keyboard.press("Escape");
      expect(val(`select is_instructor from registrations where id = '${who.regId}'`), "instructing at this event, after the re-import").toBe("t");
      expect(val(`select instructor_id from instructor_assignments where event_id = '${e.id}' and student_id = '${student.id}'`), "the student's instructor, after the re-import").toBe(who.id);
    } finally {
      // Stop them instructing (which ends the pairing), and give the student their instructor back.
      await setInstructing(false);
      if (was) {
        await go(page, "/admin/instructors");
        await page.getByLabel(`Instructor for ${student.name}`).selectOption(was);
        await expect(toast(page, /^Paired, and both have been told/)).toBeVisible();
      }
      await ctx.close();
    }
  });
});

test.describe("another region's member cannot be pulled onto this roster", () => {
  test("neither Add person nor an import enrols someone who belongs to another region, or writes to their profile", async ({ browser, problems }) => {
    // No screen can create a second region, so this test writes one, with one member, straight into the
    // sandbox's database, and removes both afterwards.
    const org = `uat-region-${T}`;
    const them = { id: `uat-elsewhere-${T}`, email: `uat-elsewhere-${T}@example.com` };
    sql(`insert into organizations (id, slug, name, short_name, settings) select '${org}', '${org}', 'UAT Other Region', 'UATOR', settings from organizations limit 1`);
    sql(`insert into users (id, email, first_name, last_name) values ('${them.id}', '${them.email}', 'Elsie', 'Where')`);
    sql(`insert into memberships (id, org_id, user_id) values ('uat-m-${T}', '${org}', '${them.id}')`);
    const enrolled = () => count(`select count(*) from memberships where user_id = '${them.id}' and org_id <> '${org}'`) + count(`select count(*) from registrations where user_id = '${them.id}'`);
    const { ctx, page } = await office(browser, problems);
    try {
      // By hand: Add person with their address.
      await go(page, "/admin/roster");
      await page.getByRole("button", { name: "Add person" }).click();
      const form = sheet(page);
      await form.getByLabel("First name").fill("Elsie");
      await form.getByLabel("Last name").fill("Where");
      await form.getByLabel("Email").fill(them.email);
      await form.getByLabel("Run group").selectOption({ label: "White" });
      await form.getByRole("button", { name: "Add to roster" }).click();
      await expect(form.getByText(/^Someone with that email address already belongs to another region, so they cannot be added here from the roster\./)).toBeVisible();
      expect(enrolled(), "memberships or registrations made for them here").toBe(0);
      await page.keyboard.press("Escape");

      // By file: the preview says they will be left out, and the import leaves them and their profile alone.
      await page.getByRole("button", { name: "Import" }).click();
      const panel = sheet(page);
      const csv = ["First Name,Last Name,Email,Run Group,Status,Phone", `Elsie,Where,${them.email},White,Confirmed,(912) 555-0199`].join("\r\n");
      await panel.getByLabel("Export file (.csv or .xls)").setInputFiles({ name: "clubregistration-export.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
      await panel.getByRole("button", { name: "Preview import" }).click();
      await expect(panel.getByText("1 person belongs to another region and will be left out")).toBeVisible();
      await expect(panel).toContainText("Elsie Where");
      const go_ = panel.getByRole("button", { name: /^Import \d+ (person|people)$/ });
      await expect(go_).toBeDisabled();
      expect(enrolled()).toBe(0);
      expect(val(`select coalesce(phone, '') from users where id = '${them.id}'`), "their phone number").toBe("");
    } finally {
      sql(`delete from registrations where user_id = '${them.id}'`);
      sql(`delete from memberships where user_id = '${them.id}'`);
      sql(`delete from users where id = '${them.id}'`);
      sql(`delete from organizations where id = '${org}'`);
      await ctx.close();
    }
  });
});

test.describe("an instructor who is away for a day", () => {
  test("is flagged for a student who drives that day, and is not chosen by Pair the rest for me", async ({ browser, problems }) => {
    const e = event();
    const sunday = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", weekday: "long" }).format(new Date(`${e.end}T12:00:00Z`));
    // An instructor with no students, and a Green driver who comes both days.
    const [inst] = sql(`select u.id, u.first_name || ' ' || u.last_name from registrations r join users u on u.id = r.user_id
                         where r.event_id = '${e.id}' and r.is_instructor and r.status <> 'cancelled' and r.attends_day1 and r.attends_day2
                           and u.email not in (${inList(SAMPLE)})
                           and not exists (select 1 from instructor_assignments a where a.event_id = r.event_id and a.instructor_id = u.id)
                         order by u.last_name limit 1`);
    expect(inst, "an instructor with no students").toBeTruthy();
    const [instId, instName] = inst;
    const student = drivers("g.key = 'green' and r.attends_day1 and r.attends_day2", "u.last_name, u.first_name")[0];
    expect(student, "a Green driver who comes both days").toBeTruthy();
    const was = val(`select instructor_id from instructor_assignments where event_id = '${e.id}' and student_id = '${student.id}'`);
    const instructorOf = () => val(`select instructor_id from instructor_assignments where event_id = '${e.id}' and student_id = '${student.id}'`);

    const { ctx, page } = await office(browser, problems);
    const attend = async (which: "both" | "day1") => {
      await go(page, `/admin/roster/${instId}`);
      await page.getByRole("button", { name: "Edit" }).click();
      await sheet(page).getByLabel("Attending").selectOption(which);
      await sheet(page).getByRole("button", { name: "Save changes" }).click();
      await expect(toast(page, /^Saved/)).toBeVisible();
    };
    const select = () => page.getByLabel(`Instructor for ${student.name}`);
    try {
      await attend("day1");
      await go(page, "/admin/instructors");
      // The picker says so before anyone chooses.
      await expect(select().locator("option", { hasText: instName })).toContainText("not here Sun");

      // Left to the app, the student is not given that instructor.
      await select().selectOption({ label: "No instructor" });
      await expect(toast(page, /^Pairing removed/)).toBeVisible();
      await page.getByRole("button", { name: "Pair the rest for me" }).click();
      await expect(toast(page, /paired|still need an instructor/)).toBeVisible();
      expect(instructorOf(), "the instructor chosen automatically").not.toBe(instId);

      // Chosen by hand it is allowed, and flagged: in the confirmation, on the instructor's card and at the top.
      await go(page, "/admin/instructors");
      await select().selectOption(instId);
      const warning = new RegExp(`Not at the event on ${sunday}, when ${student.name} is on track: Sun `);
      await expect(toast(page, new RegExp(`^Paired, and both have been told\\. Check this: Not at the event on ${sunday}, when ${student.name} is on track`))).toBeVisible();
      await expect(page.getByRole("main").getByRole("listitem").filter({ has: page.getByRole("link", { name: instName, exact: true }) })).toContainText(warning);
      await expect(page.getByRole("main").getByRole("listitem").filter({ hasText: `${instName}:` })).toContainText(warning);
    } finally {
      await attend("both");
      await go(page, "/admin/instructors");
      await select().selectOption(was ? was : { label: "No instructor" });
      await expect(toast(page, /^Paired|^Pairing removed|^Already paired/)).toBeVisible();
      await ctx.close();
    }
  });
});

test.describe("a draft event is the administrators' business only", () => {
  test("drivers are not moved onto a draft once the published event is over, and neither its schedule nor an announcement alerts its roster", async ({ browser, problems, page }) => {
    const e = event();
    const DRAFT = `UAT ${T} next season`;
    const plus = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
    const draftId = () => val(`select id from events where name = '${q(DRAFT)}'`);
    const card = (p: Page, name: string) => p.getByRole("listitem").filter({ has: p.getByText(name, { exact: true }) }).filter({ visible: true });
    // A driver who will be on the draft's roster, so its schedule has someone it could alert.
    const driver = drivers("r.status = 'confirmed'", "u.last_name, u.first_name")[0];
    const { ctx, page: admin } = await office(browser, problems);
    const TEAM = `UAT ${T} team note`;
    const teamNotes = () => count(`select count(*) from announcements where title = '${q(TEAM)}'`);
    const sendButton = admin.getByRole("button", { name: /^Send to/ });
    try {
      // While the season's event is published an announcement goes out as usual. The request is kept,
      // to be sent again when the event in focus is one whose roster must not be told anything.
      await go(admin, "/admin/announcements");
      await expect(admin.getByRole("main")).toContainText(`Goes to the roster of ${e.name}.`);
      await admin.getByLabel("Title").fill(TEAM);
      await admin.getByRole("textbox", { name: "Message" }).fill("For the event team.");
      await pick(admin.getByRole("radio", { name: /^Administrators/ }));
      const usual: Captured = await captureAction(admin, () => sendButton.click());
      await expect(toast(admin, /^Sent to \d+ (person|people)$/)).toBeVisible();
      expect(teamNotes()).toBe(1);

      // The season's event is over, and the administrators have started on the next one.
      await go(admin, "/admin/events");
      await card(admin, e.name).getByRole("button", { name: "Edit" }).click();
      await sheet(admin).getByLabel("Status").selectOption({ label: "Completed" });
      await sheet(admin).getByRole("button", { name: "Save event" }).click();
      await expect(sheet(admin)).toHaveCount(0);
      expect(val(`select status from events where id = '${e.id}'`)).toBe("completed");

      // A finished event's roster is history: the composer gives way to the reason, and the same
      // request sent straight to the server is refused. (With no event coming up, the one in focus is
      // the latest finished one, which need not be the season's.)
      await go(admin, "/admin/announcements");
      await expect(admin.getByRole("main")).toContainText(/ is finished\s*Announcements to its roster are closed\./);
      await expect(sendButton).toHaveCount(0);
      expect(await (await replay(admin, usual)).text(), "the answer to an announcement for a finished event").toContain("is finished");
      expect(teamNotes(), "announcements sent for a finished event").toBe(1);

      await go(admin, "/admin/events");
      await admin.getByRole("button", { name: "New event" }).click();
      const form = sheet(admin);
      await expect(form.getByLabel("Status")).toHaveValue("draft");
      await form.getByLabel("Name").fill(DRAFT);
      await form.getByLabel("Track").selectOption({ label: "Roebling Road Raceway" });
      const from = form.getByLabel("Start from another event's schedule");
      await from.selectOption((await from.locator("option", { hasText: e.name }).first().getAttribute("value"))!);
      await form.getByLabel("First day").fill(plus(e.end, 90));
      await form.getByLabel("Last day").fill(plus(e.end, 91));
      await form.getByRole("button", { name: "Create event" }).click();
      await expect(toast(admin, `${DRAFT} created. You are now working on it.`)).toBeVisible();
      expect(val(`select status from events where id = '${draftId()}'`)).toBe("draft");
      expect(count(`select count(*) from schedule_items where event_id = '${draftId()}'`), "items copied into the draft's schedule").toBeGreaterThan(0);

      // A driver still gets an event that has been published, never the draft: not on Now, Schedule or their profile.
      await signIn(page, "owen");
      for (const path of ["/home", "/schedule", "/me/waivers", "/me/tech"]) {
        await go(page, path);
        await expect(page.locator("body"), `${path} for a driver`).not.toContainText(DRAFT);
      }

      // The administrator puts a driver on the draft's roster and cancels a session that is for every driver.
      await go(admin, "/admin/roster");
      await admin.getByRole("button", { name: "Add person" }).click();
      const add = sheet(admin);
      await add.getByLabel("First name").fill(driver.first);
      await add.getByLabel("Last name").fill(driver.last);
      await add.getByLabel("Email").fill(driver.email);
      await add.getByLabel("Run group").selectOption({ label: driver.group });
      await add.getByRole("button", { name: "Add to roster" }).click();
      await expect(toast(admin, `${driver.name} added to the roster`)).toBeVisible();
      expect(count(`select count(*) from registrations where event_id = '${draftId()}' and user_id = '${driver.id}'`)).toBe(1);

      // Shortening the draft to one day would strand the second day's sessions, so it is refused.
      await go(admin, "/admin/events");
      await card(admin, DRAFT).getByRole("button", { name: "Edit" }).click();
      await sheet(admin).getByLabel("Last day").fill(plus(e.end, 90));
      await sheet(admin).getByRole("button", { name: "Save event" }).click();
      await expect(sheet(admin).getByText(/^\d+ schedule items are on \w+day, which the new dates leave out\. Move or delete them in the schedule editor first, then change the dates\.$/)).toBeVisible();
      expect(val(`select end_date from events where id = '${draftId()}'`), "the draft's last day").toBe(plus(e.end, 91));
      await admin.keyboard.press("Escape");

      // With a driver on its roster, the draft still cannot be announced to.
      await go(admin, "/admin/announcements");
      await expect(admin.getByRole("main")).toContainText(`${DRAFT} is still a draft`);
      await expect(admin.getByRole("main")).toContainText("Publish the event first.");
      await expect(admin.getByRole("main").getByRole("link", { name: "Open Events and history" })).toHaveAttribute("href", "/admin/events");
      await expect(sendButton).toHaveCount(0);
      expect(await (await replay(admin, usual)).text(), "the answer to an announcement for a draft").toContain("is still a draft");
      expect(teamNotes(), "announcements sent while a draft was in focus").toBe(1);

      const live = async () => ((await (await page.context().request.get("/api/live")).json()) as { v: number }).v;
      const versionBefore = await live();

      await go(admin, "/admin/schedule");
      await expect(admin.getByText("This event is a draft")).toBeVisible();
      // The editor does not offer an alert it would not send.
      await admin.getByRole("button", { name: "Add item" }).click();
      await expect(sheet(admin)).toContainText("Nobody is alerted about this change, because the event is not published.");
      await expect(sheet(admin).getByRole("checkbox", { name: NOTIFY })).toHaveCount(0);
      await admin.keyboard.press("Escape");
      const meeting = admin.getByRole("listitem").filter({ hasText: "Drivers meeting" }).filter({ visible: true }).first();
      await meeting.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(meeting.getByText("Cancelled", { exact: true })).toBeVisible();
      expect(count(`select count(*) from announcements where event_id = '${draftId()}'`), "announcements about the draft").toBe(0);
      expect(count(`select count(*) from notifications where event_id = '${draftId()}'`), "alerts about the draft").toBe(0);
      // Nor does a driver's open app reload for it: the version it watches is its own event's.
      expect(await live(), "the schedule version a driver's app is watching").toBe(versionBefore);

      // Both events published: the season's is the current one again, and the administrator is still
      // looking at next season's. Its roster can be told things now, but only on purpose.
      sql(`update events set status = 'published' where id in ('${e.id}', '${draftId()}')`);
      const NEXT = `UAT ${T} next season: save the date`;
      await go(admin, "/admin/announcements");
      await expect(admin.getByRole("main")).toContainText(`Goes to the roster of ${DRAFT}.`);
      await admin.getByLabel("Title").fill(NEXT);
      await admin.getByRole("textbox", { name: "Message" }).fill("Registration opens in the spring.");
      await expect(sendButton).toHaveText("Send to 1 person");
      await expect(sendButton, "Send, before the box is ticked").toBeDisabled();
      await admin.getByRole("checkbox", { name: `${DRAFT} is not the current event. Send this to its roster anyway.` }).check();
      const meant: Captured = await captureAction(admin, () => sendButton.click());
      await expect(toast(admin, "Sent to 1 person")).toBeVisible();
      // It went to that event's one driver, and to nobody at the current event.
      expect(sql(`select user_id from notifications where event_id = '${draftId()}'`).map((r) => r[0]), "who was told").toEqual([driver.id]);
      expect(count(`select count(*) from announcements where title = '${q(NEXT)}' and event_id = '${draftId()}'`)).toBe(1);

      // The same request without the tick is refused by the server, not only by the button.
      const body = meant.body.toString("latin1");
      expect(body, "the recorded request carries the tick").toContain('otherEvent"');
      const unticked: Captured = { ...meant, body: Buffer.from(body.split('otherEvent"').join('xtherEvent"'), "latin1") };
      expect(await (await replay(admin, unticked)).text(), "the answer to an unconfirmed announcement").toContain("is not the current event");
      // And a page that was showing the season's roster cannot send to this one's by accident.
      expect(await (await replay(admin, usual)).text(), "the answer to a page showing another event").toContain("check who the message is for");
      expect(count(`select count(*) from announcements where title = '${q(NEXT)}'`), "copies of the announcement").toBe(1);
      expect(teamNotes(), "copies of the first announcement").toBe(1);
    } finally {
      // The season's event is put back as it was, and next season's is a draft again. It is left for the sandbox to throw away.
      sql(`update events set status = 'published' where id = '${e.id}'`);
      sql(`update events set status = 'draft' where name = '${q(DRAFT)}'`);
      await ctx.close();
    }
  });
});

test.describe("someone who belongs to two regions", () => {
  test("the live-update check follows the region their screens show, whichever row the database reads first", async ({ page }) => {
    // No screen can create a second region, so this test writes one straight into the sandbox's database:
    // a copy of the region, a second membership for a sample driver, and a published event with a
    // schedule version of its own. All three are removed afterwards.
    const e = event();
    const home = val(`select org_id from events where id = '${e.id}'`);
    const owen = val(`select id from users where email = '${PEOPLE.owen.email}'`);
    const ORG = `uat-org-${T}`, MEM = `uat-mem-${T}`, EV = `uat-event-${T}`;
    const over = (o: Record<string, unknown>) => `'${q(JSON.stringify(o))}'::jsonb`;
    const version = (id: string) => count(`select schedule_version from events where id = '${id}'`);
    const live = async () => ((await (await page.context().request.get("/api/live")).json()) as { v: number }).v;
    try {
      sql(`insert into organizations select (jsonb_populate_record(o, ${over({ id: ORG, slug: `uat-${T}`, name: `UAT ${T} other region` })})).* from organizations o where o.id = '${home}'`);
      sql(`insert into memberships select (jsonb_populate_record(m, ${over({ id: MEM, org_id: ORG })})).* from memberships m where m.user_id = '${owen}' and m.org_id = '${home}'`);
      sql(`update memberships set created_at = now() where id = '${MEM}'`);
      sql(`insert into events select (jsonb_populate_record(v, ${over({ id: EV, org_id: ORG, slug: `uat-${T}`, name: `UAT ${T} other region's event`, status: "published", schedule_version: 900001 })})).* from events v where v.id = '${e.id}'`);
      expect(version(EV)).not.toBe(version(e.id));

      // Joined second, the other region is not the one this person acts in.
      await signIn(page, "owen");
      await expect(page.locator("body"), "the event on this person's screens").toContainText(e.name);
      expect(await live(), "the version watched, with the second region joined later").toBe(version(e.id));
      // Rewriting the first membership moves its row after the other one in the table. The answer must not change with it.
      sql(`update memberships set experience = experience where user_id = '${owen}' and org_id = '${home}'`);
      expect(await live(), "the version watched, after the first membership's row moved").toBe(version(e.id));
      // A change to the other region's schedule is nothing to this person's app.
      sql(`update events set schedule_version = schedule_version + 1 where id = '${EV}'`);
      expect(await live(), "the version watched, after the other region's schedule changed").toBe(version(e.id));

      // The rule is the region joined first, not the order of the rows: were the other region the
      // earlier one, the check would follow it, as the screens would.
      sql(`update memberships set created_at = '2000-01-01' where id = '${MEM}'`);
      expect(await live(), "the version watched, were the other region joined first").toBe(version(EV));
    } finally {
      sql(`delete from events where id = '${EV}'`);
      sql(`delete from memberships where id = '${MEM}'`);
      sql(`delete from organizations where id = '${ORG}'`);
    }
  });
});

test.describe("hardening that has no screen of its own", () => {
  test("every page forbids framing and sniffing, and the shop's page never passes its address on", async ({ page }) => {
    const login = await page.context().request.get("/login");
    const h = login.headers();
    expect(h["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["x-content-type-options"]).toBe("nosniff");
    expect(h["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(h["strict-transport-security"]).toContain("max-age=");
    expect(h["permissions-policy"]).toContain("camera=()");
    // The shop's link is its credential and sits in the address.
    const shop = await page.context().request.get("/tech/not-a-real-link");
    expect(shop.headers()["referrer-policy"]).toBe("no-referrer");
    expect(shop.headers()["x-frame-options"]).toBe("DENY");
  });

  test("an instructor's schedule counts a student only on the days that student attends", () => {
    const SAT = "2026-11-21";
    const SUN = "2026-11-22";
    const session = (day: string) => ({ id: day, day, startMin: 600, endMin: 625, kind: "track", title: "Green", location: null, audience: "groups", groupIds: ["green"], groupParts: {}, note: null, cancelled: false, movedFromDay: null, movedFromMin: null });
    const lens = (days?: string[]) => ({ groupId: "red", solo: true, instructing: true, students: [{ groupId: "green", solo: false, firstName: "Holly", days }] });
    // Holly comes on Saturday only: her instructor has her session on Saturday and nothing of hers on Sunday.
    expect(relevance(session(SAT), lens([SAT]))).toBe("student");
    expect(relevance(session(SUN), lens([SAT]))).toBeNull();
    expect(studentsIn(session(SAT), lens([SAT]))).toBe("Holly");
    // With no days given, the student counts every day, as before.
    expect(relevance(session(SUN), lens())).toBe("student");
  });

  test("deleting a session that has yet to run tells the people in it, as cancelling it would", async ({ browser, problems }) => {
    const e = event();
    const note = `UAT ${T} deleted session`;
    const { ctx, page } = await office(browser, problems);
    // Late on the last day, so on any day the tests run it has not happened yet or is today's last item.
    await go(page, `/admin/schedule?day=${e.end}`);
    await page.getByRole("button", { name: "Add item" }).click();
    const form = sheet(page);
    await form.getByLabel("Starts").fill("23:30");
    await form.getByLabel("Ends").fill("23:50");
    await pick(form.getByRole("checkbox", { name: "Black", exact: true }));
    await form.getByLabel("Note").fill(note);
    await form.getByRole("checkbox", { name: NOTIFY }).uncheck();
    await form.getByRole("button", { name: "Add to schedule" }).click();
    await expect(toast(page, "Added to the schedule")).toBeVisible();

    await page.getByRole("listitem").filter({ hasText: note }).filter({ visible: true }).getByRole("button", { name: /^Edit / }).click();
    await sheet(page).getByRole("button", { name: "Delete" }).click();
    await expect(toast(page, "Removed from the schedule and announced")).toBeVisible();
    expect(count(`select count(*) from schedule_items where event_id = '${e.id}' and note = '${q(note)}'`)).toBe(0);
    // Black's drivers who are there that day are told, and nobody else.
    const told = sentAlert("Cancelled: Black, 11:30 PM", "11:30 PM Black session will not run.");
    expect(told, "an alert about the deleted session").not.toBeNull();
    expect(told!.to).toEqual(audience("g.key = 'black' and r.attends_day2"));
    await ctx.close();
  });
});

