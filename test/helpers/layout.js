// Runs in the browser. Lists every visible layout defect in the current state.
export function auditLayout() {
  const viewportWidth = document.documentElement.clientWidth;
  const problems = [];
  const describe = (el) => {
    const id = el.id ? `#${el.id}` : "";
    const names = el.getAttribute("class")?.trim().split(/\s+/) ?? [];
    const classes = names.length ? `.${names.join(".")}` : "";
    const text = (el.getAttribute("aria-label") || el.textContent || "")
      .trim()
      .replace(/\s+/g, " ")
      .slice(0, 40);
    return `${el.tagName.toLowerCase()}${id}${classes}${text ? ` "${text}"` : ""}`;
  };
  const shown = (el) => {
    if (
      el.closest(
        ".visually-hidden, .icon-library, details:not([open]) > :not(summary)",
      )
    )
      return false;
    const style = getComputedStyle(el);
    if (style.visibility !== "visible" || Number(style.opacity) === 0)
      return false;
    const box = el.getBoundingClientRect();
    return box.width > 1 && box.height > 1;
  };

  for (const el of document.querySelectorAll("dialog[open], :popover-open"))
    problems.push(`overlay: ${describe(el)} is open above the page`);
  for (const el of document.body.querySelectorAll("*")) {
    if (!shown(el)) continue;
    const { position } = getComputedStyle(el);
    if (["absolute", "fixed", "sticky"].includes(position))
      problems.push(`overlay: ${describe(el)} is positioned ${position}`);
  }

  const atoms = [
    ...document.querySelectorAll(
      "a, button, input:not([type='hidden']), select, textarea, summary, label, progress, h1, h2, h3, h4, p, li, legend, strong, time, span, img, svg",
    ),
  ].filter(shown);
  const boxes = new Map(
    atoms.map((el) => [
      el,
      (getComputedStyle(el).display === "inline"
        ? [...el.getClientRects()]
        : [el.getBoundingClientRect()]
      ).filter((box) => box.width > 1 && box.height > 1),
    ]),
  );

  for (const el of atoms) {
    const box = el.getBoundingClientRect();
    if (box.left < -1 || box.right > viewportWidth + 1)
      problems.push(
        `offscreen: ${describe(el)} spans ${Math.round(box.left)} to ${Math.round(box.right)} in a ${viewportWidth}px viewport`,
      );
    for (
      let parent = el.parentElement;
      parent && parent !== document.body;
      parent = parent.parentElement
    ) {
      const style = getComputedStyle(parent);
      if (style.overflowX === "visible" && style.overflowY === "visible")
        continue;
      const clip = parent.getBoundingClientRect();
      if (
        box.left < clip.left - 1 ||
        box.right > clip.right + 1 ||
        box.top < clip.top - 1 ||
        box.bottom > clip.bottom + 1
      ) {
        problems.push(
          `clipped: ${describe(el)} is cut off by ${describe(parent)}`,
        );
        break;
      }
    }
    const style = getComputedStyle(el);
    if (
      !["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName) &&
      ["hidden", "clip"].includes(style.overflowX) &&
      el.scrollWidth > el.clientWidth + 1
    )
      problems.push(`truncated: ${describe(el)} hides part of its text`);
  }

  for (let i = 0; i < atoms.length; i++) {
    for (let j = i + 1; j < atoms.length; j++) {
      const a = atoms[i];
      const b = atoms[j];
      if (a.contains(b) || b.contains(a)) continue;
      const shared = boxes.get(a).some((p) =>
        boxes.get(b).some((q) => {
          const width = Math.min(p.right, q.right) - Math.max(p.left, q.left);
          const height = Math.min(p.bottom, q.bottom) - Math.max(p.top, q.top);
          return width > 1 && height > 1;
        }),
      );
      if (shared) problems.push(`overlap: ${describe(a)} and ${describe(b)}`);
    }
  }
  return problems;
}
