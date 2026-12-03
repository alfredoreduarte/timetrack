import { Prisma } from "@prisma/client";
import { prisma } from "../utils/database";
import { createError } from "../middleware/errorHandler";
import { sanitizeString } from "../middleware/sanitization";
import { ServiceContext } from "./context";
import { recordAudit } from "./audit";
import { cleanBlock, cutText, wellFormed } from "./text";
import { buildTimesheet, currencyDigits, formatMoney, resolveRange, ProjectTimesheet } from "./timesheets";
import { getEntitlements, planLimitError } from "./entitlements";
import { localDateKey } from "../billing/time";

/**
 * Invoices: one project's billed time for a period, issued as a snapshot.
 * The lines, totals and both addresses are copied at issue time, so editing
 * entries, rates or details afterwards never changes an invoice already
 * sent. Numbers run per account in order of issue (INV-0001, INV-0002…).
 */

export const MAX_INVOICES = 5000;
/** A continued invoice bills at least this much: less is a retry, not new work. */
const MIN_CONTINUED_SECONDS = 60;
const MAX_LINE_DESCRIPTION = 300;
export const INVOICE_STATUSES = ["issued", "paid", "void"] as const;
export type InvoiceStatus = (typeof INVOICE_STATUSES)[number];

export interface InvoiceLine {
  /** Local date (YYYY-MM-DD) in the invoice's time zone. */
  date: string;
  description: string;
  kind: "agent" | "human" | "mixed";
  billedSeconds: number;
  rate: number;
  amount: number;
}

/** Where the invoice opens in the web app (to view, print or save as PDF). */
export const invoiceUrl = (id: string) =>
  `${(process.env.APPLICATION_URL || "http://localhost:3010").replace(/\/$/, "")}/invoices/${encodeURIComponent(id)}`;

/** At most this many rows on one invoice (a row is a day at one rate). */
const MAX_INVOICE_LINES = 1_000;

/**
 * The form numbers are compared in: look-alikes (full-width, ligatures,
 * Nº/No, any dash or minus for "-") are one number.
 */
export const numberKey = (number: string) => number.normalize("NFKC").replace(/[\p{Pd}\u2212\u2043\u02D7]/gu, "-");
/**
 * Letters (with their marks: Devanagari, Thai), digits, punctuation, symbols
 * and spaces; never an invisible character (default-ignorable code points,
 * the Braille blank) that would make two numbers print alike.
 */
const printable = (s: string) =>
  /^(?:(?![\p{Default_Ignorable_Code_Point}\u2800\u{1D159}])[\p{L}\p{M}\p{N}\p{P}\p{S}\p{Zs}])+$/u.test(s);

/** INV-0007: the default number for the 7th invoice. */
export const defaultInvoiceNumber = (sequence: number) => `INV-${String(sequence).padStart(4, "0")}`;

const timeFormatters = new Map<string, Intl.DateTimeFormat>();
const localTime = (d: Date, tz: string) => {
  let f = timeFormatters.get(tz);
  if (!f) timeFormatters.set(tz, (f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })));
  return f.format(d);
};
/**
 * Whether d is the first instant of its local day. Not "the clock reads
 * 00:00": where daylight saving starts at midnight, that day starts at 01:00.
 */
const startsDay = (d: Date, tz: string) => localDateKey(new Date(d.getTime() - 1), tz) !== localDateKey(d, tz);
/** A period's start as the reader would say it: the date, and the time unless it's the start of the day. */
export const periodStartLabel = (d: Date, tz: string) =>
  startsDay(d, tz) ? localDateKey(d, tz) : `${localDateKey(d, tz)} ${localTime(d, tz)}`;
/** A period's (exclusive) end: the last day it covers, or the date and time it stops. */
export const periodEndLabel = (d: Date, tz: string) =>
  startsDay(d, tz) ? localDateKey(new Date(d.getTime() - 1), tz) : `${localDateKey(d, tz)} ${localTime(d, tz)}`;

/** YYYY-MM-DD plus whole days (calendar arithmetic, no time zone involved). */
export function addDays(dateKey: string, days: number): string {
  const [y, m, d] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * The invoice's rows: the timesheet's lines grouped by day and rate, so a
 * day of parallel agent sessions is one row per rate instead of dozens.
 * Amounts are summed in minor units, so rows add up to the timesheet total.
 */
export function invoiceLines(p: ProjectTimesheet, currency: string): InvoiceLine[] {
  const unit = 10 ** currencyDigits(currency);
  const groups = new Map<
    string,
    { date: string; rate: number; descriptions: string[]; seen: Set<string>; length: number; kinds: Set<string>; seconds: number; minor: number }
  >();
  for (const l of p.lines) {
    const key = `${l.date}|${l.rate}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { date: l.date, rate: l.rate, descriptions: [], seen: new Set(), length: 0, kinds: new Set(), seconds: 0, minor: 0 }));
    g.seconds += l.billedSeconds;
    g.minor += Math.round(l.amount * unit);
    // Time billed in another row (overlap) doesn't name this row's work.
    if (l.billedSeconds === 0) continue;
    g.kinds.add(l.kind);
    // A line without a description is named after its task already.
    const description = l.task && l.task !== l.description ? `${l.description} · ${l.task}` : l.description;
    // Only as many as the row can print: once the joined text is past the
    // cut, more descriptions change nothing (and a day of thousands of
    // distinct ones would otherwise cost quadratic time).
    if (g.length <= MAX_LINE_DESCRIPTION && !g.seen.has(description)) {
      g.seen.add(description);
      g.length += (g.descriptions.length > 0 ? 2 : 0) + description.length;
      g.descriptions.push(description);
    }
  }
  const lines: InvoiceLine[] = [];
  for (const g of groups.values()) {
    if (g.seconds === 0 && g.minor === 0) continue;
    let description = g.descriptions.join("; ");
    // Never cutting an emoji in half: Postgres can't store half of one.
    if (description.length > MAX_LINE_DESCRIPTION) description = `${cutText(description, MAX_LINE_DESCRIPTION - 1).trimEnd()}…`;
    lines.push({
      date: g.date,
      description: description || "Work",
      kind: g.kinds.size === 1 ? (g.kinds.has("agent") ? "agent" : "human") : "mixed",
      billedSeconds: g.seconds,
      rate: g.rate,
      amount: g.minor / unit,
    });
  }
  return lines.sort((a, b) => (a.date === b.date ? b.rate - a.rate : a.date < b.date ? -1 : 1));
}

const summarySelect = {
  id: true,
  sequence: true,
  number: true,
  issueDate: true,
  dueDate: true,
  periodStart: true,
  periodEnd: true,
  timezone: true,
  currency: true,
  projectId: true,
  projectName: true,
  billedSeconds: true,
  total: true,
  status: true,
  paidAt: true,
  createdAt: true,
} as const;

export interface CreateInvoiceInput {
  projectId: string;
  startDate: string;
  endDate: string;
  timezone?: string;
  /** Days after the issue date the invoice is due (0 = on receipt; omitted = 14). */
  dueDays?: number | null;
  /** Instead of the next INV-0000 number. */
  number?: string | null;
  memo?: string | null;
  /** Issue even though another invoice for this project covers part of the period. */
  allowOverlap?: boolean;
  /** Start where earlier invoices that bill the start of the period stop. */
  continue?: boolean;
  /** Issue even though some of the time has no rate (it bills at $0). */
  allowUnrated?: boolean;
}

/** Advisory lock space for issuing invoices (one lock per account). */
const INVOICE_LOCK_SPACE = 11;

export async function createInvoice(ctx: ServiceContext, input: CreateInvoiceInput) {
  const now = ctx.now();
  const { limits } = await getEntitlements(ctx.userId, prisma, now);
  if (!limits.invoices) throw planLimitError("Invoices are a Pro feature.");

  const startDate = new Date(input.startDate);
  const endDate = new Date(input.endDate);
  const range = resolveRange({ startDate, endDate, timezone: input.timezone }, now);
  if (range.start >= now) throw createError("startDate must be in the past", 400);
  let periodEnd = range.end > now ? now : range.end;
  const dueDays = input.dueDays === undefined ? 14 : input.dueDays;
  if (dueDays !== null && (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 365)) {
    throw createError("dueDays must be a whole number of days between 0 and 365", 400);
  }
  // A number is printed as typed ("Factura Nº 0001"), and must be told
  // apart from the others: no invisible, format or control characters, and
  // look-alikes (full-width ＩＮＶ-0001) count as the same number.
  const customNumber = input.number == null ? null : sanitizeString(wellFormed(input.number)).normalize("NFC").trim();
  if (customNumber !== null && customNumber.length > 0 && !(printable(customNumber) && printable(numberKey(customNumber)))) {
    throw createError("number can only have letters, digits, punctuation, symbols and spaces", 400);
  }
  if (customNumber !== null && (customNumber.length === 0 || customNumber.length > 40)) {
    throw createError("number must be 1 to 40 characters", 400);
  }
  const memo = cleanBlock(input.memo, "memo") ?? null;

  const [user, project] = await Promise.all([
    prisma.user.findUnique({ where: { id: ctx.userId }, select: { name: true, email: true, invoiceDetails: true } }),
    prisma.project.findFirst({ where: { id: input.projectId, userId: ctx.userId }, select: { id: true, name: true, billTo: true } }),
  ]);
  if (!user) throw createError("User not found", 404);
  if (!project) throw createError("Project not found", 404);

  // Agent time after a hook-fed timer's last activity is provisional: when
  // the session turns out to be idle, the idle sweeper ends it there. So an
  // invoice ends at the earliest last activity of such timers running in the
  // project; the rest goes on a later, continued invoice once it's settled.
  const provisional = await prisma.timer.findFirst({
    where: {
      userId: ctx.userId,
      status: "running",
      idleTimeoutSeconds: { not: null },
      entries: { some: { isRunning: true, projectId: project.id } },
    },
    orderBy: { lastActivityAt: "asc" },
    select: { lastActivityAt: true },
  });
  if (provisional && provisional.lastActivityAt < periodEnd) {
    periodEnd = provisional.lastActivityAt > range.start ? provisional.lastActivityAt : range.start;
  }

  const issueDate = localDateKey(now, range.timezone);
  const tz = range.timezone;

  /**
   * Where this invoice starts, from the invoices (not void) that already
   * bill part of the period. None: the requested start. Ones that bill its
   * start, one after another: refused, saying where they stop, unless
   * `continue` asks to start there (deliberately, so a retried request
   * never issues a second invoice for the minutes since). Anything else:
   * refused as billing the same time twice. allowOverlap skips all this.
   */
  const startFor = async (db: Tx | typeof prisma): Promise<Date> => {
    if (input.allowOverlap) return range.start;
    const overlapping = await overlappingInvoices(db, ctx.userId, { projectId: project.id }, range.start, periodEnd);
    let cursor = range.start;
    // The invoice whose end the cursor stopped at: the one to name.
    let last = overlapping[0];
    for (const o of overlapping) {
      if (o.periodStart > cursor) throw overlapError(o, project.name, "Void it first, or issue anyway to bill the overlap twice.");
      if (o.periodEnd > cursor) {
        cursor = o.periodEnd;
        last = o;
      }
    }
    if (cursor.getTime() === range.start.getTime()) return cursor;
    if (cursor >= periodEnd) throw overlapError(last, project.name, "There's nothing left to bill in this period.");
    if (!input.continue) {
      const error = overlapError(
        last,
        project.name,
        `To bill what's left, issue it from ${periodStartLabel(cursor, tz)} (continue), or issue anyway to bill the overlap twice.`
      );
      error.details = { continueFrom: cursor.toISOString() };
      throw error;
    }
    return cursor;
  };

  // The timesheet is built outside the lock (its queries use the shared
  // connection pool); under the lock the start is worked out again, and a
  // change made meanwhile by another issue means building it again.
  if (periodEnd <= range.start) {
    throw createError(
      `An agent session in ${project.name} has been quiet since before this period started; nothing to bill until it's settled.`,
      400,
      "invoice_empty"
    );
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const start = await startFor(prisma);
    const sheet = await buildTimesheet(
      ctx.userId,
      { startDate: start, endDate: periodEnd, projectId: project.id, timezone: tz },
      { now, showNotes: false }
    );
    const p = sheet.projects.find((x) => x.project?.id === project.id);
    if (!p || p.totals.billedSeconds === 0) {
      throw createError("There is no billable time for this project in this period.", 400, "invoice_empty");
    }
    if (start > range.start && p.totals.billedSeconds < MIN_CONTINUED_SECONDS) {
      throw createError(
        `Less than a minute has been tracked for ${project.name} since ${periodStartLabel(start, tz)}, where the earlier invoices stop: nothing to bill yet.`,
        400,
        "invoice_empty"
      );
    }
    // What the invoice bills: its time (AI usage stays on the timesheet).
    if (p.totals.timeAmount <= 0 && p.totals.unratedSeconds === 0) {
      // Every hour has a rate, and it's 0 (pro bono work, a flat agent rate
      // of 0): nothing to bill, and nothing is missing.
      const zero = formatMoney(0, sheet.currency);
      throw createError(`All of this time is rated ${zero}/h, so the invoice would total ${zero}.`, 400, "invoice_zero");
    }
    if (p.totals.timeAmount <= 0) {
      throw createError(
        "This time was tracked without an hourly rate, and a rate is taken when time is tracked, so setting one now only covers new time. To bill it, set a flat agent rate on the project for AI-assisted time, or move the entries to a project or task with a rate.",
        400,
        "invoice_no_rate"
      );
    }
    // Some of it without a rate (tracked before one was set): those hours
    // would go out at no charge and the period would count as billed, so
    // that's only done when asked. A rate set to 0 on purpose is not this.
    const unratedSeconds = p.totals.unratedSeconds;
    if (unratedSeconds > 0 && !input.allowUnrated) {
      const hours = Math.max(0.01, Math.round((unratedSeconds / 3600) * 100) / 100);
      const zero = formatMoney(0, sheet.currency);
      const error = createError(
        `${hours} h in this period were tracked without a rate and would be billed at ${zero}. To bill them, set a flat agent rate on the project for AI-assisted time, or move those entries to a project or task with a rate. Or issue the invoice anyway, with those hours at ${zero}.`,
        409,
        "invoice_unrated"
      );
      error.details = { unratedSeconds };
      throw error;
    }
    const lines = invoiceLines(p, sheet.currency);
    if (lines.length > MAX_INVOICE_LINES) {
      throw createError(
        `This period would make an invoice of ${lines.length} lines (at most ${MAX_INVOICE_LINES}): issue it for a shorter period.`,
        400,
        "invoice_too_long"
      );
    }
    // Invoices bill time. AI usage a project passes through stays on its
    // timesheet: billing each session's cost exactly once across voided,
    // continued and moved invoices needs its own ledger, so its lines
    // aren't copied here either.
    const disclosure = p.disclosure.filter((line) => !line.startsWith("AI usage"));

    // One issue at a time per account, from the overlap check to the
    // insert, all on this transaction's connection.
    const created = await prisma.$transaction(
      async (tx) => {
        await lockInvoices(tx, ctx.userId);
        if ((await startFor(tx)).getTime() !== start.getTime()) return null;


        const count = await tx.invoice.count({ where: { userId: ctx.userId } });
        if (count >= MAX_INVOICES) throw createError(`At most ${MAX_INVOICES} invoices per account`, 400);

        let { sequence, number } = await nextNumbering(tx, ctx.userId);
        let highWater = sequence;
        if (customNumber !== null) {
          if ((await takenNumbers(tx, ctx.userId)).has(numberKey(customNumber))) {
            throw createError(`You already have an invoice numbered ${customNumber}.`, 409, "invoice_number_taken");
          }
          number = customNumber;
          sequence = (await highWaterMark(tx, ctx.userId)) + 1;
          // A number in the default format typed by hand ahead of the
          // sequence: default numbering continues after it, even once it's
          // deleted.
          // (Only within a hundred of it: a typo like INV-999999 doesn't
          // move numbering for good.)
          const m = /^INV-(\d{1,9})$/.exec(numberKey(customNumber));
          const typed = m ? Number(m[1]) : 0;
          highWater = typed <= sequence + 100 ? Math.max(sequence, typed) : sequence;
        }

        const invoice = await tx.invoice.create({
          data: {
            userId: ctx.userId,
            projectId: project.id,
            sequence,
            number,
            issueDate,
            dueDate: dueDays === null ? null : addDays(issueDate, dueDays),
            periodStart: start,
            periodEnd,
            timezone: tz,
            currency: sheet.currency,
            projectName: project.name,
            fromDetails: user.invoiceDetails ?? `${user.name}\n${user.email}`,
            billTo: project.billTo ?? project.name,
            notes: memo,
            lines: lines as unknown as Prisma.InputJsonValue,
            disclosure,
            billedSeconds: p.totals.billedSeconds,
            total: p.totals.timeAmount,
          },
        });
        // Numbers are never handed out again, even if this invoice is deleted.
        await tx.user.update({ where: { id: ctx.userId }, data: { lastInvoiceSequence: highWater } });
        await recordAudit(tx, ctx, { entityType: "invoice", entityId: invoice.id, action: "create" });
        return invoice;
      },
      { timeout: 15_000 }
    );
    if (created) return created;
  }
  throw createError("Other invoices for this project were issued at the same time; try again.", 409);
}

type Tx = Prisma.TransactionClient;

const lockInvoices = (tx: Tx, userId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(${INVOICE_LOCK_SPACE}::int, hashtext(${userId}))`;

/** Invoices for the project (not void) that bill part of [start, end). */
/**
 * Live invoices for one client that bill part of [start, end). A deleted
 * project's invoices keep its name (and lose its id), so they're matched by
 * that name.
 */
const overlappingInvoices = (
  tx: Tx | typeof prisma,
  userId: string,
  client: { projectId: string } | { projectId: null; projectName: string },
  start: Date,
  end: Date,
  exceptId?: string
) =>
  tx.invoice.findMany({
    where: {
      userId,
      ...client,
      status: { not: "void" },
      periodStart: { lt: end },
      periodEnd: { gt: start },
      ...(exceptId ? { id: { not: exceptId } } : {}),
    },
    orderBy: { periodStart: "asc" },
    select: { number: true, periodStart: true, periodEnd: true, timezone: true },
  });

const overlapError = (
  o: { number: string; periodStart: Date; periodEnd: Date; timezone: string },
  projectName: string,
  advice: string
) =>
  createError(
    `${o.number} already bills ${projectName} for ${periodStartLabel(o.periodStart, o.timezone)} to ${periodEndLabel(o.periodEnd, o.timezone)}, which overlaps this period. ${advice}`,
    409,
    "invoice_overlap"
  );

/** The highest sequence ever issued, deleted invoices included. */
async function highWaterMark(db: Tx | typeof prisma, userId: string): Promise<number> {
  const [user, last] = await Promise.all([
    db.user.findUnique({ where: { id: userId }, select: { lastInvoiceSequence: true } }),
    db.invoice.findFirst({ where: { userId }, orderBy: { sequence: "desc" }, select: { sequence: true } }),
  ]);
  return Math.max(user?.lastInvoiceSequence ?? 0, last?.sequence ?? 0);
}

/** The next sequence and its default number, skipping numbers given to invoices by hand. */
async function nextNumbering(db: Tx | typeof prisma, userId: string): Promise<{ sequence: number; number: string }> {
  let sequence = (await highWaterMark(db, userId)) + 1;
  let number = defaultInvoiceNumber(sequence);
  const taken = await takenNumbers(db, userId);
  while (taken.has(numberKey(number))) number = defaultInvoiceNumber(++sequence);
  return { sequence, number };
}
/** The account's invoice numbers, compared as look-alikes (see numberKey). */
async function takenNumbers(db: Tx | typeof prisma, userId: string): Promise<Set<string>> {
  const rows = await db.invoice.findMany({ where: { userId }, select: { number: true } });
  return new Set(rows.map((r) => numberKey(r.number)));
}

export async function listInvoices(ctx: ServiceContext, opts: { projectId?: string } = {}) {
  return prisma.invoice.findMany({
    where: { userId: ctx.userId, ...(opts.projectId ? { projectId: opts.projectId } : {}) },
    orderBy: { sequence: "desc" },
    take: 500,
    select: summarySelect,
  });
}

export async function getInvoice(ctx: ServiceContext, id: string) {
  const invoice = await prisma.invoice.findFirst({ where: { id, userId: ctx.userId } });
  if (!invoice) throw createError("Invoice not found", 404);
  return invoice;
}

export async function updateInvoice(
  ctx: ServiceContext,
  id: string,
  input: { status?: InvoiceStatus; memo?: string | null; allowOverlap?: boolean }
) {
  const memo = input.memo === undefined ? undefined : (cleanBlock(input.memo, "memo") ?? null);
  await getInvoice(ctx, id);
  return prisma.$transaction(async (tx) => {
    // Status changes go one at a time per account, deciding from the
    // invoice as it is now: restoring a void invoice must not bill a period
    // a newer invoice took over meanwhile.
    if (input.status !== undefined) await lockInvoices(tx, ctx.userId);
    const current = await tx.invoice.findFirst({ where: { id, userId: ctx.userId } });
    if (!current) throw createError("Invoice not found", 404);
    const data: Prisma.InvoiceUpdateManyMutationInput = {};
    if (input.status !== undefined && input.status !== current.status) {
      if (current.status === "void" && !input.allowOverlap) {
        const client = current.projectId
          ? { projectId: current.projectId }
          : { projectId: null, projectName: current.projectName };
        const [o] = await overlappingInvoices(tx, ctx.userId, client, current.periodStart, current.periodEnd, id);
        if (o) throw overlapError(o, current.projectName, "Void that one first to restore this one.");
      }
      data.status = input.status;
      data.paidAt = input.status === "paid" ? ctx.now() : null;
    }
    if (memo !== undefined && memo !== current.notes) data.notes = memo;
    if (Object.keys(data).length === 0) return current;
    await tx.invoice.updateMany({ where: { id, userId: ctx.userId }, data });
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    if (data.status !== undefined) changes.status = { from: current.status, to: data.status };
    if (data.notes !== undefined) changes.memo = { from: current.notes, to: data.notes };
    await recordAudit(tx, ctx, { entityType: "invoice", entityId: id, action: "update", changes });
    return tx.invoice.findFirstOrThrow({ where: { id, userId: ctx.userId } });
  });
}

export async function deleteInvoice(ctx: ServiceContext, id: string) {
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.invoice.deleteMany({ where: { id, userId: ctx.userId } });
    if (count === 0) throw createError("Invoice not found", 404);
    await recordAudit(tx, ctx, { entityType: "invoice", entityId: id, action: "delete" });
  });
}

export async function getInvoiceSettings(ctx: ServiceContext) {
  const [user, next] = await Promise.all([
    prisma.user.findUnique({ where: { id: ctx.userId }, select: { invoiceDetails: true, name: true, email: true } }),
    nextNumbering(prisma, ctx.userId),
  ]);
  if (!user) throw createError("User not found", 404);
  return {
    invoiceDetails: user.invoiceDetails,
    /** What invoices say when no details are set. */
    fallbackDetails: `${user.name}\n${user.email}`,
    nextNumber: next.number,
  };
}

export async function updateInvoiceSettings(ctx: ServiceContext, input: { invoiceDetails?: string | null }) {
  if (input.invoiceDetails !== undefined) {
    await prisma.user.update({
      where: { id: ctx.userId },
      data: { invoiceDetails: cleanBlock(input.invoiceDetails, "invoiceDetails") ?? null },
    });
  }
  return getInvoiceSettings(ctx);
}
