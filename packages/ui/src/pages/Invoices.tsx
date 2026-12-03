import React, { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import api from "../services/api";
import { money } from "../utils/agentFormat";
import { calendarDate, periodLabel, STATUS_LABELS, STATUS_STYLES } from "./Invoice";
import type { InvoiceSettings, InvoiceSummary } from "../types/agent";

const errorText = (e: unknown) =>
  (e as { response?: { data?: { error?: string } } })?.response?.data?.error || "Something went wrong";

/** Who invoices are from: edited once, copied onto every invoice issued after. */
export const InvoiceDetailsForm: React.FC<{ settings: InvoiceSettings; onSaved: (s: InvoiceSettings) => void }> = ({
  settings,
  onSaved,
}) => {
  const [text, setText] = useState(settings.invoiceDetails ?? "");
  const [state, setState] = useState<"idle" | "saving" | "saved">("idle");
  const [error, setError] = useState<string | null>(null);
  const dirty = text.trim() !== (settings.invoiceDetails ?? "");

  const save = async () => {
    setState("saving");
    setError(null);
    try {
      const saved = await api.invoices.saveSettings({ invoiceDetails: text.trim() ? text : null });
      setText(saved.invoiceDetails ?? "");
      onSaved(saved);
      setState("saved");
    } catch (e) {
      setError(errorText(e));
      setState("idle");
    }
  };

  return (
    <section className="card p-5 space-y-3">
      <div>
        <h2 className="font-semibold text-gray-900">Your details</h2>
        <p className="text-sm text-gray-600">
          The “From” block on every invoice you issue from now on: your name or business, address, tax id and how to pay you.
        </p>
      </div>
      <label className="sr-only" htmlFor="invoice-details">
        Your details
      </label>
      <textarea
        id="invoice-details"
        className="input-field min-h-[8rem] font-mono text-sm"
        placeholder={settings.fallbackDetails}
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setState("idle");
        }}
      />
      <div className="flex items-center gap-3">
        <button className="btn-primary disabled:opacity-50" disabled={!dirty || state === "saving"} onClick={save}>
          {state === "saving" ? "Saving…" : "Save"}
        </button>
        {state === "saved" && !dirty && <span className="text-sm text-emerald-700">Saved</span>}
        {error && (
          <span className="text-sm text-red-700" role="alert">
            {error}
          </span>
        )}
      </div>
    </section>
  );
};

/** Issued invoices, newest first, and the details they're issued with. */
const Invoices: React.FC = () => {
  const [invoices, setInvoices] = useState<InvoiceSummary[] | null>(null);
  const [settings, setSettings] = useState<InvoiceSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.invoices.list().then(
      (list) => alive && setInvoices(list),
      (e) => alive && setError(errorText(e))
    );
    api.invoices.settings().then(
      (s) => alive && setSettings(s),
      () => undefined
    );
    return () => {
      alive = false;
    };
  }, []);

  return (
    <div className="space-y-6 max-w-5xl">
      <div>
        <h1 className="text-2xl font-bold text-gray-900">Invoices</h1>
        <p className="text-gray-600">
          Issue one from the <Link to="/timesheet" className="text-primary-700 hover:underline">Timesheet</Link>: pick a client
          project and a period, then Create invoice. An issued invoice keeps its lines and totals even if you edit the time later.
        </p>
      </div>

      {error && (
        <p className="text-sm text-red-700" role="alert">
          {error}
        </p>
      )}
      {invoices === null && !error && <p className="text-sm text-gray-500">Loading…</p>}
      {invoices && invoices.length === 0 && (
        <p className="card p-5 text-sm text-gray-600">No invoices yet.</p>
      )}
      {invoices && invoices.length > 0 && (
        <div className="card overflow-x-auto">
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-xs uppercase tracking-wide text-gray-500">
              <tr>
                <th className="text-left px-5 py-2 font-medium">Number</th>
                <th className="text-left px-3 py-2 font-medium">Client</th>
                <th className="text-left px-3 py-2 font-medium">Period</th>
                <th className="text-left px-3 py-2 font-medium">Due</th>
                <th className="text-right px-3 py-2 font-medium">Total</th>
                <th className="text-left px-5 py-2 font-medium">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {invoices.map((inv) => (
                <tr key={inv.id} className="hover:bg-gray-50">
                  <td className="px-5 py-2 whitespace-nowrap">
                    <Link to={`/invoices/${inv.id}`} className="font-medium text-primary-700 hover:underline">
                      {inv.number}
                    </Link>
                  </td>
                  <td className="px-3 py-2">{inv.projectName}</td>
                  <td className="px-3 py-2 whitespace-nowrap text-gray-600">{periodLabel(inv)}</td>
                  <td className="px-3 py-2 whitespace-nowrap text-gray-600">
                    {inv.dueDate && inv.dueDate !== inv.issueDate ? calendarDate(inv.dueDate) : "On receipt"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">{money(inv.total, inv.currency)}</td>
                  <td className="px-5 py-2">
                    <span className={`text-xs font-medium rounded-full px-2.5 py-1 ring-1 ${STATUS_STYLES[inv.status]}`}>
                      {STATUS_LABELS[inv.status]}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {settings && <InvoiceDetailsForm settings={settings} onSaved={setSettings} />}
    </div>
  );
};

export default Invoices;
