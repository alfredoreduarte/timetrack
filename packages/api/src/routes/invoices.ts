import express from "express";
import { z } from "zod";
import { asyncHandler, createError } from "../middleware/errorHandler";
import { authenticate, AuthenticatedRequest, requireJwt } from "../middleware/auth";
import { contextFromRequest } from "../services/context";
import {
  createInvoice,
  deleteInvoice,
  getInvoice,
  getInvoiceSettings,
  INVOICE_STATUSES,
  listInvoices,
  updateInvoice,
  updateInvoiceSettings,
} from "../services/invoices";

const isoDate = z.string().datetime({ offset: true });

const createSchema = z
  .object({
    projectId: z.string().min(1).max(100),
    startDate: isoDate,
    endDate: isoDate,
    timezone: z.string().max(100).optional(),
    dueDays: z.number().int().min(0).max(365).nullable().optional(),
    number: z.string().max(200).nullable().optional(),
    memo: z.string().max(8_000).nullable().optional(),
    allowOverlap: z.boolean().optional(),
    /** Start where earlier invoices that bill the start of the period stop. */
    continue: z.boolean().optional(),
    /** Issue even though some of the time has no rate (billed at $0). */
    allowUnrated: z.boolean().optional(),
  })
  .strict();

const updateSchema = z
  .object({
    status: z.enum(INVOICE_STATUSES).optional(),
    memo: z.string().max(8_000).nullable().optional(),
    /** Restore a void invoice even though a newer one bills part of its period. */
    allowOverlap: z.boolean().optional(),
  })
  .strict();

const settingsSchema = z
  .object({
    invoiceDetails: z.string().max(8_000).nullable().optional(),
  })
  .strict();

const router = express.Router();
router.use(authenticate);

/**
 * @swagger
 * /invoices:
 *   get:
 *     summary: List invoices, newest first (optionally one project's)
 *     tags: [Invoices]
 *   post:
 *     summary: Issue an invoice for one project's billed time in a period (Pro)
 *     description: |
 *       The lines, totals and both addresses are copied when the invoice is
 *       issued: later edits never change it. 409 invoice_overlap when another
 *       invoice (not void) for the project covers part of the period; when
 *       earlier invoices bill only its start, details.continueFrom says where
 *       they stop and continue: true issues from there. allowOverlap: true
 *       bills the overlap again. 400 invoice_empty when nothing is billable.
 *     tags: [Invoices]
 * /invoices/settings:
 *   get:
 *     summary: Who invoices are from, and the next invoice number
 *     tags: [Invoices]
 *   put:
 *     summary: Set who invoices are from (name, address, tax id, payment details). Signed-in users only, not API keys
 *     tags: [Invoices]
 * /invoices/{id}:
 *   get:
 *     summary: One invoice, as issued
 *     tags: [Invoices]
 *   patch:
 *     summary: Mark an invoice paid, issued again or void, or (signed-in users only) change its memo
 *     tags: [Invoices]
 *   delete:
 *     summary: Delete an invoice (signed-in users only, not API keys; its number is never reused)
 *     tags: [Invoices]
 */
router.get(
  "/",
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const projectId = typeof req.query.projectId === "string" && req.query.projectId ? req.query.projectId : undefined;
    res.json({ invoices: await listInvoices(contextFromRequest(req), { projectId }) });
  })
);

router.post(
  "/",
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const input = createSchema.parse(req.body);
    res.status(201).json({ invoice: await createInvoice(contextFromRequest(req), input) });
  })
);

// Before /:id, so "settings" isn't taken for an id.
router.get(
  "/settings",
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    res.json(await getInvoiceSettings(contextFromRequest(req)));
  })
);

// How clients pay you: never changed by an agent's key.
router.put(
  "/settings",
  requireJwt,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const input = settingsSchema.parse(req.body);
    res.json(await updateInvoiceSettings(contextFromRequest(req), input));
  })
);

router.get(
  "/:id",
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    res.json({ invoice: await getInvoice(contextFromRequest(req), req.params.id) });
  })
);

router.patch(
  "/:id",
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    const input = updateSchema.parse(req.body);
    // The memo is printed on an invoice that may already be with the client
    // (payment terms, say): only a signed-in user changes it, not an agent's
    // key. Marking paid or void stays open to agents.
    if (input.memo !== undefined && req.authMethod !== "jwt") {
      throw createError("Only you can change an issued invoice's memo, signed in to TimeTrack (not with an API key).", 403);
    }
    res.json({ invoice: await updateInvoice(contextFromRequest(req), req.params.id, input) });
  })
);

router.delete(
  "/:id",
  requireJwt,
  asyncHandler(async (req: AuthenticatedRequest, res) => {
    await deleteInvoice(contextFromRequest(req), req.params.id);
    res.status(204).end();
  })
);

export default router;
