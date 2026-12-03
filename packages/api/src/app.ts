import express from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createServer } from "http";
import { Server } from "socket.io";
import dotenv from "dotenv";
import swaggerUi from "swagger-ui-express";
import swaggerJsdoc from "swagger-jsdoc";

import { errorHandler } from "./middleware/errorHandler";
import { sanitizeInputs } from "./middleware/sanitization";
import { hasBadChars } from "./services/text";
import { logger } from "./utils/logger";
import { prisma } from "./utils/database";
import { setRealtimeServer } from "./realtime";
import jwt from "jsonwebtoken";

// Import routes
import authRoutes from "./routes/auth";
import userRoutes from "./routes/users";
import projectRoutes from "./routes/projects";
import taskRoutes from "./routes/tasks";
import timeEntryRoutes from "./routes/timeEntries";
import reportRoutes from "./routes/reports";
import favoriteRoutes from "./routes/favorites";
import apiKeyRoutes from "./routes/apiKeys";
import timerRoutes from "./routes/timers";
import agentEventRoutes from "./routes/agentEvents";
import mcpRoutes from "./routes/mcp";
import agentSessionRoutes from "./routes/agentSessions";
import { shareLinksRouter, publicRouter } from "./routes/shareLinks";
import invoiceRoutes from "./routes/invoices";
import billingRoutes, { stripeWebhook } from "./routes/billing";

// Load environment variables
dotenv.config();

/**
 * Builds the Express app, HTTP server and Socket.IO instance without
 * listening. server.ts calls listen(); tests mount the app directly via
 * supertest against a real database.
 */
export function createApp() {
  const app = express();
  const httpServer = createServer(app);

  // CORS configuration for development - allow frontend origins
  const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",").map((origin) => origin.trim())
    : [
        "http://localhost:3010", // Web UI port
        "http://localhost:5173", // Vite dev server (Electron frontend)
        "http://localhost:3011", // API port for direct access
        "file://", // Electron apps
      ];

  // Log allowed origins for debugging
  logger.info("Allowed CORS origins:", allowedOrigins);

  const io = new Server(httpServer, {
    cors: {
      origin: allowedOrigins,
      methods: ["GET", "POST"],
      credentials: true,
    },
  });

  const PORT = process.env.PORT || 3011;

  // Swagger configuration
  const swaggerOptions = {
    definition: {
      openapi: "3.0.0",
      info: {
        title: "TimeTrack API",
        version: "1.0.0",
        description: "A comprehensive time tracking API similar to Toggl",
      },
      servers: [
        {
          url: `http://localhost:${PORT}`,
          description: "Development server",
        },
      ],
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
          },
        },
      },
      security: [
        {
          bearerAuth: [],
        },
      ],
    },
    apis: ["./src/routes/*.ts"], // Path to the API docs
  };

  const specs = swaggerJsdoc(swaggerOptions);

  // Trust the first reverse proxy (nginx in front of the API container).
  // Without this, every IP-based rate limiter sees the docker-network IP of
  // the proxy and effectively becomes a single global bucket across all
  // callers — making the per-IP caps meaningless. With it set to 1, req.ip
  // resolves to the real client IP from X-Forwarded-For.
  app.set("trust proxy", 1);

  // Middleware
  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: true,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: [
            "'self'",
            // Allow swagger UI scripts (only in development)
            ...(process.env.NODE_ENV === "development"
              ? [
                  "'unsafe-inline'", // For swagger UI
                  "'unsafe-eval'", // For swagger UI
                  "cdn.jsdelivr.net",
                  "unpkg.com",
                ]
              : []),
          ],
          styleSrc: [
            "'self'",
            "'unsafe-inline'", // For swagger UI styling
            "cdn.jsdelivr.net",
            "fonts.googleapis.com",
          ],
          imgSrc: ["'self'", "data:", "https:"],
          fontSrc: ["'self'", "fonts.gstatic.com"],
          connectSrc: [
            "'self'",
            // Add allowed domains from environment
            ...(process.env.CSP_ALLOWED_DOMAINS
              ? process.env.CSP_ALLOWED_DOMAINS.split(",").map((domain) =>
                  domain.trim()
                )
              : []),
          ],
          frameSrc: ["'none'"],
          objectSrc: ["'none'"],
          mediaSrc: ["'self'"],
          manifestSrc: ["'self'"],
          workerSrc: ["'none'"],
          childSrc: ["'none'"],
          formAction: ["'self'"],
          frameAncestors: ["'none'"],
          baseUri: ["'self'"],
          upgradeInsecureRequests:
            process.env.NODE_ENV === "production" ? [] : null,
        },
        reportOnly: process.env.CSP_REPORT_ONLY === "true", // Configurable via environment
      },
      crossOriginEmbedderPolicy: process.env.NODE_ENV === "production",
      crossOriginOpenerPolicy: { policy: "same-origin" },
      crossOriginResourcePolicy: { policy: "cross-origin" },
      dnsPrefetchControl: { allow: false },
      frameguard: { action: "deny" },
      hidePoweredBy: true,
      hsts: {
        maxAge: 31536000, // 1 year
        includeSubDomains: true,
        preload: true,
      },
      ieNoOpen: true,
      noSniff: true,
      originAgentCluster: true,
      permittedCrossDomainPolicies: false,
      referrerPolicy: { policy: "strict-origin-when-cross-origin" },
      xssFilter: true,
    })
  );

  // Enhanced CORS configuration
  app.use(
    cors({
      origin: function (
        origin: string | undefined,
        callback: (err: Error | null, allow?: boolean) => void
      ) {
        // Allow requests with no origin (like mobile apps, Electron apps, or curl requests)
        if (!origin) {
          return callback(null, true);
        }

        // Allow file:// protocol (Electron apps)
        if (origin.startsWith("file://")) {
          logger.info(`Allowing Electron app origin: ${origin}`);
          return callback(null, true);
        }

        if (allowedOrigins.indexOf(origin) !== -1) {
          callback(null, true);
        } else {
          logger.warn(
            `Origin ${origin} not in allowed list: ${JSON.stringify(
              allowedOrigins
            )}`
          );
          // In development, allow all origins for easier testing
          if (process.env.NODE_ENV === "development") {
            logger.info("Allowing origin in development mode");
            callback(null, true);
          } else {
            logger.error(`CORS blocked origin: ${origin}`);
            callback(new Error("Not allowed by CORS"));
          }
        }
      },
      credentials: true,
      methods: ["GET", "HEAD", "PUT", "PATCH", "POST", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "X-Requested-With",
        "Accept",
        "Origin",
      ],
      exposedHeaders: ["Content-Length", "Retry-After", "RateLimit-Reset"],
      optionsSuccessStatus: 200, // Some legacy browsers choke on 204
    })
  );

  // Rate limiting — the global IP limiter exists to deter unauthenticated
  // abuse (probing, drive-by scans, credential stuffing). Authenticated
  // requests carry their own implicit limit (one user / one API key), and
  // real workloads — AI agents driving the MCP server, UI polling, real-time
  // updates — generate sustained traffic that would trip an IP cap meant for
  // anonymous abuse. So we:
  //   1. apply the global limiter only when there's no Authorization header
  //   2. set a very generous ceiling on top of that (5000/15min = ~5 req/s
  //      sustained from a single IP) which is still tight enough to deter
  //      enumeration but won't ever hit a real user
  // Auth-specific limiters (login, register, password-reset) handle the
  // targeted abuse surfaces with tighter caps in their own route files.
  // Real token shapes accepted by authenticate(). Anything else with "Bearer "
  // in front is treated as anonymous-with-noise and goes through the limiter.
  const AUTH_BEARER_SHAPE =
    /^Bearer (tt_[A-Za-z0-9_-]{20,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

  const rateLimitWindowMs = parseInt(process.env.RATE_LIMIT_WINDOW_MS || "900000"); // 15 minutes
  const rateLimitMax = parseInt(
    process.env.RATE_LIMIT_MAX_REQUESTS ||
      (process.env.NODE_ENV === "development" ? "10000" : "5000")
  );

  const limiter = rateLimit({
    windowMs: rateLimitWindowMs,
    max: rateLimitMax,
    message: {
      error: "Too many requests from this IP, please try again later.",
      retryAfter: Math.ceil(rateLimitWindowMs / 1000),
    },
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => {
      // Dev escape hatch
      if (
        process.env.NODE_ENV === "development" &&
        process.env.DISABLE_RATE_LIMIT === "true"
      ) {
        return true;
      }
      // Skip when the request looks authenticated. We don't validate the
      // token here (that's authenticate() middleware's job), but we DO
      // require the header to match one of the two real token shapes so
      // that a literal "Bearer XX" can't be used to disable the limiter
      // for anonymous endpoints.
      //   - tt_<base64url payload>     → API key
      //   - eyJ...<jwt-shape>          → JWT (header.payload.signature)
      const auth = req.headers.authorization;
      if (auth && AUTH_BEARER_SHAPE.test(auth)) {
        return true;
      }
      // Nothing under /health is counted. Docker, the deploys and uptime
      // monitors poll the health check. And the droplet's host nginx has had
      // a prefix `location /health` that sets no forwarding headers
      // (nginx-host-config.example now uses `location = /health`; see
      // docs/go-live.md, After launch): behind a config like that, a caller's
      // own X-Forwarded-For becomes req.ip for every path starting with
      // /health, and counting those would let anyone spend another address's
      // allowance. GET /health is the only route among them; the rest are
      // 404s either way.
      if (req.path.startsWith("/health")) {
        return true;
      }
      return false;
    },
  });

  // Only apply rate limiting if not disabled
  if (
    process.env.DISABLE_RATE_LIMIT !== "true" ||
    process.env.NODE_ENV === "production"
  ) {
    app.use(limiter);
    logger.info(
      `Rate limiting enabled: ${rateLimitMax} requests per ${Math.ceil(
        rateLimitWindowMs / 60000
      )} minutes (anonymous only — authenticated traffic skipped)`
    );
  } else {
    logger.info("Rate limiting disabled for development");
  }

  // Stripe webhook: raw body for signature verification, so it must be
  // registered before the JSON parser below.
  app.post("/billing/webhook", express.raw({ type: "application/json", limit: "1mb" }), stripeWebhook);

  // Request size limiting and upload protection
  // "https://api.example.com/" + "/mcp" from a client config: collapse the
  // doubled slash instead of answering 404.
  app.use((req, _res, next) => {
    if (req.url.startsWith("//")) req.url = req.url.replace(/^\/+/, "/");
    next();
  });

  const requestSizeLimiter = (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    // Different size limits based on endpoint - configurable via environment variables
    let sizeLimit = process.env.REQUEST_SIZE_DEFAULT || "1mb"; // Default limit
    // Max count of objects/arrays in a body (cheap JSON-bomb guard).
    let maxStructures = 20;
    // The bracket/long-string heuristics count characters inside strings
    // too, so they reject legitimate payloads on routes whose zod schemas
    // already whitelist and bound every field; those rely on the size cap.
    let heuristics = true;

    // Transcript import legitimately carries many sessions with many spans
    // (the plugin sends batches under 800 KB; nginx's default cap is 1 MB).
    if (req.path.startsWith("/agent-sessions/import")) {
      sizeLimit = process.env.REQUEST_SIZE_IMPORT || "1mb";
      heuristics = false;
    }
    // Hook events: raw Claude Code/Cursor payloads may carry tool input;
    // only whitelisted fields are read.
    else if (req.path.startsWith("/agent-events")) {
      sizeLimit = "64kb";
      heuristics = false;
    }
    // MCP JSON-RPC: a handful of nested objects per call.
    else if (req.path.startsWith("/mcp")) {
      sizeLimit = "256kb";
      maxStructures = 100;
    }
    // Auth endpoints - smaller limit since they only need basic user data
    else if (req.path.startsWith("/auth/")) {
      sizeLimit = process.env.REQUEST_SIZE_AUTH || "50kb";
    }
    // Time entries and reports might need slightly more space
    else if (
      req.path.startsWith("/time-entries/") ||
      req.path.startsWith("/timers") ||
      req.path.startsWith("/reports/")
    ) {
      sizeLimit = process.env.REQUEST_SIZE_TIME_ENTRIES || "500kb";
    }
    // Projects and tasks - moderate limit
    else if (
      req.path.startsWith("/projects/") ||
      req.path.startsWith("/tasks/")
    ) {
      sizeLimit = process.env.REQUEST_SIZE_PROJECTS || "200kb";
    }
    // User profile updates
    else if (req.path.startsWith("/users/")) {
      sizeLimit = process.env.REQUEST_SIZE_USERS || "100kb";
    }

    // Apply the size limit to the current request
    express.json({
      limit: sizeLimit,
      verify: (req: any, res, buf) => {
        // Additional validation - check for suspicious content
        if (heuristics && buf.length > 0) {
          const content = buf.toString();

          // Detect potential JSON bombs or deeply nested objects
          const depth = (content.match(/\{|\[/g) || []).length;
          if (depth > maxStructures) {
            const error = new Error("Request structure too complex");
            (error as any).statusCode = 413;
            throw error;
          }

          // Detect extremely long strings that might be attack vectors
          const longStringPattern = /"[^"]{10000,}"/;
          if (longStringPattern.test(content)) {
            const error = new Error("Individual field too large");
            (error as any).statusCode = 413;
            throw error;
          }
        }
      },
    })(req, res, (err: any) => {
      if (err) {
        if (err.type === "entity.too.large") {
          logger.warn(
            `Request too large from ${req.ip}: ${req.path}, size: ${req.get(
              "content-length"
            )}`
          );
          return res.status(413).json({
            error: "Request entity too large",
            message: `Request size exceeds the limit of ${sizeLimit}`,
            maxSize: sizeLimit,
          });
        }
        if (err.statusCode === 413) {
          logger.warn(`Suspicious request structure from ${req.ip}: ${req.path}`);
          return res.status(413).json({
            error: "Request structure invalid",
            message: err.message,
          });
        }
        return next(err);
      }
      next();
    });
  };

  // Apply request size limiting
  app.use(requestSizeLimiter);

  // URL-encoded data limiting with similar protections
  app.use(
    express.urlencoded({
      extended: true,
      limit: process.env.REQUEST_SIZE_URLENCODED || "1mb",
      parameterLimit: 1000, // Limit number of parameters
      verify: (req: any, res, buf) => {
        // Check for parameter pollution attempts
        if (buf.length > 0) {
          const content = buf.toString();
          const paramCount = (content.match(/&/g) || []).length + 1;
          if (paramCount > 100) {
            const error = new Error("Too many parameters");
            (error as any).statusCode = 413;
            throw error;
          }
        }
      },
    })
  );

  // Raw body size limiting for any other content types
  app.use(express.raw({ limit: process.env.REQUEST_SIZE_RAW || "1mb" }));
  app.use(express.text({ limit: process.env.REQUEST_SIZE_TEXT || "100kb" }));

  // Middleware to log large requests for monitoring
  app.use(
    (req: express.Request, res: express.Response, next: express.NextFunction) => {
      const contentLength = parseInt(req.get("content-length") || "0");

      // Log requests larger than 100KB for monitoring
      if (contentLength > 100000) {
        logger.info({
          type: "large_request",
          ip: req.ip,
          path: req.path,
          method: req.method,
          contentLength,
          userAgent: req.get("User-Agent"),
          timestamp: new Date().toISOString(),
        });
      }

      next();
    }
  );

  // Input sanitization middleware - applied after body parsing but before routes
  app.use(sanitizeInputs);

  // Log XSS protection status
  logger.info({
    type: "xss_protection_enabled",
    csp_report_only: process.env.CSP_REPORT_ONLY === "true",
    aggressive_sanitization:
      process.env.ENABLE_AGGRESSIVE_XSS_PROTECTION === "true",
    allowed_csp_domains: process.env.CSP_ALLOWED_DOMAINS || "default",
    timestamp: new Date().toISOString(),
  });

  // API Documentation
  app.use("/api-docs", swaggerUi.serve, swaggerUi.setup(specs));

  // Health check endpoint
  app.get("/health", (req, res) => {
    res.status(200).json({
      status: "OK",
      timestamp: new Date().toISOString(),
      uptime: process.uptime(),
      environment: process.env.NODE_ENV || "development",
    });
  });

  // No id has a NUL, another control character or an unpaired surrogate, and
  // Postgres can't take a NUL as a parameter: such a path matches nothing.
  app.use((req, res, next) => {
    let path: string;
    try {
      path = decodeURIComponent(req.path);
    } catch {
      return next(); // malformed escapes: Express answers those itself
    }
    if (hasBadChars(path)) return res.status(404).json({ error: "Not found" });
    next();
  });

  // API Routes
  app.use("/auth", authRoutes);
  app.use("/users", userRoutes);
  app.use("/projects", projectRoutes);
  app.use("/tasks", taskRoutes);
  app.use("/time-entries", timeEntryRoutes);
  app.use("/reports", reportRoutes);
  app.use("/favorites", favoriteRoutes);
  app.use("/api-keys", apiKeyRoutes);
  app.use("/timers", timerRoutes);
  app.use("/agent-events", agentEventRoutes);
  app.use("/mcp", mcpRoutes);
  app.use("/agent-sessions", agentSessionRoutes);
  app.use("/share-links", shareLinksRouter);
  app.use("/invoices", invoiceRoutes);
  app.use("/public", publicRouter);
  app.use("/billing", billingRoutes);

  // Socket.IO authentication middleware
  io.use(async (socket, next) => {
    try {
      // Try to get token from multiple sources:
      // 1. socket.handshake.auth.token (standard Socket.IO v3+ auth)
      // 2. Authorization header (for clients that use headers)
      // 3. Query params (fallback)
      let token = socket.handshake.auth?.token;

      if (!token) {
        const authHeader = socket.handshake.headers.authorization;
        if (authHeader?.startsWith("Bearer ")) {
          token = authHeader.substring(7);
        }
      }

      if (!token) {
        token = socket.handshake.query?.token as string;
      }

      if (!token) {
        logger.warn(`Socket connection rejected: No token provided`);
        return next(new Error("Authentication required"));
      }

      if (!process.env.JWT_SECRET) {
        logger.error("JWT_SECRET not configured for socket auth");
        return next(new Error("Server configuration error"));
      }

      const decoded = jwt.verify(token, process.env.JWT_SECRET) as {
        userId: string;
        email: string;
      };

      // Verify user exists in database
      const user = await prisma.user.findUnique({
        where: { id: decoded.userId },
        select: { id: true, email: true, name: true },
      });

      if (!user) {
        logger.warn(`Socket connection rejected: User not found for token`);
        return next(new Error("User not found"));
      }

      // Attach user data to socket for later use
      (socket as any).user = user;
      next();
    } catch (error) {
      if (error instanceof jwt.JsonWebTokenError) {
        logger.warn(`Socket connection rejected: Invalid token`);
        return next(new Error("Invalid token"));
      } else if (error instanceof jwt.TokenExpiredError) {
        logger.warn(`Socket connection rejected: Token expired`);
        return next(new Error("Token expired"));
      }
      logger.error(`Socket auth error: ${error}`);
      return next(new Error("Authentication failed"));
    }
  });

  // Socket.IO for real-time updates
  io.on("connection", (socket) => {
    const user = (socket as any).user;
    logger.info(`User connected: ${socket.id} (userId: ${user.id})`);

    // Automatically join user to their room on authenticated connection
    socket.join(`user-${user.id}`);
    logger.info(`User ${user.id} auto-joined their room`);

    // Keep legacy event for backwards compatibility (no-op since already joined)
    socket.on("join-user-room", (userId: string) => {
      // Verify the userId matches the authenticated user
      if (userId !== user.id) {
        logger.warn(
          `User ${user.id} attempted to join room for user ${userId} - denied`
        );
        return;
      }
      // Already joined via auto-join, so this is a no-op
      logger.info(`User ${userId} re-joined their room (already joined)`);
    });

    socket.on("disconnect", () => {
      logger.info(`User disconnected: ${socket.id} (userId: ${user.id})`);
    });
  });

  // Make io available to routes (legacy) and services (emitToUser)
  app.set("io", io);
  setRealtimeServer(io);

  // Error handling middleware (must be last)
  app.use(errorHandler);

  // 404 handler
  app.use("*", (req, res) => {
    res.status(404).json({
      error: "Route not found",
      message: `The requested route ${req.originalUrl} does not exist.`,
    });
  });

  return { app, httpServer, io };
}
