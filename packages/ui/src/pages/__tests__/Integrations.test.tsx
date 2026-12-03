import { describe, it, expect, beforeEach } from "vitest";
import { screen, fireEvent, waitFor } from "@testing-library/react";
import { http, HttpResponse } from "msw";
import { renderWithProviders } from "../../test/utils";
import { server, apiPath } from "../../test/mocks/server";
import Integrations from "../Integrations";

const timer = (id: string, agent: string | null) => ({ id, agent, isAiGenerated: true, status: "stopped" });

function withTimers(timers: Array<Record<string, unknown>>) {
  server.use(http.get(apiPath("/timers"), () => HttpResponse.json({ timers })));
}

const snippet = (label: string) => screen.getByLabelText(label).textContent ?? "";

beforeEach(() => {
  window.history.pushState({}, "", "/integrations");
});

describe("Integrations", () => {
  it("shows the Claude Code plugin by default", async () => {
    withTimers([]);
    renderWithProviders(<Integrations />);
    expect(screen.getByRole("button", { name: "Claude Code" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("2. Install the Claude Code plugin")).toBeInTheDocument();
    expect(snippet("Install command")).toBe("claude plugin install timetrack --marketplace alfredoreduarte/timetrack");
    expect(await screen.findByText(/Waiting for your first session… open Claude Code/)).toBeInTheDocument();
  });

  it("switches to the Codex steps and keeps the choice in the address", async () => {
    withTimers([]);
    renderWithProviders(<Integrations />);
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    expect(window.location.search).toBe("?agent=codex");
    expect(screen.getByText("2. Install the Codex hooks")).toBeInTheDocument();
    expect(snippet("Install command")).toMatch(
      /^curl -fsSL https:\/\/raw\.githubusercontent\.com\/alfredoreduarte\/timetrack\/main\/plugins\/timetrack\/codex\/install\.sh \| (TIMETRACK_API_URL=\S+ )?sh$/
    );
    expect(snippet("Shell profile lines")).toMatch(/^case \$- in \*i\*\) export TIMETRACK_API_KEY=tt_your_key( TIMETRACK_API_URL=\S+)? ;; esac$/);
    expect(screen.getByText("3. Trust the hooks and start a session")).toBeInTheDocument();
    expect(snippet("Import command")).toContain("node ~/.codex/timetrack/import-transcripts.mjs --agent codex --dry-run");
    fireEvent.click(screen.getByRole("button", { name: "Claude Code" }));
    expect(window.location.search).toBe("");
    expect(snippet("Import command")).toContain("plugins/timetrack/scripts/import-transcripts.mjs --dry-run");
  });

  it("opens on Codex from ?agent=codex and names the key after it", async () => {
    window.history.pushState({}, "", "/integrations?agent=codex");
    withTimers([]);
    let body: Record<string, unknown> | null = null;
    server.use(
      http.post(apiPath("/api-keys"), async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ token: "tt_new_key", apiKey: { id: "k1" } }, { status: 201 });
      })
    );
    renderWithProviders(<Integrations />);
    expect(screen.getByRole("button", { name: "Codex" })).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    await waitFor(() => expect(snippet("Shell profile lines")).toMatch(/^case \$- in \*i\*\) export TIMETRACK_API_KEY=tt_new_key/));
    expect(body).toEqual({ name: "Codex", aiByDefault: true });
  });

  it("counts each agent's own sessions as connected", async () => {
    withTimers([timer("t1", "claude_code"), timer("t2", "claude_code"), timer("t3", null)]);
    renderWithProviders(<Integrations />);
    expect(await screen.findByText(/Connected — 3 agent sessions tracked/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    expect(screen.getByText(/Waiting for your first session… open Codex/)).toBeInTheDocument();
  });

  it("doesn't count imported past sessions as connected", async () => {
    window.history.pushState({}, "", "/integrations?agent=codex");
    withTimers([
      { ...timer("t1", "codex"), createdVia: "import" },
      { ...timer("t2", "codex"), createdVia: "import" },
    ]);
    renderWithProviders(<Integrations />);
    expect(await screen.findByText(/Waiting for your first session… open Codex in any repository\. \(2 past sessions imported so far\.\)/)).toBeInTheDocument();
    expect(screen.queryByText(/Connected/)).not.toBeInTheDocument();
  });

  it("shows Codex as connected once a Codex session is tracked", async () => {
    window.history.pushState({}, "", "/integrations?agent=codex");
    withTimers([{ ...timer("t1", "codex"), createdVia: "codex" }, timer("t2", "claude_code")]);
    renderWithProviders(<Integrations />);
    expect(await screen.findByText(/Connected — 1 Codex session tracked/)).toBeInTheDocument();
  });

  it("doesn't take a Codex timer started over MCP as the hooks working", async () => {
    window.history.pushState({}, "", "/integrations?agent=codex");
    withTimers([{ ...timer("t1", "codex"), createdVia: "mcp" }]);
    renderWithProviders(<Integrations />);
    expect(await screen.findByText(/Waiting for your first session… open Codex in any repository\.$/)).toBeInTheDocument();
    expect(screen.queryByText(/Connected/)).not.toBeInTheDocument();
    expect(screen.queryByText(/imported so far/)).not.toBeInTheDocument();
  });
});
