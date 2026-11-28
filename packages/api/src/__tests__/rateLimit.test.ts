import request from "supertest";
import { createApp } from "../app";
import { disconnect } from "../test/helpers";

afterAll(disconnect);

// The suite runs with the limiter off (src/test/env.ts); this app has it on,
// with a budget of 2 anonymous requests per address.
function limitedApp() {
  const saved = { off: process.env.DISABLE_RATE_LIMIT, max: process.env.RATE_LIMIT_MAX_REQUESTS };
  process.env.DISABLE_RATE_LIMIT = "false";
  process.env.RATE_LIMIT_MAX_REQUESTS = "2";
  try {
    return createApp().app;
  } finally {
    process.env.DISABLE_RATE_LIMIT = saved.off;
    if (saved.max === undefined) delete process.env.RATE_LIMIT_MAX_REQUESTS;
    else process.env.RATE_LIMIT_MAX_REQUESTS = saved.max;
  }
}

describe("the global rate limit", () => {
  it("counts anonymous requests per address", async () => {
    const app = limitedApp();
    const from = (ip: string) => request(app).get("/projects").set("X-Forwarded-For", ip);
    expect((await from("198.51.100.1")).status).toBe(401);
    expect((await from("198.51.100.1")).status).toBe(401);
    expect((await from("198.51.100.1")).status).toBe(429);
    expect((await from("198.51.100.2")).status).toBe(401); // another address, its own budget
  });

  it("never counts the health check, whatever address it claims", async () => {
    const app = limitedApp();
    // As through the droplet's prefix `location /health` (until the
    // go-live.md edit), which passes a caller's X-Forwarded-For on unchanged
    // for every path it matches: someone naming another address.
    for (const [path, status] of [
      ["/health", 200],
      ["/health/", 200],
      ["/health?probe=1", 200],
      ["/healthz", 404],
      ["/health/x", 404],
      ["/health.json", 404],
    ] as const) {
      const res = await request(app).get(path).set("X-Forwarded-For", "198.51.100.3");
      expect(res.status).toBe(status);
      expect(res.headers["ratelimit-remaining"]).toBeUndefined();
    }
    // That address still has its whole allowance.
    const res = await request(app).get("/projects").set("X-Forwarded-For", "198.51.100.3");
    expect(res.status).toBe(401);
    expect(res.headers["ratelimit-remaining"]).toBe("1");
  });
});
