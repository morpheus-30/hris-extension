// Injected into the DTS pages (world: MAIN) while a range of days is being filled.
// Exposes window.__dtsExt; background.js calls its methods one by one.
// Nothing here knows the exact markup of the Draft DTS list, so lookups go by visible
// text (column headers, dates, button labels) and every destructive step is verified first.
(() => {
  if (window.__dtsExt) return;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const visible = (el) => Boolean(el && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const textOf = (el) => (el?.value || el?.textContent || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  const waitFor = async (fn, timeoutMs) => {
    const start = Date.now();
    for (;;) {
      const v = fn();
      if (v || Date.now() - start >= timeoutMs) return v;
      await sleep(200);
    }
  };

  // ---------- Dates ----------

  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const iso = (y, m, d) => (m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}` : null);
  function parseDate(value) {
    if (value instanceof Date) return iso(value.getFullYear(), value.getMonth() + 1, value.getDate());
    const s = String(value ?? "");
    let m = s.match(/\b(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) return iso(+m[1], +m[2], +m[3]);
    m = s.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})\b/); // day first, like the form's own date field
    if (m) return iso(+m[3], +m[2], +m[1]);
    m = s.match(/\b(\d{1,2})[\s-]([a-z]{3})[a-z]*[\s,-]+(\d{4})\b/i);
    if (m) return iso(+m[3], MONTHS.indexOf(m[2].toLowerCase()) + 1, +m[1]);
    return null;
  }

  // ---------- Pop-up messages ----------
  // A native alert()/confirm() would freeze the run, so they are recorded instead.
  // confirm() answers "Cancel" unless a step expects one (delete / submit).

  const dialogs = { messages: [], accept: false };
  window.alert = (m) => void dialogs.messages.push(String(m));
  window.confirm = (m) => {
    dialogs.messages.push(String(m));
    return dialogs.accept;
  };

  const DIALOG_SELECTOR = ".modal, .ui-dialog, .jqx-window, .bootbox, .swal2-popup, .sweet-alert, [role='dialog'], [role='alertdialog']";
  const openDialogs = () => Array.from(document.querySelectorAll(DIALOG_SELECTOR)).filter(visible);
  const CLICKABLE = 'button, input[type="button"], input[type="submit"], a.btn, a[role="button"], [role="button"]';

  function acceptHtmlDialog() {
    for (const box of openDialogs()) {
      const btn = Array.from(box.querySelectorAll(CLICKABLE)).find((b) => visible(b) && /^(ok|yes|confirm|proceed|delete|submit)\b/i.test(textOf(b)));
      if (btn) {
        btn.click();
        return true;
      }
    }
    return false;
  }

  const hasMessages = () => dialogs.messages.length > 0 || openDialogs().length > 0;

  function takeMessages() {
    const all = dialogs.messages.splice(0).concat(openDialogs().map((d) => textOf(d).slice(0, 200)));
    return [...new Set(all.map((m) => m.trim()).filter(Boolean))];
  }

  // ---------- Grids (jqxGrid, or a plain table) ----------

  function readGrids() {
    const $ = window.jQuery;
    const out = [];
    document.querySelectorAll(".jqx-grid").forEach((el) => {
      if (!visible(el)) return;
      let api = null;
      try {
        if ($ && $.fn && $.fn.jqxGrid && Array.isArray($(el).jqxGrid("getrows"))) api = (...a) => $(el).jqxGrid(...a);
      } catch (e) { /* not initialised yet */ }
      const byRow = new Map();
      el.querySelectorAll("[role='gridcell'], .jqx-grid-cell").forEach((c) => {
        if (!byRow.has(c.parentElement)) byRow.set(c.parentElement, []);
        byRow.get(c.parentElement).push(c);
      });
      out.push({
        api,
        headers: Array.from(el.querySelectorAll("[role='columnheader'], .jqx-grid-column-header")).map(textOf),
        rows: Array.from(byRow, ([row, cells]) => ({ el: row, cells })),
      });
    });
    document.querySelectorAll("table").forEach((el) => {
      if (!visible(el) || el.closest(".jqx-grid") || el.querySelector("table")) return;
      const headers = Array.from(el.querySelectorAll("th")).map(textOf);
      if (headers.length < 3) return;
      const rows = Array.from(el.querySelectorAll("tr"))
        .map((row) => ({ el: row, cells: Array.from(row.querySelectorAll("td")) }))
        .filter((r) => r.cells.length >= 3);
      out.push({ api: null, headers, rows });
    });
    // drop filler rows
    for (const g of out) {
      g.rows = g.rows.filter((r) => {
        const t = r.cells.map(textOf).join(" ").trim();
        return t && !/^no (data|records?)\b/i.test(t);
      });
    }
    return out;
  }

  const entryGrid = () => {
    const grids = readGrids();
    return grids.find((g) => g.headers.some((h) => /from\s*time/i.test(h))) || null;
  };

  // Text of every entry on the form, or null if the entries table can't be read
  function entries() {
    const g = entryGrid();
    if (!g) return null;
    if (g.api) return g.api("getrows").filter(Boolean).map((r) => Object.values(r).join(" | "));
    return g.rows.map((r) => r.cells.map(textOf).join(" | "));
  }

  const formDate = () => parseDate(document.getElementById("resultModel.applyDate")?.value);
  const entryCount = () => entries()?.length ?? null;

  // ---------- Draft DTS list ----------

  // The column holding the sheet's own date (not "created on" and the like)
  function dateColumn(headers) {
    const exact = headers.findIndex((h) => /^((dts|apply|applied|entry|work|sheet|time\s*sheet)\s*)?date$/i.test(h));
    if (exact >= 0) return exact;
    return headers.findIndex((h) => /date/i.test(h) && !/creat|modif|updat|submi|review|approv|sav/i.test(h));
  }

  function draftRows() {
    for (const g of readGrids()) {
      if (g.headers.some((h) => /from\s*time/i.test(h))) continue;
      const col = dateColumn(g.headers);
      if (col < 0) continue;
      if (g.api) {
        try {
          const wanted = g.headers[col];
          const cols = g.api("columns");
          const field = (cols?.records || cols || []).find((c) => c.text === wanted)?.datafield;
          const data = g.api("getrows").filter(Boolean);
          const rows = data.map((r, i) => ({ iso: parseDate(r[field]), index: r.boundindex ?? i }));
          if (field && rows.every((r) => r.iso)) return { grid: g, col, rows };
        } catch (e) { /* fall through to what's on screen */ }
      }
      return { grid: g, col, rows: g.rows.map((r) => ({ iso: parseDate(textOf(r.cells[col])), el: r.el })) };
    }
    return null;
  }

  // Dates that have a draft, or null if the list can't be read
  async function draftDates() {
    // rows arrive by AJAX: an empty list only counts once it has stayed empty for a while
    await waitFor(() => draftRows()?.rows.length, 5000);
    const list = draftRows();
    if (!list || list.rows.some((r) => !r.iso)) return null;
    return list.rows.map((r) => r.iso);
  }

  // Tries one way of opening the draft for a date; background.js checks whether the form appeared.
  async function openDraft(date, attempt) {
    let list = draftRows();
    const hits = list ? list.rows.filter((r) => r.iso === date) : [];
    if (hits.length !== 1) return { ok: false, found: hits.length };
    let row = hits[0].el;
    if (!row) {
      list.grid.api("ensurerowvisible", hits[0].index);
      await sleep(300);
      list = draftRows();
      row = list.grid.rows.find((r) => parseDate(textOf(r.cells[list.col])) === date)?.el;
      if (!row) return { ok: false, found: 1 };
    }
    const safe = (el) => !/delet|remov|trash|discard|cancel/i.test(`${textOf(el)} ${el.title || ""} ${el.className} ${el.id} ${el.getAttribute("href") || ""} ${el.getAttribute("onclick") || ""} ${el.innerHTML}`);
    const targets = Array.from(row.querySelectorAll("a, button, input[type='button'], [onclick], img")).filter(safe);
    const dateCell = Array.from(row.children).find((c) => parseDate(textOf(c)) === date) || row;
    const ways = [
      () => targets[0] && targets[0].click(),
      () => mouse(dateCell, ["mousedown", "mouseup", "click"]),
      () => mouse(dateCell, ["mousedown", "mouseup", "click", "mousedown", "mouseup", "click", "dblclick"]),
    ];
    if (!ways[attempt]) return { ok: false, found: 1 };
    setTimeout(ways[attempt], 50); // answer first: the click may unload this page
    return { ok: true };
  }

  function mouse(el, types) {
    const box = el.getBoundingClientRect();
    const at = { bubbles: true, cancelable: true, view: window, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
    types.forEach((t) => el.dispatchEvent(new MouseEvent(t, at)));
  }

  // ---------- Actions ----------

  const findButton = (re) => Array.from(document.querySelectorAll(CLICKABLE)).find((b) => visible(b) && !b.disabled && !b.closest(DIALOG_SELECTOR) && re.test(textOf(b)));

  // Deletes the placeholder: only if the form is for `date` and holds exactly one entry with `marker`.
  async function deletePlaceholder(date, marker, attempt) {
    const list = await waitFor(() => {
      const e = entries();
      return e && e.length ? e : null;
    }, 8000);
    if (!list) return { ok: false, error: "the draft's entries couldn't be read" };
    if (formDate() !== date) return { ok: false, error: "the opened draft isn't today's" };
    if (list.length !== 1 || !list[0].toLowerCase().includes(marker.toLowerCase())) {
      return { ok: false, error: "today's draft holds entries of your own" };
    }
    const btn = findButton(/^delete$/i);
    if (!btn) return { ok: false, error: "the Delete button wasn't found" };
    const g = entryGrid();
    if (attempt === 0 && g.api) {
      g.api("selectrow", 0);
    } else {
      const row = g.rows[0];
      const box = row?.el.querySelector("input[type='checkbox'], input[type='radio']");
      if (box) box.checked || box.click();
      else if (row) mouse(row.cells[0], ["mousedown", "mouseup", "click"]);
    }
    await sleep(300);
    dialogs.accept = true;
    setTimeout(() => btn.click(), 50);
    // until it's gone, or an "are you sure?" box was answered
    await waitFor(() => entryCount() === 0 || acceptHtmlDialog(), 1500);
    await window.__dtsNet.settle(300);
    dialogs.accept = false;
    return { ok: true };
  }

  async function submitForm() {
    const btn = findButton(/^submit/i);
    if (!btn) return { ok: false };
    dialogs.accept = true;
    dialogs.messages.length = 0;
    setTimeout(() => btn.click(), 50);
    return { ok: true, label: textOf(btn) };
  }

  function clickMenu(text) {
    const link = Array.from(document.querySelectorAll("a")).find((a) => textOf(a).toLowerCase() === text.toLowerCase());
    if (!link) return false;
    window.onbeforeunload = null;
    document.documentElement.dataset.dtsStale = "1"; // lets background.js tell the next page from this one
    setTimeout(() => link.click(), 50);
    return true;
  }

  const settle = (minMs) => window.__dtsNet.settle(minMs);

  window.__dtsExt = { settle, hasMessages, takeMessages, acceptHtmlDialog, formDate, entryCount, draftDates, openDraft, deletePlaceholder, submitForm, clickMenu };
})();
