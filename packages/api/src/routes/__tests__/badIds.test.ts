import { api, resetDb, createUser, createProject, disconnect } from "../../test/helpers";
import { prisma } from "../../utils/database";
import { isUnstorableTextError } from "../../middleware/errorHandler";

beforeEach(resetDb);
afterAll(disconnect);

describe("ids and query values with characters no id has", () => {
  it("answers 404 for such an id in the path, before it reaches the database", async () => {
    const { auth } = await createUser();
    for (const path of ["/timers/%00", "/timers/%00/history", "/time-entries/%00", "/projects/%00", "/tasks/a%09b"]) {
      const res = await api().get(path).set(auth);
      expect([path, res.status, res.body]).toEqual([path, 404, { error: "Not found" }]);
    }
    expect((await api().post("/timers/%00/stop").set(auth).send({})).status).toBe(404);
    expect((await api().patch("/timers/%00").set(auth).send({ description: "x" })).status).toBe(404);
    // Ordinary ids still reach their routes: an unknown one gets the route's
    // own 404, a real one its record.
    const unknown = await api().get("/timers/abc").set(auth);
    expect([unknown.status, unknown.body]).toEqual([404, { error: "Timer not found" }]);
  });

  it("still serves a real id", async () => {
    const { user, auth } = await createUser();
    const project = await createProject(user.id);
    const res = await api().get(`/projects/${project.id}`).set(auth);
    expect(res.status).toBe(200);
  });

  it("answers 400 for a NUL in a query string or body the database would get", async () => {
    const { auth } = await createUser();
    for (const path of ["/time-entries?projectId=%00", "/reports/summary?projectId=%00"]) {
      const res = await api().get(path).set(auth);
      expect([path, res.status, res.body.error]).toEqual([path, 400, "The request contains characters that can't be stored"]);
    }
    for (const projectId of ["\u0000", "\uD800", "a\uDC00"]) {
      const body = await api().post("/favorites").set(auth).send({ projectId });
      expect([projectId, body.status, body.body.error]).toEqual([projectId, 400, "The request contains characters that can't be stored"]);
    }
    // Prisma rejects the next $disconnect() while its last query is one it
    // refused (see shutdown.ts); an ordinary one clears that for afterAll.
    await prisma.user.count();
  });

  it("recognizes each way the database refuses such text, and nothing else", async () => {
    const refusals = await Promise.all(
      [
        () => prisma.timer.findFirst({ where: { id: "a\u0000b" } }), // Postgres 22021
        () => prisma.timer.findFirst({ where: { id: "\uD800" } }), // Prisma: unexpected end of hex escape
        () => prisma.timer.findFirst({ where: { id: "a\uDC00" } }), // Prisma: lone leading surrogate
        () => prisma.$queryRaw`SELECT ${"\uD800"}::text`, // a validation error on a raw query
        () => prisma.$queryRaw`SELECT ${"a\u0000b"}::text`,
      ].map((q) => q().then(() => null, (e: unknown) => e))
    );
    expect(refusals.map(isUnstorableTextError)).toEqual([true, true, true, true, true]);
    // Other database errors are not the request's text.
    const other = await prisma.timer.update({ where: { id: "missing" }, data: { description: "x" } }).catch((e: unknown) => e);
    expect(isUnstorableTextError(other)).toBe(false);
  });
});
