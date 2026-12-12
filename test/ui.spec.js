import { test as base, expect } from "playwright/test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { once } from "node:events";
import os from "node:os";
import path from "node:path";
import { createApp } from "../server.js";
import { auditLayout } from "./helpers/layout.js";
import { zip } from "./helpers/zip.js";

const archive = zip("Hushkeep browser test");
const passphrase = "the garden after rain";
const test = base.extend({
  baseURL: async ({}, use) => {
    const directory = await mkdtemp(
      path.join(os.tmpdir(), "hushkeep-browser-"),
    );
    const runtime = await createApp({ dataDir: directory, rateLimits: false });
    const server = runtime.app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      await use(`http://127.0.0.1:${server.address().port}`);
    } finally {
      await new Promise((resolve) => server.close(resolve));
      runtime.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
});

async function upload(request, name, visibility = "public") {
  const response = await request.post("/api/files", {
    multipart: {
      name,
      passphrase,
      visibility,
      file: { name: "notes.zip", mimeType: "application/zip", buffer: archive },
    },
  });
  expect(response.status()).toBe(201);
  return (await response.json()).file;
}

async function chooseFile(page, name = "Notes.zip", buffer = archive) {
  await page
    .locator("#file-input")
    .setInputFiles({ name, mimeType: "application/zip", buffer });
}

async function search(page, name) {
  await page.getByRole("tab", { name: "Find a file" }).click();
  await page.getByRole("searchbox").fill(name);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await expect(page.locator("#files-region")).toHaveAttribute(
    "aria-busy",
    "false",
  );
}

async function download(page, expectedName) {
  const pending = page.waitForEvent("download");
  await page.locator("#unlock-submit").click();
  const result = await pending;
  expect(result.suggestedFilename()).toBe(expectedName);
  expect(await readFile(await result.path())).toEqual(archive);
  await expect(page.locator("#unlock-submit")).toHaveText("Download again");
}

async function expectCleanLayout(page, state, { fits = false } = {}) {
  expect(await page.evaluate(auditLayout), state).toEqual([]);
  const overflow = await page.evaluate(() => ({
    sideways:
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
    down: document.documentElement.scrollHeight - innerHeight,
  }));
  expect(overflow.sideways, `${state} scrolls sideways`).toBeLessThanOrEqual(1);
  if (fits)
    expect(overflow.down, `${state} must fit the screen`).toBeLessThanOrEqual(
      1,
    );
}

async function expectStep(page, label) {
  await expect(
    page.locator('#stepper [aria-current="step"] .step-label'),
  ).toHaveText(label);
}

async function mockClipboard(page, { fails = false } = {}) {
  await page.addInitScript((unavailable) => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async (text) => {
          if (unavailable) throw new Error("Clipboard unavailable");
          window.copiedText = text;
        },
      },
    });
  }, fails);
}

async function follows(page, first, second) {
  const a = await page.locator(first).boundingBox();
  const b = await page.locator(second).boundingBox();
  expect(a, first).not.toBeNull();
  expect(b, second).not.toBeNull();
  expect(b.y, `${second} must follow ${first}`).toBeGreaterThanOrEqual(
    a.y + a.height - 1,
  );
}

test("share, copy, unlock, download twice, and reset", async ({
  page,
  baseURL,
}) => {
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await mockClipboard(page);
  await page.goto("/");
  await expect(page).toHaveTitle("Hushkeep");
  await expectStep(page, "Choose");
  await chooseFile(page);
  await expectStep(page, "Lock");
  await expect(page.locator('#stepper [data-state="done"]')).toHaveCount(1);
  await expect(page.locator("#file-name")).toHaveValue("Notes");
  await chooseFile(page, "Changed.zip");
  await expect(page.locator("#file-name")).toHaveValue("Changed");
  await page.locator("#file-name").fill("Trip notes.zip");
  await page.locator("#passphrase").fill(passphrase);
  await page.locator("#toggle-passphrase").click();
  await expect(page.locator("#passphrase")).toHaveAttribute("type", "text");
  await page.locator("#upload-button").click();
  await expect(page.locator("#success-view")).toBeVisible();
  await expectStep(page, "Share");
  const link = await page.locator("#share-link").inputValue();
  expect(link.startsWith(`${baseURL}/?file=`)).toBe(true);
  await page.locator("#copy-link").click();
  expect(await page.evaluate(() => window.copiedText)).toBe(link);
  await expect(page.locator("#copy-link")).toHaveClass(/is-copied/);
  await expect(page.locator("#live-status")).toHaveText(
    "Copied to the clipboard.",
  );
  await page.locator("#copy-key").click();
  expect(await page.evaluate(() => window.copiedText)).toBe(passphrase);
  await page.locator("#copy-details").click();
  expect(await page.evaluate(() => window.copiedText)).toBe(
    `Hushkeep\n${link}\nPassphrase: ${passphrase}`,
  );
  await expect(page.locator("#copy-details")).toHaveText(
    "Copied to clipboard",
    { useInnerText: true },
  );
  await expect(page.locator("#copy-details")).toHaveText(
    "Copy sharing details",
    { useInnerText: true },
  );
  await page.locator("#share-another").click();
  await expect(page.locator("#drop-zone")).toBeFocused();
  await expect(page.locator("#share-key")).toHaveValue("");
  await expect(page.locator("#passphrase")).toHaveAttribute("type", "password");
  await page.goto(link);
  await expect(page.locator("#unlock-panel")).toBeVisible();
  await expect(page.locator("#unlock-passphrase")).toBeFocused();
  await expect(page.locator("#browse-panel")).toBeHidden();
  await expectStep(page, "Unlock");
  await page.locator("#unlock-passphrase").fill("incorrect passphrase");
  await page.locator("#unlock-submit").click();
  await expect(page.locator("#unlock-error")).toContainText("does not match");
  await page.locator("#unlock-passphrase").fill(passphrase);
  await page.locator("#toggle-unlock").click();
  await expect(page.locator("#unlock-passphrase")).toHaveAttribute(
    "type",
    "text",
  );
  await download(page, "Trip notes.zip");
  await expect(page.locator('#stepper [data-state="done"]')).toHaveCount(3);
  await download(page, "Trip notes.zip");
  await page.keyboard.press("Escape");
  await expect(page.locator("#unlock-panel")).toBeHidden();
  await expect(page.locator("#browse-panel")).toBeVisible();
  await expectStep(page, "Find");
  await expect(page).toHaveURL(`${baseURL}/`);
  expect(errors).toEqual([]);
});

test("private sharing generates a working passphrase and supports manual copying", async ({
  page,
}) => {
  await mockClipboard(page, { fails: true });
  await page.goto("/");
  await chooseFile(page, "Private notes.zip");
  await page.getByRole("radio", { name: "Private", exact: true }).check();
  await page.locator("#upload-button").click();
  await expect(page.locator("#success-view")).toBeVisible();
  const link = await page.locator("#share-link").inputValue();
  const key = await page.locator("#share-key").inputValue();
  expect(key.length).toBeGreaterThanOrEqual(24);
  await page.locator("#copy-details").click();
  await expect(page.locator("#copy-text")).toBeFocused();
  await expect(page.locator("#copy-text")).toHaveValue(
    `Hushkeep\n${link}\nPassphrase: ${key}`,
  );
  expect(
    await page
      .locator("#copy-text")
      .evaluate((el) => el.selectionEnd - el.selectionStart),
  ).toBe((await page.locator("#copy-text").inputValue()).length);
  await search(page, "Private");
  await expect(page.locator("#empty-title")).toHaveText("No matching files");
  await search(page, " PRIVATE   notes ");
  await expect(page.locator(".file-name")).toHaveText("Private notes");
  const listAvatar = page.locator(".file-card .avatar");
  await expect(listAvatar).toHaveText("PN");
  const tone = await listAvatar.getAttribute("class");
  await page.locator(".file-action").click();
  await expect(page.locator("#unlock-avatar")).toHaveText("PN");
  await expect(page.locator("#unlock-avatar")).toHaveAttribute("class", tone);
  await page.locator("#unlock-passphrase").fill(key);
  await download(page, "Private notes.zip");
});

test("invalid uploads and connection failures can be corrected", async ({
  page,
  request,
}) => {
  await upload(request, "Taken name");
  await page.goto("/");
  await chooseFile(page, "image.txt");
  await expect(page.locator("#upload-error")).toHaveText("Choose a ZIP file.");
  await chooseFile(page, "broken.zip", Buffer.from("not a ZIP"));
  await page.locator("#upload-button").click();
  await expect(page.locator("#upload-error")).toContainText(
    "not a readable ZIP",
  );
  await chooseFile(page);
  await page.locator("#file-name").fill("Taken name");
  await page.locator("#upload-button").click();
  await expect(page.locator("#upload-error")).toContainText("already in use");
  await page.locator("#file-name").fill("Recovered upload");
  await page.route("**/api/files", (route) => route.abort(), { times: 1 });
  await page.locator("#upload-button").click();
  await expect(page.locator("#upload-error")).toContainText(
    "connection was interrupted",
  );
  await expect(page.locator("#upload-button")).toBeEnabled();
  await page.locator("#upload-button").click();
  await expect(page.locator("#success-description")).toHaveText(
    "Recovered upload",
  );
});

test("file picking, dropping, size errors, and upload progress", async ({
  page,
}) => {
  await page.setViewportSize({ width: 667, height: 375 });
  await page.goto("/");
  const picker = page.waitForEvent("filechooser");
  await page.locator("#drop-zone").focus();
  await page.keyboard.press("Enter");
  await (
    await picker
  ).setFiles({
    name: "Picked.zip",
    mimeType: "application/zip",
    buffer: archive,
  });
  await expect(page.locator("#file-name")).toHaveValue("Picked");
  const replacement = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Change", exact: true }).click();
  await (
    await replacement
  ).setFiles({
    name: "Replacement.zip",
    mimeType: "application/zip",
    buffer: archive,
  });
  await expect(page.locator("#file-name")).toHaveValue("Replacement");
  await page.goto("/");
  await page.locator("#drop-zone").evaluate((el) => {
    const dataTransfer = new DataTransfer();
    for (let i = 0; i < 2; i++)
      dataTransfer.items.add(new File([""], `${i}.zip`));
    el.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true }));
  });
  await expect(page.locator("#upload-error")).toHaveText(
    "Choose one ZIP file at a time.",
  );
  await page.locator("#drop-zone").evaluate((el) => {
    const dataTransfer = new DataTransfer();
    const file = new File([""], "Large.zip");
    Object.defineProperty(file, "size", { value: 256 * 1024 * 1024 + 1 });
    dataTransfer.items.add(file);
    el.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true }));
  });
  await expect(page.locator("#upload-error")).toContainText("exceeds 256 MB");
  await page.locator("#drop-zone").evaluate(
    (el, bytes) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(
        new File([new Uint8Array(bytes)], "Dropped.zip", {
          type: "application/zip",
        }),
      );
      el.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true }));
    },
    [...archive],
  );
  await expect(page.locator("#file-name")).toHaveValue("Dropped");
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  await page.route(
    "**/api/files",
    async (route) => {
      await held;
      await route.continue();
    },
    { times: 1 },
  );
  await page.locator("#upload-button").click();
  await expect(page.locator("#upload-progress")).toBeInViewport();
  await expect(page.getByRole("tab", { name: "Find a file" })).toBeDisabled();
  await expect(page.locator("#file-name")).toBeDisabled();
  await follows(page, "#file-details", "#upload-progress");
  await expectCleanLayout(page, "uploading");
  release();
  await expect(page.locator("#success-description")).toHaveText("Dropped");
});

test("search, sorting, pagination, and retry stay consistent", async ({
  page,
  request,
}) => {
  for (let i = 0; i < 9; i++) await upload(request, `Notebook ${i}`);
  await page.goto("/");
  await page.getByRole("tab", { name: "Find a file" }).click();
  await expect(page.locator("#page-label")).toHaveText("1 to 4 of 9");
  await expect(page.locator(".file-name").first()).toHaveText("Notebook 8");
  await expect(page.locator(".file-card .avatar").first()).toHaveText("N8");
  await page.locator("#next-page").click();
  await expect(page.locator("#page-label")).toHaveText("5 to 8 of 9");
  await page.locator("#next-page").click();
  await expect(page.locator("#page-label")).toHaveText("9 to 9 of 9");
  await expect(page.locator("#next-page")).toBeDisabled();
  await page.locator("#previous-page").click();
  await expect(page.locator("#page-label")).toHaveText("5 to 8 of 9");
  await page.getByText("Oldest", { exact: true }).click();
  await expect(page.getByRole("radio", { name: "Oldest" })).toBeChecked();
  await expect(page.locator("#page-label")).toHaveText("1 to 4 of 9");
  await expect(page.locator(".file-name").first()).toHaveText("Notebook 0");
  await search(page, "Notebook 4");
  await expect(page.locator(".file-name")).toHaveText("Notebook 4");
  await expect(page.locator("#pagination")).not.toBeVisible();
  await search(page, "No such file");
  await page.getByRole("button", { name: "Clear search" }).click();
  await expect(page.locator("#page-label")).toHaveText("1 to 4 of 9");
  await page.route("**/api/files?*", (route) => route.abort(), { times: 1 });
  await page.getByText("Newest", { exact: true }).click();
  await expect(page.locator("#empty-title")).toHaveText("Could not load files");
  await page.getByRole("button", { name: "Try again", exact: true }).click();
  await expect(page.locator(".file-name").first()).toHaveText("Notebook 8");
  await page.setViewportSize({ width: 390, height: 667 });
  await expect(page.locator("#page-label")).toHaveText("1 to 3 of 9");
  await expectCleanLayout(page, "short viewport");
});

test("closing an unlock cancels its pending response before reopening", async ({
  page,
  request,
}) => {
  await upload(request, "Pending unlock");
  let release;
  let arrived;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const requested = new Promise((resolve) => {
    arrived = resolve;
  });
  await page.route(
    "**/unlock",
    async (route) => {
      arrived();
      await held;
      await route.fulfill({ status: 403, json: { error: "An old response" } });
    },
    { times: 1 },
  );
  await page.goto("/");
  await search(page, "Pending unlock");
  await page.locator(".file-action").click();
  await page.locator("#unlock-passphrase").fill("old passphrase");
  await page.locator("#unlock-submit").click();
  await requested;
  const cancelled = page.waitForEvent("requestfailed", (r) =>
    r.url().endsWith("/unlock"),
  );
  await page.getByRole("button", { name: "Back to files" }).click();
  await cancelled;
  await expect(page.locator(".file-action")).toBeFocused();
  await page.locator(".file-action").click();
  await page.locator("#unlock-passphrase").fill(passphrase);
  release();
  await download(page, "Pending unlock.zip");
  await expect(page.locator("#unlock-error")).not.toBeVisible();
});

test("keyboard navigation, information, reduced motion, and missing links", async ({
  page,
  browserName,
}) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const skip = page.getByRole("link", { name: "Skip to content" });
  await expect(skip).toBeFocused();
  await expect(skip).toBeInViewport();
  await expectCleanLayout(page, "skip link");
  await page.getByRole("tab", { name: "Share a file" }).focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Find a file" })).toBeFocused();
  await expect(page.locator("#empty-title")).toHaveText("No public files yet");
  await page.keyboard.press("End");
  await expect(page.getByRole("tab", { name: "About" })).toBeFocused();
  await expect(
    page.getByRole("heading", { name: "About Hushkeep" }),
  ).toBeInViewport();
  await expect(page.locator("#stepper")).toBeHidden();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByRole("tab", { name: "Share a file" })).toBeFocused();
  await page.keyboard.press("ArrowLeft");
  await expect(page.getByRole("tab", { name: "About" })).toBeFocused();
  await page.keyboard.press("Home");
  await expect(page.getByRole("tab", { name: "Share a file" })).toBeFocused();
  await expectStep(page, "Choose");
  expect(
    await page
      .getByRole("tab", { name: "Share a file" })
      .evaluate((el) => getComputedStyle(el).transitionDuration),
  ).toBe("0s");
  await page.getByRole("tab", { name: "About" }).click();
  await page.getByText("About storage", { exact: true }).click();
  await expect(
    page.getByText("File contents are encrypted on this server.", {
      exact: false,
    }),
  ).toBeVisible();
  await expectCleanLayout(page, "about", { fits: true });
  await page.goto("/?file=missing");
  await expect(page.locator("#find-notice")).toHaveText(
    "This file could not be found.",
  );
  await expect(page.locator("#browse-panel")).toBeVisible();
  await expectCleanLayout(page, "missing link");
  const response = await page.goto("/missing");
  expect(response.status()).toBe(404);
  await expect(
    page.getByRole("link", { name: "Back to Hushkeep" }),
  ).toBeVisible();
});

const viewports = [
  [320, 568],
  [360, 640],
  [375, 667],
  [390, 844],
  [412, 915],
  [667, 375],
  [844, 390],
  [768, 1024],
  [1024, 768],
  [1280, 720],
  [1440, 900],
  [1920, 1080],
];
for (const [width, height] of viewports) {
  test(`every state stays clear of overlaps at ${width} by ${height}`, async ({
    page,
    request,
  }, testInfo) => {
    const longName = "A".repeat(80);
    const fits = { fits: height >= 720 };
    const size = height >= 780 ? 4 : 3;
    const capture = async (name) => {
      if ([320, 1440].includes(width))
        await page.screenshot({
          path: testInfo.outputPath(`${name}.png`),
          fullPage: true,
        });
    };
    for (let i = 0; i < 9; i++) await upload(request, `Notes ${i}`);
    await upload(request, longName, "private");
    await mockClipboard(page);
    await page.setViewportSize({ width, height });
    await page.goto("/");
    await expectCleanLayout(page, "choose", fits);
    await capture("choose");
    await chooseFile(page, `${longName}.zip`);
    await expectCleanLayout(page, "details", fits);
    await follows(page, ".selected-file", "#file-details .form-field >> nth=0");
    await capture("details");
    await page.locator("#upload-button").click();
    await expect(page.locator("#upload-error")).toContainText("already in use");
    await follows(page, "#file-details", "#upload-error");
    await expectCleanLayout(page, "upload error", fits);
    await page.locator("#file-name").fill("New file");
    await page.locator("#upload-button").click();
    await expect(page.locator("#success-view")).toBeVisible();
    await follows(page, "#copy-details", "#share-another");
    await page.locator("#copy-link").click();
    await expect(page.locator("#copy-link")).toHaveClass(/is-copied/);
    await expectCleanLayout(page, "success", fits);
    await capture("success");
    await page.getByRole("tab", { name: "Find a file" }).click();
    await expect(page.locator("#page-label")).toHaveText(`1 to ${size} of 10`);
    await follows(page, "#file-list", "#pagination");
    await expectCleanLayout(page, "files", fits);
    await capture("files");
    await page.locator("#next-page").click();
    await expect(page.locator("#page-label")).toHaveText(
      `${size + 1} to ${size * 2} of 10`,
    );
    await expectCleanLayout(page, "second page", fits);
    await search(page, longName);
    await page.locator(".file-action").click();
    await expect(page.locator("#unlock-panel")).toBeVisible();
    await follows(page, "#unlock-name", "#unlock-form");
    await expectCleanLayout(page, "unlock", fits);
    await page.locator("#unlock-passphrase").fill("incorrect passphrase");
    await page.locator("#unlock-submit").click();
    await expect(page.locator("#unlock-error")).toBeVisible();
    await follows(page, "#unlock-error", "#unlock-submit");
    await expectCleanLayout(page, "unlock error", fits);
    await capture("unlock");
    await page.getByRole("button", { name: "Back to files" }).click();
    await expect(page.locator(".file-action")).toBeFocused();
    await page.getByRole("tab", { name: "About" }).click();
    await page.getByText("About storage", { exact: true }).click();
    await page.getByText("Downloads", { exact: true }).click();
    await expectCleanLayout(page, "about", fits);
    await capture("about");
  });
}

test("enlarged text reflows without overlapping controls", async ({
  page,
  request,
}) => {
  for (let i = 0; i < 6; i++) await upload(request, `Large text ${i}`);
  await page.setViewportSize({ width: 640, height: 450 });
  await page.goto("/");
  await page.evaluate(() => {
    document.documentElement.style.fontSize = "32px";
  });
  await expectCleanLayout(page, "choose");
  await chooseFile(page);
  await expectCleanLayout(page, "details");
  await page.getByRole("tab", { name: "Find a file" }).click();
  await expect(page.locator("#pagination")).toBeVisible();
  await follows(page, "#file-list", "#pagination");
  await expectCleanLayout(page, "files");
  await page.locator(".file-action").first().click();
  await expectCleanLayout(page, "unlock");
});
