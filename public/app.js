const $ = (selector) => document.querySelector(selector);
const MAX_BYTES = 256 * 1024 * 1024;
const tallViewport = matchMedia("(min-height: 48.75rem)");
const VIEWS = ["share", "find", "about"];
const STEPS = {
  share: ["Choose", "Lock", "Share"],
  find: ["Find", "Unlock", "Download"],
};
const tabs = VIEWS.map((name) => $(`#${name}-tab`));
const unlockLabel = $("#unlock-submit span");
const state = {
  file: null,
  uploading: false,
  view: "share",
  mode: "share",
  success: false,
  query: "",
  page: 0,
  loaded: false,
  activeFile: null,
  downloaded: false,
  searchRequest: null,
  unlockRequest: null,
  copyTimers: new Map(),
};

function pageSize() {
  return tallViewport.matches ? 4 : 3;
}

function icon(name) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", `#i-${name}`);
  svg.append(use);
  return svg;
}

function initials(name) {
  const letters = name
    .split(/[\s._-]+/)
    .map((word) => word.match(/\p{N}{1,2}|[\p{L}\p{N}]/u)?.[0])
    .filter(Boolean)
    .slice(0, 2)
    .join("");
  return (letters || Array.from(name.trim())[0] || "?").toUpperCase();
}

function tone(name) {
  let hash = 2166136261;
  for (const char of name.toLowerCase())
    hash = Math.imul(hash ^ char.codePointAt(0), 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  return ((hash ^ (hash >>> 16)) >>> 0) % 8;
}

function paintAvatar(element, name) {
  element.className = `avatar tone-${tone(name)}`;
  element.textContent = initials(name);
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDate(timestamp) {
  const date = new Date(timestamp);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return "Today";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}),
  }).format(date);
}

function showError(selector, message = "") {
  const target = $(selector);
  target.textContent = message;
  target.hidden = !message;
  if (message) target.scrollIntoView({ block: "nearest" });
}

function showNotice(message = "") {
  $("#find-notice").textContent = message;
  $("#find-notice").hidden = !message;
}

async function api(url, options) {
  let response;
  try {
    response = await fetch(url, options);
  } catch (error) {
    if (error.name === "AbortError") throw error;
    throw new Error(
      "Could not connect to Hushkeep. Check your connection and try again.",
    );
  }
  const body = await response.json().catch(() => null);
  if (!response.ok || !body)
    throw new Error(
      body?.error ||
        "Hushkeep could not complete this request. Please try again.",
    );
  return body;
}

function announce(message) {
  const region = $("#live-status");
  region.textContent = "";
  setTimeout(() => {
    region.textContent = message;
  }, 50);
}

function showCopied(button) {
  clearTimeout(state.copyTimers.get(button));
  button.classList.add("is-copied");
  state.copyTimers.set(
    button,
    setTimeout(() => button.classList.remove("is-copied"), 2000),
  );
}

function showCopyFallback(text) {
  $("#copy-fallback").hidden = false;
  $("#copy-text").value = text;
  return $("#copy-text");
}

async function copyText(text, button, field) {
  try {
    await navigator.clipboard.writeText(text);
    showCopied(button);
    announce("Copied to the clipboard.");
  } catch {
    const target = field ?? showCopyFallback(text);
    target.focus();
    target.select();
    announce("Select the text to copy it.");
  }
}

function currentStep() {
  if (state.mode === "share") {
    if (state.success) return 2;
    return state.file ? 1 : 0;
  }
  if (state.downloaded) return 3;
  return state.activeFile ? 1 : 0;
}

function renderStepper() {
  const stepper = $("#stepper");
  stepper.hidden = state.view === "about";
  const current = currentStep();
  for (const [index, step] of [...stepper.children].entries()) {
    let status = "upcoming";
    if (index < current) status = "done";
    else if (index === current) status = "current";
    step.dataset.state = status;
    step.querySelector(".step-label").textContent = STEPS[state.mode][index];
    step.querySelector(".step-status").textContent =
      status === "done" ? ", done" : "";
    if (status === "current") step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  }
}

function showView(view, focus = false) {
  state.view = view;
  if (view !== "about") state.mode = view;
  const sharing = view === "share";
  $("#share-view").hidden = !sharing || state.success;
  $("#success-view").hidden = !sharing || !state.success;
  $("#find-view").hidden = view !== "find";
  $("#about-view").hidden = view !== "about";
  for (const [index, tab] of tabs.entries()) {
    const selected = VIEWS[index] === view;
    tab.setAttribute("aria-selected", String(selected));
    tab.tabIndex = selected ? 0 : -1;
  }
  $("#share-tab").setAttribute(
    "aria-controls",
    state.success ? "success-view" : "share-view",
  );
  renderStepper();
  if (view === "find" && !state.loaded) loadFiles();
  if (!focus) return;
  if (view === "find")
    (state.activeFile ? $("#unlock-passphrase") : $("#search")).focus();
  else if (sharing && state.success) $("#success-title").focus();
  else if (sharing) (state.file ? $("#file-name") : $("#drop-zone")).focus();
}

function nextTab(key, index) {
  if (key === "Home") return 0;
  if (key === "End") return tabs.length - 1;
  const step = key === "ArrowRight" ? 1 : -1;
  return (index + step + tabs.length) % tabs.length;
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener("click", () => showView(VIEWS[index]));
  tab.addEventListener("keydown", (event) => {
    if (
      !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key) ||
      state.uploading
    )
      return;
    event.preventDefault();
    const next = nextTab(event.key, index);
    showView(VIEWS[next]);
    tabs[next].focus();
  });
}

function selectFile(file) {
  if (state.uploading || !file) return;
  showError("#upload-error");
  if (!file.name.toLowerCase().endsWith(".zip")) {
    showError("#upload-error", "Choose a ZIP file.");
    return;
  }
  if (file.size > MAX_BYTES) {
    showError(
      "#upload-error",
      "This file exceeds 256 MB. Choose a smaller ZIP.",
    );
    return;
  }
  const fileName = file.name.replace(/\.zip$/i, "").slice(0, 80);
  const previousName = state.file?.name.replace(/\.zip$/i, "").slice(0, 80);
  state.file = file;
  $("#selected-name").textContent = file.name;
  $("#selected-size").textContent = formatSize(file.size);
  if (!$("#file-name").value || $("#file-name").value === previousName)
    $("#file-name").value = fileName;
  $("#file-choice").hidden = true;
  $("#file-details").hidden = false;
  $("#file-details").disabled = false;
  showView("share");
  if (matchMedia("(pointer: fine)").matches) {
    $("#file-name").focus();
    $("#file-name").select();
  }
}

function resetShare() {
  state.file = null;
  state.success = false;
  $("#upload-form").reset();
  $("#share-key").value = "";
  $("#share-link").value = "";
  $("#copy-text").value = "";
  $("#copy-fallback").hidden = true;
  $("#file-choice").hidden = false;
  $("#file-details").hidden = true;
  $("#file-details").disabled = true;
  showError("#upload-error");
  if ($("#passphrase").type === "text")
    togglePassword($("#toggle-passphrase"), $("#passphrase"));
  showView("share", true);
}

function setUploading(uploading) {
  state.uploading = uploading;
  $("#file-details").disabled = uploading || !state.file;
  $("#file-input").disabled = uploading;
  for (const tab of tabs) tab.disabled = uploading;
  $("#upload-button").hidden = uploading;
  $("#upload-progress").hidden = !uploading;
  if (uploading) {
    $("#progress-bar").value = 0;
    $("#progress-value").textContent = "0%";
    $("#progress-label").textContent = "Uploading";
    $("#upload-progress").scrollIntoView({ block: "nearest" });
  }
}

function uploadFile(form) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/files");
    xhr.responseType = "json";
    xhr.timeout = 15 * 60 * 1000;
    xhr.upload.addEventListener("progress", (event) => {
      if (!event.lengthComputable) return;
      const progress = Math.min(
        100,
        Math.round((event.loaded / event.total) * 100),
      );
      $("#progress-bar").value = progress;
      $("#progress-value").textContent = `${progress}%`;
      $("#progress-label").textContent =
        progress === 100 ? "Locking your file…" : "Uploading";
    });
    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
      else
        reject(
          new Error(
            xhr.response?.error ||
              "The upload could not finish. Please try again.",
          ),
        );
    });
    xhr.addEventListener("error", () =>
      reject(new Error("The connection was interrupted. Please try again.")),
    );
    xhr.addEventListener("timeout", () =>
      reject(new Error("The upload took too long. Please try again.")),
    );
    xhr.send(form);
  });
}

$("#file-input").addEventListener("change", (event) =>
  selectFile(event.target.files[0]),
);
$("#change-file").addEventListener("click", () => $("#file-input").click());
$("#drop-zone").addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    $("#file-input").click();
  }
});
for (const eventName of ["dragenter", "dragover"])
  $("#drop-zone").addEventListener(eventName, (event) => {
    event.preventDefault();
    $("#drop-zone").classList.add("dragging");
  });
for (const eventName of ["dragleave", "drop"])
  $("#drop-zone").addEventListener(eventName, (event) => {
    event.preventDefault();
    $("#drop-zone").classList.remove("dragging");
  });
$("#drop-zone").addEventListener("drop", (event) => {
  if (event.dataTransfer.files.length !== 1)
    return showError("#upload-error", "Choose one ZIP file at a time.");
  selectFile(event.dataTransfer.files[0]);
});

function togglePassword(button, input) {
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  button.setAttribute(
    "aria-label",
    show ? "Hide passphrase" : "Show passphrase",
  );
  button.setAttribute("aria-pressed", String(show));
  button.replaceChildren(icon(show ? "eye-off" : "eye"));
}
$("#toggle-passphrase").addEventListener("click", () =>
  togglePassword($("#toggle-passphrase"), $("#passphrase")),
);
$("#toggle-unlock").addEventListener("click", () =>
  togglePassword($("#toggle-unlock"), $("#unlock-passphrase")),
);

function uploadProblem(name, passphrase) {
  if (!name) return ["#file-name", "Give your file a name."];
  if (passphrase && passphrase.length < 8)
    return [
      "#passphrase",
      "Use a passphrase of at least 8 characters, or leave it blank to generate one.",
    ];
  return null;
}

$("#upload-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.uploading || !state.file) return;
  const name = $("#file-name").value.trim();
  const passphrase = $("#passphrase").value.trim();
  const problem = uploadProblem(name, passphrase);
  if (problem) {
    const [field, message] = problem;
    showError("#upload-error", message);
    $(field).focus();
    return;
  }
  showError("#upload-error");
  const form = new FormData();
  form.append("name", name);
  form.append("passphrase", passphrase);
  form.append(
    "visibility",
    $('#upload-form input[name="visibility"]:checked').value,
  );
  form.append("file", state.file);
  setUploading(true);
  try {
    const result = await uploadFile(form);
    $("#share-link").value =
      `${location.origin}/?file=${encodeURIComponent(result.file.id)}`;
    $("#share-key").value = result.passphrase;
    $("#success-description").textContent = result.file.name;
    $("#private-note").textContent =
      result.file.visibility === "private"
        ? "Private file. Send the link and passphrase to your recipient."
        : "Public file. A passphrase is needed to download.";
    state.success = true;
    state.loaded = false;
    $("#passphrase").value = "";
    showView("share", true);
  } catch (error) {
    showError("#upload-error", error.message);
  } finally {
    setUploading(false);
  }
});

$("#copy-link").addEventListener("click", () =>
  copyText($("#share-link").value, $("#copy-link"), $("#share-link")),
);
$("#copy-key").addEventListener("click", () =>
  copyText($("#share-key").value, $("#copy-key"), $("#share-key")),
);
$("#copy-details").addEventListener("click", () =>
  copyText(
    `Hushkeep\n${$("#share-link").value}\nPassphrase: ${$("#share-key").value}`,
    $("#copy-details"),
  ),
);
$("#share-another").addEventListener("click", resetShare);

function renderFile(file) {
  const card = document.createElement("article");
  card.className = "file-card";
  const emblem = document.createElement("span");
  emblem.setAttribute("aria-hidden", "true");
  paintAvatar(emblem, file.name);
  const copy = document.createElement("div");
  copy.className = "file-copy";
  const title = document.createElement("h3");
  title.className = "file-name";
  title.textContent = file.name;
  const meta = document.createElement("div");
  meta.className = "file-meta";
  const size = document.createElement("span");
  size.textContent = formatSize(file.size);
  const date = document.createElement("time");
  date.dateTime = new Date(file.createdAt).toISOString();
  date.textContent = formatDate(file.createdAt);
  meta.append(size, date);
  if (file.visibility === "private") {
    const visibility = document.createElement("span");
    visibility.className = "file-private";
    visibility.textContent = "Private";
    meta.append(visibility);
  }
  copy.append(title, meta);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "button button-secondary button-small file-action";
  button.dataset.id = file.id;
  button.setAttribute("aria-label", `Unlock ${file.name}`);
  const label = document.createElement("span");
  label.textContent = "Unlock";
  button.append(icon("key"), label);
  button.addEventListener("click", () => openFile(file));
  card.append(emblem, copy, button);
  return card;
}

function emptyState(title, message, action = "") {
  $("#empty-title").textContent = title;
  $("#empty-message").textContent = message;
  $("#empty-action").textContent = action;
  $("#empty-action").hidden = !action;
  $("#empty-state").hidden = false;
}

function renderResults(result, offset, limit) {
  $("#file-list").replaceChildren(...result.files.map(renderFile));
  $("#list-label").textContent = state.query
    ? "Search results"
    : "Public files";
  $("#empty-state").hidden = result.files.length > 0;
  if (!result.files.length && state.query)
    emptyState(
      "No matching files",
      "Check the name. Private files need an exact match.",
      "Clear search",
    );
  else if (!result.files.length)
    emptyState(
      "No public files yet",
      "Share a file to add it here.",
      "Share a file",
    );
  $("#empty-action").dataset.action = state.query ? "clear" : "share";
  $("#pagination").hidden = result.total <= limit;
  $("#previous-page").disabled = state.page === 0;
  $("#next-page").disabled = !result.hasMore;
  $("#page-label").textContent =
    `${offset + 1} to ${Math.min(offset + limit, result.total)} of ${result.total}`;
  $("#results-status").textContent =
    `${result.total} ${result.total === 1 ? "file" : "files"} found.`;
}

async function loadFiles() {
  state.searchRequest?.abort();
  const controller = new AbortController();
  state.searchRequest = controller;
  state.loaded = false;
  const limit = pageSize();
  const offset = state.page * limit;
  $("#files-region").setAttribute("aria-busy", "true");
  $("#previous-page").disabled = true;
  $("#next-page").disabled = true;
  $("#pagination").hidden = true;
  $("#file-list").replaceChildren();
  emptyState("Loading files…", "");
  try {
    const params = new URLSearchParams({
      q: state.query,
      sort: $('input[name="sort"]:checked').value,
      offset: String(offset),
      limit: String(limit),
    });
    const result = await api(`/api/files?${params}`, {
      signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    if (state.page > 0 && offset >= result.total) {
      state.page = Math.max(0, Math.ceil(result.total / limit) - 1);
      return loadFiles();
    }
    state.loaded = true;
    renderResults(result, offset, limit);
  } catch (error) {
    if (error.name === "AbortError") return;
    emptyState("Could not load files", error.message, "Try again");
    $("#empty-action").dataset.action = "retry";
    $("#results-status").textContent = error.message;
  } finally {
    if (state.searchRequest === controller) {
      state.searchRequest = null;
      $("#files-region").setAttribute("aria-busy", "false");
    }
  }
}

function search() {
  state.query = $("#search").value.trim();
  state.page = 0;
  showNotice();
  loadFiles();
}
$("#search-form").addEventListener("submit", (event) => {
  event.preventDefault();
  search();
});
$("#search").addEventListener("input", () => {
  if (!$("#search").value && state.query) search();
});
for (const radio of document.querySelectorAll('input[name="sort"]'))
  radio.addEventListener("change", () => {
    state.page = 0;
    loadFiles();
  });
$("#previous-page").addEventListener("click", () => {
  if (state.page) {
    state.page--;
    loadFiles();
  }
});
$("#next-page").addEventListener("click", () => {
  state.page++;
  loadFiles();
});
tallViewport.addEventListener("change", () => {
  state.page = 0;
  state.loaded = false;
  if (state.view === "find") loadFiles();
});
$("#empty-action").addEventListener("click", () => {
  if ($("#empty-action").dataset.action === "retry") return loadFiles();
  if ($("#empty-action").dataset.action === "clear") {
    $("#search").value = "";
    search();
    $("#search").focus();
  } else showView("share", true);
});

function openFile(file) {
  state.unlockRequest?.abort();
  state.unlockRequest = null;
  state.activeFile = file;
  state.downloaded = false;
  paintAvatar($("#unlock-avatar"), file.name);
  $("#unlock-name").textContent = file.name;
  $("#unlock-meta").textContent = `${formatSize(file.size)} ZIP archive`;
  $("#unlock-form").reset();
  showError("#unlock-error");
  $("#unlock-submit").disabled = false;
  unlockLabel.textContent = "Unlock and download";
  $("#download-status").textContent = "Ask the sender for the passphrase.";
  if ($("#unlock-passphrase").type === "text")
    togglePassword($("#toggle-unlock"), $("#unlock-passphrase"));
  showNotice();
  $("#browse-panel").hidden = true;
  $("#unlock-panel").hidden = false;
  showView("find");
  const box = $("#unlock-panel").getBoundingClientRect();
  if (box.top < 0 || box.bottom > innerHeight)
    $("#app").scrollIntoView({ block: "start" });
  $("#unlock-passphrase").focus();
}

function closeUnlock() {
  if (!state.activeFile) return;
  const { id } = state.activeFile;
  state.unlockRequest?.abort();
  state.unlockRequest = null;
  state.activeFile = null;
  state.downloaded = false;
  $("#unlock-passphrase").value = "";
  $("#unlock-panel").hidden = true;
  $("#browse-panel").hidden = false;
  if (new URLSearchParams(location.search).has("file"))
    history.replaceState(null, "", location.pathname);
  showView("find");
  const origin = [...document.querySelectorAll(".file-action")].find(
    (button) => button.dataset.id === id,
  );
  (origin ?? $("#search")).focus();
}
$("#unlock-back").addEventListener("click", closeUnlock);
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !state.activeFile || $("#find-view").hidden)
    return;
  const focus = document.activeElement;
  if (focus !== document.body && !$("#app").contains(focus)) return;
  event.preventDefault();
  closeUnlock();
});

$("#unlock-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!state.activeFile || $("#unlock-submit").disabled) return;
  if (!$("#unlock-passphrase").value) {
    showError("#unlock-error", "Enter the passphrase for this file.");
    $("#unlock-passphrase").focus();
    return;
  }
  const file = state.activeFile;
  const controller = new AbortController();
  state.unlockRequest = controller;
  showError("#unlock-error");
  $("#unlock-submit").disabled = true;
  unlockLabel.textContent = "Unlocking…";
  try {
    const result = await api(
      `/api/files/${encodeURIComponent(file.id)}/unlock`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passphrase: $("#unlock-passphrase").value }),
        signal: controller.signal,
      },
    );
    if (controller.signal.aborted || state.activeFile !== file) return;
    const link = document.createElement("a");
    link.href = result.downloadUrl;
    link.download = "";
    document.body.append(link);
    link.click();
    link.remove();
    state.downloaded = true;
    renderStepper();
    $("#download-status").textContent = "Your download has started.";
    unlockLabel.textContent = "Download again";
  } catch (error) {
    if (!controller.signal.aborted) showError("#unlock-error", error.message);
  } finally {
    if (state.unlockRequest === controller) {
      state.unlockRequest = null;
      $("#unlock-submit").disabled = false;
      if (unlockLabel.textContent === "Unlocking…")
        unlockLabel.textContent = "Unlock and download";
      if (document.activeElement === document.body)
        ($("#unlock-error").hidden
          ? $("#unlock-submit")
          : $("#unlock-passphrase")
        ).focus();
    }
  }
});

window.addEventListener("beforeunload", (event) => {
  if (state.uploading) {
    event.preventDefault();
    event.returnValue = "";
  }
});

renderStepper();
const sharedFile = new URLSearchParams(location.search).get("file");
if (sharedFile) {
  showView("find");
  api(`/api/files/${encodeURIComponent(sharedFile)}`)
    .then(({ file }) => openFile(file))
    .catch((error) => showNotice(error.message));
}
