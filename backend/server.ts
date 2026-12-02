import "dotenv/config";
import cookieParser from "cookie-parser";
import cors from "cors";
import express, { NextFunction, Request, Response } from "express";
import session from "express-session";
import connectPgSimple from "connect-pg-simple";
import helmet from "helmet";
import path from "path";
import { pool } from "./src/db";
import { initDatabase } from "./src/db/init";
import authRouter from "./src/routes/auth";
import hivesRouter from "./src/routes/hives";
import messagesRouter from "./src/routes/messages";
import notificationsRouter from "./src/routes/notifications.js";
import postsRouter from "./src/routes/posts";
import profileRouter from "./src/routes/profile";
import searchRouter from "./src/routes/search";
import { getPostImage } from "./src/controllers/postsController";

const app = express();
const PORT = Number(process.env.PORT) || 5000;
const isProduction = process.env.NODE_ENV === "production";
const frontendUrl = process.env.FRONTEND_URL;
const sessionSecret = process.env.SESSION_SECRET;
const PgSessionStore = connectPgSimple(session);

if (isProduction && !frontendUrl) {
  throw new Error("FRONTEND_URL must be set in production.");
}

if (isProduction && !sessionSecret) {
  throw new Error("SESSION_SECRET must be set in production.");
}

if (isProduction) {
  app.set("trust proxy", 1);
}

// Middleware
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: "cross-origin" },
  }),
);
app.use(
  cors({
    origin: frontendUrl || "http://localhost:5173",
    credentials: true,
  }),
);
app.use(cookieParser());
app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "5mb" }));
app.use(
  "/uploads/users",
  express.static(path.resolve(process.cwd(), "uploads", "users")),
);
app.use(
  "/uploads/hives",
  express.static(path.resolve(process.cwd(), "uploads", "hives")),
);

// Session configuration
app.use(
  session({
    store: new PgSessionStore({
      pool,
      createTableIfMissing: true,
      ttl: 24 * 60 * 60,
      pruneSessionInterval: 15 * 60,
    }),
    secret: sessionSecret || "hive-dev-session-secret",
    resave: false,
    saveUninitialized: false,
    cookie: {
      secure: isProduction,
      httpOnly: true,
      sameSite: "lax",
      maxAge: 24 * 60 * 60 * 1000, // 24 hours
    },
  }),
);

app.get("/uploads/posts/:filename", getPostImage);

// Routes
app.get("/", (_req: Request, res: Response) => {
  res.json({ message: "Hive API is running." });
});

app.get("/healthz", (_req: Request, res: Response) => {
  res.status(200).json({
    status: "ok",
    uptimeSeconds: Math.floor(process.uptime()),
    timestamp: new Date().toISOString(),
  });
});

app.use("/api/auth", authRouter);
app.use("/api/hives", hivesRouter);
app.use("/api/messages", messagesRouter);
app.use("/api/notifications", notificationsRouter);
app.use("/api/posts", postsRouter);
app.use("/api/profile", profileRouter);
app.use("/api/search", searchRouter);

// Error handling middleware
app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (res.headersSent) {
    return _next(err);
  }

  const typedError = err as Error & {
    status?: number;
    statusCode?: number;
    code?: string;
  };
  const status = typedError.statusCode || typedError.status || 500;

  if (status >= 500) {
    console.error(err.stack);
  }

  if (status === 413 || typedError.code === "LIMIT_FILE_SIZE") {
    return res.status(413).json({ message: "Uploaded banner is too large." });
  }

  return res.status(status).json({
    message: status >= 500 ? "Something went wrong!" : err.message,
  });
});

async function startServer(): Promise<void> {
  await initDatabase();
  app.listen(PORT, () => {
    console.log(`Hive backend is running on port ${PORT}`);
  });
}

startServer().catch((error: Error) => {
  console.error("Failed to start backend", error);
  process.exit(1);
});
