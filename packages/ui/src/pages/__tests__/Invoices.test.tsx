import { describe, it, expect, beforeEach, vi } from "vitest";
import { screen, fireEvent, waitFor, within } from "@testing-library/react";
import { Routes, Route } from "react-router-dom";
import { configureStore } from "@reduxjs/toolkit";
import { http, HttpResponse } from "msw";
import { reducers } from "../../store/reducers";
import { renderWithProviders } from "../../test/utils";
import { server, apiPath } from "../../test/mocks/server";
import Invoice, { calendarDate, periodLabel } from "../Invoice";
import Invoices from "../Invoices";
import CreateInvoiceDialog from "../../components/CreateInvoiceDialog";

const invoice = {
  id: "inv1",
  sequence: 7,
  number: "INV-0007",
  issueDate: "2026-04-01",
  dueDate: "2026-04-15",
  periodStart: "2026-03-01T03:00:00.000Z",
  periodEnd: "2026-04-01T03:00:00.000Z",
  timezone: "America/Sao_Paulo",
  currency: "USD",
  projectId: "p1",
  projectName: "Acme",
  billedSeconds: 9000,
  total: 275,
  status: "issued",
  paidAt: null,
  createdAt: "2026-04-01T12:00:00.000Z",
  fromDetails: "Ada Dev LLC\n12 Main St",
  billTo: "Acme Corp\nbilling@acme.test",
  notes: "Thanks!",
  lines: [
    { date: "2026-03-02", description: "Agent A: pagination; Code review", kind: "mixed", billedSeconds: 7200, rate: 100, amount: 200 },
    { date: "2026-03-04", description: "Docs", kind: "agent", billedSeconds: 1800, rate: 150, amount: 75 },
  ],
  disclosure: ["When several agents worked on this project at the same time, the overlapping time is billed once."],
};

const settings = { invoiceDetails: "Ada Dev LLC\n12 Main St", fallbackDetails: "Ada\nada@dev.test", nextNumber: "INV-0008" };

function renderInvoice() {
  window.history.pushState({}, "", "/invoices/inv1");
  return renderWithProviders(
    <Routes>
      <Route path="/invoices/:invoiceId" element={<Invoice />} />
      <Route path="/invoices" element={<p>Invoice list</p>} />
    </Routes>
  );
}

beforeEach(() => {
  server.use(
    http.get(apiPath("/invoices/settings"), () => HttpResponse.json(settings)),
    http.get(apiPath("/invoices/inv1"), () => HttpResponse.json({ invoice })),
    http.get(apiPath("/invoices"), () => HttpResponse.json({ invoices: [invoice] }))
  );
});

describe("periodLabel", () => {
  it("shows a whole day by its date, even where the day starts at 01:00 (daylight saving at midnight)", () => {
    // Santiago: the week from Aug 30 through Sep 5, ending when Sep 6 starts (01:00 local, after the jump).
    expect(periodLabel({ periodStart: "2026-08-30T04:00:00Z", periodEnd: "2026-09-06T04:00:00Z", timezone: "America/Santiago" })).toBe(
      `${calendarDate("2026-08-30")} – ${calendarDate("2026-09-05")}`
    );
    expect(periodLabel({ periodStart: "2026-03-01T00:00:00Z", periodEnd: "2026-03-08T15:30:00Z", timezone: "UTC" })).toMatch(
      new RegExp(`^${calendarDate("2026-03-01")} – ${calendarDate("2026-03-08")}, `)
    );
  });
});

describe("Invoice", () => {
  it("shows the invoice as issued: both addresses, rows, total, memo and disclosure", async () => {
    renderInvoice();
    expect(await screen.findByText("INV-0007")).toBeInTheDocument();
    expect(screen.getByText(/Ada Dev LLC/).textContent).toBe("Ada Dev LLC\n12 Main St");
    expect(screen.getByText(/Acme Corp/).textContent).toBe("Acme Corp\nbilling@acme.test");
    const rows = within(screen.getByRole("table")).getAllByRole("row");
    // Header, two lines, total.
    expect(rows).toHaveLength(4);
    expect(rows[1]).toHaveTextContent("Agent A: pagination; Code review");
    expect(rows[1]).toHaveTextContent("Includes AI-assisted work");
    expect(rows[1]).toHaveTextContent("2h 00m");
    expect(rows[1]).toHaveTextContent("$200.00");
    expect(rows[2]).toHaveTextContent("$150.00/h");
    expect(rows[3]).toHaveTextContent("$275.00");
    expect(screen.getByText("Thanks!")).toBeInTheDocument();
    expect(screen.getByText(/overlapping time is billed once/)).toBeInTheDocument();
    // The period is in the invoice's zone: March 1 to March 31.
    expect(screen.getByText(/Mar 1, 2026 – Mar 31, 2026/)).toBeInTheDocument();
    document.title = "1:02:03 - TimeTrack";
    await waitFor(() => {
      window.dispatchEvent(new Event("beforeprint"));
      expect(document.title).toBe("INV-0007 · Acme");
    });
    window.dispatchEvent(new Event("afterprint"));
    expect(document.title).toBe("1:02:03 - TimeTrack");
  });

  it("shows a period that starts mid-day with its time", async () => {
    server.use(
      http.get(apiPath("/invoices/inv1"), () =>
        HttpResponse.json({ invoice: { ...invoice, periodStart: "2026-03-04T15:00:00.000Z", periodEnd: "2026-04-01T03:00:00.000Z" } })
      )
    );
    renderInvoice();
    expect(await screen.findByText("INV-0007")).toBeInTheDocument();
    // Starts at 12:00 São Paulo time, ends at the end of March.
    expect(screen.getByText(/Mar 4, 2026, 12:00 PM – Mar 31, 2026|Mar 4, 2026, 12:00 – Mar 31, 2026/)).toBeInTheDocument();
  });

  it("marks it paid and prints", async () => {
    let sent: unknown = null;
    server.use(
      http.patch(apiPath("/invoices/inv1"), async ({ request }) => {
        sent = await request.json();
        return HttpResponse.json({ invoice: { ...invoice, status: "paid", paidAt: "2026-04-02T00:00:00Z" } });
      })
    );
    const print = vi.spyOn(window, "print").mockImplementation(() => undefined);
    renderInvoice();
    fireEvent.click(await screen.findByRole("button", { name: "Mark paid" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Mark unpaid" })).toBeInTheDocument());
    expect(sent).toEqual({ status: "paid" });
    expect(screen.getAllByText("Paid").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /Print or save as PDF/ }));
    expect(print).toHaveBeenCalled();
    print.mockRestore();
  });

  it("asks before deleting, then goes back to the list", async () => {
    let deleted = false;
    server.use(
      http.delete(apiPath("/invoices/inv1"), () => {
        deleted = true;
        return new HttpResponse(null, { status: 204 });
      })
    );
    renderInvoice();
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(deleted).toBe(false);
    expect(screen.getByText("Delete INV-0007?")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]);
    expect(await screen.findByText("Invoice list")).toBeInTheDocument();
    expect(deleted).toBe(true);
  });

  it("says when the invoice doesn't exist", async () => {
    server.use(http.get(apiPath("/invoices/inv1"), () => HttpResponse.json({ error: "Invoice not found" }, { status: 404 })));
    renderInvoice();
    expect(await screen.findByText("Invoice not found")).toBeInTheDocument();
  });
});

describe("Invoices", () => {
  it("lists invoices and saves your details", async () => {
    let saved: unknown = null;
    server.use(
      http.put(apiPath("/invoices/settings"), async ({ request }) => {
        saved = await request.json();
        return HttpResponse.json({ ...settings, invoiceDetails: "New LLC" });
      })
    );
    renderWithProviders(<Invoices />);
    expect(await screen.findByRole("link", { name: "INV-0007" })).toHaveAttribute("href", "/invoices/inv1");
    expect(screen.getByText("Unpaid")).toBeInTheDocument();
    expect(screen.getByText("$275.00")).toBeInTheDocument();
    const box = await screen.findByLabelText("Your details");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(box, { target: { value: "New LLC" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Saved")).toBeInTheDocument();
    expect(saved).toEqual({ invoiceDetails: "New LLC" });
  });
});

describe("CreateInvoiceDialog", () => {
  const projects = [
    { id: "p1", name: "Acme", isActive: true, createdAt: "", updatedAt: "", billTo: "Acme Corp" },
    { id: "p2", name: "Globex", isActive: true, createdAt: "", updatedAt: "", billTo: null },
  ];
  const range = { startDate: "2026-03-01T03:00:00.000Z", endDate: "2026-04-01T03:00:00.000Z" };

  function renderDialog(projectId?: string) {
    window.history.pushState({}, "", "/timesheet");
    const store = configureStore({ reducer: reducers });
    return renderWithProviders(
      <Routes>
        <Route
          path="/timesheet"
          element={<CreateInvoiceDialog projects={projects} projectId={projectId} range={range} periodName="Last month" onClose={() => undefined} />}
        />
        <Route path="/invoices/:invoiceId" element={<p>Opened invoice</p>} />
      </Routes>,
      { store }
    );
  }

  it("saves a changed bill-to, issues for the period shown, and opens the invoice", async () => {
    const calls: Array<[string, unknown]> = [];
    server.use(
      http.put(apiPath("/projects/p1"), async ({ request }) => {
        calls.push(["project", await request.json()]);
        return HttpResponse.json({ project: { ...projects[0], billTo: "Acme Corp\nbilling@acme.test" } });
      }),
      http.post(apiPath("/invoices"), async ({ request }) => {
        calls.push(["invoice", await request.json()]);
        return HttpResponse.json({ invoice }, { status: 201 });
      })
    );
    renderDialog("p1");
    const billTo = screen.getByLabelText("Bill to");
    expect(billTo).toHaveValue("Acme Corp");
    await waitFor(() => expect(screen.getByLabelText("From (you)")).toHaveValue("Ada Dev LLC\n12 Main St"));
    expect(screen.getByLabelText("Number")).toHaveAttribute("placeholder", "INV-0008");
    fireEvent.change(billTo, { target: { value: "Acme Corp\nbilling@acme.test" } });
    fireEvent.change(screen.getByLabelText("Due"), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    expect(await screen.findByText("Opened invoice")).toBeInTheDocument();
    expect(calls[0]).toEqual(["project", { billTo: "Acme Corp\nbilling@acme.test" }]);
    expect(calls[1][0]).toBe("invoice");
    expect(calls[1][1]).toMatchObject({ projectId: "p1", ...range, dueDays: 30, number: null, memo: null, allowOverlap: false });
  });

  it("needs a project, and offers to issue anyway when the period was already billed", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    server.use(
      http.post(apiPath("/invoices"), async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (!body.allowOverlap) {
          return HttpResponse.json(
            { error: "INV-0006 already bills Globex for 2026-03-01 to 2026-03-15, which overlaps this period.", code: "invoice_overlap" },
            { status: 409 }
          );
        }
        return HttpResponse.json({ invoice }, { status: 201 });
      })
    );
    renderDialog();
    expect(screen.getByRole("button", { name: "Issue invoice" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Client project"), { target: { value: "p2" } });
    expect(screen.getByLabelText("Bill to")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    expect(await screen.findByText(/INV-0006 already bills Globex/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Issue anyway (bill it twice)" }));
    expect(await screen.findByText("Opened invoice")).toBeInTheDocument();
    expect(bodies.map((b) => b.allowOverlap)).toEqual([false, true]);
  });

  it("offers to bill from where earlier invoices stop", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    server.use(
      http.post(apiPath("/invoices"), async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (!body.continue) {
          return HttpResponse.json(
            {
              error: "INV-0006 already bills Acme for 2026-03-01 to 2026-03-15 12:00, which overlaps this period.",
              code: "invoice_overlap",
              details: { continueFrom: "2026-03-15T15:00:00.000Z" },
            },
            { status: 409 }
          );
        }
        return HttpResponse.json({ invoice }, { status: 201 });
      })
    );
    renderDialog("p1");
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    const billFrom = await screen.findByRole("button", { name: /^Bill from / });
    expect(screen.getByRole("button", { name: "Issue anyway (bill it twice)" })).toBeInTheDocument();
    fireEvent.click(billFrom);
    expect(await screen.findByText("Opened invoice")).toBeInTheDocument();
    expect(bodies.map((b) => [b.continue ?? false, b.allowOverlap])).toEqual([
      [false, false],
      [true, false],
    ]);
  });

  it("says AI usage passed through stays on the timesheet", async () => {
    window.history.pushState({}, "", "/timesheet");
    const store = configureStore({ reducer: reducers });
    renderWithProviders(
      <Routes>
        <Route
          path="/timesheet"
          element={
            <CreateInvoiceDialog
              projects={[{ ...projects[0], includeAiCosts: true }, projects[1]]}
              projectId="p1"
              range={range}
              periodName="Last month"
              onClose={() => undefined}
            />
          }
        />
      </Routes>,
      { store }
    );
    expect(screen.getByText(/AI usage this client's timesheet passes through isn't on invoices yet/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Client project"), { target: { value: "p2" } });
    expect(screen.queryByText(/isn't on invoices yet/)).not.toBeInTheDocument();
  });

  it("offers to bill hours without a rate at no charge, keeping an earlier choice to continue", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    server.use(
      http.post(apiPath("/invoices"), async ({ request }) => {
        const body = (await request.json()) as Record<string, unknown>;
        bodies.push(body);
        if (!body.continue) {
          return HttpResponse.json(
            { error: "INV-0006 already bills Acme…", code: "invoice_overlap", details: { continueFrom: "2026-03-15T15:00:00.000Z" } },
            { status: 409 }
          );
        }
        if (!body.allowUnrated) {
          return HttpResponse.json(
            { error: "2 h in this period were tracked without a rate…", code: "invoice_unrated", details: { unratedSeconds: 7200 } },
            { status: 409 }
          );
        }
        return HttpResponse.json({ invoice }, { status: 201 });
      })
    );
    renderDialog("p1");
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    fireEvent.click(await screen.findByRole("button", { name: /^Bill from / }));
    fireEvent.click(await screen.findByRole("button", { name: "Issue anyway, those hours at no charge" }));
    expect(await screen.findByText("Opened invoice")).toBeInTheDocument();
    expect(bodies.map((b) => [b.continue ?? false, b.allowUnrated ?? false])).toEqual([
      [false, false],
      [true, false],
      [true, true],
    ]);
  });

  it("keeps what you typed in From when the saved details arrive late, and saves it if they never do", async () => {
    let release: () => void = () => undefined;
    const late = new Promise<void>((r) => (release = r));
    let saved: unknown = null;
    server.use(
      http.get(apiPath("/invoices/settings"), async () => {
        await late;
        return HttpResponse.json({ error: "down" }, { status: 500 });
      }),
      http.put(apiPath("/invoices/settings"), async ({ request }) => {
        saved = await request.json();
        return HttpResponse.json({ ...settings, invoiceDetails: "Typed LLC" });
      }),
      http.post(apiPath("/invoices"), () => HttpResponse.json({ invoice }, { status: 201 }))
    );
    renderDialog("p1");
    fireEvent.change(screen.getByLabelText("From (you)"), { target: { value: "Typed LLC" } });
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByLabelText("From (you)")).toHaveValue("Typed LLC");
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    expect(await screen.findByText("Opened invoice")).toBeInTheDocument();
    expect(saved).toEqual({ invoiceDetails: "Typed LLC" });
  });

  it("keeps what you typed in From when other saved details arrive late, and issues with it", async () => {
    let release: () => void = () => undefined;
    const late = new Promise<void>((r) => (release = r));
    let saved: unknown = null;
    server.use(
      http.get(apiPath("/invoices/settings"), async () => {
        await late;
        return HttpResponse.json({ ...settings, invoiceDetails: "Saved Co\nOld address" });
      }),
      http.put(apiPath("/invoices/settings"), async ({ request }) => {
        saved = await request.json();
        return HttpResponse.json({ ...settings, invoiceDetails: "Typed LLC" });
      }),
      http.post(apiPath("/invoices"), () => HttpResponse.json({ invoice }, { status: 201 }))
    );
    renderDialog("p1");
    fireEvent.change(screen.getByLabelText("From (you)"), { target: { value: "Typed LLC" } });
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByLabelText("From (you)")).toHaveValue("Typed LLC");
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    expect(await screen.findByText("Opened invoice")).toBeInTheDocument();
    expect(saved).toEqual({ invoiceDetails: "Typed LLC" });
  });

  it("points to the plans when invoices aren't in the plan", async () => {
    server.use(
      http.post(apiPath("/invoices"), () =>
        HttpResponse.json({ error: "Invoices are a Pro feature. Upgrade to Pro at x.", code: "plan_limit" }, { status: 402 })
      )
    );
    renderDialog("p1");
    fireEvent.click(screen.getByRole("button", { name: "Issue invoice" }));
    expect(await screen.findByRole("link", { name: "See plans" })).toHaveAttribute("href", "/billing");
  });
});
