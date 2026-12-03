import React, { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ArrowLeftIcon, PrinterIcon } from "@heroicons/react/24/outline";
import api from "../services/api";
import { hm, money } from "../utils/agentFormat";
import type { Invoice as InvoiceData, InvoiceStatus } from "../types/agent";

/** A calendar date (YYYY-MM-DD) as the reader writes dates. */
export const calendarDate = (key: string) =>
  new Date(`${key}T12:00:00Z`).toLocaleDateString(undefined, { timeZone: "UTC", year: "numeric", month: "short", day: "numeric" });

/**
 * The invoice's period in its own time zone: calendar dates, end inclusive,
 * with the time where it starts or stops mid-day (an invoice for "this
 * month so far" ends when it was issued; the next one starts there).
 */
export const periodLabel = (inv: { periodStart: string; periodEnd: string; timezone: string }) => {
  const tz = inv.timezone;
  const date = (d: Date) => d.toLocaleDateString(undefined, { timeZone: tz, year: "numeric", month: "short", day: "numeric" });
  const time = (d: Date) => d.toLocaleTimeString(undefined, { timeZone: tz, hour: "2-digit", minute: "2-digit" });
  const isMidnight = (d: Date) =>
    new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d) === "00:00";
  const start = new Date(inv.periodStart);
  const end = new Date(inv.periodEnd);
  const a = isMidnight(start) ? date(start) : `${date(start)}, ${time(start)}`;
  const b = isMidnight(end) ? date(new Date(end.getTime() - 1)) : `${date(end)}, ${time(end)}`;
  return a === b ? a : `${a} – ${b}`;
};

export const STATUS_STYLES: Record<InvoiceStatus, string> = {
  issued: "bg-amber-50 text-amber-800 ring-amber-200",
  paid: "bg-emerald-50 text-emerald-800 ring-emerald-200",
  void: "bg-gray-100 text-gray-600 ring-gray-200",
};
export const STATUS_LABELS: Record<InvoiceStatus, string> = { issued: "Unpaid", paid: "Paid", void: "Void" };

const errorText = (e: unknown) =>
  (e as { response?: { data?: { error?: string } } })?.response?.data?.error || "Something went wrong";

/** One invoice as issued, ready to print or save as PDF. */
const Invoice: React.FC = () => {
  const { invoiceId = "" } = useParams();
  const navigate = useNavigate();
  const [invoice, setInvoice] = useState<InvoiceData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    let alive = true;
    setInvoice(null);
    setError(null);
    api.invoices.get(invoiceId).then(
      (inv) => alive && setInvoice(inv),
      (e) => alive && setError(errorText(e))
    );
    return () => {
      alive = false;
    };
  }, [invoiceId]);

  // The PDF is named after the invoice: the title is set while printing
  // (from the button or the browser's menu), since the tab title shows the
  // running timer the rest of the time.
  useEffect(() => {
    if (!invoice) return;
    let previous: string | null = null;
    const before = () => {
      if (previous === null) previous = document.title;
      document.title = `${invoice.number} · ${invoice.projectName}`;
    };
    const after = () => {
      if (previous !== null) document.title = previous;
      previous = null;
    };
    window.addEventListener("beforeprint", before);
    window.addEventListener("afterprint", after);
    return () => {
      window.removeEventListener("beforeprint", before);
      window.removeEventListener("afterprint", after);
      after();
    };
  }, [invoice]);

  const setStatus = async (status: InvoiceStatus) => {
    setBusy(true);
    setError(null);
    try {
      setInvoice(await api.invoices.update(invoiceId, { status }));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await api.invoices.remove(invoiceId);
      navigate("/invoices");
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };

  if (!invoice) {
    return (
      <div className="space-y-4">
        <Link to="/invoices" className="text-sm text-primary-700 hover:underline inline-flex items-center gap-1">
          <ArrowLeftIcon className="h-4 w-4" /> Invoices
        </Link>
        {error ? (
          <p className="text-sm text-red-700" role="alert">
            {error}
          </p>
        ) : (
          <p className="text-sm text-gray-500">Loading…</p>
        )}
      </div>
    );
  }

  const fmt = (amount: number) => money(amount, invoice.currency);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 print:hidden">
        <Link to="/invoices" className="text-sm text-primary-700 hover:underline inline-flex items-center gap-1">
          <ArrowLeftIcon className="h-4 w-4" /> Invoices
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <span className={`text-xs font-medium rounded-full px-2.5 py-1 ring-1 ${STATUS_STYLES[invoice.status]}`}>
            {STATUS_LABELS[invoice.status]}
          </span>
          {invoice.status === "issued" && (
            <button className="btn-secondary" disabled={busy} onClick={() => setStatus("paid")}>
              Mark paid
            </button>
          )}
          {invoice.status !== "issued" && (
            <button className="btn-secondary" disabled={busy} onClick={() => setStatus("issued")}>
              {invoice.status === "paid" ? "Mark unpaid" : "Restore"}
            </button>
          )}
          {invoice.status !== "void" && (
            <button className="btn-secondary" disabled={busy} onClick={() => setStatus("void")}>
              Void
            </button>
          )}
          {confirmDelete ? (
            <span className="inline-flex items-center gap-2 text-sm">
              Delete {invoice.number}?
              <button className="btn-secondary text-red-700" disabled={busy} onClick={remove}>
                Delete
              </button>
              <button className="btn-secondary" onClick={() => setConfirmDelete(false)}>
                Keep
              </button>
            </span>
          ) : (
            <button className="btn-secondary text-red-700" onClick={() => setConfirmDelete(true)}>
              Delete
            </button>
          )}
          <button className="btn-primary inline-flex items-center gap-1.5" onClick={() => window.print()}>
            <PrinterIcon className="h-4 w-4" /> Print or save as PDF
          </button>
        </div>
      </div>
      {error && (
        <p className="text-sm text-red-700 print:hidden" role="alert">
          {error}
        </p>
      )}

      <article className="relative mx-auto max-w-3xl bg-white border border-gray-200 rounded-lg p-8 md:p-12 text-gray-900 print:max-w-none print:border-0 print:rounded-none print:p-0">
        {invoice.status !== "issued" && (
          <p
            className={`absolute right-8 top-8 md:right-12 md:top-12 text-sm font-bold uppercase tracking-widest rounded px-3 py-1 ring-2 ${
              invoice.status === "paid" ? "text-emerald-700 ring-emerald-600" : "text-gray-500 ring-gray-400"
            }`}
          >
            {invoice.status === "paid" ? "Paid" : "Void"}
          </p>
        )}
        <header className="space-y-1">
          <h1 className="text-3xl font-bold tracking-tight">Invoice</h1>
          <p className="text-gray-600">{invoice.number}</p>
        </header>

        <dl className="mt-8 grid grid-cols-2 sm:grid-cols-3 gap-4 text-sm">
          <div>
            <dt className="text-gray-500">Issued</dt>
            <dd className="font-medium">{calendarDate(invoice.issueDate)}</dd>
          </div>
          <div>
            <dt className="text-gray-500">Due</dt>
            <dd className="font-medium">
              {invoice.dueDate && invoice.dueDate !== invoice.issueDate ? calendarDate(invoice.dueDate) : "On receipt"}
            </dd>
          </div>
          <div>
            <dt className="text-gray-500">Period</dt>
            <dd className="font-medium">{periodLabel(invoice)}</dd>
          </div>
        </dl>

        <div className="mt-8 grid sm:grid-cols-2 gap-6 text-sm">
          <section>
            <h2 className="text-xs uppercase tracking-wide text-gray-500">From</h2>
            <p className="mt-1 whitespace-pre-line">{invoice.fromDetails}</p>
          </section>
          <section>
            <h2 className="text-xs uppercase tracking-wide text-gray-500">Bill to</h2>
            <p className="mt-1 whitespace-pre-line">{invoice.billTo}</p>
          </section>
        </div>

        <table className="mt-10 w-full text-sm">
          <thead>
            <tr className="border-b border-gray-300 text-left text-xs uppercase tracking-wide text-gray-500">
              <th className="py-2 pr-3 font-medium">Date</th>
              <th className="py-2 pr-3 font-medium">Description</th>
              <th className="py-2 pr-3 font-medium text-right">Time</th>
              <th className="py-2 pr-3 font-medium text-right">Rate</th>
              <th className="py-2 font-medium text-right">Amount</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {invoice.lines.map((l, i) => (
              <tr key={`${l.date}-${l.rate}-${i}`} className="align-top break-inside-avoid">
                <td className="py-2 pr-3 whitespace-nowrap text-gray-600">{calendarDate(l.date)}</td>
                <td className="py-2 pr-3">
                  {l.description}
                  {l.kind !== "human" && (
                    <span className="block text-xs text-gray-500">{l.kind === "agent" ? "AI-assisted" : "Includes AI-assisted work"}</span>
                  )}
                </td>
                <td className="py-2 pr-3 text-right tabular-nums whitespace-nowrap">{hm(l.billedSeconds)}</td>
                <td className="py-2 pr-3 text-right tabular-nums whitespace-nowrap">{fmt(l.rate)}/h</td>
                <td className="py-2 text-right tabular-nums whitespace-nowrap">{fmt(l.amount)}</td>
              </tr>
            ))}
            {invoice.aiUsage && invoice.aiUsage.included !== false && (
              <tr className="align-top">
                <td className="py-2 pr-3" />
                <td className="py-2 pr-3" colSpan={3}>
                  AI usage, at API-equivalent list prices ({invoice.aiUsage.sessions} session{invoice.aiUsage.sessions === 1 ? "" : "s"})
                </td>
                <td className="py-2 text-right tabular-nums whitespace-nowrap">
                  {money(invoice.aiUsage.amount, invoice.aiUsage.currency ?? invoice.currency)}
                </td>
              </tr>
            )}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-gray-900">
              <td className="pt-3 pr-3" />
              <td className="pt-3 pr-3 font-semibold">Total</td>
              <td className="pt-3 pr-3 text-right tabular-nums font-semibold whitespace-nowrap">{hm(invoice.billedSeconds)}</td>
              <td className="pt-3 pr-3" />
              <td className="pt-3 text-right tabular-nums text-lg font-bold whitespace-nowrap">{fmt(invoice.total)}</td>
            </tr>
          </tfoot>
        </table>

        {invoice.aiUsage && invoice.aiUsage.included === false && (
          <p className="mt-4 text-sm flex justify-between gap-4">
            <span>
              Plus AI usage at API-equivalent list prices ({invoice.aiUsage.sessions} session{invoice.aiUsage.sessions === 1 ? "" : "s"}),
              billed in {invoice.aiUsage.currency} and not part of the total above
            </span>
            <span className="tabular-nums font-semibold whitespace-nowrap">{money(invoice.aiUsage.amount, invoice.aiUsage.currency)}</span>
          </p>
        )}
        {invoice.notes && <p className="mt-10 text-sm whitespace-pre-line">{invoice.notes}</p>}
        {invoice.disclosure.length > 0 && (
          <footer className="mt-10 border-t border-gray-200 pt-4 text-xs text-gray-500 space-y-1">
            {invoice.disclosure.map((d, i) => (
              <p key={i}>{d}</p>
            ))}
          </footer>
        )}
      </article>
    </div>
  );
};

export default Invoice;
