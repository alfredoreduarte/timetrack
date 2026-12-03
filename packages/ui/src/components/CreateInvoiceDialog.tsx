import React, { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useDispatch } from "react-redux";
import api from "../services/api";
import { AppDispatch } from "../store";
import { fetchProjects, Project } from "../store/slices/projectsSlice";
import { browserTimezone } from "../utils/agentFormat";
import type { InvoiceSettings } from "../types/agent";

const DUE_OPTIONS: Array<[number, string]> = [
  [0, "On receipt"],
  [7, "In 7 days"],
  [14, "In 14 days"],
  [30, "In 30 days"],
];

const failure = (e: unknown) => {
  const data = (
    e as { response?: { data?: { error?: string; code?: string; details?: { continueFrom?: string; unratedSeconds?: number } } } }
  )?.response?.data;
  return {
    message: data?.error || "Something went wrong",
    code: data?.code,
    continueFrom: data?.details?.continueFrom,
    unratedSeconds: data?.details?.unratedSeconds,
  };
};

const whenLabel = (iso: string) =>
  new Date(iso).toLocaleString(undefined, { year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

/**
 * Issues an invoice for one project and the period on screen. Who it's
 * from and to are filled in from the last ones used and saved again when
 * changed, so the next invoice for this client needs no typing.
 */
const CreateInvoiceDialog: React.FC<{
  projects: Project[];
  projectId?: string;
  range: { startDate: string; endDate: string };
  periodName: string;
  onClose: () => void;
}> = ({ projects, projectId, range, periodName, onClose }) => {
  const navigate = useNavigate();
  const dispatch = useDispatch<AppDispatch>();
  const [project, setProject] = useState(projectId ?? "");
  const current = projects.find((p) => p.id === project);
  const [billTo, setBillTo] = useState(current?.billTo ?? "");
  const [settings, setSettings] = useState<InvoiceSettings | null>(null);
  const [from, setFrom] = useState("");
  const [dueDays, setDueDays] = useState(14);
  const [number, setNumber] = useState("");
  const [memo, setMemo] = useState("");
  const [error, setError] = useState<ReturnType<typeof failure> | null>(null);
  // What the user already chose (continue, bill the overlap, bill unrated
  // hours at $0): kept for the next try.
  const [chosen, setChosen] = useState<{ allowOverlap?: boolean; continue?: boolean; allowUnrated?: boolean }>({});
  // Typed before the saved details arrived: theirs wins.
  const fromEdited = useRef(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.invoices.settings().then(
      (s) => {
        setSettings(s);
        if (!fromEdited.current) setFrom(s.invoiceDetails ?? "");
      },
      () => undefined
    );
  }, []);

  const pickProject = (id: string) => {
    setProject(id);
    setBillTo(projects.find((p) => p.id === id)?.billTo ?? "");
    setError(null);
    setChosen({});
  };

  const issue = async (more: { allowOverlap?: boolean; continue?: boolean; allowUnrated?: boolean } = {}) => {
    if (!current) return;
    const how = { ...chosen, ...more };
    setChosen(how);
    setBusy(true);
    setError(null);
    try {
      // Saved first, so this invoice and the next ones use them.
      if (billTo.trim() !== (current.billTo ?? "")) {
        await api.projects.updateProject(current.id, { billTo: billTo.trim() ? billTo : null });
        dispatch(fetchProjects());
      }
      // Saved when changed, or when typed while the saved details never
      // loaded: the invoice must say what the dialog showed.
      if (settings ? from.trim() !== (settings.invoiceDetails ?? "") : fromEdited.current) {
        setSettings(await api.invoices.saveSettings({ invoiceDetails: from.trim() ? from : null }));
      }
      const invoice = await api.invoices.create({
        projectId: current.id,
        startDate: range.startDate,
        endDate: range.endDate,
        timezone: browserTimezone(),
        dueDays,
        number: number.trim() || null,
        memo: memo.trim() ? memo : null,
        allowOverlap: how.allowOverlap ?? false,
        ...(how.continue ? { continue: true } : {}),
        ...(how.allowUnrated ? { allowUnrated: true } : {}),
      });
      navigate(`/invoices/${invoice.id}`);
    } catch (e) {
      setError(failure(e));
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true" aria-labelledby="invoice-title">
      <div className="bg-white rounded-lg shadow-xl w-full max-w-lg p-5 space-y-4 max-h-full overflow-y-auto">
        <div>
          <h2 id="invoice-title" className="font-semibold text-gray-900">
            Create invoice
          </h2>
          <p className="text-sm text-gray-600">
            {periodName}. The invoice keeps its lines and totals even if you edit the time later.
          </p>
        </div>
        <label className="block text-sm">
          <span className="text-gray-700">Client project</span>
          <select className="input-field mt-1" value={project} onChange={(e) => pickProject(e.target.value)}>
            <option value="">Choose a project…</option>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </label>
        {current?.includeAiCosts && (
          <p className="text-sm rounded-lg bg-amber-50 text-amber-900 px-3 py-2">
            Invoices bill time. The AI usage this client's timesheet passes through isn't on invoices yet: send it with the
            timesheet's share link.
          </p>
        )}
        <label className="block text-sm">
          <span className="text-gray-700">Bill to</span>
          <textarea
            className="input-field mt-1 min-h-[5rem]"
            value={billTo}
            onChange={(e) => setBillTo(e.target.value)}
            placeholder={current ? `${current.name}\nAddress, email…` : "Client name, address, email…"}
          />
        </label>
        <label className="block text-sm">
          <span className="text-gray-700">From (you)</span>
          <textarea
            className="input-field mt-1 min-h-[5rem]"
            value={from}
            onChange={(e) => {
              fromEdited.current = true;
              setFrom(e.target.value);
            }}
            placeholder={settings?.fallbackDetails ?? "Your name or business, address, tax id, how to pay you"}
          />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <label className="block text-sm">
            <span className="text-gray-700">Due</span>
            <select className="input-field mt-1" value={dueDays} onChange={(e) => setDueDays(Number(e.target.value))}>
              {DUE_OPTIONS.map(([days, label]) => (
                <option key={days} value={days}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="block text-sm">
            <span className="text-gray-700">Number</span>
            <input
              className="input-field mt-1"
              value={number}
              onChange={(e) => setNumber(e.target.value)}
              placeholder={settings?.nextNumber ?? "INV-0001"}
            />
          </label>
        </div>
        <label className="block text-sm">
          <span className="text-gray-700">Note on the invoice (optional)</span>
          <textarea
            className="input-field mt-1"
            value={memo}
            onChange={(e) => setMemo(e.target.value)}
            placeholder="Thanks, a PO number… (how to pay you goes in From)"
          />
        </label>
        {error && (
          <div className="text-sm text-red-700 space-y-2" role="alert">
            <p>
              {error.message} {error.code === "plan_limit" && <Link to="/billing" className="underline">See plans</Link>}
            </p>
            {error.code === "invoice_unrated" && (
              <button className="btn-secondary" disabled={busy} onClick={() => issue({ allowUnrated: true })}>
                Issue anyway, those hours at no charge
              </button>
            )}
            {error.code === "invoice_overlap" && (
              <div className="flex flex-wrap gap-2">
                {error.continueFrom && (
                  <button className="btn-primary" disabled={busy} onClick={() => issue({ continue: true })}>
                    Bill from {whenLabel(error.continueFrom)}
                  </button>
                )}
                <button className="btn-secondary" disabled={busy} onClick={() => issue({ allowOverlap: true })}>
                  Issue anyway (bill it twice)
                </button>
              </div>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button className="btn-primary disabled:opacity-50" disabled={!current || busy} onClick={() => issue()}>
            {busy ? "Issuing…" : "Issue invoice"}
          </button>
        </div>
      </div>
    </div>
  );
};

export default CreateInvoiceDialog;
