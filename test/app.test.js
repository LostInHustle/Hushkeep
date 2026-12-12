import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHmac, scryptSync } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../server.js";

import { zip } from "./helpers/zip.js";

let directory;
let runtime;
let server;
let base;
let publicFile;
let privateFile;
const archive = zip();

async function start(options = {}) {
  runtime = await createApp({
    dataDir: directory,
    rateLimits: false,
    ...options,
  });
  server = runtime.app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  base = `http://127.0.0.1:${server.address().port}`;
}

async function stop() {
  await new Promise((resolve) => server.close(resolve));
  runtime.close();
}

async function upload({
  name = "Starlight notes",
  passphrase = "a gentle constellation",
  visibility,
  bytes = archive,
  filename = "notes.zip",
} = {}) {
  const form = new FormData();
  form.append("name", name);
  form.append("passphrase", passphrase);
  if (visibility !== undefined) form.append("visibility", visibility);
  form.append("file", new Blob([bytes]), filename);
  return fetch(`${base}/api/files`, { method: "POST", body: form });
}

async function unlock(file, passphrase) {
  return fetch(`${base}/api/files/${file.id}/unlock`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ passphrase }),
  });
}

before(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "hushkeep-test-"));
  await start();
});
after(async () => {
  await stop();
  await rm(directory, { recursive: true, force: true });
});

test("frontend and health endpoint share one server", async () => {
  const page = await fetch(base);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<title>Hushkeep<\/title>/);
  assert.match(
    page.headers.get("content-security-policy"),
    /script-src 'self'/,
  );
  assert.equal((await (await fetch(`${base}/api/health`)).json()).status, "ok");
  assert.equal((await fetch(`${base}/server.js`)).status, 404);
  assert.equal((await fetch(`${base}/data/vault.sqlite`)).status, 404);
});

test("a ZIP defaults to public visibility and is locked", async () => {
  const response = await upload();
  assert.equal(response.status, 201);
  const body = await response.json();
  publicFile = body.file;
  assert.equal(publicFile.visibility, "public");
  assert.equal(publicFile.locked, true);
  assert.equal(publicFile.size, archive.length);
  assert.equal(body.generated, false);
  const listing = await (await fetch(`${base}/api/files`)).json();
  assert.equal(listing.total, 1);
  assert.equal(listing.files[0].name, "Starlight notes");
  for (const secret of ["passphrase", "salt", "iv", "tag", "verifier"])
    assert.equal(secret in listing.files[0], false);
});

test("stored file contents are encrypted and plaintext passphrases are absent", async () => {
  const stored = await readFile(path.join(directory, "objects", publicFile.id));
  assert.equal(stored.equals(archive), false);
  assert.equal(
    stored.includes(Buffer.from("A little something to share")),
    false,
  );
  for (const file of await readdir(directory)) {
    if (file.startsWith("vault.sqlite"))
      assert.equal(
        (await readFile(path.join(directory, file))).includes(
          Buffer.from("a gentle constellation"),
        ),
        false,
      );
  }
});

test("private files require an exact name or a direct link", async () => {
  const response = await upload({ name: "Moon garden", visibility: "private" });
  assert.equal(response.status, 201);
  privateFile = (await response.json()).file;
  const all = await (await fetch(`${base}/api/files`)).json();
  assert.equal(
    all.files.some((file) => file.id === privateFile.id),
    false,
  );
  const partial = await (await fetch(`${base}/api/files?q=Moon`)).json();
  assert.equal(partial.total, 0);
  const exact = await (
    await fetch(`${base}/api/files?q=${encodeURIComponent(" MOON  garden ")}`)
  ).json();
  assert.equal(exact.files[0].id, privateFile.id);
  const linked = await (
    await fetch(`${base}/api/files/${privateFile.id}`)
  ).json();
  assert.equal(linked.file.locked, true);
});

test("downloads require the correct passphrase and a single use cookie", async () => {
  assert.equal(
    (await fetch(`${base}/api/files/${privateFile.id}/download`)).status,
    403,
  );
  assert.equal((await unlock(privateFile, "incorrect passphrase")).status, 403);
  const opened = await unlock(privateFile, "a gentle constellation");
  assert.equal(opened.status, 200);
  const cookieHeader = opened.headers.get("set-cookie");
  assert.match(cookieHeader, /HttpOnly/);
  assert.match(cookieHeader, /SameSite=Strict/);
  const body = await opened.json();
  assert.equal(body.downloadUrl.includes("?"), false);
  const cookie = cookieHeader.split(";")[0];
  const downloaded = await fetch(`${base}${body.downloadUrl}`, {
    headers: { Cookie: cookie },
  });
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get("content-type"), "application/zip");
  assert.match(
    downloaded.headers.get("content-disposition"),
    /Moon garden.zip/,
  );
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), archive);
  assert.equal(
    (await fetch(`${base}${body.downloadUrl}`, { headers: { Cookie: cookie } }))
      .status,
    403,
  );
});

test("an omitted passphrase generates a working key", async () => {
  const response = await upload({ name: "Generated key", passphrase: "" });
  assert.equal(response.status, 201);
  const body = await response.json();
  assert.equal(body.generated, true);
  assert.ok(body.passphrase.length >= 24);
  assert.doesNotMatch(body.passphrase, /[-\u2013\u2014]/u);
  assert.equal((await unlock(body.file, body.passphrase)).status, 200);
});

test("invalid archives, names, duplicate names, and short passphrases are rejected", async () => {
  for (const options of [
    { filename: "image.png" },
    { bytes: Buffer.from("not a zip archive") },
    { bytes: Buffer.from("504b0304", "hex") },
    { name: "" },
    { name: "a".repeat(81) },
    { name: "Control\u0001character" },
    { visibility: "secret" },
    { passphrase: "short" },
  ])
    assert.equal(
      (await upload({ name: "Validation example", ...options })).status,
      400,
    );
  assert.equal((await upload({ name: "STARLIGHT   NOTES" })).status, 409);
  assert.equal((await upload({ name: "moon garden" })).status, 409);
});

test("cross origin mutations and malformed JSON are rejected", async () => {
  const wrongOrigin = await fetch(`${base}/api/files/${publicFile.id}/unlock`, {
    method: "POST",
    headers: {
      Origin: "https://example.com",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ passphrase: "a gentle constellation" }),
  });
  assert.equal(wrongOrigin.status, 403);
  assert.equal(
    (
      await fetch(`${base}/api/files/${publicFile.id}/unlock`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{",
      })
    ).status,
    400,
  );
});

test("pagination includes only matching files and search treats special characters literally", async () => {
  for (let index = 0; index < 12; index++)
    assert.equal((await upload({ name: `Sky ${index}` })).status, 201);
  const first = await (await fetch(`${base}/api/files`)).json();
  assert.equal(first.files.length, 12);
  assert.equal(first.hasMore, true);
  const second = await (await fetch(`${base}/api/files?offset=12`)).json();
  assert.equal(second.hasMore, false);
  assert.equal([...first.files, ...second.files].length, first.total);
  assert.equal(
    new Set([...first.files, ...second.files].map((file) => file.id)).size,
    first.total,
  );
  assert.equal(
    (await (await fetch(`${base}/api/files?q=%25`)).json()).total,
    0,
  );
});

test("stored metadata and encrypted downloads survive a restart", async () => {
  await stop();
  await start();
  const linked = await (
    await fetch(`${base}/api/files/${publicFile.id}`)
  ).json();
  assert.equal(linked.file.name, publicFile.name);
  const response = await unlock(publicFile, "a gentle constellation");
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const { downloadUrl } = await response.json();
  const download = await fetch(`${base}${downloadUrl}`, {
    headers: { Cookie: cookie },
  });
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), archive);
  assert.deepEqual(await readdir(path.join(directory, "temporary")), []);
});

test("the rename preserves the original passphrase verification format", async () => {
  const db = new DatabaseSync(path.join(directory, "vault.sqlite"), {
    readOnly: true,
  });
  try {
    const row = db
      .prepare("SELECT salt, verifier FROM files WHERE id = ?")
      .get(publicFile.id);
    const key = scryptSync(
      "a gentle constellation",
      Buffer.from(row.salt, "hex"),
      32,
      {
        N: 32768,
        r: 8,
        p: 1,
        maxmem: 64 * 1024 * 1024,
      },
    );
    const verifier = createHmac("sha256", key)
      .update("FileLocker passphrase verification")
      .digest("hex");
    key.fill(0);
    assert.equal(row.verifier, verifier);
  } finally {
    db.close();
  }
});

test("page sizes, sorting, and invalid search parameters are handled", async () => {
  const first = await (
    await fetch(`${base}/api/files?q=Sky&limit=3&sort=oldest`)
  ).json();
  const next = await (
    await fetch(`${base}/api/files?q=Sky&limit=3&sort=oldest&offset=3`)
  ).json();
  assert.equal(first.files.length, 3);
  assert.equal(first.total, 12);
  assert.equal(first.hasMore, true);
  assert.deepEqual(
    first.files.map((file) => file.name),
    ["Sky 0", "Sky 1", "Sky 2"],
  );
  assert.deepEqual(
    next.files.map((file) => file.name),
    ["Sky 3", "Sky 4", "Sky 5"],
  );
  for (const query of [
    "limit=0",
    "limit=13",
    "limit=1.5",
    "limit=no",
    "offset=-1",
    "offset=1.5",
    "q=a&q=b",
    `q=${"a".repeat(81)}`,
  ]) {
    assert.equal(
      (await fetch(`${base}/api/files?${query}`)).status,
      400,
      query,
    );
  }
  assert.equal((await fetch(`${base}/api/files/missing`)).status, 404);
  assert.equal((await fetch(`${base}/api/missing`)).status, 404);
});

test("simultaneous uploads with the same name leave one stored file", async () => {
  const before = await readdir(path.join(directory, "objects"));
  const responses = await Promise.all([
    upload({ name: "One shared name" }),
    upload({ name: "ONE SHARED NAME" }),
  ]);
  assert.deepEqual(
    responses.map((response) => response.status).sort(),
    [201, 409],
  );
  assert.equal(
    (await readdir(path.join(directory, "objects"))).length,
    before.length + 1,
  );
});

test("download grants cannot open another file and expire after five minutes", async () => {
  const response = await unlock(publicFile, "a gentle constellation");
  const cookie = response.headers.get("set-cookie").split(";")[0];
  const token = cookie.slice(cookie.indexOf("=") + 1);
  assert.equal(
    (
      await fetch(`${base}/api/files/${privateFile.id}/download`, {
        headers: { Cookie: `download_${privateFile.id}=${token}` },
      })
    ).status,
    403,
  );
  const now = Date.now;
  try {
    const expired = now() + 5 * 60 * 1000 + 1;
    Date.now = () => expired;
    assert.equal(
      (
        await fetch(`${base}/api/files/${publicFile.id}/download`, {
          headers: { Cookie: cookie },
        })
      ).status,
      403,
    );
  } finally {
    Date.now = now;
  }
});

test("missing files, repeated fields, and oversized request bodies are rejected", async () => {
  const form = new FormData();
  form.append("name", "Missing file");
  assert.equal(
    (await fetch(`${base}/api/files`, { method: "POST", body: form })).status,
    400,
  );
  form.append("name", "Repeated name");
  form.append("file", new Blob([archive]), "notes.zip");
  assert.equal(
    (await fetch(`${base}/api/files`, { method: "POST", body: form })).status,
    400,
  );
  assert.equal((await unlock(publicFile, "a".repeat(5000))).status, 413);
  assert.equal(
    (await unlock(publicFile, ["a gentle constellation"])).status,
    400,
  );
});

test("the inclusive upload size boundary accepts exactly the limit and rejects the next byte", async () => {
  await stop();
  await start({ maxBytes: 1024 });
  assert.equal(
    (
      await upload({
        name: "Exact boundary",
        bytes: zip("small archive", 1024),
      })
    ).status,
    201,
  );
  assert.equal(
    (await upload({ name: "Over boundary", bytes: zip("small archive", 1025) }))
      .status,
    413,
  );
  assert.equal(
    (
      await upload({
        name: "Far over boundary",
        bytes: zip("small archive", 1200),
      })
    ).status,
    413,
  );
});

test("repeated incorrect unlock attempts are rate limited", async () => {
  await stop();
  await start({ rateLimits: true });
  for (let index = 0; index < 30; index++)
    assert.equal((await unlock(publicFile, "wrong passphrase")).status, 403);
  assert.equal((await unlock(publicFile, "wrong passphrase")).status, 429);
});
