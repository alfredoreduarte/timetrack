import { Prisma } from "@prisma/client";
import { prisma } from "../utils/database";
import { createError } from "../middleware/errorHandler";
import { sanitizeString } from "../middleware/sanitization";
import { ServiceContext } from "./context";
import { recordAudit } from "./audit";
import { cleanBlock, wellFormed } from "./text";
import { buildTimesheet, currencyDigits, resolveRange, ProjectTimesheet } from "./timesheets";
import { getEntitlements, planLimitError } from "./entitlements";
import { localDateKey } from "../billing/time";

/**
 * Invoices: one project's billed time for a period, issued as a snapshot.
 * The lines, totals and both addresses are copied at issue time, so editing
 * entries, rates or details afterwards never changes an invoice already
 * sent. Numbers run per account in order of issue (INV-0001, INV-0002…).
 */

export const MAX_INVOICES = 5000;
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

export interface InvoiceAiUsage {
  sessions: number;
  amount: number;
}

/** Where the invoice opens in the web app (to view, print or save as PDF). */
export const invoiceUrl = (id: string) =>
  `${(process.env.APPLICATION_URL || "http://localhost:3010").replace(/\/$/, "")}/invoices/${encodeURIComponent(id)}`;

/** INV-0007: the default number for the 7th invoice. */
export const defaultInvoiceNumber = (sequence: number) => `INV-${String(sequence).padStart(4, "0")}`;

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
  const groups = new Map<string, { date: string; rate: number; descriptions: string[]; kinds: Set<string>; seconds: number; minor: number }>();
  for (const l of p.lines) {
    const key = `${l.date}|${l.rate}`;
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { date: l.date, rate: l.rate, descriptions: [], kinds: new Set(), seconds: 0, minor: 0 }));
    g.seconds += l.billedSeconds;
    g.minor += Math.round(l.amount * unit);
    // Time billed in another row (overlap) doesn't name this row's work.
    if (l.billedSeconds === 0) continue;
    g.kinds.add(l.kind);
    const description = l.task ? `${l.description} · ${l.task}` : l.description;
    if (!g.descriptions.includes(description)) g.descriptions.push(description);
  }
  const lines: InvoiceLine[] = [];
  for (const g of groups.values()) {
    if (g.seconds === 0 && g.minor === 0) continue;
    let description = g.descriptions.join("; ");
    if (description.length > MAX_LINE_DESCRIPTION) description = `${description.slice(0, MAX_LINE_DESCRIPTION - 1).trimEnd()}…`;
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
}

const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
const violatedFields = (e: Prisma.PrismaClientKnownRequestError) => {
  const target = e.meta?.target;
  return Array.isArray(target) ? target.map(String) : typeof target === "string" ? [target] : [];
};

export async function createInvoice(ctx: ServiceContext, input: CreateInvoiceInput) {
  const now = ctx.now();
  const { limits } = await getEntitlements(ctx.userId, prisma, now);
  if (!limits.invoices) throw planLimitError("Invoices are a Pro feature.");

  const startDate = new Date(input.startDate);
  const endDate = new Date(input.endDate);
  const range = resolveRange({ startDate, endDate, timezone: input.timezone }, now);
  if (range.start >= now) throw createError("startDate must be in the past", 400);
  const periodEnd = range.end > now ? now : range.end;
  const dueDays = input.dueDays === undefined ? 14 : input.dueDays;
  if (dueDays !== null && (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 365)) {
    throw createError("dueDays must be a whole number of days between 0 and 365", 400);
  }
  const customNumber = input.number == null ? null : sanitizeString(wellFormed(input.number));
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

  if (!input.allowOverlap) {
    const overlapping = await prisma.invoice.findFirst({
      where: {
        userId: ctx.userId,
        projectId: project.id,
        status: { not: "void" },
        periodStart: { lt: periodEnd },
        periodEnd: { gt: range.start },
      },
      orderBy: { sequence: "asc" },
      select: { number: true, periodStart: true, periodEnd: true, timezone: true },
    });
    if (overlapping) {
      const from = localDateKey(overlapping.periodStart, overlapping.timezone);
      const to = localDateKey(new Date(overlapping.periodEnd.getTime() - 1), overlapping.timezone);
      throw createError(
        `${overlapping.number} already bills ${project.name} for ${from} to ${to}, which overlaps this period. Void it first, or issue anyway to bill the overlap twice.`,
        409,
        "invoice_overlap"
      );
    }
  }

  const sheet = await buildTimesheet(
    ctx.userId,
    { startDate: range.start, endDate: periodEnd, projectId: project.id, timezone: range.timezone },
    { now, showNotes: false }
  );
  const p = sheet.projects.find((x) => x.project?.id === project.id);
  if (!p || p.totals.billedSeconds === 0) {
    throw createError("There is no billable time for this project in this period.", 400, "invoice_empty");
  }
  if (p.totals.amount <= 0) {
    throw createError("This time has no rate: set an hourly rate for the project (or a default one in Settings) first.", 400, "invoice_no_rate");
  }
  const lines = invoiceLines(p, sheet.currency);
  const aiUsage: InvoiceAiUsage | null =
    p.totals.costsIncluded && p.totals.costsAmount > 0 ? { sessions: p.costs.length, amount: p.totals.costsAmount } : null;
  const issueDate = localDateKey(now, range.timezone);

  const count = await prisma.invoice.count({ where: { userId: ctx.userId } });
  if (count >= MAX_INVOICES) throw createError(`At most ${MAX_INVOICES} invoices per account`, 400);

  // The next sequence. Two invoices issued at once both try it; the loser
  // reads the new last one and takes the next. A default number someone
  // already gave an invoice by hand is skipped.
  let skip = 0;
  for (let attempt = 0; attempt < 10; attempt++) {
    const last = await prisma.invoice.findFirst({
      where: { userId: ctx.userId },
      orderBy: { sequence: "desc" },
      select: { sequence: true },
    });
    const sequence = (last?.sequence ?? 0) + 1 + skip;
    const number = customNumber ?? defaultInvoiceNumber(sequence);
    try {
      const invoice = await prisma.$transaction(async (tx) => {
        const created = await tx.invoice.create({
          data: {
            userId: ctx.userId,
            projectId: project.id,
            sequence,
            number,
            issueDate,
            dueDate: dueDays === null ? null : addDays(issueDate, dueDays),
            periodStart: range.start,
            periodEnd,
            timezone: range.timezone,
            currency: sheet.currency,
            projectName: project.name,
            fromDetails: user.invoiceDetails ?? `${user.name}\n${user.email}`,
            billTo: project.billTo ?? project.name,
            notes: memo,
            lines: lines as unknown as Prisma.InputJsonValue,
            aiUsage: aiUsage === null ? Prisma.DbNull : (aiUsage as unknown as Prisma.InputJsonValue),
            disclosure: p.disclosure,
            billedSeconds: p.totals.billedSeconds,
            total: p.totals.amount,
          },
        });
        await recordAudit(tx, ctx, { entityType: "invoice", entityId: created.id, action: "create" });
        return created;
      });
      return invoice;
    } catch (e) {
      if (!isUniqueViolation(e)) throw e;
      const fields = violatedFields(e as Prisma.PrismaClientKnownRequestError);
      const numberTaken = fields.some((f) => f.includes("number"));
      if (customNumber !== null && numberTaken) {
        throw createError(`You already have an invoice numbered ${customNumber}.`, 409, "invoice_number_taken");
      }
      if (numberTaken || !fields.some((f) => f.includes("sequence"))) skip++;
    }
  }
  throw createError("Couldn't number the invoice; try again.", 409);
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
  input: { status?: InvoiceStatus; memo?: string | null }
) {
  const current = await getInvoice(ctx, id);
  const data: Prisma.InvoiceUpdateInput = {};
  if (input.status !== undefined && input.status !== current.status) {
    data.status = input.status;
    data.paidAt = input.status === "paid" ? ctx.now() : null;
  }
  if (input.memo !== undefined) data.notes = cleanBlock(input.memo, "memo") ?? null;
  if (Object.keys(data).length === 0) return current;
  return prisma.$transaction(async (tx) => {
    // Scoped to the account again: the row may have been deleted meanwhile.
    const { count } = await tx.invoice.updateMany({ where: { id, userId: ctx.userId }, data: data as Prisma.InvoiceUpdateManyMutationInput });
    if (count === 0) throw createError("Invoice not found", 404);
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
  const [user, last] = await Promise.all([
    prisma.user.findUnique({ where: { id: ctx.userId }, select: { invoiceDetails: true, name: true, email: true } }),
    prisma.invoice.findFirst({ where: { userId: ctx.userId }, orderBy: { sequence: "desc" }, select: { sequence: true } }),
  ]);
  if (!user) throw createError("User not found", 404);
  return {
    invoiceDetails: user.invoiceDetails,
    /** What invoices say when no details are set. */
    fallbackDetails: `${user.name}\n${user.email}`,
    nextNumber: defaultInvoiceNumber((last?.sequence ?? 0) + 1),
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
