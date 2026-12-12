import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
  scrypt,
  timingSafeEqual,
} from "node:crypto";
import { promisify } from "node:util";
import { pipeline } from "node:stream/promises";
import yauzl from "yauzl";

export const MAX_BYTES = 256 * 1024 * 1024;
const derive = promisify(scrypt);
// Every stored file keeps a hash of this label. Changing it locks all existing uploads.
const VERIFIER_LABEL = "FileLocker passphrase verification";
const NAME_TAKEN = "That name is already in use. Choose another name.";
const MATCHES = `(visibility = 'public' AND (:key = '' OR instr(search_name, :key) > 0))
  OR (visibility = 'private' AND :key != '' AND search_name = :key)`;

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function normalizeName(value) {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ");
}

function searchName(value) {
  return normalizeName(value).toLocaleLowerCase("en");
}

function expose(row) {
  return {
    id: row.id,
    name: row.name,
    size: row.size,
    visibility: row.visibility,
    createdAt: row.created_at,
    locked: true,
  };
}

function generatePassphrase() {
  return randomBytes(18).toString("hex").match(/.{6}/g).join(" ");
}

function readFields(fields) {
  if (typeof fields.name !== "string")
    throw new InputError("Give your file a name.");
  const name = normalizeName(fields.name);
  if (!name || name.length > 80 || /[\p{Cc}\p{Cf}]/u.test(name))
    throw new InputError(
      "Choose a file name of 1 to 80 characters. Hidden formatting characters are not allowed.",
    );
  const visibility = fields.visibility ?? "public";
  if (!["public", "private"].includes(visibility))
    throw new InputError("Choose public or private visibility.");
  if (fields.passphrase !== undefined && typeof fields.passphrase !== "string")
    throw new InputError("Enter a valid passphrase.");
  const chosen = (fields.passphrase ?? "").trim();
  const passphrase = chosen || generatePassphrase();
  if (passphrase.length < 8 || passphrase.length > 128)
    throw new InputError("Use a passphrase between 8 and 128 characters.");
  return { name, visibility, passphrase, generated: !chosen };
}

function validateZip(filename) {
  return new Promise((resolve, reject) => {
    yauzl.open(
      filename,
      { lazyEntries: true, validateEntrySizes: true },
      (error, zip) => {
        if (error)
          return reject(
            new InputError(
              "This file is not a readable ZIP archive. Choose a valid ZIP file.",
            ),
          );
        let settled = false;
        const finish = (failure) => {
          if (settled) return;
          settled = true;
          zip.close();
          if (failure)
            reject(
              new InputError(
                "This ZIP archive could not be read. Create a new ZIP and try again.",
              ),
            );
          else resolve();
        };
        zip.on("error", finish);
        zip.on("end", () => finish());
        zip.on("entry", () => zip.readEntry());
        zip.readEntry();
      },
    );
  });
}

function makeKey(passphrase, salt) {
  return derive(passphrase, Buffer.from(salt, "hex"), 32, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024,
  });
}

function verifierFor(key) {
  return createHmac("sha256", key).update(VERIFIER_LABEL).digest();
}

export async function createVault(directory) {
  const root = path.resolve(directory);
  const temporary = path.join(root, "temporary");
  const objects = path.join(root, "objects");
  await mkdir(temporary, { recursive: true, mode: 0o700 });
  await mkdir(objects, { recursive: true, mode: 0o700 });
  for (const file of await readdir(temporary))
    await rm(path.join(temporary, file), { force: true });

  const db = new DatabaseSync(path.join(root, "vault.sqlite"));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS files (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      search_name TEXT NOT NULL UNIQUE,
      size INTEGER NOT NULL,
      visibility TEXT NOT NULL CHECK (visibility IN ('public', 'private')),
      created_at INTEGER NOT NULL,
      salt TEXT NOT NULL,
      iv TEXT NOT NULL,
      tag TEXT NOT NULL,
      verifier TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS files_visibility_date ON files (visibility, created_at DESC);
  `);
  const page = (order) =>
    db.prepare(
      `SELECT * FROM files WHERE ${MATCHES} ORDER BY created_at ${order}, id ${order} LIMIT :limit OFFSET :offset`,
    );
  const statements = {
    newest: page("DESC"),
    oldest: page("ASC"),
    count: db.prepare(`SELECT count(*) AS total FROM files WHERE ${MATCHES}`),
    byId: db.prepare("SELECT * FROM files WHERE id = ?"),
    byName: db.prepare("SELECT id FROM files WHERE search_name = ?"),
    insert: db.prepare(`INSERT INTO files
      (id, name, search_name, size, visibility, created_at, salt, iv, tag, verifier)
      VALUES (:id, :name, :search_name, :size, :visibility, :created_at, :salt, :iv, :tag, :verifier)`),
  };

  function find(id) {
    const row = statements.byId.get(id);
    if (!row) throw new InputError("This file could not be found.", 404);
    return row;
  }

  return {
    temporary,
    health() {
      db.prepare("SELECT 1").get();
    },
    close() {
      db.close();
    },
    list({ query = "", offset = 0, limit = 12, sort = "newest" } = {}) {
      const key = searchName(query);
      const rows = statements[sort === "oldest" ? "oldest" : "newest"].all({
        key,
        limit,
        offset,
      });
      const { total } = statements.count.get({ key });
      return {
        files: rows.map(expose),
        total,
        hasMore: offset + rows.length < total,
      };
    },
    get(id) {
      return expose(find(id));
    },
    async save(file, fields) {
      const { name, visibility, passphrase, generated } = readFields(fields);
      const normalizedName = searchName(name);
      if (statements.byName.get(normalizedName))
        throw new InputError(NAME_TAKEN, 409);
      await validateZip(file.path);

      const id = randomUUID();
      const salt = randomBytes(16).toString("hex");
      const iv = randomBytes(12).toString("hex");
      const key = await makeKey(passphrase, salt);
      const destination = path.join(objects, id);
      try {
        const cipher = createCipheriv(
          "aes-256-gcm",
          key,
          Buffer.from(iv, "hex"),
        );
        cipher.setAAD(Buffer.from(id));
        await pipeline(
          createReadStream(file.path),
          cipher,
          createWriteStream(destination, { flags: "wx", mode: 0o600 }),
        );
        const row = {
          id,
          name,
          search_name: normalizedName,
          size: file.size,
          visibility,
          created_at: Date.now(),
          salt,
          iv,
          tag: cipher.getAuthTag().toString("hex"),
          verifier: verifierFor(key).toString("hex"),
        };
        statements.insert.run(row);
        return { file: expose(row), passphrase, generated };
      } catch (error) {
        await rm(destination, { force: true }).catch((cleanupError) => {
          console.error(
            "Could not remove encrypted upload:",
            cleanupError.code || cleanupError.name,
          );
        });
        if (
          error.code?.startsWith("SQLITE_CONSTRAINT") ||
          error.message?.includes("UNIQUE constraint failed")
        )
          throw new InputError(NAME_TAKEN, 409);
        throw error;
      } finally {
        key.fill(0);
      }
    },
    async unlock(id, passphrase) {
      const row = find(id);
      if (
        typeof passphrase !== "string" ||
        passphrase.length > 128 ||
        !passphrase.trim()
      )
        throw new InputError("Enter the passphrase for this file.");
      const key = await makeKey(passphrase.trim(), row.salt);
      if (
        !timingSafeEqual(verifierFor(key), Buffer.from(row.verifier, "hex"))
      ) {
        key.fill(0);
        throw new InputError(
          "That passphrase does not match. Check it with the sender and try again.",
          403,
        );
      }
      return { row, key };
    },
    async download(row, key, response) {
      const decipher = createDecipheriv(
        "aes-256-gcm",
        key,
        Buffer.from(row.iv, "hex"),
      );
      decipher.setAAD(Buffer.from(row.id));
      decipher.setAuthTag(Buffer.from(row.tag, "hex"));
      try {
        await pipeline(
          createReadStream(path.join(objects, row.id)),
          decipher,
          response,
        );
      } finally {
        key.fill(0);
      }
    },
  };
}
