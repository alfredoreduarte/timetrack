// A pool as small as production's (one vCPU: about three connections), set
// before the database client is loaded: issuing holds a per-account lock,
// and the lock holder must never need a second connection while other
// issues wait for the lock holding theirs.
const base = process.env.DATABASE_URL as string;
process.env.DATABASE_URL = `${base}${base.includes("?") ? "&" : "?"}connection_limit=3`;

/* eslint-disable @typescript-eslint/no-var-requires */
const { prisma } = require("../../utils/database") as typeof import("../../utils/database");
const helpers = require("../../test/helpers") as typeof import("../../test/helpers");
/* eslint-enable @typescript-eslint/no-var-requires */
const { api, resetDb, createUser, createProject, disconnect } = helpers;

beforeEach(resetDb);
afterAll(disconnect);

const WEEK = { startDate: "2026-03-01T00:00:00Z", endDate: "2026-03-08T00:00:00Z", timezone: "UTC" };

it("issues more invoices at once than the pool has connections, promptly", async () => {
  const { user, auth } = await createUser({ defaultHourlyRate: 100 });
  const projects = await Promise.all(
    [1, 2, 3, 4, 5].map(async (i) => {
      const p = await createProject(user.id, { name: `P${i}`, hourlyRate: 100 });
      await prisma.timeEntry.create({
        data: {
          userId: user.id,
          projectId: p.id,
          startTime: new Date("2026-03-02T09:00:00Z"),
          endTime: new Date("2026-03-02T10:00:00Z"),
          duration: 3600,
          isRunning: false,
          hourlyRateSnapshot: 100,
        },
      });
      return p;
    })
  );
  const started = Date.now();
  const results = await Promise.all(projects.map((p) => api().post("/invoices").set(auth).send({ projectId: p.id, ...WEEK })));
  expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
  expect(new Set(results.map((r) => r.body.invoice.number)).size).toBe(5);
  // A lock holder waiting for a connection would take the pool timeout (10 s).
  expect(Date.now() - started).toBeLessThan(5000);
});
