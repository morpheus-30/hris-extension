const DEFAULT_REQUIRED_MINUTES = 8 * 60 + 30;
const DEFAULT_SHORT_LEAVE_MINUTES = 50;

function minutesToHHMM(mins) {
  mins = ((mins % 1440) + 1440) % 1440; // wrap past midnight / below zero
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
}

function hhmmToMinutes(text) {
  const match = text.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  return parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
}

function formatFetchedAt(iso) {
  const d = new Date(iso);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

// ---------- State kept in the popup for live recompute ----------

let currentRecord = null; // last fetched { fetchedAt, inTime, outTime, alreadyOut, ... }
let currentRequiredMinutes = DEFAULT_REQUIRED_MINUTES;
let currentShortLeaveMinutes = DEFAULT_SHORT_LEAVE_MINUTES;
let currentShortLeaveCount = 0;

// ---------- Required hours ----------

const hoursInput = document.getElementById("requiredHours");
const saveStatus = document.getElementById("saveStatus");

document.getElementById("saveHours").addEventListener("click", () => {
  const minutes = hhmmToMinutes(hoursInput.value);
  if (minutes === null) {
    saveStatus.style.color = "var(--bad)";
    saveStatus.textContent = "Enter time as HH:MM, e.g. 09:00";
    return;
  }
  currentRequiredMinutes = minutes;
  chrome.storage.sync.set({ requiredMinutes: minutes }, () => {
    saveStatus.style.color = "var(--good)";
    saveStatus.textContent = "Saved.";
    setTimeout(() => (saveStatus.textContent = ""), 1500);
    updateDisplay();
  });
});

// ---------- Credentials ----------

const userIdInput = document.getElementById("userId");
const passwordInput = document.getElementById("password");
const credStatus = document.getElementById("credStatus");

chrome.storage.local.get("credentials", ({ credentials }) => {
  if (credentials?.userId) userIdInput.value = credentials.userId;
  if (credentials?.password) passwordInput.value = credentials.password;
});

document.getElementById("saveCreds").addEventListener("click", () => {
  const userId = userIdInput.value.trim();
  const password = passwordInput.value;
  if (!userId || !password) {
    credStatus.style.color = "var(--bad)";
    credStatus.textContent = "Enter both User Id and Password.";
    return;
  }
  chrome.storage.local.set({ credentials: { userId, password } }, () => {
    credStatus.style.color = "var(--good)";
    credStatus.textContent = "Saved.";
    setTimeout(() => (credStatus.textContent = ""), 1500);
  });
});

document.getElementById("clearCreds").addEventListener("click", () => {
  chrome.storage.local.remove("credentials", () => {
    userIdInput.value = "";
    passwordInput.value = "";
    credStatus.style.color = "var(--good)";
    credStatus.textContent = "Cleared.";
    setTimeout(() => (credStatus.textContent = ""), 1500);
  });
});

// ---------- Short leave ----------

const shortLeaveMinutesInput = document.getElementById("shortLeaveMinutesInput");
const shortLeaveStatus = document.getElementById("shortLeaveStatus");
const shortLeaveCountEl = document.getElementById("shortLeaves");
const decreaseBtn = document.getElementById("decreaseShortLeave");
const increaseBtn = document.getElementById("increaseShortLeave");

document.getElementById("saveShortLeaveMinutes").addEventListener("click", () => {
  const minutes = parseInt(shortLeaveMinutesInput.value.trim(), 10);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    shortLeaveStatus.style.color = "var(--bad)";
    shortLeaveStatus.textContent = "Enter a positive number of minutes.";
    return;
  }
  currentShortLeaveMinutes = minutes;
  chrome.storage.sync.set({ shortLeaveMinutes: minutes }, () => {
    shortLeaveStatus.style.color = "var(--good)";
    shortLeaveStatus.textContent = "Saved.";
    setTimeout(() => (shortLeaveStatus.textContent = ""), 1500);
    updateDisplay();
  });
});

function setShortLeaveCount(count) {
  currentShortLeaveCount = Math.max(0, count);
  shortLeaveCountEl.textContent = String(currentShortLeaveCount);
  chrome.storage.local.set({ shortLeaveCount: currentShortLeaveCount });
  updateDisplay();
}

decreaseBtn.addEventListener("click", () => setShortLeaveCount(currentShortLeaveCount - 1));
increaseBtn.addEventListener("click", () => setShortLeaveCount(currentShortLeaveCount + 1));

// ---------- Result display ----------

const getDetailsBtn = document.getElementById("getDetailsBtn");
const resultDiv = document.getElementById("result");

const ERROR_MESSAGES = {
  missing_credentials: "Add your HRIS login in Settings first.",
  login_form_not_found: "Couldn't find the login form — the homepage may have changed.",
  no_punch_found: "No punch found for today yet.",
  login_failed: "HRIS doesn't seem to have signed you in. Check the User Id and Password in Settings, and that you can sign in by hand.",
  hris_link_not_found: "Signed in, but the HRIS link wasn't found on the homepage.",
};

// Adds what the site itself said about a refused login
function loginDetail(res) {
  return res?.error === "login_failed" && res.detail ? ` The site said: "${res.detail}"` : "";
}

function updateDisplay() {
  if (!currentRecord) {
    resultDiv.textContent = "No data fetched yet.";
    return;
  }

  const time = formatFetchedAt(currentRecord.fetchedAt);

  if (currentRecord.alreadyOut) {
    resultDiv.innerHTML = `Checked at ${time}: already clocked out at <span class="estimate">${currentRecord.outTimeText}</span>.`;
    return;
  }

  const adjustedMinutes =
    currentRecord.inTime +
    currentRequiredMinutes -
    currentShortLeaveMinutes * currentShortLeaveCount;

  const suffix = currentShortLeaveCount > 0
    ? ` (${currentShortLeaveCount} short leave${currentShortLeaveCount > 1 ? "s" : ""} applied)`
    : "";

  resultDiv.innerHTML = `Checked at ${time} <span class="estimate">Est. Out: ${minutesToHHMM(adjustedMinutes)}</span>${suffix}`;
}

// ---------- Load everything, then render once ----------

chrome.storage.sync.get(
  { requiredMinutes: DEFAULT_REQUIRED_MINUTES, shortLeaveMinutes: DEFAULT_SHORT_LEAVE_MINUTES },
  (settings) => {
    currentRequiredMinutes = settings.requiredMinutes;
    currentShortLeaveMinutes = settings.shortLeaveMinutes;
    hoursInput.value = minutesToHHMM(currentRequiredMinutes).slice(0, 5);
    shortLeaveMinutesInput.value = String(currentShortLeaveMinutes);

    chrome.storage.local.get({ lastResult: null, shortLeaveCount: 0 }, ({ lastResult, shortLeaveCount }) => {
      currentRecord = lastResult;
      currentShortLeaveCount = shortLeaveCount;
      shortLeaveCountEl.textContent = String(currentShortLeaveCount);
      updateDisplay();
    });
  }
);

function showResultError(text) {
  const span = document.createElement("span"); // as text: it may quote the website
  span.className = "error";
  span.textContent = text;
  resultDiv.replaceChildren(span);
}

getDetailsBtn.addEventListener("click", () => {
  getDetailsBtn.disabled = true;
  getDetailsBtn.textContent = "Fetching…";
  resultDiv.textContent = "Logging in and checking today's punch…";

  chrome.runtime.sendMessage({ action: "GET_DETAILS" }, (response) => {
    getDetailsBtn.disabled = false;
    getDetailsBtn.textContent = "Get Details";

    if (chrome.runtime.lastError) {
      showResultError(runtimeErrorText());
      return;
    }
    if (!response?.ok) {
      showResultError((ERROR_MESSAGES[response?.error] || response?.error || "Something went wrong.") + loginDetail(response));
      return;
    }

    // New fetch = new day's data — start the short leave count fresh
    currentRecord = response.result;
    setShortLeaveCount(0);
    updateDisplay();
  });
});

// ---------- DTS filling ----------

const dtsEls = {
  submitAction: document.getElementById("dtsSubmit"),
  mode: document.getElementById("dtsMode"),
  date: document.getElementById("dtsDate"),
  maxHours: document.getElementById("dtsMaxHours"),
};
const dtsProfileEls = {
  select: document.getElementById("dtsProfileSelect"),
  name: document.getElementById("dtsProfileName"),
  project: document.getElementById("dtsProject"),
  module: document.getElementById("dtsModule"),
  activityType: document.getElementById("dtsActivityType"),
  activity: document.getElementById("dtsActivity"),
  status: document.getElementById("dtsStatus"),
};

// Profiles live here while the popup is open; saved with the rest of the config.
const dtsProfileState = { profiles: [], defaultId: "", selectedId: "" };
const dtsRowsEl = document.getElementById("dtsRows");
const dtsErrorsEl = document.getElementById("dtsErrors");
const dtsResultEl = document.getElementById("dtsResult");
const fillDtsBtn = document.getElementById("fillDtsBtn");

const DTS_ERROR_MESSAGES = {
  login_failed: ERROR_MESSAGES.login_failed,
  missing_credentials: "Add your HRIS login in Settings first.",
  login_form_not_found: "Couldn't find the login form — the homepage may have changed.",
  it_services_link_not_found: "Couldn't find the IT Services link on the HRIS homepage.",
  busy: "Another DTS fill is still running.",
};

// The popup is always read fresh from disk, but the background part only updates on a reload.
function runtimeErrorText() {
  const text = chrome.runtime.lastError?.message;
  return /port closed|receiving end/i.test(text || "")
    ? "The extension was updated. Press ⟳ reload on its card in the browser's extensions page, then try again."
    : text;
}

const DTS_FROM_OPTIONS = [
  ["time", "Custom time"],
  ["intime", "System in-time"],
  ["prev", "After previous"],
];
const DTS_TO_OPTIONS = [
  ["time", "Custom time"],
  ["outtime", "System out-time"],
  ["hours", "Length (hours)"],
];

function dtsReadRow(el) {
  return {
    fromType: el.querySelector(".fromType").value,
    from: el.querySelector(".from").value,
    gap: parseFloat(el.querySelector(".gap").value),
    toType: el.querySelector(".toType").value,
    to: el.querySelector(".to").value,
    hours: parseFloat(el.querySelector(".hours").value),
    comment: el.querySelector(".comment").value,
    profileId: el.querySelector(".profile").value,
  };
}

function readDtsConfig() {
  return {
    submitAction: dtsEls.submitAction.value,
    mode: dtsEls.mode.value,
    date: dtsEls.date.value,
    maxHours: parseFloat(dtsEls.maxHours.value),
    profiles: dtsProfileState.profiles.map((p) => ({
      ...p,
      name: p.name.trim(),
      project: p.project.trim(),
      module: p.module.trim(),
      activityType: p.activityType.trim(),
      activity: p.activity.trim(),
    })),
    defaultProfileId: dtsProfileState.defaultId,
    rows: Array.from(dtsRowsEl.querySelectorAll(".dts-row")).map(dtsReadRow),
  };
}

function refreshDtsValidation() {
  const cfg = readDtsConfig();
  const office = cfg.mode === "office";
  const resolved = dtsResolveRows(dtsEffectiveRows(cfg), null, cfg.maxHours).rows;
  dtsRowsEl.querySelectorAll(".dts-row").forEach((el, i) => {
    const row = office ? cfg.rows[i] : { ...cfg.rows[i], fromType: "time", toType: "time" };
    // the source dropdowns only exist in office mode
    el.querySelector(".fromType").style.display = office ? "" : "none";
    el.querySelector(".toType").style.display = office ? "" : "none";
    // show only the input that matches each dropdown
    el.querySelector(".from").style.display = row.fromType === "time" ? "" : "none";
    el.querySelector(".gapWrap").style.display = row.fromType === "prev" ? "" : "none";
    el.querySelector(".to").style.display = row.toType === "time" ? "" : "none";
    el.querySelector(".hoursWrap").style.display = row.toType === "hours" ? "" : "none";

    const { fromMin, toMin } = resolved[i];
    const dur = el.querySelector(".dur");
    const known = fromMin !== null && toMin !== null;
    const d = known ? toMin - fromMin : null;
    dur.textContent = known
      ? d > 0 ? `${Math.floor(d / 60)}h ${String(d % 60).padStart(2, "0")}m` : "invalid"
      : "set at run time";
    dur.classList.toggle("bad", known && (d <= 0 || d > Math.round((cfg.maxHours || 0) * 60)));
  });
  const errors = dtsValidate(cfg);
  document.querySelectorAll(".dtsErrors").forEach((el) => (el.textContent = errors.join(" ")));
  if (!errors.length) chrome.storage.local.set({ dtsConfig: cfg }); // saved as you type, once valid
  refreshRangeRows(cfg.rows);
  return { cfg, errors };
}

function dtsSelect(cls, options, value) {
  const sel = document.createElement("select");
  sel.className = cls;
  options.forEach(([v, label]) => sel.add(new Option(label, v)));
  sel.value = value;
  return sel;
}

function dtsInput(type, cls, value, extra = {}) {
  const input = document.createElement("input");
  input.type = type;
  input.className = cls;
  input.value = value ?? "";
  Object.assign(input, extra);
  return input;
}

function dtsLabeled(wrapCls, text, input) {
  const wrap = document.createElement("div");
  wrap.className = wrapCls;
  const lbl = document.createElement("span");
  lbl.className = "lbl";
  lbl.textContent = text;
  wrap.append(lbl, input);
  return wrap;
}

function addDtsRow(row) {
  const el = document.createElement("div");
  el.className = "dts-row";

  const fromCell = document.createElement("div");
  fromCell.className = "cell";
  fromCell.append(
    dtsSelect("fromType", DTS_FROM_OPTIONS, row.fromType || "time"),
    dtsInput("time", "from", row.from),
    dtsLabeled("gapWrap", "minutes after previous row", dtsInput("number", "gap", row.gap ?? 30, { min: 0, step: 5 }))
  );

  const toCell = document.createElement("div");
  toCell.className = "cell";
  toCell.append(
    dtsSelect("toType", DTS_TO_OPTIONS, row.toType || "time"),
    dtsInput("time", "to", row.to),
    dtsLabeled("hoursWrap", "hours long", dtsInput("number", "hours", row.hours ?? 4, { min: 0.5, step: 0.5 }))
  );

  const profile = document.createElement("select");
  profile.className = "profile";
  profile.title = "Profile (dropdown choices) for this row";
  fillProfileOptions(profile, row.profileId || dtsProfileState.defaultId);

  const comment = dtsInput("text", "comment", row.comment, { placeholder: "Comment" });

  const dur = document.createElement("span");
  dur.className = "dur";
  const rm = document.createElement("button");
  rm.className = "rm";
  rm.textContent = "✕ Remove";
  rm.addEventListener("click", () => {
    el.remove();
    refreshDtsValidation();
  });
  const foot = document.createElement("div");
  foot.className = "foot";
  foot.append(dur, rm);

  el.append(fromCell, toCell, profile, comment, foot);
  el.addEventListener("input", refreshDtsValidation);
  el.addEventListener("change", refreshDtsValidation);
  dtsRowsEl.appendChild(el);
}

// ---------- Profiles ----------

function profileLabel(p) {
  return p.id === dtsProfileState.defaultId ? `★ ${p.name || "(unnamed)"}` : p.name || "(unnamed)";
}

function fillProfileOptions(select, wantedId) {
  select.textContent = "";
  dtsProfileState.profiles.forEach((p) => select.add(new Option(profileLabel(p), p.id)));
  select.value = dtsProfileState.profiles.some((p) => p.id === wantedId) ? wantedId : dtsProfileState.defaultId;
}

function selectedProfile() {
  return dtsProfileState.profiles.find((p) => p.id === dtsProfileState.selectedId);
}

function renderProfileSelect() {
  fillProfileOptions(dtsProfileEls.select, dtsProfileState.selectedId);
  dtsProfileState.selectedId = dtsProfileEls.select.value;
  const p = selectedProfile();
  for (const k of ["name", "project", "module", "activityType", "activity", "status"]) {
    dtsProfileEls[k].value = p ? p[k] : "";
  }
  document.getElementById("dtsProfileDefault").disabled = p?.id === dtsProfileState.defaultId;
  document.getElementById("dtsProfileDelete").disabled = dtsProfileState.profiles.length <= 1;
  refreshRowProfileSelects();
}

function refreshRowProfileSelects() {
  dtsRowsEl.querySelectorAll(".dts-row .profile").forEach((sel) => fillProfileOptions(sel, sel.value));
}

function newProfileId() {
  return "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// Typing in the editor updates the selected profile live
["name", "project", "module", "activityType", "activity", "status"].forEach((k) => {
  dtsProfileEls[k].addEventListener("input", () => {
    const p = selectedProfile();
    if (!p) return;
    p[k] = dtsProfileEls[k].value;
    if (k === "name") {
      // keep the dropdowns in sync without losing the cursor in the name box
      Array.from(dtsProfileEls.select.options).forEach((o) => {
        if (o.value === p.id) o.textContent = profileLabel(p);
      });
      refreshRowProfileSelects();
    }
    refreshDtsValidation();
  });
});
dtsProfileEls.select.addEventListener("change", () => {
  dtsProfileState.selectedId = dtsProfileEls.select.value;
  renderProfileSelect();
});

function addProfile(base) {
  const p = { ...base, id: newProfileId() };
  dtsProfileState.profiles.push(p);
  dtsProfileState.selectedId = p.id;
  renderProfileSelect();
  refreshDtsValidation();
  dtsProfileEls.name.focus();
  dtsProfileEls.name.select();
}

document.getElementById("dtsProfileNew").addEventListener("click", () =>
  addProfile({ name: "New profile", project: "", module: "", activityType: "", activity: "", status: "progress" })
);
document.getElementById("dtsProfileDup").addEventListener("click", () => {
  const p = selectedProfile();
  if (p) addProfile({ ...p, name: `${p.name} copy` });
});
document.getElementById("dtsProfileDefault").addEventListener("click", () => {
  dtsProfileState.defaultId = dtsProfileState.selectedId;
  renderProfileSelect();
  refreshDtsValidation();
});
document.getElementById("dtsProfileDelete").addEventListener("click", () => {
  if (dtsProfileState.profiles.length <= 1) return;
  const gone = dtsProfileState.selectedId;
  dtsProfileState.profiles = dtsProfileState.profiles.filter((p) => p.id !== gone);
  if (dtsProfileState.defaultId === gone) dtsProfileState.defaultId = dtsProfileState.profiles[0].id;
  dtsProfileState.selectedId = dtsProfileState.defaultId;
  renderProfileSelect(); // rows that used it fall back to the default profile
  refreshDtsValidation();
});

function renderDtsConfig(cfg) {
  dtsEls.mode.value = cfg.mode || "wfh";
  dtsEls.submitAction.value = cfg.submitAction || "none";
  dtsEls.date.value = cfg.date || "";
  dtsEls.maxHours.value = cfg.maxHours;
  dtsProfileState.profiles = cfg.profiles.map((p) => ({ ...p }));
  dtsProfileState.defaultId = cfg.defaultProfileId;
  dtsProfileState.selectedId = cfg.defaultProfileId;
  renderProfileSelect();
  dtsRowsEl.textContent = "";
  cfg.rows.forEach(addDtsRow);
  refreshDtsValidation();
}

function saveDtsConfig() {
  return new Promise((resolve) => {
    const { cfg, errors } = refreshDtsValidation();
    if (errors.length) return resolve(false);
    chrome.storage.local.set({ dtsConfig: cfg }, () => resolve(true));
  });
}

function showDtsRun(run) {
  if (!run) {
    dtsResultEl.textContent = "";
    return;
  }
  const time = formatFetchedAt(run.at || new Date().toISOString());
  if (run.ok) {
    dtsResultEl.style.color = "var(--good)";
    const done = `added ${run.added} entr${run.added === 1 ? "y" : "ies"}`;
    dtsResultEl.textContent = run.submitted
      ? `${time} — ${done} and clicked "${run.submitted}". Check the DTS tab.`
      : `${time} — ${done}. Review and save in the DTS tab.`;
  } else {
    dtsResultEl.style.color = "var(--bad)";
    const msg = (DTS_ERROR_MESSAGES[run.error] || run.detail || run.error || "Something went wrong.") + loginDetail(run);
    dtsResultEl.textContent = `${time} — ${msg}`;
  }
}

document.getElementById("dtsAddRow").addEventListener("click", () => {
  const maxHours = parseFloat(dtsEls.maxHours.value) || 4;
  const cfg = readDtsConfig();
  const last = cfg.rows.at(-1);
  const lastTo = last && last.toType === "time" ? dtsToMin(last.to) : null;
  if (cfg.mode !== "office") {
    // WFH: plain times, 30 min after the previous row, for the maximum length
    const start = lastTo !== null ? lastTo + 30 : 9 * 60 + 30;
    addDtsRow({ fromType: "time", from: dtsFromMin(start), toType: "time", to: dtsFromMin(start + Math.round(maxHours * 60)), comment: "" });
    refreshDtsValidation();
    return;
  }
  // Office: "30 min after the previous row, for the maximum length"
  addDtsRow(
    last
      ? { fromType: "prev", gap: 30, toType: "hours", hours: maxHours, comment: "" }
      : { fromType: "time", from: "09:30", toType: "hours", hours: maxHours, comment: "" }
  );
  refreshDtsValidation();
});

document.getElementById("dtsReset").addEventListener("click", () => {
  if (!confirm("Reset your time rows, profiles and max hours to the defaults?")) return;
  renderDtsConfig(dtsNormalizeConfig(null));
  chrome.storage.local.remove("dtsConfig");
});

Object.values(dtsEls).forEach((el) => el.addEventListener("input", refreshDtsValidation));

fillDtsBtn.addEventListener("click", async () => {
  if (!(await saveDtsConfig())) {
    dtsResultEl.style.color = "var(--bad)";
    dtsResultEl.textContent = "Fix the errors above first.";
    return;
  }
  fillDtsBtn.disabled = true;
  fillDtsBtn.textContent = "Filling… (keep this browser open)";
  dtsResultEl.style.color = "";
  dtsResultEl.textContent = "Logging in and opening DTS — this takes about a minute.";

  chrome.runtime.sendMessage({ action: "FILL_DTS" }, (response) => {
    fillDtsBtn.disabled = false;
    fillDtsBtn.textContent = "Fill DTS";
    if (chrome.runtime.lastError) {
      dtsResultEl.style.color = "var(--bad)";
      dtsResultEl.textContent = runtimeErrorText();
      return;
    }
    showDtsRun({ ...response, at: new Date().toISOString() });
  });
});

chrome.storage.local.get({ dtsConfig: null, dtsLastRun: null }, ({ dtsConfig, dtsLastRun }) => {
  // Configs saved by older versions (global office/WFH mode) keep only their rows' plain times.
  const saved = dtsConfig && Array.isArray(dtsConfig.rows) ? dtsConfig : {};
  renderDtsConfig(dtsNormalizeConfig(saved));
  showDtsRun(dtsLastRun);
});

// ---------- Range of days ----------
// Saved on every change (the popup closes easily, and typed messages shouldn't be lost).

const rangeEls = {
  from: document.getElementById("rangeFrom"),
  to: document.getElementById("rangeTo"),
  stdIn: document.getElementById("rangeStdIn"),
  stdOut: document.getElementById("rangeStdOut"),
  oldMethod: document.getElementById("rangeOldMethod"),
};
const rangeDaysEl = document.getElementById("rangeDays");
const rangeErrorsEl = document.getElementById("rangeErrors");
const rangeStatusEl = document.getElementById("rangeStatus");
const fillRangeBtn = document.getElementById("fillRangeBtn");
const stopRangeBtn = document.getElementById("stopRangeBtn");
const RANGE_STALE_MS = 60000; // the background run reports in every 15 s
const rangeState = { range: null, templates: [], run: null };

// Called whenever the time rows change: each day has one message box per time row.
function refreshRangeRows(rows) {
  const templates = rows.map((r) => r.comment || "");
  const changed = JSON.stringify(templates) !== JSON.stringify(rangeState.templates);
  rangeState.templates = templates;
  if (changed && rangeState.range) renderRangeDays();
}

function saveRange() {
  const errors = dtsValidateRange(rangeState.range);
  rangeErrorsEl.textContent = rangeState.range.from || rangeState.range.to ? errors.join(" ") : "";
  chrome.storage.local.set({ dtsRange: rangeState.range });
  return errors;
}

function changeDay(iso, change) {
  rangeState.range.days[iso] = { ...dtsDaySettings(rangeState.range, iso), ...change };
  saveRange();
}

function renderRangeDays() {
  const { range, templates } = rangeState;
  rangeDaysEl.textContent = "";
  const dates = dtsRangeDates(range.from, range.to);
  if (dates.length > DTS_RANGE_MAX_DAYS) return;
  dates.forEach((iso) => {
    const day = dtsDaySettings(range, iso);
    const el = document.createElement("div");
    el.className = "day";
    el.dataset.iso = iso;
    el.classList.toggle("off", !day.on);

    const on = dtsInput("checkbox", "on", "");
    on.checked = day.on;
    on.addEventListener("change", () => {
      el.classList.toggle("off", !on.checked);
      changeDay(iso, { on: on.checked });
    });
    const title = document.createElement("label");
    title.append(on, new Date(iso + "T12:00:00").toLocaleDateString([], { weekday: "short", day: "2-digit", month: "short", year: "numeric" }));

    const mode = dtsSelect("mode", [["auto", "Auto"], ["wfh", "WFH"], ["office", "Office"]], day.mode);
    mode.title = "Auto looks at the in/out-time on the form";
    mode.addEventListener("change", () => changeDay(iso, { mode: mode.value }));

    const head = document.createElement("div");
    head.className = "head";
    head.append(title, mode);
    el.append(head);

    const messages = templates.map((text, i) => {
      const input = dtsInput("text", "msg", day.comments[i], { placeholder: text || `Message for row ${i + 1}` });
      input.setAttribute("aria-label", `Message for row ${i + 1}`);
      input.addEventListener("input", () => {
        changeDay(iso, { comments: messages.map((m) => m.value) });
        showCopy();
      });
      el.append(input);
      return input;
    });

    const copy = document.createElement("button");
    copy.className = "copy";
    copy.textContent = "Copy these messages to all days";
    copy.addEventListener("click", () => {
      const comments = messages.map((m) => m.value);
      dates.forEach((d) => (range.days[d] = { ...dtsDaySettings(range, d), comments: [...comments] }));
      saveRange();
      renderRangeDays();
    });
    const showCopy = () => (copy.hidden = !messages.some((m) => m.value.trim()));
    showCopy();
    const outcome = document.createElement("div");
    outcome.className = "outcome";
    el.append(copy, outcome);
    rangeDaysEl.append(el);
  });
  showRangeRun();
}

function showRangeRun() {
  const run = rangeState.run;
  const running = run?.status === "running" && Date.now() - run.beat < RANGE_STALE_MS;
  fillRangeBtn.disabled = running;
  fillRangeBtn.textContent = running ? "Filling… (keep this browser open)" : "Fill range";
  stopRangeBtn.style.display = running ? "" : "none";
  if (!run) return;

  const words = { waiting: "Waiting", running: "Filling…", done: "Filled", skipped: "Skipped", failed: "Failed" };
  const kinds = { wfh: " as WFH", office: " as office" };
  const colors = { done: "good", skipped: "warn", failed: "bad" };
  rangeDaysEl.querySelectorAll(".day").forEach((el) => {
    const day = run.days.find((d) => d.iso === el.dataset.iso);
    const outcome = el.querySelector(".outcome");
    outcome.className = `outcome ${colors[day?.state] || ""}`;
    outcome.textContent = !day || (!running && ["waiting", "running"].includes(day.state))
      ? day ? "Not finished" : ""
      : `${words[day.state]}${day.state === "done" ? kinds[day.kind] || "" : ""}${day.message ? `: ${day.message}` : ""}`;
  });

  const count = (s) => run.days.filter((d) => d.state === s).length;
  const summary = `${count("done")} filled, ${count("skipped")} skipped, ${count("failed")} failed`;
  const interrupted = run.status === "running" && !running;
  rangeStatusEl.className = `status ${run.error || interrupted ? "bad" : count("failed") ? "warn" : ""}`;
  rangeStatusEl.textContent = [
    formatFetchedAt(run.startedAt) + " —",
    run.error || (interrupted ? `The run was interrupted (${summary}). Check the DTS tab before running it again.` : `${summary} of ${run.days.length}.`),
    run.note,
  ].filter(Boolean).join(" ");
}

Object.entries(rangeEls).forEach(([key, el]) => {
  el.addEventListener("change", () => {
    rangeState.range[key] = el.value;
    saveRange();
    if (key === "from" || key === "to") renderRangeDays();
  });
});

fillRangeBtn.addEventListener("click", async () => {
  const problem = (text) => {
    rangeStatusEl.className = "status bad";
    rangeStatusEl.textContent = text;
  };
  const errors = saveRange();
  if (errors.length) return problem(errors.join(" "));
  if (!(await saveDtsConfig())) return problem(`Fix this first: ${dtsErrorsEl.textContent}`);
  chrome.runtime.sendMessage({ action: "FILL_DTS_RANGE" }, (response) => {
    if (chrome.runtime.lastError || !response?.ok) {
      problem(runtimeErrorText() || DTS_ERROR_MESSAGES[response?.error] || "Couldn't start.");
    }
  });
});

stopRangeBtn.addEventListener("click", () => {
  chrome.runtime.sendMessage({ action: "STOP_DTS_RANGE" });
  stopRangeBtn.disabled = true;
  stopRangeBtn.textContent = "Stopping after this day…";
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes.dtsRangeRun) return;
  rangeState.run = changes.dtsRangeRun.newValue || null;
  if (rangeState.run?.status !== "running") {
    stopRangeBtn.disabled = false;
    stopRangeBtn.textContent = "Stop after this day";
  }
  showRangeRun();
});

chrome.storage.local.get({ dtsRange: null, dtsRangeRun: null }, ({ dtsRange, dtsRangeRun }) => {
  rangeState.range = dtsNormalizeRange(dtsRange);
  rangeState.run = dtsRangeRun;
  Object.entries(rangeEls).forEach(([key, el]) => {
    el.value = rangeState.range[key];
    if (el.type === "date") el.max = dtsTodayIso();
  });
  renderRangeDays();
  setInterval(showRangeRun, 10000); // notices a run that died
});

// ---------- Tabs ----------

(function setupTabs() {
  const tabs = Array.from(document.querySelectorAll(".tab"));
  const hint = document.getElementById("loginHint");
  let hasLogin = true;
  let current = "panelOut";
  function show(panelId) {
    current = panelId;
    hint.hidden = hasLogin || panelId === "panelSettings";
    tabs.forEach((t) => t.setAttribute("aria-selected", String(t.dataset.panel === panelId)));
    document.querySelectorAll(".panel").forEach((p) => p.classList.toggle("active", p.id === panelId));
    try { localStorage.setItem("lastTab", panelId); } catch (e) { /* storage unavailable */ }
  }
  tabs.forEach((t) => t.addEventListener("click", () => show(t.dataset.panel)));
  try {
    const last = localStorage.getItem("lastTab");
    if (last && document.getElementById(last)) show(last);
  } catch (e) { /* storage unavailable */ }

  const checkLogin = () =>
    chrome.storage.local.get("credentials", ({ credentials }) => {
      hasLogin = Boolean(credentials?.userId && credentials?.password);
      show(current);
    });
  checkLogin();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && changes.credentials) checkLogin();
  });
  hint.addEventListener("click", () => {
    show("panelSettings");
    document.getElementById("loginCard").open = true;
    document.getElementById("userId").focus();
  });
})();

// ---------- One day / several days ----------

(function setupFillViews() {
  const panel = document.getElementById("panelDts");
  const segments = Array.from(panel.querySelectorAll(".segment"));
  function show(view) {
    segments.forEach((b) => b.setAttribute("aria-selected", String(b.dataset.view === view)));
    panel.querySelectorAll("[data-view]:not(.segment)").forEach((el) => el.classList.toggle("hide", el.dataset.view !== view));
    try { localStorage.setItem("fillView", view); } catch (e) { /* storage unavailable */ }
  }
  segments.forEach((b) => b.addEventListener("click", () => show(b.dataset.view)));
  let last = null;
  try { last = localStorage.getItem("fillView"); } catch (e) { /* storage unavailable */ }
  show(last === "range" ? "range" : "one");
})();

// ---------- Notifications toggle ----------

(function setupNotifyToggle() {
  const toggle = document.getElementById("notifyToggle");
  chrome.storage.sync.get({ notifications: true }, ({ notifications }) => {
    toggle.checked = notifications;
  });
  toggle.addEventListener("change", () => chrome.storage.sync.set({ notifications: toggle.checked }));
})();

// ---------- Remember which sections are collapsed ----------

(function setupCollapsibles() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem("openCards") || "{}"); } catch (e) { /* storage unavailable */ }
  document.querySelectorAll("details.card[data-key]").forEach((d) => {
    const key = d.dataset.key;
    if (key in saved) d.open = saved[key];
    d.addEventListener("toggle", () => {
      saved[key] = d.open;
      try { localStorage.setItem("openCards", JSON.stringify(saved)); } catch (e) { /* storage unavailable */ }
    });
  });
})();
