// Background service worker — drives the "Get Details" automation:
//   1. Open the HRIS homepage in a hidden (inactive) background tab.
//   2. Click "Sign in", fill in the saved User Id / Password, submit.
//   3. Click the "HRIS" dropdown link for real (native .click()), which
//      opens hrisyna.yamaha-motor.in in a new tab (target="_blank") and
//      lets that navigation's response set its own JSESSIONID cookie.
//      That new tab is immediately forced back to inactive so it doesn't
//      steal focus (which would otherwise close the extension popup).
//   4. Navigate that new tab to the attendance calendar page.
//   5. Scrape today's in-time (same logic as content.js).
//   6. Save the result to chrome.storage.local and close both tabs.
//
// Nothing here runs on its own — it only runs when the popup's
// "Get Details" button sends a GET_DETAILS message.
//
// NOTE: watch this flow in the SERVICE WORKER console, not the popup:
// chrome://extensions -> this extension -> "Inspect views: service worker"
// The popup can close mid-flow (e.g. if a new tab steals focus), which
// kills sendResponse, but these logs will still show you what happened.

importScripts("dts-common.js");

const HOMEPAGE_URL = "https://hris.yamaha-motor.in:3333/Pages/homepage.aspx";
const CALENDAR_URL = "https://hrisyna.yamaha-motor.in/hris/lmr/lmr03/initial";
const DEFAULT_REQUIRED_MINUTES = 8 * 60 + 30;
const TAB_TIMEOUT_MS = 20000;

function log(...args) {
  // Objects as text, so that a copied log still shows what's in them
  console.log("[GetDetails]", ...args.map((a) => (a && typeof a === "object" ? JSON.stringify(a) : a)));
}

// ---- Notifications (so you still see the result if the popup closed) ----
const NOTIFY_ERRORS = {
  missing_credentials: "Save your User Id and Password in the popup first.",
  login_form_not_found: "Couldn't find the login form — the homepage may have changed.",
  login_failed: "HRIS doesn't seem to have signed you in. Check the User Id and Password in Settings, and that you can sign in by hand.",
  hris_link_not_found: "Signed in, but the HRIS link wasn't found on the homepage.",
  it_services_link_not_found: "Couldn't find the IT Services link on the HRIS homepage.",
  no_punch_found: "No punch found for today yet.",
  busy: "Another DTS fill is still running.",
};

// Adds what the site itself said, if anything
function errorText(res) {
  const text = NOTIFY_ERRORS[res?.error];
  if (!text) return res?.detail || res?.error || "Something went wrong.";
  return res.error === "login_failed" && res.detail ? `${text} The site said: "${res.detail}"` : text;
}

async function notify(title, message) {
  try {
    const { notifications } = await chrome.storage.sync.get({ notifications: true });
    if (!notifications) return;
    chrome.notifications.create({ type: "basic", iconUrl: "icon128.png", title, message, priority: 2 });
  } catch (e) {
    log("notify failed:", e?.message || e);
  }
}

function notifyGetDetails(res) {
  if (res?.ok) {
    const r = res.result;
    if (r.alreadyOut) notify("Already clocked out", `Out at ${r.outTimeText} (in at ${minutesToTime(r.inTime)}).`);
    else notify(`Out time: ${r.estimateText}`, `In at ${minutesToTime(r.inTime)}. You can leave at ${r.estimateText}.`);
  } else {
    notify("Couldn't get your out time", errorText(res));
  }
}

function notifyDts(res) {
  if (res?.ok) {
    notify("DTS filled", `Added ${res.added} entr${res.added === 1 ? "y" : "ies"}${res.submitted ? ` and clicked "${res.submitted}"` : ". Review it in the DTS tab"}.`);
  } else {
    notify("DTS fill failed", errorText(res));
  }
}

function minutesToTime(mins) {
  mins = ((mins % 1440) + 1440) % 1440;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

function waitForTabComplete(tabId, timeoutMs = TAB_TIMEOUT_MS) {
  log(`waitForTabComplete: waiting on tab ${tabId}`);
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      log(`waitForTabComplete: TIMED OUT on tab ${tabId}`);
      reject(new Error("Timed out waiting for the page to load."));
    }, timeoutMs);

    function listener(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === "complete") {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        log(`waitForTabComplete: tab ${tabId} complete`);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);

    // In case the tab is already done loading by the time we attach
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) return;
      if (tab && tab.status === "complete" && !settled) {
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(listener);
        log(`waitForTabComplete: tab ${tabId} was already complete`);
        resolve();
      }
    });
  });
}

// ---- Injected into the homepage tab: what's on it, and (with click) press the wanted link ----
// target: "hris" or "it". Must be self-contained.
// The click is a real .click(), so the link's own onclick="UpdateCookieValue(this)" runs and
// target="_blank" opens a tab whose response sets hrisyna's own session cookie.
function homepageStep(target, click) {
  const text = (el) => (el.textContent || "").replace(/\s+/g, " ").trim();
  const visible = (el) => Boolean(el && el.getClientRects().length);
  const links = Array.from(document.querySelectorAll("a[href]"));
  const finders =
    target === "hris"
      ? [
          (a) => a.getAttribute("href").includes("/hris/") && /hris/i.test(text(a)),
          (a) => /\/hris(\/|$|\?)/i.test(a.href) && /hris/i.test(text(a)),
          (a) => a.hostname === "hrisyna.yamaha-motor.in" && /^hris\b/i.test(text(a)),
        ]
      : [(a) => /it service/i.test(text(a))];
  let link = null;
  for (const f of finders) link = link || links.find(f) || null;

  if (click) {
    if (!link) return { ok: false };
    link.click();
    return { ok: true, href: link.href };
  }

  const field = document.querySelector("#UserName");
  const signIn = document.querySelector("#openlogin");
  // A short message such as "Invalid User Id or Password"
  const complaint = Array.from(document.querySelectorAll("span, div, p, label, li, font, td"))
    .filter((el) => !el.children.length && visible(el))
    .map(text)
    .find((t) => t.length < 160 && /(invalid|incorrect|wrong|fail|not successful|locked|disabled|expired).*|not match/i.test(t) && /user|login|log in|sign|password|account|credential/i.test(t));
  return {
    ready: document.readyState === "complete",
    old: document.documentElement.dataset.dtsLogin === "1", // still the page the login was sent from
    link: Boolean(link),
    signedOut: visible(field) || visible(signIn),
    form: Boolean(field), // may be tucked away in a collapsed menu on small screens
    complaint: complaint || "",
    // for the log only: no query strings, they may hold session tokens
    title: document.title,
    page: location.origin + location.pathname,
    links: links.map((a) => `${text(a).slice(0, 30)} -> ${a.href.split(/[?#]/)[0].slice(0, 90)}`).filter((l) => !/ -> javascript:/i.test(l)).slice(0, 40),
  };
}

// Runs homepageStep; null while the page is reloading (or stuck behind a pop-up).
async function runHomepageStep(tabId, target, click) {
  const run = chrome.scripting
    .executeScript({ target: { tabId }, func: homepageStep, args: [target, click], injectImmediately: !click })
    .then(([r]) => r?.result ?? null)
    .catch((e) => {
      log("homepageStep:", e?.message || e);
      return null;
    });
  return Promise.race([run, new Promise((r) => setTimeout(() => r(null), 4000))]);
}

// Opens the homepage in a hidden tab, signs in if needed, and opens the "hris" or "it" link.
// Records tabs.home for cleanup. Returns { ok, tabId } or { ok: false, error, detail }.
async function signInAndOpen(credentials, target, tabs) {
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const notFound = target === "hris" ? "hris_link_not_found" : "it_services_link_not_found";
  tabs.home = (await chrome.tabs.create({ url: HOMEPAGE_URL, active: false })).id;
  await waitForTabComplete(tabs.home);

  // Step 1: sign in, unless a session from earlier is still active
  let seen = await runHomepageStep(tabs.home, target, false);
  log("signInAndOpen: homepage", seen);
  if (!(seen?.link && !seen.signedOut)) {
    const answer = await chrome.scripting
      .executeScript({ target: { tabId: tabs.home }, func: performLogin, args: [credentials.userId, credentials.password] })
      .then(([r]) => r?.result ?? null)
      .catch((e) => {
        if (!/frame .*removed/i.test(e?.message || "")) throw e;
        return null; // the login reloaded the page before the script could answer
      });
    log("signInAndOpen: login sent =", answer);
    // Submitted only once, whatever happens next: repeating a wrong password can lock the account.
    if (answer && !answer.ok) return { ok: false, error: "login_form_not_found" };

    // Step 2: wait for the page that comes *after* the login, and for its menu
    // The page a login lands on doesn't always have the menu, while a fresh homepage does.
    // So if the link is missing, load the homepage again: once normally, once past the cache.
    // Always with a new request, never by sending the login a second time.
    const start = Date.now();
    let found = false;
    let refusedSince = null;
    let settledSince = null; // finished loading, still no link
    let freshLoads = 0;
    const loadFresh = async () => {
      freshLoads++;
      log(`signInAndOpen: no link yet, loading the homepage again (${freshLoads}). Page was:`, seen);
      if (freshLoads === 1) await chrome.tabs.update(tabs.home, { url: HOMEPAGE_URL });
      else await chrome.tabs.reload(tabs.home, { bypassCache: true });
      await pause(500);
      await waitForTabComplete(tabs.home).catch(() => {});
      refusedSince = settledSince = null;
    };
    while (Date.now() - start < 45000) {
      await pause(300);
      const now = await runHomepageStep(tabs.home, target, false);
      if (!now) continue;
      seen = now;
      const waited = Date.now() - start;
      // A login that doesn't reload the page leaves the old one in place, signed in
      if (now.link && (now.old ? !now.signedOut && waited > 3000 : now.ready || waited > 10000)) {
        found = true;
        break;
      }
      // Signed-out page after the reload: give up early, but leave time for a second redirect
      if (now.ready && !now.old && now.signedOut) {
        refusedSince = refusedSince ?? Date.now();
        const refusedFor = Date.now() - refusedSince;
        if (now.complaint ? refusedFor > 1500 : freshLoads && refusedFor > 4000) break;
      } else {
        refusedSince = null;
      }

      // Never while something is still loading: that could cut off the login itself
      const loading = (await chrome.tabs.get(tabs.home)).status !== "complete";
      settledSince = now.ready && !loading ? settledSince ?? Date.now() : null;
      const patience = now.old ? 8000 : freshLoads ? 10000 : 4000;
      if (settledSince && Date.now() - settledSince > patience) {
        if (freshLoads === 2) break;
        await loadFresh();
      }
    }
    if (!found) {
      log("signInAndOpen: no link. Page after login:", seen);
      if (!seen || seen.old || seen.signedOut || seen.form) return { ok: false, error: "login_failed", detail: seen?.complaint || "" };
      return { ok: false, error: notFound };
    }
  }

  // Step 3: press the link and find the tab it opens
  const before = new Set((await chrome.tabs.query({})).map((t) => t.id));
  const isHris = (t) => /^https:\/\/hrisyna\.yamaha-motor\.in\//i.test(t.url || "");
  let pressed = null;
  for (let attempt = 1; attempt <= 3 && !pressed?.ok; attempt++) {
    if (attempt > 1) await pause(700);
    pressed = await runHomepageStep(tabs.home, target, true);
    log(`signInAndOpen: link press ${attempt} =`, pressed?.ok ?? null);
    // The page can go away before it answers, even though the press worked
    if (!pressed && (await chrome.tabs.query({})).some((t) => (!before.has(t.id) && t.openerTabId === tabs.home) || (t.id === tabs.home && isHris(t)))) pressed = { ok: true };
  }
  if (!pressed?.ok) return { ok: false, error: notFound };

  const start = Date.now();
  let openedByUs = false;
  while (Date.now() - start < 30000) {
    const all = await chrome.tabs.query({});
    const tab = all.find((t) => !before.has(t.id) && isHris(t)) || all.find((t) => t.id === tabs.home && isHris(t));
    if (tab) {
      if (tab.id === tabs.home) tabs.home = undefined; // opened in the same tab: it's the HRIS tab now
      log("signInAndOpen: HRIS tab", tab.id);
      return { ok: true, tabId: tab.id };
    }
    // No tab at all: a pop-up blocker stopped it. The link's onclick has run, so open its address.
    const pending = all.some((t) => !before.has(t.id) && (t.openerTabId === tabs.home || isHris({ url: t.pendingUrl })));
    if (!pending && !openedByUs && Date.now() - start > 4000 && isHris({ url: pressed.href })) {
      log("signInAndOpen: no tab opened, opening the link's address");
      openedByUs = true;
      await chrome.tabs.create({ url: pressed.href, active: false });
    }
    await pause(200);
  }
  throw new Error("Timed out waiting for the HRIS tab to open.");
}

// ---- Injected into the homepage tab ----
function performLogin(userId, password) {
  return new Promise((resolve) => {
    console.log("[GetDetails][page] performLogin: starting");
    const openLink = document.querySelector("#openlogin");
    if (openLink) openLink.click();

    const start = Date.now();
    const timeoutMs = 5000;

    function tryFill() {
      const userField = document.querySelector("#UserName");
      const passField = document.querySelector("#Password");
      const loginBtn = document.querySelector("#LoginButton");

      if (userField && passField && loginBtn) {
        userField.value = userId;
        passField.value = password;
        userField.dispatchEvent(new Event("input", { bubbles: true }));
        passField.dispatchEvent(new Event("input", { bubbles: true }));
        userField.dispatchEvent(new Event("change", { bubbles: true }));
        passField.dispatchEvent(new Event("change", { bubbles: true }));
        console.log("[GetDetails][page] performLogin: fields found, submitting");
        document.documentElement.dataset.dtsLogin = "1"; // tells this page from the one after it
        loginBtn.click();
        resolve({ ok: true });
        return;
      }

      if (Date.now() - start < timeoutMs) {
        setTimeout(tryFill, 200);
      } else {
        console.log("[GetDetails][page] performLogin: fields NOT found, giving up");
        resolve({ ok: false, reason: "login_fields_not_found" });
      }
    }

    tryFill();
  });
}

// ---- Injected into the calendar page — mirrors content.js's scraping logic ----
function extractAttendanceForInjection() {
  const MONTHS = {
    jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
    jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
  };

  function isToday(day, month, year) {
    const t = new Date();
    return day === t.getDate() && month === t.getMonth() && year === t.getFullYear();
  }

  function parseTimeToMinutes(text) {
    if (!text) return null;
    const m = text.replace(/\u00a0/g, " ").trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!m) return null;
    return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
  }

  function findTodayCell() {
    const t = new Date();
    const selector = `[onclick*="getDayDetails('${t.getDate()}','${t.getMonth() + 1}','${t.getFullYear()}')"]`;
    return document.querySelector(selector);
  }

  function readCalendarCell(cell) {
    const rows = cell.querySelectorAll("table tr");
    if (rows.length < 2) return { inTime: null, outTime: null };
    const inText = rows[0].querySelector("td")?.textContent || "";
    const outText = rows[1].querySelector("td")?.textContent || "";
    return { inTime: parseTimeToMinutes(inText), outTime: parseTimeToMinutes(outText) };
  }

  function parsePunch(text) {
    const match = text.trim().match(/(\d{1,2})-([A-Za-z]{3})-(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})/);
    if (!match) return null;
    const [, d, mon, y, h, mi] = match;
    const month = MONTHS[mon.toLowerCase()];
    if (month === undefined) return null;
    return {
      day: parseInt(d, 10),
      month,
      year: parseInt(y, 10),
      minutesOfDay: parseInt(h, 10) * 60 + parseInt(mi, 10),
    };
  }

  function findPunchWidget() {
    const boldCells = Array.from(document.querySelectorAll("td b")).filter((b) =>
      /\d{1,2}-[A-Za-z]{3}-\d{4}\s+\d{1,2}:\d{2}:\d{2}/.test(b.textContent)
    );
    if (boldCells.length === 0) return null;
    const punches = boldCells
      .map((b) => {
        const p = parsePunch(b.textContent);
        return p ? { ...p } : null;
      })
      .filter(Boolean);
    if (punches.length === 0) return null;
    punches.sort(
      (a, b) =>
        new Date(b.year, b.month, b.day, 0, b.minutesOfDay) -
        new Date(a.year, a.month, a.day, 0, a.minutesOfDay)
    );
    const latest = punches[0];
    if (!isToday(latest.day, latest.month, latest.year)) return null;
    return { inTime: latest.minutesOfDay };
  }

  console.log("[GetDetails][page] extractAttendanceForInjection: scraping calendar page");

  const cell = findTodayCell();
  if (cell) {
    const { inTime, outTime } = readCalendarCell(cell);
    if (inTime !== null || outTime !== null) {
      console.log("[GetDetails][page] extractAttendanceForInjection: found via cell", { inTime, outTime });
      return { kind: "cell", inTime, outTime };
    }
  }

  const widget = findPunchWidget();
  if (widget) {
    console.log("[GetDetails][page] extractAttendanceForInjection: found via widget", widget);
    return { kind: "widget", inTime: widget.inTime, outTime: null };
  }

  console.log("[GetDetails][page] extractAttendanceForInjection: nothing found");
  return null;
}

async function runGetDetails() {
  log("runGetDetails: starting");

  const { credentials } = await chrome.storage.local.get("credentials");
  if (!credentials?.userId || !credentials?.password) {
    log("runGetDetails: missing credentials");
    return { ok: false, error: "missing_credentials" };
  }

  const tabs = {};
  let hrisTabId;
  try {
    const opened = await signInAndOpen(credentials, "hris", tabs);
    if (!opened.ok) return opened;
    hrisTabId = opened.tabId;
    log("runGetDetails: new HRIS tab id =", hrisTabId);

    try {
      await chrome.tabs.update(hrisTabId, { active: false });
      const [activeNow] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      log("runGetDetails: forced HRIS tab inactive; currently active tab is", activeNow?.id, activeNow?.url);
    } catch (e) {
      log("runGetDetails: failed to set HRIS tab inactive:", e?.message || e);
    }

    await waitForTabComplete(hrisTabId);
    log("runGetDetails: HRIS tab finished initial load");

    // Now drive the NEW tab (this is where the hrisyna session cookie lives)
    log("runGetDetails: navigating HRIS tab to calendar", CALENDAR_URL);
    await chrome.tabs.update(hrisTabId, { url: CALENDAR_URL });
    await waitForTabComplete(hrisTabId);
    log("runGetDetails: calendar page loaded");

    log("runGetDetails: injecting extractAttendanceForInjection");
    const [scrapeRun] = await chrome.scripting.executeScript({
      target: { tabId: hrisTabId },
      func: extractAttendanceForInjection,
    });
    log("runGetDetails: scrape result =", scrapeRun?.result);

    const attendance = scrapeRun?.result;
    if (!attendance || attendance.inTime === null) {
      return { ok: false, error: "no_punch_found" };
    }

    const { requiredMinutes } = await chrome.storage.sync.get({
      requiredMinutes: DEFAULT_REQUIRED_MINUTES,
    });

    const record = {
      fetchedAt: new Date().toISOString(),
      inTime: attendance.inTime,
      outTime: attendance.outTime,
      alreadyOut: attendance.outTime !== null,
      estimateText:
        attendance.outTime === null ? minutesToTime(attendance.inTime + requiredMinutes) : null,
      outTimeText: attendance.outTime !== null ? minutesToTime(attendance.outTime) : null,
    };

    log("runGetDetails: final record =", record);
    await chrome.storage.local.set({ lastResult: record });
    return { ok: true, result: record };
  } catch (e) {
    log("runGetDetails: ERROR", e?.message || e);
    return { ok: false, error: e?.message || String(e) };
  } finally {
    log("runGetDetails: cleaning up tabs", { home: tabs.home, hrisTabId });
    if (tabs.home) chrome.tabs.remove(tabs.home).catch(() => { });
    if (hrisTabId) chrome.tabs.remove(hrisTabId).catch(() => { });
  }
}

// =====================================================================
// DTS (Daily Time Sheet) auto-fill
//   1. Log in on the homepage (hidden tab), click the "IT Services" link
//      (opens a new tab on hrisyna).
//   2. In that tab click the clock icon (changeModule?moduleCd=901) to open
//      the DTS form.
//   3. Fill the form in the page's MAIN world (the form's own JS helpers
//      such as showduration() are only reachable from there) and leave the
//      tab open and focused so the result can be reviewed and saved.
// Submit is only clicked if chosen in the popup (default: review only).
// =====================================================================

const DTS_LINK_SELECTOR = "a[href*='changeModule?moduleCd=901']";

// ---- Injected into the IT Services tab ----
function clickDtsLink(selector) {
  return new Promise((resolve) => {
    const start = Date.now();
    function tryFind() {
      const link = document.querySelector(selector);
      if (link) {
        link.click();
        resolve({ ok: true, href: link.href });
      } else if (Date.now() - start < 5000) {
        setTimeout(tryFind, 200);
      } else {
        resolve({ ok: false, reason: "dts_link_not_found" });
      }
    }
    tryFind();
  });
}

function dtsFormPresent() {
  return Boolean(document.getElementById("resultModel.applyDate"));
}

// ---- Injected into the DTS tab (world: MAIN): set the date and read the system in/out time ----
async function prepareDtsPage(dateLabel, needIn, needOut) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const toMin = (text) => {
    const m = (text || "").match(/(\d+):(\d+)\s*(AM|PM)/i);
    if (!m) return null;
    let h = parseInt(m[1], 10);
    const ap = m[3].toUpperCase();
    if (ap === "PM" && h !== 12) h += 12;
    if (ap === "AM" && h === 12) h = 0;
    return h * 60 + parseInt(m[2], 10);
  };
  const read = (id) => {
    const el = document.getElementById(id);
    return el ? toMin(el.value) : null;
  };

  // Wait for the page's AJAX calls (dts-net.js); a fixed pause if that isn't loaded
  const settle = (minMs, fixedMs) => (window.__dtsNet ? window.__dtsNet.settle(minMs) : sleep(fixedMs));

  const dateField = document.getElementById("resultModel.applyDate");
  if (!dateField) return { ok: false, error: "DTS form not found on this page." };
  if (dateLabel) {
    dateField.value = dateLabel;
  } else {
    const d = new Date();
    dateField.value = `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
  }
  const callsBefore = window.__dtsNet?.started;
  try {
    if (typeof window.searchDtsInTimeOutTime === "function") window.searchDtsInTimeOutTime(dateField);
  } catch (e) {
    console.warn("[DTS fill] searchDtsInTimeOutTime failed:", e);
  }

  // Give the lookup time to answer (the in-time is what the original script waited for)
  await settle(400, 2500);
  // Once the site has answered, blank means blank. Otherwise keep looking for a while.
  const answered = window.__dtsNet && window.__dtsNet.started > callsBefore && !window.__dtsNet.busy();
  const start = Date.now();
  while (
    Date.now() - start < (answered ? 600 : 10000) &&
    ((needIn && read("resultModel.inTime") === null) || (needOut && read("resultModel.outTime") === null))
  ) {
    await sleep(200);
  }
  return { ok: true, inMin: read("resultModel.inTime"), outMin: read("resultModel.outTime") };
}

// ---- Injected into the DTS tab (world: MAIN). Must be self-contained. ----
async function fillDtsInPage(cfg) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // Wait for the page's AJAX calls (dts-net.js); a fixed pause if that isn't loaded
  const settle = (minMs, fixedMs) => (window.__dtsNet ? window.__dtsNet.settle(minMs) : sleep(fixedMs));
  const matches = (text, needle) => (text || "").toLowerCase().includes(needle.toLowerCase());
  const trigger = (el) => el.dispatchEvent(new Event("change", { bubbles: true }));
  const call = (name, ...args) => {
    try {
      if (typeof window[name] === "function") window[name](...args);
    } catch (e) {
      console.warn("[DTS fill]", name, "failed:", e);
    }
  };
  const waitFor = async (fn, timeoutMs = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const v = fn();
      if (v) return v;
      await sleep(200);
    }
    return null;
  };
  const to12h = (mins) => {
    const h24 = Math.floor(mins / 60) % 24;
    const m = mins % 60;
    return `${String(h24 % 12 || 12).padStart(2, "0")}:${String(m).padStart(2, "0")} ${h24 >= 12 ? "PM" : "AM"}`;
  };

  async function pick(id, needle, label, hooks) {
    const opt = await waitFor(() => {
      const sel = document.getElementById(id);
      return sel && Array.from(sel.options).find((o) => matches(o.text, needle));
    });
    if (!opt) throw new Error(`No "${needle}" option found for ${label}.`);
    const sel = document.getElementById(id);
    sel.value = opt.value;
    trigger(sel);
    // A trailing ":" means "call with no arguments" (as the original script did)
    hooks.forEach((name) => (name.endsWith(":") ? call(name.slice(0, -1)) : call(name, sel)));
    await settle(300, 1500); // let dependent dropdowns load via AJAX
  }

  function findStatusRadio(status) {
    const radios = Array.from(document.querySelectorAll('input[type="radio"]')).filter(
      (r) => (r.id || "").startsWith("resultModel.status") || (r.name || "").includes("status")
    );
    for (const radio of radios) {
      let text = "";
      if (radio.id) {
        const lbl = document.querySelector(`label[for="${radio.id}"]`);
        if (lbl) text += " " + lbl.textContent;
      }
      if (radio.closest("label")) text += " " + radio.closest("label").textContent;
      if (radio.nextSibling && radio.nextSibling.textContent) text += " " + radio.nextSibling.textContent;
      text += " " + (radio.value || "");
      if (matches(text, status)) return radio;
    }
    // Fallback ids: Completed is status1, Work In Progress is status2
    return document.getElementById(matches(status, "complete") ? "resultModel.status1" : "resultModel.status2");
  }

  function setTimes(fromMin, toMin, withDuration = true) {
    const f = document.getElementById("timepicker1");
    const t = document.getElementById("timepicker2");
    if (!f || !t) throw new Error("Time fields not found.");
    if (!Number.isFinite(fromMin) || !Number.isFinite(toMin)) {
      throw new Error(`Invalid row times (${fromMin} - ${toMin}).`);
    }
    f.value = to12h(fromMin);
    t.value = to12h(toMin);
    if (withDuration) call("showduration");
  }
  const timesIntact = (fromMin, toMin) => {
    const f = document.getElementById("timepicker1").value;
    const t = document.getElementById("timepicker2").value;
    return f === to12h(fromMin) && t === to12h(toMin);
  };

  // Only while filling a range (dts-page.js loaded): make sure each entry really shows up.
  const ext = cfg.verify ? window.__dtsExt : null;
  let added = 0;
  let refused = false; // the site itself turned the first entry down
  let uncertain = false; // Add Entry was pressed but nothing confirms or denies it
  let confirmed = true; // false if the entries table couldn't be read
  try {
    for (const row of cfg.rows) {
      const fromMin = row.fromMin;
      const toMin = row.toMin;

      setTimes(fromMin, toMin);
      await settle(300, 1000);
      await pick("resultModel.project", row.profile.project, "Project", [
        "setHiddentoBlank:", "searchModuleMapAjax", "searchActivityTypeMapAjax", "setProject",
      ]);
      await pick("resultModel.module", row.profile.module, "Module", ["setModule"]);
      await pick("resultModel.activityType", row.profile.activityType, "Type of Activity", [
        "setActivityType", "setCrList", "searchActivityDescMapAjax",
      ]);
      await pick("resultModel.activity", row.profile.activity, "Activity Code & Desc", ["setRequestDescription"]);

      const radio = findStatusRadio(row.profile.status === "complete" ? "complete" : "progress");
      if (radio) {
        radio.checked = true;
        trigger(radio);
        call("setStatusHidden", radio);
      }
      const comments = document.getElementById("resultModel.comments");
      if (comments) comments.value = row.comment || "";

      // The dropdown handlers can overwrite the time fields (seen as "12:NaN AM").
      // Re-assert them if so, without calling showduration() again, then verify.
      if (!timesIntact(fromMin, toMin)) {
        console.warn("[DTS fill] time fields were changed by the page, re-setting them");
        setTimes(fromMin, toMin, false);
      }
      await settle(300, 1000);
      if (!timesIntact(fromMin, toMin)) {
        const f = document.getElementById("timepicker1").value;
        const t = document.getElementById("timepicker2").value;
        throw new Error(`Row ${added + 1}: the page changed the time fields to "${f} - ${t}"; not adding the entry.`);
      }

      const addBtn = document.getElementById("addEntry");
      if (!addBtn || addBtn.style.display === "none") {
        refused = added === 0;
        throw new Error(`Add Entry button not available for row ${added + 1}.`);
      }
      const before = ext ? ext.entryCount() : null;
      if (ext) ext.takeMessages(); // forget anything said before this entry
      addBtn.click();
      await settle(800, 3000); // let the entry be added and the form reset
      // A message from the site usually means "no", so don't wait as long then
      const shown = () => ext.entryCount() > before;
      if (ext && before !== null && !(await waitFor(shown, 1000)) && (ext.hasMessages() || !(await waitFor(shown, 5000)))) {
        const said = ext.takeMessages().join(" ");
        uncertain = !said || /success/i.test(said);
        refused = added === 0 && !uncertain;
        throw new Error(said ? `The site said: "${said}"` : `Row ${added + 1} didn't show up after Add Entry.`);
      }
      if (before === null) confirmed = false;
      added++;
    }

    // Optional: press the form's Submit button (off unless chosen in the popup)
    if (cfg.submitAction === "submit") {
      await sleep(1000);
      const wanted = /^\s*submit/i;
      const btn = Array.from(
        document.querySelectorAll('button, input[type="button"], input[type="submit"], a.btn, a[role="button"]')
      ).find((el) => el.offsetParent !== null && !el.disabled && wanted.test(el.value || el.textContent || ""));
      if (!btn) {
        return { ok: false, error: `Entries were added, but no visible "Submit" button was found. Please press it yourself.` };
      }
      const label = (btn.value || btn.textContent || "").trim();
      // Auto-accept a native "are you sure?" prompt for this one click only
      const realConfirm = window.confirm;
      window.confirm = () => true;
      try {
        btn.click();
        await sleep(2000);
      } finally {
        window.confirm = realConfirm;
      }
      return { ok: true, added, submitted: label };
    }
    return { ok: true, added, confirmed };
  } catch (e) {
    return { ok: false, error: e?.message || String(e), added, refused, uncertain };
  }
}

async function findDtsTab(candidateIds, beforeIds, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const tabs = await chrome.tabs.query({});
    const ids = tabs
      .filter((t) => candidateIds.includes(t.id) || (!beforeIds.has(t.id) && (t.url || "").includes("hrisyna.yamaha-motor.in")))
      .map((t) => t.id);
    for (const id of ids) {
      try {
        const [r] = await chrome.scripting.executeScript({ target: { tabId: id }, func: dtsFormPresent });
        if (r?.result) return id;
      } catch (e) {
        // tab mid-navigation or not scriptable yet
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("Timed out waiting for the DTS form to open.");
}

// Logs in and opens the DTS form in a focused tab. `tabs` collects the tab ids as they
// open ({ home, it, dts }) so the caller can clean up even after a failure.
async function openDtsForm(credentials, tabs) {
  // Step 1: "IT Services" link -> new hrisyna tab
  const opened = await signInAndOpen(credentials, "it", tabs);
  if (!opened.ok) return opened;
  tabs.it = opened.tabId;
  await chrome.tabs.update(tabs.it, { active: false }).catch(() => {});
  await waitForTabComplete(tabs.it);

  // Step 2: the clock icon -> DTS form (same tab or a new one)
  const before = new Set((await chrome.tabs.query({})).map((t) => t.id));
  const [dtsClick] = await chrome.scripting.executeScript({
    target: { tabId: tabs.it },
    func: clickDtsLink,
    args: [DTS_LINK_SELECTOR],
  });
  log("openDtsForm: DTS link click =", dtsClick?.result);
  if (!dtsClick?.result?.ok) {
    // Fall back to navigating straight to the module switch URL
    const itTab = await chrome.tabs.get(tabs.it);
    const origin = new URL(itTab.url).origin;
    await chrome.tabs.update(tabs.it, { url: origin + "/smsexternal/changeModule?moduleCd=901" });
  }

  tabs.dts = await findDtsTab([tabs.it], before);
  log("openDtsForm: DTS tab =", tabs.dts);
  await chrome.tabs.update(tabs.dts, { active: true });
  await new Promise((r) => setTimeout(r, 1000));
  return { ok: true };
}

// The DTS tab itself always stays open: the user may want to see it, even on failure.
function closeHelperTabs(tabs) {
  if (tabs.home) chrome.tabs.remove(tabs.home).catch(() => {});
  if (tabs.it && tabs.it !== tabs.dts) chrome.tabs.remove(tabs.it).catch(() => {});
}

async function runFillDts() {
  log("runFillDts: starting");

  const { credentials } = await chrome.storage.local.get("credentials");
  if (!credentials?.userId || !credentials?.password) return { ok: false, error: "missing_credentials" };

  const { dtsConfig } = await chrome.storage.local.get("dtsConfig");
  const cfg = dtsNormalizeConfig(dtsConfig);
  const problems = dtsValidate(cfg);
  if (problems.length) return { ok: false, error: "invalid_config", detail: problems.join(" ") };
  const effectiveRows = dtsEffectiveRows(cfg);
  const needs = dtsNeedsSystemTimes(effectiveRows);

  // A long-running injected script doesn't count as activity for the service
  // worker's idle timer, so ping an extension API while we work.
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);

  const tabs = {};
  try {
    const opened = await openDtsForm(credentials, tabs);
    if (!opened.ok) return opened;

    await chrome.scripting.executeScript({ target: { tabId: tabs.dts }, world: "MAIN", files: ["dts-net.js"] });

    // Set the date and read the system in/out time the form loads for it
    const [prepRun] = await chrome.scripting.executeScript({
      target: { tabId: tabs.dts },
      world: "MAIN",
      func: prepareDtsPage,
      args: [dtsDateLabel(cfg.date), needs.inTime, needs.outTime],
    });
    log("runFillDts: prepare result =", prepRun?.result);
    if (!prepRun?.result?.ok) return { ok: false, error: prepRun?.result?.error || "Couldn't prepare the DTS form." };

    // Now every row's From/To can be turned into concrete times
    const resolved = dtsResolveRows(
      effectiveRows,
      { inMin: prepRun.result.inMin, outMin: prepRun.result.outMin },
      cfg.maxHours
    );
    if (resolved.errors.length) return { ok: false, error: "invalid_config", detail: resolved.errors.join(" ") };

    const [fillRun] = await chrome.scripting.executeScript({
      target: { tabId: tabs.dts },
      world: "MAIN",
      func: fillDtsInPage,
      args: [
        {
          submitAction: cfg.submitAction || "none",
          rows: resolved.rows.map((r, i) => ({ ...r, profile: dtsProfileFor(cfg, effectiveRows[i]) })),
        },
      ],
    });
    log("runFillDts: fill result =", fillRun?.result);
    return fillRun?.result || { ok: false, error: "Fill script returned nothing." };
  } catch (e) {
    log("runFillDts: ERROR", e?.message || e);
    return { ok: false, error: e?.message || String(e) };
  } finally {
    clearInterval(keepAlive);
    closeHelperTabs(tabs);
  }
}

// =====================================================================
// Filling a range of days
//   Normal days: open a fresh form, set the date, let dtsPlanDay() decide WFH/office
//   from the in/out-time the form shows, add the rows (the site keeps them as a draft).
//   Old days the normal form refuses go through today's draft instead:
//     add one placeholder entry for today -> Draft DTS -> open today's draft ->
//     delete the placeholder -> set the old date -> add the rows.
// =====================================================================

const DTS_PLACEHOLDER = "DTS placeholder";
const dtsRange = { busy: false, stop: false };

const dtsSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Calls one of the helpers in dts-page.js. Undefined if the page went away meanwhile.
async function dtsPage(tabId, method, ...args) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["dts-net.js", "dts-page.js"] });
    const [r] = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func: (m, a) => window.__dtsExt[m](...a),
      args: [method, args],
    });
    return r?.result ?? undefined;
  } catch (e) {
    log(`dtsPage: ${method} failed:`, e?.message || e);
    return undefined;
  }
}

function dtsPageKind() {
  return {
    ready: document.readyState === "complete",
    stale: document.documentElement.dataset.dtsStale === "1",
    form: Boolean(document.getElementById("resultModel.applyDate") && document.getElementById("addEntry")),
  };
}

// Waits until the tab shows the entry form (or, with form=false, a page without it).
async function waitForDtsPage(tabId, form, timeoutMs, allowStale = false) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: dtsPageKind });
      const k = r?.result;
      if (k?.ready && k.form === form && (allowStale || !k.stale)) return true;
    } catch (e) {
      // mid-navigation
    }
    await dtsSleep(150);
  }
  return false;
}

async function openNewDts(run) {
  if ((await dtsPage(run.tabId, "clickMenu", "Create DTS")) && (await waitForDtsPage(run.tabId, true, 15000))) {
    await dtsPage(run.tabId, "settle", 400);
    return;
  }
  await chrome.tabs.update(run.tabId, { url: run.formUrl });
  await dtsSleep(500);
  if (!(await waitForDtsPage(run.tabId, true, 20000))) throw new Error("Couldn't open a new DTS form.");
  await dtsPage(run.tabId, "settle", 400);
}

async function openDraftList(run) {
  if (!(await dtsPage(run.tabId, "clickMenu", "Draft DTS"))) throw new Error('The "Draft DTS" link wasn\'t found.');
  // allowStale: the menu may swap the content without loading a new page
  if (!(await waitForDtsPage(run.tabId, false, 8000)) && !(await waitForDtsPage(run.tabId, false, 7000, true))) {
    throw new Error("The Draft DTS page didn't open.");
  }
}

// Opens the draft for a date from the Draft DTS list, trying link, click, then double-click.
async function openDraftFor(run, iso) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = new Set((await chrome.tabs.query({})).map((t) => t.id));
    const res = await dtsPage(run.tabId, "openDraft", iso, attempt);
    if (res && !res.ok) return false;
    if (await waitForDtsPage(run.tabId, true, 7000, true)) return true;
    const opened = (await chrome.tabs.query({})).find((t) => !before.has(t.id) && (t.url || "").includes("hrisyna.yamaha-motor.in"));
    if (opened && (await waitForDtsPage(opened.id, true, 10000))) {
      chrome.tabs.remove(run.tabId).catch(() => {});
      run.tabId = opened.id;
      return true;
    }
  }
  return false;
}

async function prepareRangeDay(run, iso, needTimes) {
  await dtsPage(run.tabId, "takeMessages"); // also makes sure alerts can't block the page
  const [r] = await chrome.scripting.executeScript({
    target: { tabId: run.tabId },
    world: "MAIN",
    func: prepareDtsPage,
    args: [dtsDateLabel(iso), needTimes, needTimes],
  });
  if (!r?.result?.ok) throw new Error(r?.result?.error || "Couldn't prepare the DTS form.");
  // The page may have cleared or replaced a date it doesn't allow
  return { ...r.result, dateKept: (await dtsPage(run.tabId, "formDate")) === iso };
}

async function addRangeRows(run, rows) {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId: run.tabId },
    world: "MAIN",
    func: fillDtsInPage,
    args: [{ submitAction: "none", verify: true, rows }],
  });
  return r?.result || { ok: false, added: 0, uncertain: true, error: "The page changed while the rows were being added." };
}

async function submitRangeDay(run) {
  const res = await dtsPage(run.tabId, "submitForm");
  if (!res?.ok) return "no Submit button found, left as a draft";
  await dtsSleep(1500);
  await dtsPage(run.tabId, "acceptHtmlDialog");
  await dtsSleep(2500);
  const said = (await dtsPage(run.tabId, "takeMessages")) || [];
  return said.length ? `pressed ${res.label}, the site said: "${said.join(" ")}"` : `pressed ${res.label}`;
}

// Leaves the tab on today's draft, emptied. Throws with .stop = true when a placeholder may have
// been left behind (going on could mix it up with real entries), or with .blocked = true when
// today's draft is the user's own.
async function openEmptyDraft(run) {
  const today = dtsTodayIso();
  // The list was read when the run began, and this run doesn't leave a draft for today behind
  let dates = run.drafts;
  if (!dates) {
    await openDraftList(run);
    dates = await dtsPage(run.tabId, "draftDates");
  }
  if (!dates) throw new Error("The Draft DTS list couldn't be read.");

  // A draft for today is only touched if it's a placeholder from an earlier, interrupted run
  // (deletePlaceholder checks that).
  const existing = dates.includes(today);
  if (!existing) {
    await openNewDts(run);
    const prep = await prepareRangeDay(run, today, true);
    if (!prep.dateKept) throw new Error("The form didn't accept today's date for the placeholder.");
    if ((await dtsPage(run.tabId, "entryCount")) > 0) throw new Error("Today's DTS already has entries, so it can't be used for an old date.");
    const from = Number.isFinite(prep.inMin) ? prep.inMin : dtsToMin(run.range.stdIn);
    const fill = await addRangeRows(run, [
      { fromMin: from, toMin: Math.min(1439, from + 30), comment: DTS_PLACEHOLDER, profile: dtsProfileFor(run.cfg, {}) },
    ]);
    if (!fill.ok && !fill.uncertain) throw new Error(`Couldn't add the placeholder for today. ${fill.error}`);
  }

  const stranded = (why) => {
    const e = new Error(
      existing
        ? `Today already has a draft and it couldn't be reused: ${why}. Submit or delete it first.`
        : `${why}. A "${DTS_PLACEHOLDER}" entry for today may be left in Draft DTS; please delete it.`
    );
    e.blocked = true; // no point trying the next old day
    e.stop = !existing; // we may have left a placeholder behind
    return e;
  };
  try {
    if (existing) {
      await openDraftList(run);
      await dtsPage(run.tabId, "draftDates"); // waits for the rows
    } else {
      await openDraftList(run);
      dates = await dtsPage(run.tabId, "draftDates");
      if (!dates?.includes(today)) throw new Error("today's draft didn't show up in Draft DTS");
    }
    if (!(await openDraftFor(run, today))) throw new Error("today's draft couldn't be opened");
    await dtsPage(run.tabId, "settle", 400);

    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await dtsPage(run.tabId, "deletePlaceholder", today, DTS_PLACEHOLDER, attempt);
      if (res && !res.ok) throw new Error(res.error);
      const start = Date.now();
      while (Date.now() - start < 8000) {
        if ((await waitForDtsPage(run.tabId, true, 1000, true)) && (await dtsPage(run.tabId, "entryCount")) === 0) return;
        await dtsSleep(200);
      }
    }
    throw new Error("the placeholder entry couldn't be deleted");
  } catch (e) {
    throw stranded(e?.message || String(e));
  }
}

const dtsAddedText = (n) => `${n} entr${n === 1 ? "y" : "ies"}`;

// Fills one day. Returns { state: "done" | "skipped" | "failed", message, kind?, stop? }
async function fillRangeDay(run, iso) {
  const { cfg, range } = run;
  const isOld = iso < dtsTodayIso();
  let sys = { inMin: null, outMin: null };
  // Once the site has refused a day for its date, older days would be refused too
  const viaDraft = isOld && (range.oldMethod === "draft" || (range.oldMethod === "auto" && iso < run.refusedDate));
  let why = "";

  if (run.drafts?.includes(iso)) return { state: "skipped", message: "already has a draft" };

  const fill = async (plan) => {
    const res = await addRangeRows(run, plan.rows);
    if (res.ok) {
      if (!res.confirmed) {
        return { state: "failed", kind: plan.kind, message: "Rows were entered, but the entries table couldn't be read to confirm them. Please check this day in DTS." };
      }
      const parts = [dtsAddedText(res.added), ...plan.notes];
      if (cfg.submitAction === "submit") parts.push(await submitRangeDay(run));
      return { state: "done", kind: plan.kind, message: parts.join("; ") };
    }
    const partly = res.added ? ` ${dtsAddedText(res.added)} already added, please finish this day by hand.` : "";
    return { state: "failed", kind: plan.kind, message: res.error + partly, refused: res.refused };
  };

  if (!viaDraft) {
    await openNewDts(run);
    const prep = await prepareRangeDay(run, iso, true);
    sys = prep;
    if (prep.dateKept) {
      if ((await dtsPage(run.tabId, "entryCount")) > 0) return { state: "skipped", message: "already has entries" };
      const res = await fill(dtsPlanDay(cfg, range, iso, prep));
      const exists = /already|exist|duplicate/i.test(res.message);
      if (res.state === "done" || !res.refused || exists || !isOld || range.oldMethod !== "auto") return res;
      why = res.message;
      if (/\b(date|days?)\b/i.test(why)) run.refusedDate = iso;
    } else {
      why = "The form didn't accept this date.";
      if (!isOld || range.oldMethod !== "auto") return { state: "failed", message: why };
      run.refusedDate = iso;
    }
    log("fillRangeDay: normal form refused", iso, why);
  }

  // Old-date method. In/out-times the draft form shows would be today's, so only use what the
  // normal form showed for this date (if anything).
  if (run.draftBlocked) return { state: "failed", message: run.draftBlocked };
  try {
    await openEmptyDraft(run);
  } catch (e) {
    if (e.blocked) run.draftBlocked = e.message;
    return { state: "failed", message: [why, e.message].filter(Boolean).join(" "), stop: Boolean(e.stop) };
  }
  const prep = await prepareRangeDay(run, iso, false);
  if (!prep.dateKept) {
    return { state: "failed", stop: true, message: "The draft didn't accept this date. An empty draft for today may be left in Draft DTS." };
  }
  const res = await fill(dtsPlanDay(cfg, range, iso, { inMin: sys.inMin, outMin: sys.outMin, viaDraft: true }));
  if (res.state === "done") {
    res.message += "; via today's draft";
    run.drafts = run.drafts?.filter((d) => d !== dtsTodayIso()); // a reused placeholder is gone now
  }
  else res.stop = true; // today's draft is in an unknown state
  return res;
}

async function runFillRange() {
  const state = { status: "running", startedAt: new Date().toISOString(), beat: Date.now(), days: [] };
  const save = () => chrome.storage.local.set({ dtsRangeRun: { ...state, beat: Date.now() } });
  // Same keep-alive as runFillDts; also tells the popup this run is still alive.
  const keepAlive = setInterval(save, 15000);
  const tabs = {};
  const run = {};
  try {
    const { credentials, dtsConfig, dtsRange: savedRange } = await chrome.storage.local.get(["credentials", "dtsConfig", "dtsRange"]);
    run.cfg = dtsNormalizeConfig(dtsConfig);
    run.range = dtsNormalizeRange(savedRange);
    const problems = [...dtsValidate(run.cfg), ...dtsValidateRange(run.range)];
    if (problems.length) throw new Error(problems.join(" "));
    // Newest first, so one refused date tells us about all older ones. Today comes last,
    // because the old-date method borrows its draft.
    const today = dtsTodayIso();
    const dates = dtsSelectedDates(run.range).reverse();
    state.days = [...dates.filter((d) => d !== today), ...dates.filter((d) => d === today)].map((iso) => ({ iso, state: "waiting", message: "" }));
    await save();
    if (!credentials?.userId || !credentials?.password) throw new Error(NOTIFY_ERRORS.missing_credentials);

    const opened = await openDtsForm(credentials, tabs);
    if (!opened.ok) throw new Error(errorText(opened));
    run.tabId = tabs.dts;
    run.formUrl = (await chrome.tabs.get(run.tabId)).url;

    // Days that already have a draft are skipped, so a range can safely be run again
    try {
      await openDraftList(run);
      run.drafts = await dtsPage(run.tabId, "draftDates");
    } catch (e) {
      log("runFillRange: draft check failed:", e?.message || e);
    }
    if (!run.drafts) state.note = "Couldn't read the Draft DTS list, so days that already have a draft weren't detected.";

    for (const day of state.days) {
      if (dtsRange.stop) {
        state.note = "Stopped.";
        break;
      }
      day.state = "running";
      await save();
      let res;
      try {
        res = await fillRangeDay(run, day.iso);
      } catch (e) {
        res = { state: "failed", message: e?.message || String(e) };
      }
      log("runFillRange:", day.iso, res);
      Object.assign(day, { state: res.state, message: res.message, kind: res.kind });
      await save();
      if (res.stop) {
        state.note = "Stopped early so nothing gets mixed up with today's draft.";
        break;
      }
    }
  } catch (e) {
    log("runFillRange: ERROR", e?.message || e);
    state.error = e?.message || String(e);
  } finally {
    clearInterval(keepAlive);
    closeHelperTabs(tabs);
  }
  state.status = "finished";
  await save();
  const count = (s) => state.days.filter((d) => d.state === s).length;
  notify(
    state.error ? "DTS range failed" : "DTS range finished",
    state.error || `${count("done")} filled, ${count("skipped")} skipped, ${count("failed")} failed, ${count("waiting")} not started. Open the popup for details.`
  );
}

let detailsRun = null; // a second click joins the fetch in progress instead of logging in twice

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.action === "GET_DETAILS") {
    log("onMessage: GET_DETAILS received");
    detailsRun =
      detailsRun ||
      runGetDetails()
        .then((result) => {
          notifyGetDetails(result);
          return result;
        })
        .finally(() => (detailsRun = null));
    detailsRun
      .then((result) => {
        log("onMessage: sending response", result);
        sendResponse(result);
      })
      .catch((e) => {
        log("onMessage: unexpected error", e?.message || e);
        const result = { ok: false, error: e?.message || String(e) };
        notifyGetDetails(result);
        sendResponse(result);
      });
    return true; // keep the message channel open for the async response
  }
  if (message?.action === "FILL_DTS") {
    log("onMessage: FILL_DTS received");
    if (dtsRange.busy) {
      sendResponse({ ok: false, error: "busy" });
      return false;
    }
    dtsRange.busy = true;
    runFillDts()
      .finally(() => (dtsRange.busy = false))
      .then(async (result) => {
        await chrome.storage.local.set({ dtsLastRun: { at: new Date().toISOString(), ...result } });
        notifyDts(result);
        sendResponse(result);
      })
      .catch((e) => {
        const result = { ok: false, error: e?.message || String(e) };
        notifyDts(result);
        sendResponse(result);
      });
    return true;
  }
  if (message?.action === "FILL_DTS_RANGE") {
    // Answers straight away; progress is written to storage (dtsRangeRun) for the popup to follow.
    if (dtsRange.busy) {
      sendResponse({ ok: false, error: "busy" });
      return false;
    }
    dtsRange.busy = true;
    dtsRange.stop = false;
    runFillRange().finally(() => (dtsRange.busy = false));
    sendResponse({ ok: true, started: true });
    return false;
  }
  if (message?.action === "STOP_DTS_RANGE") {
    dtsRange.stop = true;
    sendResponse({ ok: dtsRange.busy });
    return false;
  }
  return false;
});