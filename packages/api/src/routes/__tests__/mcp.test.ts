import { prisma } from "../../utils/database";
import { api, resetDb, createUser, createApiKey, createProject, disconnect } from "../../test/helpers";
import { logger } from "../../utils/logger";
import * as timers from "../../services/timers";

beforeEach(resetDb);
afterAll(disconnect);

let rpcId = 0;
async function rpc(auth: Record<string, string>, method: string, params: Record<string, unknown> = {}) {
  rpcId += 1;
  const res = await api()
    .post("/mcp")
    .set(auth)
    .set("Accept", "application/json, text/event-stream")
    .send({ jsonrpc: "2.0", id: rpcId, method, params });
  return res;
}

async function call(auth: Record<string, string>, name: string, args: Record<string, unknown> = {}) {
  const res = await rpc(auth, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  const result = res.body.result;
  const text: string = result.content[0].text;
  return { isError: Boolean(result.isError), text, data: result.isError ? null : JSON.parse(text) };
}

describe("remote MCP endpoint", () => {
  it("initializes with instructions and lists the agent toolset", async () => {
    const { user } = await createUser();
    const key = await createApiKey(user.id, { name: "Claude Code" });
    const init = await rpc(key.auth, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe("timetrack");
    expect(init.body.result.instructions).toMatch(/parallel/);

    const list = await rpc(key.auth, "tools/list");
    const names = list.body.result.tools.map((t: { name: string }) => t.name).sort();
    expect(names).toEqual(
      [
        "add_note",
        "bulk_update_entries",
        "create_invoice",
        "list_invoices",
        "update_invoice",
        "create_share_link",
        "list_share_links",
        "report_usage",
        "revoke_share_link",
        "timesheet",
        "create_entry",
        "create_project",
        "create_task",
        "delete_entry",
        "entry_history",
        "get_timer",
        "heartbeat_timer",
        "list_entries",
        "list_projects",
        "list_tasks",
        "list_timers",
        "pause_timer",
        "resume_timer",
        "start_timer",
        "stop_timer",
        "update_entry",
        "update_project",
        "update_task",
        "update_timer",
        "whoami",
      ].sort()
    );
    // No legacy single-timer language anywhere in tool descriptions.
    expect(JSON.stringify(list.body.result.tools)).not.toMatch(/only one timer|current_timer/i);
  });

  it("runs parallel timers, pauses, edits past entries and logs notes", async () => {
    const { user } = await createUser();
    const key = await createApiKey(user.id, { name: "Claude Code" });
    const project = await createProject(user.id, { name: "Acme", repoPatterns: ["github.com/acme/web"] });

    const a = await call(key.auth, "start_timer", { sessionKey: "s-a", description: "API", gitRemote: "git@github.com:acme/web.git" });
    const b = await call(key.auth, "start_timer", { sessionKey: "s-b", description: "UI" });
    expect(a.data.timer.project).toMatchObject({ id: project.id });
    expect(a.data.matchedRepoPattern).toBe("github.com/acme/web");
    expect(b.data.created).toBe(true);

    // Idempotent restart of the same session
    const again = await call(key.auth, "start_timer", { sessionKey: "s-a" });
    expect(again.data.created).toBe(false);
    expect(again.data.timer.id).toBe(a.data.timer.id);

    const ambiguous = await call(key.auth, "stop_timer", {});
    expect(ambiguous.data).toMatchObject({ stopped: false });
    expect(ambiguous.data.running).toHaveLength(2);

    expect((await call(key.auth, "pause_timer", { timerId: b.data.timer.id })).data.timer.status).toBe("paused");
    expect((await call(key.auth, "add_note", { timerId: a.data.timer.id, note: "Added pagination" })).data.note.body).toBe("Added pagination");

    const stopOne = await call(key.auth, "stop_timer", {});
    expect(stopOne.data).toMatchObject({ stopped: true });
    expect(stopOne.data.timer.id).toBe(a.data.timer.id);

    // Edit a past entry
    const backfill = await call(key.auth, "create_entry", {
      startTime: new Date(Date.now() - 3 * 3600_000).toISOString(),
      endTime: new Date(Date.now() - 2 * 3600_000).toISOString(),
      description: "Forgot to track",
    });
    const edited = await call(key.auth, "update_entry", {
      entryId: backfill.data.entry.id,
      description: "Investigated flaky CI",
      projectId: project.id,
    });
    expect(edited.data.entry).toMatchObject({ description: "Investigated flaky CI", projectId: project.id });
    const history = await call(key.auth, "entry_history", { entryId: backfill.data.entry.id });
    expect(history.data.events.map((e: { action: string }) => e.action)).toEqual(["create", "update"]);
    expect(history.data.events[1]).toMatchObject({ actorLabel: "Claude Code", via: "mcp" });

    const entries = await call(key.auth, "list_entries", { projectId: project.id });
    expect(entries.data.entries.length).toBeGreaterThanOrEqual(1);
  });

  it("returns tool errors (not transport errors) for bad input and other users' data", async () => {
    const alice = await createUser();
    const bob = await createUser();
    const aliceKey = await createApiKey(alice.user.id);
    const bobKey = await createApiKey(bob.user.id);
    const t = await call(aliceKey.auth, "start_timer", {});

    const stolen = await call(bobKey.auth, "pause_timer", { timerId: t.data.timer.id });
    expect(stolen.isError).toBe(true);
    expect(stolen.text).toMatch(/not found/i);

    const future = await call(aliceKey.auth, "pause_timer", {
      timerId: t.data.timer.id,
      at: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(future.isError).toBe(true);
    expect(future.text).toMatch(/future/);
    expect(await prisma.timer.count({ where: { status: "running" } })).toBe(1);
  });

  it("requires auth and advertises Bearer", async () => {
    const res = await api()
      .post("/mcp")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(res.status).toBe(401);
    expect(res.headers["www-authenticate"]).toMatch(/Bearer/);
    const { auth } = await createUser();
    expect((await api().get("/mcp").set(auth)).status).toBe(405);
  });
});

describe("MCP tool arguments with characters no id has", () => {
  it("are not found, before any query, whichever kind of id they are", async () => {
    const { user } = await createUser();
    const key = await createApiKey(user.id, { name: "Claude Code" });
    const logged = jest.spyOn(logger, "error");
    try {
      for (const [name, args, what] of [
        ["stop_timer", { timerId: "\u0000" }, "Timer"],
        ["get_timer", { timerId: "\uD800" }, "Timer"],
        ["stop_timer", { timerId: "a\uDC00" }, "Timer"],
        ["list_entries", { projectId: "\u0000" }, "Project"], // optional id
        ["list_entries", { projectId: "\uD800" }, "Project"],
        ["delete_entry", { entryId: "\uD800" }, "Time entry"],
        ["start_timer", { description: "x", projectId: "\uD800" }, "Project"],
        ["update_timer", { timerId: "abc", projectId: "\u0000" }, "Project"], // clearable id
        ["bulk_update_entries", { entryIds: ["ok", "\uD800"], description: "x" }, "Time entry"],
      ] as const) {
        const res = await call(key.auth, name, args);
        expect([name, res.isError, res.text.includes(`${what} not found`)]).toEqual([name, true, true]);
      }
      expect(logged.mock.calls.filter((args) => String(args[0]) === "MCP tool failed")).toEqual([]);
    } finally {
      logged.mockRestore();
    }
  });

  it("report text the database refuses as the caller's error, not an internal one", async () => {
    const { user } = await createUser();
    const key = await createApiKey(user.id, { name: "Claude Code" });
    // A real refusal (Postgres 22021), from wherever such text could still get through.
    const refusal = await prisma.timer.findFirst({ where: { id: "a\u0000b" } }).catch((e: unknown) => e);
    jest.spyOn(timers, "getTimerDetail").mockRejectedValueOnce(refusal);
    const logged = jest.spyOn(logger, "error");
    try {
      const res = await call(key.auth, "get_timer", { timerId: "abc" });
      expect([res.isError, res.text]).toEqual([true, "Error: The request contains characters that can't be stored"]);
      expect(logged.mock.calls.filter((args) => String(args[0]) === "MCP tool failed")).toEqual([]);
    } finally {
      jest.restoreAllMocks();
    }
  });
});

describe("invoice tools", () => {
  it("issue an invoice from local dates, refuse to bill a period twice, and mark it paid", async () => {
    const { user } = await createUser({ defaultHourlyRate: 120 });
    const key = await createApiKey(user.id, { name: "Claude Code" });
    const acme = await createProject(user.id, { name: "Acme" });
    const t = await call(key.auth, "start_timer", { description: "Checkout flow", projectId: acme.id, sessionKey: "inv-1" });
    // 2 h on 2026-03-02 in São Paulo (UTC-3).
    await prisma.timeEntry.updateMany({
      where: { timerId: t.data.timer.id },
      data: { startTime: new Date("2026-03-02T12:00:00Z"), endTime: new Date("2026-03-02T14:00:00Z"), isRunning: false, duration: 7200 },
    });
    await prisma.timer.update({ where: { id: t.data.timer.id }, data: { status: "stopped" } });

    const range = { projectId: acme.id, startDate: "2026-03-01", endDate: "2026-03-31", timezone: "America/Sao_Paulo" };
    // Agents often send "" for an optional field they don't use.
    const issued = await call(key.auth, "create_invoice", { ...range, dueDays: 30, memo: "Thanks!", number: "" });
    expect(issued.isError).toBe(false);
    expect(issued.data.invoice).toMatchObject({
      number: "INV-0001",
      projectName: "Acme",
      total: 240,
      currency: "USD",
      lines: 1,
      periodStart: "2026-03-01T03:00:00.000Z",
      period: { from: "2026-03-01", through: "2026-03-31" },
      timezone: "America/Sao_Paulo",
      aiUsage: null,
    });
    expect(issued.data.url).toMatch(new RegExp(`/invoices/${issued.data.invoice.id}$`));
    const stored = await prisma.invoice.findUniqueOrThrow({ where: { id: issued.data.invoice.id } });
    // The period is local: São Paulo's March 1 starts at 03:00 UTC.
    expect(stored.periodStart.toISOString()).toBe("2026-03-01T03:00:00.000Z");
    expect(stored.notes).toBe("Thanks!");

    const again = await call(key.auth, "create_invoice", range);
    expect(again.isError).toBe(true);
    expect(again.text).toMatch(/INV-0001 already bills Acme/);

    // update_invoice sets status only: a memo sent along is not applied.
    await call(key.auth, "update_invoice", { invoiceId: issued.data.invoice.id, status: "issued", memo: "Pay to IBAN XX00" });
    expect((await prisma.invoice.findUniqueOrThrow({ where: { id: issued.data.invoice.id } })).notes).toBe("Thanks!");
    const paid = await call(key.auth, "update_invoice", { invoiceId: issued.data.invoice.id, status: "paid" });
    expect(paid.data.invoice.status).toBe("paid");
    const list = await call(key.auth, "list_invoices", {});
    expect(list.data.invoices).toEqual([expect.objectContaining({ number: "INV-0001", status: "paid", total: 240 })]);
    expect((await call(key.auth, "update_invoice", { invoiceId: "nope", status: "paid" })).text).toMatch(/Invoice not found/);
  });
});
