import fs from "fs";
import http from "http";
import net from "net";
import os from "os";
import path from "path";
import winston from "winston";
import { createApp } from "../app";
import { flushLogger, gracefulShutdown, serverShutdown } from "../shutdown";
import { prisma } from "../utils/database";
import { disconnect } from "../test/helpers";

afterAll(disconnect);

function fakes(
  over: { closeServer?: () => Promise<void>; disconnect?: () => Promise<void>; drainMs?: number; disconnectMs?: number } = {}
) {
  const calls: string[] = [];
  const shutdown = gracefulShutdown({
    stopJobs: () => calls.push("stopJobs"),
    closeServer: async () => {
      calls.push("closeServer");
      await (over.closeServer ?? (async () => undefined))();
    },
    forceClose: () => calls.push("forceClose"),
    disconnect: async () => {
      calls.push("disconnect");
      await (over.disconnect ?? (async () => undefined))();
    },
    flushLogs: async () => {
      calls.push("flushLogs");
    },
    exit: (code) => calls.push(`exit ${code}`),
    drainMs: over.drainMs,
    disconnectMs: over.disconnectMs,
  });
  return { calls, shutdown };
}

describe("graceful shutdown", () => {
  it("stops jobs, lets requests finish, then disconnects, flushes the logs and exits 0", async () => {
    const { calls, shutdown } = fakes();
    await shutdown("SIGTERM");
    expect(calls).toEqual(["stopJobs", "closeServer", "disconnect", "flushLogs", "exit 0"]);
  });

  it("still exits 0 when the disconnect fails", async () => {
    const { calls, shutdown } = fakes({
      disconnect: async () => {
        throw new Error("boom");
      },
    });
    await shutdown("SIGTERM");
    expect(calls).toEqual(["stopJobs", "closeServer", "disconnect", "flushLogs", "exit 0"]);
  });

  it("survives Prisma's real failure after a refused query", async () => {
    // The last query Prisma was sent is one it refuses: its $disconnect() then rejects.
    await prisma.user.findFirst({ where: { id: "\uD800" } }).catch(() => undefined);
    const rejected = await prisma.$disconnect().then(
      () => false,
      () => true
    );
    await prisma.user.findFirst({ where: { id: "\uD800" } }).catch(() => undefined);
    const { calls, shutdown } = fakes({ disconnect: () => prisma.$disconnect() });
    await shutdown("SIGTERM");
    expect(calls).toEqual(["stopJobs", "closeServer", "disconnect", "flushLogs", "exit 0"]);
    expect(rejected).toBe(true); // the failure this guards against is real
    // An ordinary query clears it for afterAll (the engine never disconnected).
    await prisma.user.count();
  });

  it("drops the connections still open after the drain time, then goes on", async () => {
    const { calls, shutdown } = fakes({ closeServer: () => new Promise(() => undefined), drainMs: 50 });
    await shutdown("SIGTERM");
    expect(calls).toEqual(["stopJobs", "closeServer", "forceClose", "disconnect", "flushLogs", "exit 0"]);
  });

  it("doesn't wait on a disconnect that never finishes", async () => {
    const { calls, shutdown } = fakes({ disconnect: () => new Promise(() => undefined), disconnectMs: 50 });
    await shutdown("SIGTERM");
    expect(calls).toEqual(["stopJobs", "closeServer", "disconnect", "flushLogs", "exit 0"]);
  });

  it("ignores a second signal while shutting down", async () => {
    const { calls, shutdown } = fakes();
    await Promise.all([shutdown("SIGTERM"), shutdown("SIGINT")]);
    expect(calls.filter((c) => c === "stopJobs")).toHaveLength(1);
    expect(calls.filter((c) => c.startsWith("exit"))).toEqual(["exit 0"]);
  });
});

describe("the API server's shutdown", () => {
  it("closes live-board websockets and idle connections instead of waiting for them", async () => {
    const { httpServer, io } = createApp();
    let exitedAt = 0;
    // Set up at startup, as in server.ts.
    const shutdown = serverShutdown({
      httpServer,
      io,
      stopJobs: () => undefined,
      disconnect: async () => undefined,
      exit: () => (exitedAt = Date.now()),
      drainMs: 3000,
      flushLogs: async () => undefined,
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as net.AddressInfo;
    const connect = (request: string, until: RegExp) =>
      new Promise<net.Socket>((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => socket.write(request));
        let seen = "";
        socket.on("data", (d) => {
          seen += d.toString();
          if (until.test(seen)) resolve(socket);
        });
        socket.on("error", reject);
      });
    // A socket.io client's websocket, as the web app's live board keeps open.
    // Like a browser, it answers the server's close frame by closing.
    const websocket = await connect(
      "GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n",
      /101 Switching Protocols/
    );
    let gotCloseFrame = false;
    websocket.on("data", (d: Buffer) => {
      for (let i = 0; i < d.length; i++)
        if ((d[i] & 0x0f) === 0x8 && (d[i] & 0x80) !== 0) {
          gotCloseFrame = true;
          websocket.destroy();
        }
    });
    // And an idle keep-alive connection after a request.
    const keepAlive = await connect("GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n", /"status":"OK"/);
    const closed = (s: net.Socket) => new Promise<void>((resolve) => (s.destroyed ? resolve() : s.once("close", () => resolve())));

    const started = Date.now();
    await shutdown("SIGTERM");
    await Promise.all([closed(websocket), closed(keepAlive)]);
    expect(exitedAt).toBeGreaterThan(0);
    // Well before the drain time: nothing was left to force.
    expect(exitedAt - started).toBeLessThan(1500);
    expect(gotCloseFrame).toBe(true); // told to go, not just dropped
    expect(httpServer.listening).toBe(false);
  });
});

describe("the API server's shutdown, with a request still running", () => {
  it("closes its keep-alive connection once the response is sent", async () => {
    // A slow request whose response keeps the connection alive.
    const httpServer = http.createServer((_req, res) => {
      setTimeout(() => res.end("done"), 300);
    });
    let exitedAt = 0;
    const shutdown = serverShutdown({
      httpServer,
      io: { engine: { close: () => undefined } }, // no realtime clients here
      stopJobs: () => undefined,
      disconnect: async () => undefined,
      exit: () => (exitedAt = Date.now()),
      drainMs: 3000,
      flushLogs: async () => undefined,
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as net.AddressInfo;
    const socket = net.connect(port, "127.0.0.1", () => socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n"));
    let response = "";
    socket.on("data", (d) => (response += d.toString()));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    await new Promise((r) => setTimeout(r, 50)); // the request is in flight

    const started = Date.now();
    await shutdown("SIGTERM");
    await closed;
    expect(response).toMatch(/done$/); // it finished, then was closed
    expect(exitedAt - started).toBeLessThan(800); // the response's 300 ms, not a keep-alive timeout nor the drain
  });
});

describe("the API server's shutdown, with clients that don't cooperate", () => {
  it("drops a websocket whose client never answers the close frame", async () => {
    const { httpServer, io } = createApp();
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as net.AddressInfo;
    let exitedAt = 0;
    // Set up at startup, as in server.ts, so it sees the upgrade.
    const shutdown = serverShutdown({
      httpServer,
      io,
      stopJobs: () => undefined,
      disconnect: async () => undefined,
      exit: () => (exitedAt = Date.now()),
      drainMs: 3000,
      graceMs: 200,
      flushLogs: async () => undefined,
    });
    // A client gone dark (a laptop with its lid shut): it reads nothing back.
    const socket = net.connect(port, "127.0.0.1", () =>
      socket.write(
        "GET /socket.io/?EIO=4&transport=websocket HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
      )
    );
    await new Promise<void>((resolve) => socket.on("data", (d) => /101 Switching Protocols/.test(d.toString()) && resolve()));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const started = Date.now();
    await shutdown("SIGTERM");
    await closed;
    expect(exitedAt - started).toBeLessThan(1500); // dropped, not the drain time
  });

  it("lets a large response finish even when its reader is slow", async () => {
    const size = 8 * 1024 * 1024;
    const httpServer = http.createServer((_req, res) => res.end(Buffer.alloc(size, 120)));
    let exitedAt = 0;
    const shutdown = serverShutdown({
      httpServer,
      io: { engine: { close: () => undefined } }, // no realtime clients here
      stopJobs: () => undefined,
      disconnect: async () => undefined,
      exit: () => (exitedAt = Date.now()),
      drainMs: 5000,
      flushLogs: async () => undefined,
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as net.AddressInfo;
    const socket = net.connect(port, "127.0.0.1", () => socket.write("GET / HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n"));
    let received = Buffer.alloc(0);
    let slowReader = true;
    socket.on("data", (d: Buffer) => {
      received = Buffer.concat([received, d]);
      if (slowReader) socket.pause(); // the response is end()ed but far from flushed
    });
    await new Promise((r) => setTimeout(r, 100));
    const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
    const shuttingDown = shutdown("SIGTERM");
    // Keep reading slowly for a while, then normally.
    const slow = setInterval(() => socket.resume(), 50);
    setTimeout(() => {
      clearInterval(slow);
      slowReader = false;
      socket.resume();
    }, 600);
    await shuttingDown;
    await closed;
    const body = received.subarray(received.indexOf("\r\n\r\n") + 4);
    expect(body.length).toBe(size); // the whole response, not a cut one
    expect(exitedAt).toBeGreaterThan(0);
  });
});

describe("the API server's shutdown, with requests arriving as it starts", () => {
  const start = async (handler: http.RequestListener) => {
    const httpServer = http.createServer(handler);
    const exits: number[] = [];
    const shutdown = serverShutdown({
      httpServer,
      io: { engine: { close: () => undefined } }, // no realtime clients here
      stopJobs: () => undefined,
      disconnect: async () => undefined,
      exit: () => exits.push(Date.now()),
      drainMs: 3000,
      graceMs: 200,
      flushLogs: async () => undefined,
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as net.AddressInfo;
    return { httpServer, shutdown, exits, port };
  };
  const read = (socket: net.Socket) => {
    const got = { text: "", closed: new Promise<void>((resolve) => socket.once("close", () => resolve())) };
    socket.on("data", (d) => (got.text += d.toString()));
    return got;
  };
  const request = (path: string) => `GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: keep-alive\r\n\r\n`;

  it("answers the request on a connection opened just before (as nginx opens one per request)", async () => {
    let answeredAt = 0;
    const { httpServer, shutdown, exits, port } = await start((_req, res) => {
      setTimeout(() => {
        answeredAt = Date.now();
        res.end("done");
      }, 100);
    });
    // SIGTERM lands between the accept and the request's first byte.
    let shuttingDown: Promise<void> | undefined;
    httpServer.once("connection", () => (shuttingDown = shutdown("SIGTERM")));
    const socket = net.connect(port, "127.0.0.1", () => socket.write(request("/")));
    const got = read(socket);
    await got.closed;
    await shuttingDown;
    expect(got.text).toMatch(/^HTTP\/1\.1 200[\s\S]*done$/);
    expect(exits).toHaveLength(1);
    expect(exits[0]).toBeGreaterThanOrEqual(answeredAt); // it waited for the handler
  });

  it("ends a new connection that never sends its request", async () => {
    const { shutdown, exits, port } = await start((_req, res) => res.end("done"));
    const socket = net.connect(port, "127.0.0.1"); // a browser's preconnect
    const got = read(socket);
    await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
    await new Promise((r) => setTimeout(r, 20));
    const started = Date.now();
    const shuttingDown = shutdown("SIGTERM");
    socket.once("end", () => socket.end()); // closes when told to, like a browser
    await got.closed;
    await shuttingDown;
    expect(exits).toHaveLength(1);
    expect(exits[0] - started).toBeLessThan(1000); // the grace time, not the drain
  });

  it("doesn't run a request that crosses the close of an idle keep-alive connection", async () => {
    const ran: string[] = [];
    const { shutdown, exits, port } = await start((req, res) => {
      ran.push(req.url ?? "");
      res.end("done");
    });
    const socket = net.connect(port, "127.0.0.1", () => socket.write(request("/first")));
    const got = read(socket);
    await new Promise<void>((resolve) => socket.on("data", () => /done$/.test(got.text) && resolve()));
    socket.once("end", () => socket.end());
    const shuttingDown = shutdown("SIGTERM");
    socket.write(request("/second")); // sent as the server's FIN goes out
    await got.closed;
    await shuttingDown;
    // Either answered or never run: here never run, so the client can resend it.
    expect(ran).toEqual(["/first"]);
    expect(got.text.match(/HTTP\/1\.1 200/g)).toHaveLength(1);
    expect(exits).toHaveLength(1);
  });

  it("answers every pipelined request before closing the connection", async () => {
    const answered: string[] = [];
    const { shutdown, exits, port } = await start((req, res) => {
      setTimeout(
        () => {
          answered.push(req.url ?? "");
          res.end(`done ${req.url}`);
        },
        req.url === "/first" ? 50 : 300
      );
    });
    const socket = net.connect(port, "127.0.0.1", () => socket.write(request("/first") + request("/second")));
    const got = read(socket);
    socket.once("end", () => socket.end());
    await new Promise((r) => setTimeout(r, 20)); // both are in flight
    await shutdown("SIGTERM");
    await got.closed;
    expect(got.text).toMatch(/done \/first[\s\S]*done \/second$/);
    expect(answered).toEqual(["/first", "/second"]);
    expect(exits).toHaveLength(1);
  });
});

describe("the API server, given an upgrade it doesn't serve", () => {
  it("survives the client resetting the connection", async () => {
    const { httpServer, io } = createApp();
    const shutdown = serverShutdown({
      httpServer,
      io,
      stopJobs: () => undefined,
      disconnect: async () => undefined,
      exit: () => undefined,
      flushLogs: async () => undefined,
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port } = httpServer.address() as net.AddressInfo;
    const upgraded = new Promise<void>((resolve) => httpServer.once("upgrade", () => resolve()));
    const socket = net.connect(port, "127.0.0.1", () =>
      socket.write(
        "GET /nope HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n"
      )
    );
    await upgraded;
    socket.resetAndDestroy();
    await new Promise((r) => setTimeout(r, 200));
    const health = await new Promise<number>((resolve, reject) =>
      http.get({ host: "127.0.0.1", port, path: "/health", agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      }).on("error", reject)
    );
    expect(health).toBe(200); // still up
    await shutdown("SIGTERM");
  });
});

describe("flushLogger", () => {
  const withLogFile = async (run: (target: winston.Logger, file: string) => Promise<void>) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tt-log-"));
    const file = path.join(dir, "combined.log");
    const target = winston.createLogger({ transports: [new winston.transports.File({ filename: file })] });
    try {
      await run(target, file);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  it("returns once the log file holds what was logged, even while it is still opening", () =>
    withLogFile(async (target, file) => {
      target.info("Process terminated");
      const started = Date.now();
      await flushLogger(target, 3000);
      expect(fs.readFileSync(file, "utf8")).toMatch(/Process terminated/);
      expect(Date.now() - started).toBeLessThan(1000); // the file closing, not the timeout
    }));

  it("does the same for a file opened long ago", () =>
    withLogFile(async (target, file) => {
      target.info("Server running");
      await new Promise((r) => setTimeout(r, 200));
      for (let i = 0; i < 200; i++) target.info(`line ${i}`);
      target.info("Process terminated");
      await flushLogger(target, 3000);
      expect(fs.readFileSync(file, "utf8")).toMatch(/line 199[^]*Process terminated/);
    }));

  it("drops entries logged after it instead of throwing", () =>
    withLogFile(async (target, file) => {
      target.info("Process terminated");
      await flushLogger(target, 3000);
      expect(() => target.info("Idle sweeper paused 1 timer(s)")).not.toThrow();
      await new Promise((r) => setTimeout(r, 50)); // nothing thrown later either
      expect(fs.readFileSync(file, "utf8")).not.toMatch(/Idle sweeper/);
    }));
});
