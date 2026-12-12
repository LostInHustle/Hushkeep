import express from "express";
import multer from "multer";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { randomBytes, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createVault, InputError, MAX_BYTES } from "./lib/vault.js";

const root = path.dirname(fileURLToPath(import.meta.url));
const GRANT_LIFETIME = 5 * 60 * 1000;
const WRITE_METHODS = new Set(["POST", "DELETE", "PUT", "PATCH"]);
const OPEN_DIRECTLY = "Open Hushkeep directly to continue.";
const TOO_LARGE =
  "This file is too large. Choose a ZIP file no larger than 256 MB.";

function crossOriginError(req) {
  if (req.get("sec-fetch-site") === "cross-site") return OPEN_DIRECTLY;
  const origin = req.get("origin");
  if (!origin) return null;
  try {
    return new URL(origin).host === req.get("host") ? null : OPEN_DIRECTLY;
  } catch {
    return "The request origin is invalid.";
  }
}

function readCookie(req, name) {
  return req.headers.cookie
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

function downloadPath(id) {
  return `/api/files/${id}/download`;
}

function grantCookie(req, id) {
  return {
    httpOnly: true,
    secure: req.secure,
    sameSite: "strict",
    path: downloadPath(id),
  };
}

function attachmentName(name) {
  const safe = name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\.zip$/i, "");
  return `${safe || "archive"}.zip`;
}

export async function createApp({
  dataDir = process.env.DATA_DIR ||
    process.env.RAILWAY_VOLUME_MOUNT_PATH ||
    path.join(root, "data"),
  maxBytes = MAX_BYTES,
  rateLimits = true,
} = {}) {
  process.umask(0o077);
  const vault = await createVault(dataDir);
  const app = express();
  const grants = new Map();
  const cleanup = setInterval(() => {
    for (const [token, grant] of grants) {
      if (grant.expires < Date.now()) {
        grant.key.fill(0);
        grants.delete(token);
      }
    }
  }, 60000);
  cleanup.unref();

  app.disable("x-powered-by");
  app.set("trust proxy", Number(process.env.TRUST_PROXY || 0));
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'"],
          imgSrc: ["'self'", "data:"],
          fontSrc: ["'self'"],
          connectSrc: ["'self'"],
          objectSrc: ["'none'"],
          frameAncestors: ["'none'"],
          upgradeInsecureRequests:
            process.env.NODE_ENV === "production" ? [] : null,
        },
      },
      referrerPolicy: { policy: "no-referrer" },
    }),
  );
  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    const error = WRITE_METHODS.has(req.method) ? crossOriginError(req) : null;
    if (error) return res.status(403).json({ error });
    next();
  });
  app.use(express.json({ limit: "4kb" }));

  const limiter = (limit, windowMs, message) =>
    rateLimits
      ? rateLimit({
          limit,
          windowMs,
          standardHeaders: "draft-8",
          legacyHeaders: false,
          message: { error: message },
        })
      : (req, res, next) => next();
  const uploadLimit = limiter(
    20,
    60 * 60 * 1000,
    "You have shared several files recently. Please try again in an hour.",
  );
  const unlockLimit = limiter(
    30,
    15 * 60 * 1000,
    "There have been too many unlock attempts. Please try again in 15 minutes.",
  );
  const readLimit = limiter(
    180,
    60 * 1000,
    "Please pause for a moment before searching again.",
  );

  const upload = multer({
    storage: multer.diskStorage({
      destination: vault.temporary,
      filename: (req, file, done) => done(null, randomUUID()),
    }),
    limits: {
      fileSize: maxBytes + 1,
      files: 1,
      fields: 3,
      parts: 4,
      fieldSize: 1024,
      fieldNameSize: 50,
    },
    fileFilter: (req, file, done) => {
      if (!file.originalname.toLowerCase().endsWith(".zip"))
        return done(
          new InputError(
            "Only ZIP files can be shared. Choose a file ending in .zip.",
          ),
        );
      done(null, true);
    },
  }).single("file");

  app.get("/api/health", (req, res) => {
    vault.health();
    res.json({ status: "ok" });
  });

  app.get("/api/files", readLimit, (req, res) => {
    const query = req.query.q ?? "";
    if (typeof query !== "string" || query.length > 80)
      throw new InputError("Search with a file name of up to 80 characters.");
    const offset = Number(req.query.offset ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0)
      throw new InputError("This page could not be found.");
    const limit = Number(req.query.limit ?? 12);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 12)
      throw new InputError("Choose between 1 and 12 files per page.");
    const sort = req.query.sort === "oldest" ? "oldest" : "newest";
    res.json(vault.list({ query, offset, limit, sort }));
  });

  app.get("/api/files/:id", readLimit, (req, res) =>
    res.json({ file: vault.get(req.params.id) }),
  );

  app.post("/api/files", uploadLimit, (req, res, next) => {
    upload(req, res, async (error) => {
      try {
        if (error) throw error;
        if (!req.file) throw new InputError("Choose a ZIP file to share.");
        if (req.file.size > maxBytes) throw new InputError(TOO_LARGE, 413);
        res.status(201).json(await vault.save(req.file, req.body));
      } catch (failure) {
        next(failure);
      } finally {
        if (req.file?.path)
          await rm(req.file.path, { force: true }).catch((cleanupError) => {
            console.error(
              "Could not remove staged upload:",
              cleanupError.code || cleanupError.name,
            );
          });
      }
    });
  });

  app.post("/api/files/:id/unlock", unlockLimit, async (req, res) => {
    const { row, key } = await vault.unlock(
      req.params.id,
      req.body?.passphrase,
    );
    const token = randomBytes(32).toString("hex");
    grants.set(token, { row, key, expires: Date.now() + GRANT_LIFETIME });
    res.cookie(`download_${row.id}`, token, {
      ...grantCookie(req, row.id),
      maxAge: GRANT_LIFETIME,
    });
    res.json({
      downloadUrl: downloadPath(row.id),
      expiresIn: GRANT_LIFETIME / 1000,
    });
  });

  app.get("/api/files/:id/download", async (req, res) => {
    const cookie = `download_${req.params.id}`;
    const token = readCookie(req, cookie);
    const grant = grants.get(token);
    if (!grant || grant.row.id !== req.params.id || grant.expires < Date.now())
      throw new InputError(
        "This file is locked. Enter its passphrase to download it.",
        403,
      );
    grants.delete(token);
    res.clearCookie(cookie, grantCookie(req, req.params.id));
    res.attachment(attachmentName(grant.row.name));
    res.set("Content-Type", "application/zip");
    res.set("Content-Length", String(grant.row.size));
    await vault.download(grant.row, grant.key, res);
  });

  app.use("/api", (req, res) =>
    res.status(404).json({ error: "This request could not be found." }),
  );
  app.use(
    express.static(path.join(root, "public"), { maxAge: 0, dotfiles: "deny" }),
  );
  app.use((req, res) =>
    res.status(404).sendFile(path.join(root, "public", "404.html")),
  );
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof multer.MulterError) {
      const tooLarge = error.code === "LIMIT_FILE_SIZE";
      return res.status(tooLarge ? 413 : 400).json({
        error: tooLarge
          ? TOO_LARGE
          : "Upload one ZIP file with a name, visibility, and optional passphrase.",
      });
    }
    if (error instanceof InputError)
      return res.status(error.status).json({ error: error.message });
    if (error.type === "entity.too.large")
      return res.status(413).json({ error: "This request is too large." });
    if (error instanceof SyntaxError && "body" in error)
      return res.status(400).json({ error: "This request could not be read." });
    if (["ENOSPC", "SQLITE_FULL"].includes(error.code))
      return res.status(507).json({
        error: "There is no storage space available. Please try again later.",
      });
    console.error("Request failed:", error.code || error.name);
    res.status(500).json({
      error: "Something went wrong while handling your file. Please try again.",
    });
  });

  return {
    app,
    close() {
      clearInterval(cleanup);
      for (const grant of grants.values()) grant.key.fill(0);
      grants.clear();
      vault.close();
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const port = Number(process.env.PORT || 8068);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("PORT must be an integer between 1 and 65535.");
  const { app, close } = await createApp();
  const server = app.listen(port, "0.0.0.0", () =>
    console.log(`Hushkeep is ready at http://localhost:${port}`),
  );
  server.requestTimeout = 15 * 60 * 1000;
  const stop = () => {
    server.close(() => {
      close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}
