import jwt from "jsonwebtoken";
import { prisma } from "../../utils/database";
import { api, resetDb, createUser, createApiKey, createProject, disconnect } from "../../test/helpers";
import { addDays, defaultInvoiceNumber, invoiceLines, periodEndLabel, periodStartLabel } from "../../services/invoices";
import { cleanBlock } from "../../services/text";

beforeEach(resetDb);
afterAll(disconnect);

// A fixed past week (Mon 2026-03-02), so "now" never clips the data.
const D = (day: number, h: number, m = 0) => new Date(Date.UTC(2026, 2, day, h, m)).toISOString();
const WEEK = { startDate: "2026-03-01T00:00:00Z", endDate: "2026-03-08T00:00:00Z", timezone: "UTC" };

async function seed() {
  const { user, auth } = await createUser({ name: "Ada Dev", email: `ada-${Date.now()}@test.dev`, defaultHourlyRate: 100 });
  const key = await createApiKey(user.id, { name: "Claude Code" });
  const acme = await createProject(user.id, { name: "Acme", hourlyRate: 100 });
  const globex = await createProject(user.id, { name: "Globex", hourlyRate: 80 });

  const mk = async (desc: string, from: string, to: string, projectId: string, ai: boolean) => {
    const start = await api()
      .post("/timers")
      .set(ai ? key.auth : auth)
      .send({ description: desc, projectId, sessionKey: `${desc}-${from}` });
    const timerId = start.body.timer.id;
    await prisma.timeEntry.updateMany({
      where: { timerId },
      data: {
        startTime: new Date(from),
        endTime: new Date(to),
        isRunning: false,
        duration: (new Date(to).getTime() - new Date(from).getTime()) / 1000,
      },
    });
    await prisma.timer.update({ where: { id: timerId }, data: { status: "stopped", startedAt: new Date(from) } });
    return timerId;
  };
  // Acme, Monday: agents A 9:00–10:30 and B 9:30–10:00 in parallel (billed once: 1.5 h), review 11:00–11:30.
  const a = await mk("Agent A: pagination", D(2, 9), D(2, 10, 30), acme.id, true);
  await mk("Agent B: tests", D(2, 9, 30), D(2, 10), acme.id, true);
  await mk("Code review", D(2, 11), D(2, 11, 30), acme.id, false);
  // Acme, Wednesday: one agent, 2 h.
  await mk("Agent C: docs", D(4, 14), D(4, 16), acme.id, true);
  // Globex, Tuesday: 1 h.
  await mk("Globex agent", D(3, 9), D(3, 10), globex.id, true);
  return { user, auth, key, acme, globex, timerA: a };
}

const issue = (auth: Record<string, string>, body: Record<string, unknown>) => api().post("/invoices").set(auth).send(body);
const auth = (user: { id: string; email: string }) => ({
  Authorization: `Bearer ${jwt.sign({ userId: user.id, email: user.email }, process.env.JWT_SECRET as string, { expiresIn: "1h" })}`,
});

describe("period labels", () => {
  it("say a whole day by its date, even where the day starts at 01:00 (daylight saving at midnight)", () => {
    // Santiago, 2026-09-06: clocks jump from 00:00 to 01:00, so that day starts at 04:00Z.
    const sep6 = new Date("2026-09-06T04:00:00Z");
    expect(periodEndLabel(sep6, "America/Santiago")).toBe("2026-09-05");
    expect(periodStartLabel(sep6, "America/Santiago")).toBe("2026-09-06");
    expect(periodEndLabel(new Date("2026-03-08T00:00:00Z"), "UTC")).toBe("2026-03-07");
    expect(periodEndLabel(new Date("2026-03-08T15:30:00Z"), "UTC")).toBe("2026-03-08 15:30");
    expect(periodStartLabel(new Date("2026-03-08T15:30:00Z"), "UTC")).toBe("2026-03-08 15:30");
  });
});

describe("invoiceLines", () => {
  const sheetOf = (lines: Array<Record<string, unknown>>) =>
    ({ lines, totals: {} } as unknown as Parameters<typeof invoiceLines>[0]);
  const line = (description: string, extra: Record<string, unknown> = {}) => ({
    date: "2026-03-02", description, kind: "agent", agent: null, task: null, timerId: null, entryIds: [],
    trackedSeconds: 1, billedSeconds: 1, rate: 100, amount: 0.03, notes: [], ...extra,
  });

  it("names a row after its distinct descriptions, cut at the row's length", () => {
    const [row] = invoiceLines(sheetOf([line("Fix login"), line("Fix login"), line("Docs", { task: "Release" })]), "USD");
    expect(row.description).toBe("Fix login; Docs · Release");
    expect(row.billedSeconds).toBe(3);
    const [long] = invoiceLines(sheetOf(Array.from({ length: 100 }, (_, i) => line(`Task number ${i}`))), "USD");
    expect(long.description.length).toBeLessThanOrEqual(300);
    expect(long.description.endsWith("…")).toBe(true);
    expect(long.description.startsWith("Task number 0; Task number 1; ")).toBe(true);
  });

  it("stays fast with tens of thousands of distinct descriptions in one row", () => {
    const lines = Array.from({ length: 50_000 }, (_, i) => line(`${"x".repeat(1_900)} ${i}`));
    const t0 = Date.now();
    const [row] = invoiceLines(sheetOf(lines), "USD");
    expect(Date.now() - t0).toBeLessThan(500);
    expect(row.billedSeconds).toBe(50_000);
    expect(row.amount).toBe(1500);
  });
});

describe("POST /invoices", () => {
  it("refuses a number with invisible or control characters, so no two numbers look the same", async () => {
    const { auth, acme, globex } = await seed();
    expect((await issue(auth, { projectId: acme.id, ...WEEK, number: "INV-0001" })).status).toBe(201);
    for (const number of ["INV-0001\u200b", "INV-\u20600001", "INV\u0001-9", "INV-\u202e1000", "INV-0001\u3164", "INV-0001\u2800", "INV-00\u00ad01"]) {
      const res = await issue(auth, { projectId: globex.id, ...WEEK, number });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/letters, digits, punctuation/);
    }
    // Compatibility forms count as the same number.
    expect((await issue(auth, { projectId: globex.id, ...WEEK, number: "ＩＮＶ-0001" })).status).toBe(409);
    expect((await issue(auth, { projectId: globex.id, ...WEEK, number: "Acme 2026/7 · é" })).status).toBe(201);
  });

  it("keeps a number as typed and accepts letters with marks", async () => {
    const { auth, acme, globex } = await seed();
    const a = await issue(auth, { projectId: acme.id, ...WEEK, number: "Factura Nº 0001" });
    expect(a.status).toBe(201);
    expect(a.body.invoice.number).toBe("Factura Nº 0001");
    // Its look-alike ("No" for "Nº") is the same number.
    expect((await issue(auth, { projectId: globex.id, ...WEEK, number: "Factura No 0001" })).status).toBe(409);
    const b = await issue(auth, { projectId: globex.id, ...WEEK, number: "चालान-1" });
    expect(b.status).toBe(201);
    expect(b.body.invoice.number).toBe("चालान-1");
  });

  it("counts any dash as a hyphen, for typed and default numbers alike", async () => {
    const { auth, acme, globex, user } = await seed();
    // Typed ahead of the sequence with a non-breaking hyphen: default
    // numbering continues after it, and still does once it's deleted.
    const typed = await issue(auth, { projectId: acme.id, ...WEEK, number: "INV\u20110002" });
    expect(typed.status).toBe(201);
    expect((await api().delete(`/invoices/${typed.body.invoice.id}`).set(auth)).status).toBe(204);
    const next = await issue(auth, { projectId: globex.id, ...WEEK });
    expect(next.status).toBe(201);
    expect(next.body.invoice.number).toBe("INV-0003");
    // A plain or minus-sign look-alike of a taken number is taken.
    const p = await createProject(user.id, { name: "Third", hourlyRate: 50 });
    await prisma.timeEntry.create({ data: { userId: user.id, projectId: p.id, startTime: new Date(D(5, 9)), endTime: new Date(D(5, 10)), duration: 3600, isRunning: false, hourlyRateSnapshot: 50 } });
    expect((await issue(auth, { projectId: p.id, ...WEEK, number: "INV\u22120003" })).status).toBe(409);
    expect((await issue(auth, { projectId: p.id, ...WEEK, number: "INV\u20100003" })).status).toBe(409);
  });

  it("won't restore a void invoice over a newer one for its period, even once the project is deleted", async () => {
    const { auth, acme } = await seed();
    const first = await issue(auth, { projectId: acme.id, ...WEEK });
    expect((await api().patch(`/invoices/${first.body.invoice.id}`).set(auth).send({ status: "void" })).status).toBe(200);
    expect((await issue(auth, { projectId: acme.id, ...WEEK })).status).toBe(201);
    expect((await api().delete(`/projects/${acme.id}`).set(auth)).status).toBe(200);
    const restore = await api().patch(`/invoices/${first.body.invoice.id}`).set(auth).send({ status: "issued" });
    expect(restore.status).toBe(409);
    expect(restore.body.code).toBe("invoice_overlap");
    expect((await api().patch(`/invoices/${first.body.invoice.id}`).set(auth).send({ status: "issued", allowOverlap: true })).status).toBe(200);
  });

  it("still won't when the project was renamed between the two invoices", async () => {
    const { auth, acme } = await seed();
    const first = await issue(auth, { projectId: acme.id, ...WEEK });
    expect((await api().patch(`/invoices/${first.body.invoice.id}`).set(auth).send({ status: "void" })).status).toBe(200);
    expect((await api().put(`/projects/${acme.id}`).set(auth).send({ name: "Acme Inc" })).status).toBe(200);
    expect((await issue(auth, { projectId: acme.id, ...WEEK })).status).toBe(201);
    expect((await api().delete(`/projects/${acme.id}`).set(auth)).status).toBe(200);
    const restore = await api().patch(`/invoices/${first.body.invoice.id}`).set(auth).send({ status: "issued" });
    expect(restore.status).toBe(409);
    expect(restore.body.code).toBe("invoice_overlap");
  });

  it("refuses an invoice of more than 1,000 rows", async () => {
    const { user, auth } = await seed();
    const p = await createProject(user.id, { name: "Rates", hourlyRate: 1 });
    const day = Date.parse(D(6, 0));
    await prisma.timeEntry.createMany({
      data: Array.from({ length: 1_001 }, (_, i) => ({
        userId: user.id, projectId: p.id, isRunning: false, duration: 60, hourlyRateSnapshot: 10 + i,
        startTime: new Date(day + i * 60_000), endTime: new Date(day + (i + 1) * 60_000),
      })),
    });
    const res = await issue(auth, { projectId: p.id, ...WEEK });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invoice_too_long");
  });

  it("issues an invoice: rows per day and rate, the timesheet's total, the next number, due in 14 days", async () => {
    const { user, auth, acme } = await seed();
    const res = await issue(auth, { projectId: acme.id, ...WEEK });
    expect(res.status).toBe(201);
    const inv = res.body.invoice;
    expect(inv).toMatchObject({
      number: "INV-0001",
      sequence: 1,
      currency: "USD",
      projectName: "Acme",
      billTo: "Acme",
      fromDetails: `Ada Dev\n${user.email}`,
      status: "issued",
      billedSeconds: 4 * 3600,
      total: 400,
      periodStart: "2026-03-01T00:00:00.000Z",
      periodEnd: "2026-03-08T00:00:00.000Z",
    });
    const today = new Date().toISOString().slice(0, 10);
    expect(inv.issueDate).toBe(today);
    expect(inv.dueDate).toBe(addDays(today, 14));
    // Monday's parallel agents and the review are one row (same rate); Wednesday is another.
    expect(inv.lines).toEqual([
      {
        date: "2026-03-02",
        description: "Agent A: pagination; Code review",
        kind: "mixed",
        billedSeconds: 2 * 3600,
        rate: 100,
        amount: 200,
      },
      { date: "2026-03-04", description: "Agent C: docs", kind: "agent", billedSeconds: 2 * 3600, rate: 100, amount: 200 },
    ]);
    expect(inv.lines.reduce((s: number, l: { amount: number }) => s + l.amount, 0)).toBe(inv.total);
    expect(inv.disclosure.join(" ")).toMatch(/overlapping time is billed once/);

    const second = await issue(auth, { projectId: acme.id, startDate: "2026-03-08T00:00:00Z", endDate: "2026-03-15T00:00:00Z" });
    // Nothing billable that week.
    expect(second.status).toBe(400);
    expect(second.body.code).toBe("invoice_empty");
    const globex = await prisma.project.findFirstOrThrow({ where: { name: "Globex", userId: user.id } });
    const g = await issue(auth, { projectId: globex.id, ...WEEK, dueDays: 0 });
    expect(g.body.invoice).toMatchObject({ number: "INV-0002", sequence: 2, total: 80, dueDate: today });
  });

  it("never changes once issued: later edits to entries, rates and addresses don't reach it", async () => {
    const { auth, acme, timerA } = await seed();
    const inv = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    await prisma.timeEntry.updateMany({ where: { timerId: timerA }, data: { endTime: new Date(D(2, 12)) } });
    await api().put(`/projects/${acme.id}`).set(auth).send({ hourlyRate: 500, billTo: "Acme Corp\nSomewhere 1" });
    await api().put("/invoices/settings").set(auth).send({ invoiceDetails: "Someone else" });
    const again = await api().get(`/invoices/${inv.id}`).set(auth);
    expect(again.status).toBe(200);
    expect(again.body.invoice).toEqual(inv);
  });

  it("refuses a period another invoice for the project already bills, unless told to or it's void", async () => {
    const { auth, acme, globex } = await seed();
    const first = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    const overlapping = await issue(auth, { projectId: acme.id, startDate: "2026-03-04T00:00:00Z", endDate: "2026-03-05T00:00:00Z" });
    expect(overlapping.status).toBe(409);
    expect(overlapping.body.code).toBe("invoice_overlap");
    expect(overlapping.body.error).toMatch(/INV-0001 already bills Acme for 2026-03-01 to 2026-03-07/);
    // Another client's invoice is no conflict.
    expect((await issue(auth, { projectId: globex.id, ...WEEK })).status).toBe(201);
    // Asked for explicitly: issued.
    const twice = await issue(auth, {
      projectId: acme.id,
      startDate: "2026-03-04T00:00:00Z",
      endDate: "2026-03-05T00:00:00Z",
      allowOverlap: true,
    });
    expect(twice.status).toBe(201);
    expect(twice.body.invoice.total).toBe(200);
    // Voided invoices don't count.
    await api().patch(`/invoices/${first.id}`).set(auth).send({ status: "void" });
    await api().patch(`/invoices/${twice.body.invoice.id}`).set(auth).send({ status: "void" });
    expect((await issue(auth, { projectId: acme.id, ...WEEK })).status).toBe(201);
  });

  it("continues where an earlier invoice for the start of the period stopped, when asked to", async () => {
    const { auth, acme } = await seed();
    // "This week so far", issued Wednesday noon: Monday's 2 h ($200).
    const first = (await issue(auth, { projectId: acme.id, startDate: WEEK.startDate, endDate: "2026-03-04T12:00:00Z" })).body.invoice;
    expect(first.total).toBe(200);
    // Then "last week": refused, saying where to continue from.
    const refused = await issue(auth, { projectId: acme.id, ...WEEK });
    expect(refused.status).toBe(409);
    expect(refused.body.details).toEqual({ continueFrom: "2026-03-04T12:00:00.000Z" });
    expect(refused.body.error).toMatch(/issue it from 2026-03-04 12:00 \(continue\)/);
    // Continued: only Wednesday afternoon's 2 h is left to bill.
    const rest = await issue(auth, { projectId: acme.id, ...WEEK, continue: true });
    expect(rest.status).toBe(201);
    expect(rest.body.invoice).toMatchObject({ periodStart: "2026-03-04T12:00:00.000Z", periodEnd: "2026-03-08T00:00:00.000Z", total: 200 });
    // Nothing left: refused, naming the cutoff with its time.
    const again = await issue(auth, { projectId: acme.id, startDate: WEEK.startDate, endDate: "2026-03-04T12:00:00Z", continue: true });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/INV-0001 already bills Acme for 2026-03-01 to 2026-03-04 12:00/);
    expect(again.body.details).toBeUndefined();
  });

  it("refuses a continuation that would bill less than a minute", async () => {
    const { user, auth } = await seed();
    const p = await createProject(user.id, { name: "Short", hourlyRate: 100 });
    await prisma.timeEntry.create({
      data: { userId: user.id, projectId: p.id, startTime: new Date(D(2, 9)), endTime: new Date(D(2, 10)), duration: 3600, isRunning: false, hourlyRateSnapshot: 100 },
    });
    expect((await issue(auth, { projectId: p.id, startDate: WEEK.startDate, endDate: "2026-03-02T09:59:30Z" })).status).toBe(201);
    const res = await issue(auth, { projectId: p.id, ...WEEK, continue: true });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/Less than a minute has been tracked for Short since 2026-03-02 09:59/);
  });

  it("continues after a chain of earlier invoices, and refuses a gap", async () => {
    const { auth, acme } = await seed();
    // Mon 9–11:30 ($200), Wed 14–16 ($200).
    const a = await issue(auth, { projectId: acme.id, startDate: WEEK.startDate, endDate: "2026-03-02T10:00:00Z" });
    const b = await issue(auth, { projectId: acme.id, startDate: WEEK.startDate, endDate: "2026-03-03T00:00:00Z", continue: true });
    expect([a.body.invoice.total, b.body.invoice.total]).toEqual([100, 100]);
    expect(b.body.invoice.periodStart).toBe("2026-03-02T10:00:00.000Z");
    const c = await issue(auth, { projectId: acme.id, ...WEEK, continue: true });
    expect(c.status).toBe(201);
    expect(c.body.invoice).toMatchObject({ periodStart: "2026-03-03T00:00:00.000Z", total: 200 });
    // An invoice in the middle of a period is no start to continue from.
    const other = await createProject((await prisma.project.findUniqueOrThrow({ where: { id: acme.id } })).userId, { name: "Mid", hourlyRate: 100 });
    await issue(auth, { projectId: other.id, startDate: "2026-03-03T00:00:00Z", endDate: "2026-03-04T00:00:00Z" }); // empty: 400, nothing stored
    const midInvoice = await prisma.invoice.create({
      data: {
        userId: other.userId, projectId: other.id, projectRef: other.id, sequence: 99, number: "MID-1", issueDate: "2026-03-05", periodStart: new Date("2026-03-03T00:00:00Z"),
        periodEnd: new Date("2026-03-04T00:00:00Z"), timezone: "UTC", currency: "USD", projectName: "Mid", fromDetails: "x", billTo: "y",
        lines: [], billedSeconds: 0, total: 0,
      },
    });
    const gap = await issue(auth, { projectId: other.id, ...WEEK, continue: true });
    expect(gap.status).toBe(409);
    expect(gap.body.error).toMatch(/MID-1 already bills Mid/);
    expect(midInvoice.id).toBeTruthy();
  });

  it("doesn't issue a second invoice for the minutes since, when a request for a period that ends now is repeated", async () => {
    const { user, auth, acme } = await seed();
    // A timer running for an hour in the current month.
    const t = await api().post("/timers").set(auth).send({ description: "live", projectId: acme.id });
    await prisma.timeEntry.updateMany({ where: { timerId: t.body.timer.id }, data: { startTime: new Date(Date.now() - 3600_000) } });
    const monthStart = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), 1)).toISOString();
    const nextMonth = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString();
    const body = { projectId: acme.id, startDate: monthStart, endDate: nextMonth };
    expect((await issue(auth, body)).status).toBe(201);
    expect((await issue(auth, body)).status).toBe(409);
    const continued = await issue(auth, { ...body, continue: true });
    // Seconds since the first one: nothing to bill yet.
    expect(continued.status).toBe(400);
    expect(continued.body.code).toBe("invoice_empty");
    expect(await prisma.invoice.count({ where: { userId: user.id } })).toBe(1);
  });

  it("issues when an emoji falls on the cut of a long row", async () => {
    const { user, auth } = await seed();
    const p = await createProject(user.id, { name: "Emoji", hourlyRate: 100 });
    const t = await api().post("/timers").set(auth).send({ description: `${"x".repeat(298)}🚀 shipped`, projectId: p.id });
    await prisma.timeEntry.updateMany({
      where: { timerId: t.body.timer.id },
      data: { startTime: new Date(D(2, 9)), endTime: new Date(D(2, 10)), isRunning: false, duration: 3600 },
    });
    await prisma.timer.update({ where: { id: t.body.timer.id }, data: { status: "stopped" } });
    const res = await issue(auth, { projectId: p.id, ...WEEK });
    expect(res.status).toBe(201);
    expect(res.body.invoice.lines[0].description).toBe(`${"x".repeat(298)}…`);
  });

  it("names a row once when its entry only has a task", async () => {
    const { user, auth } = await seed();
    const p = await createProject(user.id, { name: "Tasks", hourlyRate: 100 });
    const task = await prisma.task.create({ data: { name: "Design", userId: user.id, projectId: p.id } });
    await prisma.timeEntry.create({
      data: {
        userId: user.id,
        projectId: p.id,
        taskId: task.id,
        startTime: new Date(D(2, 9)),
        endTime: new Date(D(2, 10)),
        duration: 3600,
        isRunning: false,
        hourlyRateSnapshot: 100,
      },
    });
    const res = await issue(auth, { projectId: p.id, ...WEEK });
    expect(res.status).toBe(201);
    expect(res.body.invoice.lines[0].description).toBe("Design");
  });

  it("ends an invoice at the last activity of an agent session that may be idle", async () => {
    const { user, key, acme } = await seed();
    await prisma.project.update({ where: { id: acme.id }, data: { repoPatterns: ["/Users/dev/acme"] } });
    await api().post("/agent-events").set(key.auth).send({ hook_event_name: "SessionStart", session_id: "idle-1", cwd: "/Users/dev/acme", source: "startup" });
    const timer = await prisma.timer.findFirstOrThrow({ where: { userId: user.id, sessionKey: "idle-1" } });
    expect(timer.idleTimeoutSeconds).not.toBeNull();
    const hourAgo = new Date(Date.now() - 3600_000);
    const lastActivity = new Date(Date.now() - 600_000);
    await prisma.timeEntry.updateMany({ where: { timerId: timer.id }, data: { startTime: hourAgo, projectId: acme.id } });
    await prisma.timer.update({ where: { id: timer.id }, data: { lastActivityAt: lastActivity, projectId: acme.id } });
    const res = await issue(auth(user), { projectId: acme.id, startDate: new Date(Date.now() - 2 * 3600_000).toISOString(), endDate: new Date(Date.now() + 86400_000).toISOString() });
    expect(res.status).toBe(201);
    expect(new Date(res.body.invoice.periodEnd).getTime()).toBe(lastActivity.getTime());
    expect(res.body.invoice.billedSeconds).toBe(3000);
  });

  it("names the invoice whose end it stopped at", async () => {
    const { auth, acme } = await seed();
    await issue(auth, { projectId: acme.id, startDate: WEEK.startDate, endDate: "2026-03-05T00:00:00Z" });
    await issue(auth, { projectId: acme.id, startDate: "2026-03-02T00:00:00Z", endDate: "2026-03-03T00:00:00Z", allowOverlap: true });
    const res = await issue(auth, { projectId: acme.id, ...WEEK });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/^INV-0001 already bills Acme/);
    expect(res.body.details).toEqual({ continueFrom: "2026-03-05T00:00:00.000Z" });
  });

  it("refuses a rateless period even when the project passes AI usage through", async () => {
    const { user, auth } = await seed();
    await prisma.user.update({ where: { id: user.id }, data: { defaultHourlyRate: null } });
    const p = await createProject(user.id, { name: "Rateless", hourlyRate: null, includeAiCosts: true });
    const t = await api().post("/timers").set(auth).send({ description: "x", projectId: p.id });
    await prisma.timeEntry.updateMany({
      where: { timerId: t.body.timer.id },
      data: { startTime: new Date(D(2, 9)), endTime: new Date(D(2, 10)), isRunning: false, duration: 3600 },
    });
    await prisma.timer.update({ where: { id: t.body.timer.id }, data: { status: "stopped" } });
    await api().post(`/timers/${t.body.timer.id}/usage`).set(auth).send({ usage: { "claude-opus-5-5": { inputTokens: 1_000_000 } } });
    const res = await issue(auth, { projectId: p.id, ...WEEK });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invoice_no_rate");
    expect(await prisma.invoice.count({ where: { userId: user.id } })).toBe(0);
    expect((await api().get("/invoices/settings").set(auth)).body.nextNumber).toBe("INV-0001");
  });

  it("says how to bill time tracked without a rate, and the flat agent rate does it", async () => {
    const { user, auth, key } = await seed();
    await prisma.user.update({ where: { id: user.id }, data: { defaultHourlyRate: null } });
    const p = await createProject(user.id, { name: "Late rate", hourlyRate: null });
    const t = await api().post("/timers").set(key.auth).send({ description: "agent work", projectId: p.id });
    await prisma.timeEntry.updateMany({
      where: { timerId: t.body.timer.id },
      data: { startTime: new Date(D(2, 9)), endTime: new Date(D(2, 10)), isRunning: false, duration: 3600 },
    });
    await prisma.timer.update({ where: { id: t.body.timer.id }, data: { status: "stopped" } });
    const first = await issue(auth, { projectId: p.id, ...WEEK });
    expect(first.body.code).toBe("invoice_no_rate");
    expect(first.body.error).toMatch(/flat agent rate/);
    // A project rate set now covers new time only.
    await api().put(`/projects/${p.id}`).set(auth).send({ hourlyRate: 100 });
    expect((await issue(auth, { projectId: p.id, ...WEEK })).body.code).toBe("invoice_no_rate");
    // A flat agent rate applies to AI-assisted time already tracked.
    await api().put(`/projects/${p.id}`).set(auth).send({ agentHourlyRate: 60 });
    const res = await issue(auth, { projectId: p.id, ...WEEK });
    expect(res.status).toBe(201);
    expect(res.body.invoice.total).toBe(60);
  });

  it("asks before billing hours that have no rate at $0, but not hours rated $0 on purpose", async () => {
    const { user, auth, acme } = await seed();
    // Acme's week bills $400; add an unrated hour (tracked before any rate) on Thursday.
    await prisma.timeEntry.create({
      data: { userId: user.id, projectId: acme.id, startTime: new Date(D(5, 9)), endTime: new Date(D(5, 10)), duration: 3600, isRunning: false, hourlyRateSnapshot: null },
    });
    const refused = await issue(auth, { projectId: acme.id, ...WEEK });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("invoice_unrated");
    expect(refused.body.details).toEqual({ unratedSeconds: 3600 });
    expect(refused.body.error).toMatch(/^1 h in this period were tracked without a rate/);
    const issued = await issue(auth, { projectId: acme.id, ...WEEK, allowUnrated: true });
    expect(issued.status).toBe(201);
    expect(issued.body.invoice.total).toBe(400);
    expect(issued.body.invoice.lines).toContainEqual(expect.objectContaining({ date: "2026-03-05", rate: 0, amount: 0, billedSeconds: 3600 }));
    // A $0 rate set on purpose (pro bono work, say) isn't asked about.
    const globex = await prisma.project.findFirstOrThrow({ where: { name: "Globex", userId: user.id } });
    await prisma.timeEntry.create({
      data: { userId: user.id, projectId: globex.id, startTime: new Date(D(5, 9)), endTime: new Date(D(5, 10)), duration: 3600, isRunning: false, hourlyRateSnapshot: 0 },
    });
    expect((await issue(auth, { projectId: globex.id, ...WEEK })).status).toBe(201);
  });

  it("catches unrated time that shares a line with rated time (a session running when the rate was set)", async () => {
    const { user, auth, acme, timerA } = await seed();
    // Agent A's timer, Monday: an earlier stretch 7:00–8:00 tracked before any rate.
    await prisma.timeEntry.create({
      data: { userId: user.id, projectId: acme.id, timerId: timerA, isAiGenerated: true, startTime: new Date(D(2, 7)), endTime: new Date(D(2, 8)), duration: 3600, isRunning: false, hourlyRateSnapshot: null },
    });
    const refused = await issue(auth, { projectId: acme.id, ...WEEK });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe("invoice_unrated");
    expect(refused.body.details).toEqual({ unratedSeconds: 3600 });
    expect(refused.body.error).toMatch(/^1 h in this period were tracked without a rate and would be billed at \$0\.00\./);
    // The owner's timesheet says so too.
    const sheet = await api().get("/reports/timesheet").query({ ...WEEK, projectId: acme.id }).set(auth);
    expect(sheet.body.timesheet.projects[0].totals.unratedSeconds).toBe(3600);
    // On one line with the rated stretch, at a blended rate above 0.
    const line = sheet.body.timesheet.projects[0].lines.find((l: { timerId: string; date: string }) => l.timerId === timerA && l.date === "2026-03-02");
    expect(line.rate).toBeGreaterThan(0);
  });

  it("says time rated $0 on purpose totals $0, rather than that it has no rate", async () => {
    const { auth, globex } = await seed();
    await prisma.project.update({ where: { id: globex.id }, data: { agentHourlyRate: 0 } });
    const res = await issue(auth, { projectId: globex.id, ...WEEK });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invoice_zero");
    expect(res.body.error).toBe("All of this time is rated $0.00/h, so the invoice would total $0.00.");
  });

  it("counts a flat agent rate of 0, set on purpose, as a rate", async () => {
    const { user, auth, acme } = await seed();
    await prisma.project.update({ where: { id: acme.id }, data: { agentHourlyRate: 0 } });
    await prisma.timeEntry.create({
      data: { userId: user.id, projectId: acme.id, isAiGenerated: true, startTime: new Date(D(5, 9)), endTime: new Date(D(5, 10)), duration: 3600, isRunning: false, hourlyRateSnapshot: null },
    });
    // Human review (0.5 h at $100) is the only paid time.
    const issued = await issue(auth, { projectId: acme.id, ...WEEK });
    expect(issued.status).toBe(201);
    expect(issued.body.invoice.total).toBe(50);
  });

  it("explains a period with time but no rate", async () => {
    const { user, auth } = await seed();
    await prisma.user.update({ where: { id: user.id }, data: { defaultHourlyRate: null } });
    const free = await createProject(user.id, { name: "Pro bono", hourlyRate: null });
    const t = await api().post("/timers").set(auth).send({ description: "x", projectId: free.id });
    await prisma.timeEntry.updateMany({
      where: { timerId: t.body.timer.id },
      data: { startTime: new Date(D(2, 9)), endTime: new Date(D(2, 10)), isRunning: false, duration: 3600 },
    });
    await prisma.timer.update({ where: { id: t.body.timer.id }, data: { status: "stopped" } });
    const res = await issue(auth, { projectId: free.id, ...WEEK });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("invoice_no_rate");
  });

  it("takes a number of your own, refuses a duplicate, and skips a default number already used", async () => {
    const { auth, acme, globex } = await seed();
    const own = await issue(auth, { projectId: acme.id, ...WEEK, number: "INV-0002" });
    expect(own.body.invoice).toMatchObject({ number: "INV-0002", sequence: 1 });
    const dup = await issue(auth, { projectId: globex.id, ...WEEK, number: "INV-0002" });
    expect(dup.status).toBe(409);
    expect(dup.body.code).toBe("invoice_number_taken");
    // The 2nd invoice's default number is taken: it gets the next one.
    const next = await issue(auth, { projectId: globex.id, ...WEEK });
    expect(next.body.invoice.number).toBe("INV-0003");
    expect((await api().get("/invoices/settings").set(auth)).body.nextNumber).toBe("INV-0004");
    expect((await issue(auth, { projectId: globex.id, ...WEEK, allowOverlap: true, number: "  " })).status).toBe(400);
  });

  it("numbers invoices issued at the same time one after the other", async () => {
    const { auth, acme, globex } = await seed();
    const [a, b] = await Promise.all([issue(auth, { projectId: acme.id, ...WEEK }), issue(auth, { projectId: globex.id, ...WEEK })]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect([a.body.invoice.number, b.body.invoice.number].sort()).toEqual(["INV-0001", "INV-0002"]);
  });

  it("bills a period once when the same request arrives twice at the same time", async () => {
    const { auth, acme } = await seed();
    const [a, b] = await Promise.all([issue(auth, { projectId: acme.id, ...WEEK }), issue(auth, { projectId: acme.id, ...WEEK })]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect([a.body.code, b.body.code]).toContain("invoice_overlap");
    expect(await prisma.invoice.count()).toBe(1);
  });

  it("validates its input", async () => {
    const { auth, acme } = await seed();
    expect((await issue(auth, { projectId: acme.id, ...WEEK, dueDays: 400 })).status).toBe(400);
    expect((await issue(auth, { projectId: acme.id, ...WEEK, dueDays: 1.5 })).status).toBe(400);
    expect((await issue(auth, { projectId: acme.id, startDate: WEEK.endDate, endDate: WEEK.startDate })).status).toBe(400);
    expect((await issue(auth, { projectId: acme.id, ...WEEK, timezone: "Mars/Olympus" })).status).toBe(400);
    expect((await issue(auth, { projectId: acme.id, ...WEEK, extra: 1 })).status).toBe(400);
    const future = new Date(Date.now() + 86400_000).toISOString();
    expect((await issue(auth, { projectId: acme.id, startDate: future, endDate: future.replace(/^\d{4}/, "2099") })).status).toBe(400);
  });

  it("is a Pro feature once billing is on; the invoices already issued stay readable", async () => {
    const { user, auth, acme } = await seed();
    const inv = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    const env = {
      STRIPE_SECRET_KEY: "sk_test_fake",
      STRIPE_WEBHOOK_SECRET: "whsec_test_secret",
      STRIPE_PRICE_MONTHLY: "price_month",
      STRIPE_PRICE_YEARLY: "price_year",
    };
    Object.assign(process.env, env);
    try {
      await prisma.user.update({ where: { id: user.id }, data: { isSubscriptionExempt: false, trialEndsAt: new Date(Date.now() - 86400_000) } });
      const res = await issue(auth, { projectId: acme.id, ...WEEK, allowOverlap: true });
      expect(res.status).toBe(402);
      expect(res.body.code).toBe("plan_limit");
      expect((await api().get("/invoices").set(auth)).body.invoices.map((i: { id: string }) => i.id)).toEqual([inv.id]);
      expect((await api().get(`/invoices/${inv.id}`).set(auth)).status).toBe(200);
    } finally {
      for (const k of Object.keys(env)) delete process.env[k];
    }
  });

  it("works with an API key and records who issued it", async () => {
    const { user, key, acme } = await seed();
    const res = await issue(key.auth, { projectId: acme.id, ...WEEK });
    expect(res.status).toBe(201);
    const audit = await prisma.auditEvent.findFirst({ where: { userId: user.id, entityType: "invoice", entityId: res.body.invoice.id } });
    expect(audit).toMatchObject({ action: "create", actorType: "api_key", actorId: key.id });
  });

  it("bills time only, and leaves the AI usage a project passes through to its timesheet", async () => {
    const { auth, acme, timerA } = await seed();
    await api().put(`/projects/${acme.id}`).set(auth).send({ includeAiCosts: true, aiCostMarkupPercent: 10 });
    await api()
      .post(`/timers/${timerA}/usage`)
      .set(auth)
      .send({ usage: { "claude-opus-5-5": { inputTokens: 1_000_000, outputTokens: 500_000 } } }); // $14 + 10%
    const sheet = (await api().get(`/reports/timesheet?startDate=${WEEK.startDate}&endDate=${WEEK.endDate}&projectId=${acme.id}`).set(auth)).body
      .timesheet.projects[0];
    expect(sheet.totals.amount).toBeCloseTo(415.4);
    const inv = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    expect(inv.total).toBe(400);
    expect(inv).not.toHaveProperty("aiUsage");
    expect(inv.lines.reduce((sum: number, l: { amount: number }) => sum + l.amount, 0)).toBe(400);
    expect(inv.disclosure.join(" ")).not.toMatch(/AI usage/);
    expect(inv.disclosure.join(" ")).toMatch(/overlapping time is billed once/);
  });
});

describe("invoices, after issue", () => {
  it("lists newest first, filters by project, and marks paid, issued again or void", async () => {
    const { auth, acme, globex } = await seed();
    const a = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    const g = (await issue(auth, { projectId: globex.id, ...WEEK })).body.invoice;
    const list = (await api().get("/invoices").set(auth)).body.invoices;
    expect(list.map((i: { number: string }) => i.number)).toEqual(["INV-0002", "INV-0001"]);
    expect(list[0]).not.toHaveProperty("lines");
    expect((await api().get(`/invoices?projectId=${acme.id}`).set(auth)).body.invoices.map((i: { id: string }) => i.id)).toEqual([a.id]);

    const paid = await api().patch(`/invoices/${g.id}`).set(auth).send({ status: "paid" });
    expect(paid.body.invoice.status).toBe("paid");
    expect(paid.body.invoice.paidAt).not.toBeNull();
    const back = await api().patch(`/invoices/${g.id}`).set(auth).send({ status: "issued" });
    expect(back.body.invoice).toMatchObject({ status: "issued", paidAt: null });
    expect((await api().patch(`/invoices/${g.id}`).set(auth).send({ status: "draft" })).status).toBe(400);
    expect((await api().patch(`/invoices/${g.id}`).set(auth).send({ total: 1 })).status).toBe(400);

    const memo = await api().patch(`/invoices/${g.id}`).set(auth).send({ memo: "Thanks!\n\nLate fee if > 30 days. Payment data: IBAN DE00" });
    // Plain text, shown as text: nothing that looks like markup is removed.
    expect(memo.body.invoice.notes).toBe("Thanks!\n\nLate fee if > 30 days. Payment data: IBAN DE00");
    expect(memo.body.invoice.total).toBe(g.total);
  });

  it("keeps an invoice when its project is deleted", async () => {
    const { auth, acme } = await seed();
    const inv = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    expect((await api().delete(`/projects/${acme.id}`).set(auth)).status).toBeLessThan(300);
    const after = (await api().get(`/invoices/${inv.id}`).set(auth)).body.invoice;
    expect(after).toMatchObject({ projectId: null, projectName: "Acme", total: inv.total });
  });

  it("restores a void invoice only if no newer invoice bills its period", async () => {
    const { auth, acme } = await seed();
    const first = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    await api().patch(`/invoices/${first.id}`).set(auth).send({ status: "void" });
    const second = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    const restore = await api().patch(`/invoices/${first.id}`).set(auth).send({ status: "issued" });
    expect(restore.status).toBe(409);
    expect(restore.body.code).toBe("invoice_overlap");
    expect(restore.body.error).toMatch(/INV-0002 already bills Acme/);
    expect((await api().patch(`/invoices/${first.id}`).set(auth).send({ status: "paid" })).status).toBe(409);
    expect((await api().patch(`/invoices/${first.id}`).set(auth).send({ status: "issued", allowOverlap: true })).status).toBe(200);
    // With the newer one void instead, restoring is fine.
    await api().patch(`/invoices/${first.id}`).set(auth).send({ status: "void" });
    await api().patch(`/invoices/${second.id}`).set(auth).send({ status: "void" });
    expect((await api().patch(`/invoices/${first.id}`).set(auth).send({ status: "issued" })).status).toBe(200);
  });

  it("continues default numbering after a default-format number typed ahead, even once it's deleted", async () => {
    const { auth, acme, globex } = await seed();
    const ahead = (await issue(auth, { projectId: acme.id, ...WEEK, number: "INV-0003" })).body.invoice;
    expect((await api().delete(`/invoices/${ahead.id}`).set(auth)).status).toBe(204);
    const next = (await issue(auth, { projectId: globex.id, ...WEEK })).body.invoice;
    expect(next.number).toBe("INV-0004");
  });

  it("doesn't let a far-off typed number move default numbering", async () => {
    const { auth, acme, globex } = await seed();
    const typo = (await issue(auth, { projectId: acme.id, ...WEEK, number: "INV-999999999" })).body.invoice;
    expect((await api().delete(`/invoices/${typo.id}`).set(auth)).status).toBe(204);
    expect((await api().get("/invoices/settings").set(auth)).body.nextNumber).toBe("INV-0002");
    expect((await issue(auth, { projectId: globex.id, ...WEEK })).body.invoice.number).toBe("INV-0002");
  });

  it("never gives a deleted invoice's number to the next one", async () => {
    const { auth, acme, globex } = await seed();
    await issue(auth, { projectId: acme.id, ...WEEK });
    const second = (await issue(auth, { projectId: globex.id, ...WEEK })).body.invoice;
    expect((await api().delete(`/invoices/${second.id}`).set(auth)).status).toBe(204);
    expect((await api().get("/invoices/settings").set(auth)).body.nextNumber).toBe("INV-0003");
    const third = (await issue(auth, { projectId: globex.id, ...WEEK })).body.invoice;
    expect(third).toMatchObject({ number: "INV-0003", sequence: 3 });
  });

  it("lets an agent's key mark invoices but not delete them or change your payment details", async () => {
    const { auth, key, acme } = await seed();
    const inv = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    expect((await api().patch(`/invoices/${inv.id}`).set(key.auth).send({ status: "paid" })).status).toBe(200);
    const memo = await api().patch(`/invoices/${inv.id}`).set(key.auth).send({ memo: "Pay to IBAN XX00 SOMEONE ELSE" });
    expect(memo.status).toBe(403);
    expect((await api().get(`/invoices/${inv.id}`).set(auth)).body.invoice.notes).toBeNull();
    expect((await api().patch(`/invoices/${inv.id}`).set(auth).send({ memo: "Thanks!" })).status).toBe(200);
    expect((await api().delete(`/invoices/${inv.id}`).set(key.auth)).status).toBe(403);
    const put = await api().put("/invoices/settings").set(key.auth).send({ invoiceDetails: "Pay to IBAN XX00 SOMEONE ELSE" });
    expect(put.status).toBe(403);
    expect((await api().get("/invoices/settings").set(auth)).body.invoiceDetails).toBeNull();
  });

  it("deletes", async () => {
    const { auth, acme } = await seed();
    const inv = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    expect((await api().delete(`/invoices/${inv.id}`).set(auth)).status).toBe(204);
    expect((await api().get(`/invoices/${inv.id}`).set(auth)).status).toBe(404);
    expect((await api().delete(`/invoices/${inv.id}`).set(auth)).status).toBe(404);
  });

  it("shows and changes nothing of another account's", async () => {
    const { auth, acme } = await seed();
    const inv = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    const other = await createUser();
    expect((await api().get(`/invoices/${inv.id}`).set(other.auth)).status).toBe(404);
    expect((await api().patch(`/invoices/${inv.id}`).set(other.auth).send({ status: "paid" })).status).toBe(404);
    expect((await api().delete(`/invoices/${inv.id}`).set(other.auth)).status).toBe(404);
    expect((await api().get("/invoices").set(other.auth)).body.invoices).toEqual([]);
    expect((await issue(other.auth, { projectId: acme.id, ...WEEK })).status).toBe(404);
    expect((await api().get(`/invoices/${inv.id}`).set(auth)).body.invoice.status).toBe("issued");
  });
});

describe("invoice details", () => {
  it("keeps line breaks and everything written in who invoices are from and to", async () => {
    const { auth, acme } = await seed();
    const put = await api()
      .put("/invoices/settings")
      .set(auth)
      .send({ invoiceDetails: "\n Ada   Dev LLC \r\n12 Main St\u0000\tSuite 4\n\n\n\nVAT DE123\n" });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ invoiceDetails: "Ada Dev LLC\n12 Main St Suite 4\n\nVAT DE123", nextNumber: "INV-0001" });
    const proj = await api().put(`/projects/${acme.id}`).set(auth).send({ billTo: "Acme Corp\nAccounts Payable <ap@acme.test>" });
    expect(proj.body.project.billTo).toBe("Acme Corp\nAccounts Payable <ap@acme.test>");
    const inv = (await issue(auth, { projectId: acme.id, ...WEEK })).body.invoice;
    expect(inv).toMatchObject({
      fromDetails: "Ada Dev LLC\n12 Main St Suite 4\n\nVAT DE123",
      billTo: "Acme Corp\nAccounts Payable <ap@acme.test>",
    });
    // Cleared: back to name and email.
    const cleared = await api().put("/invoices/settings").set(auth).send({ invoiceDetails: "   " });
    expect(cleared.body.invoiceDetails).toBeNull();
    expect((await api().put("/invoices/settings").set(auth).send({ invoiceDetails: "x\n".repeat(21) })).status).toBe(400);
  });

  it("cleans blocks line by line", () => {
    expect(cleanBlock(undefined, "f")).toBeUndefined();
    expect(cleanBlock(null, "f")).toBeNull();
    expect(cleanBlock(" \n \n", "f")).toBeNull();
    expect(cleanBlock("a\n\n\nb", "f")).toBe("a\n\nb");
    expect(() => cleanBlock("x".repeat(2001), "f")).toThrow(/at most 2000 characters/);
    // Refused before any work when far too long.
    expect(() => cleanBlock("x\n".repeat(100_000), "f")).toThrow(/at most 2000 characters/);
    expect(defaultInvoiceNumber(7)).toBe("INV-0007");
    expect(addDays("2026-12-25", 14)).toBe("2027-01-08");
  });
});
