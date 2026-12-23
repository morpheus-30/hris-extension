// Shared by popup.js (via <script>) and background.js (via importScripts).
// Everything is prefixed "dts" / "DTS" to avoid clashing with names in those files.
//
// A row looks like:
//   { fromType: "time" | "intime" | "prev", from: "HH:MM", gap: 30,
//     toType:   "time" | "outtime" | "hours", to: "HH:MM", hours: 4,
//     comment: "..." }
//  fromType "time"   -> use `from`
//  fromType "intime" -> the in-time the DTS form shows for the date
//  fromType "prev"   -> `gap` minutes after the previous row ends
//  toType   "time"   -> use `to`
//  toType   "outtime"-> the out-time the DTS form shows for the date
//  toType   "hours"  -> `hours` after this row's From

const DTS_DEFAULTS = {
  mode: "wfh", // "wfh": rows use plain custom times. "office": rows may use system in/out-time, gaps, durations.
  date: "", // "" = today, otherwise "YYYY-MM-DD" (from <input type="date">)
  submitAction: "none", // after the rows are added: "none" (review only) or "submit"
  maxHours: 4, // maximum duration of a single row, in hours
  // Profiles: named presets of the dropdown choices (matched by "contains", case-insensitive).
  // `status` is "progress" (Work In progress) or "complete" (Completed).
  profiles: [
    { id: "default", name: "Default", project: "YME", module: "SAP", activityType: "Coding", activity: "Coding", status: "progress" },
  ],
  defaultProfileId: "default",
  rows: [
    { fromType: "time", from: "09:30", toType: "time", to: "13:30", hours: 4, gap: 30, comment: "Coursera" },
    { fromType: "time", from: "14:00", toType: "time", to: "17:00", hours: 3, gap: 30, comment: "Handover Call and EHC Dashboard changes" },
  ],
};

// Brings any saved config (including ones from older versions that had a single set of
// project/module/... fields) up to the current shape.
function dtsNormalizeConfig(saved) {
  const cfg = { ...JSON.parse(JSON.stringify(DTS_DEFAULTS)), ...(saved || {}) };
  if (!Array.isArray(cfg.profiles) || cfg.profiles.length === 0) {
    const legacy = saved || {};
    cfg.profiles = [
      {
        id: "default",
        name: "Default",
        project: legacy.project || DTS_DEFAULTS.profiles[0].project,
        module: legacy.module || DTS_DEFAULTS.profiles[0].module,
        activityType: legacy.activityType || DTS_DEFAULTS.profiles[0].activityType,
        activity: legacy.activity || DTS_DEFAULTS.profiles[0].activity,
        status: /complete/i.test(legacy.status || "") ? "complete" : "progress",
      },
    ];
    cfg.defaultProfileId = "default";
  }
  if (!cfg.profiles.some((p) => p.id === cfg.defaultProfileId)) cfg.defaultProfileId = cfg.profiles[0].id;
  for (const k of ["project", "module", "activityType", "activity", "status"]) delete cfg[k];
  return cfg;
}

// The profile a row uses (its own, else the default one).
function dtsProfileFor(cfg, row) {
  return (
    cfg.profiles.find((p) => p.id === row.profileId) ||
    cfg.profiles.find((p) => p.id === cfg.defaultProfileId) ||
    cfg.profiles[0]
  );
}

function dtsToMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec((hhmm || "").trim());
  if (!m) return null;
  const h = parseInt(m[1], 10);
  const mi = parseInt(m[2], 10);
  if (h > 23 || mi > 59) return null;
  return h * 60 + mi;
}

function dtsFromMin(mins) {
  mins = ((mins % 1440) + 1440) % 1440;
  return String(Math.floor(mins / 60)).padStart(2, "0") + ":" + String(mins % 60).padStart(2, "0");
}

// "2026-11-02" -> "02/11/2026" (the format the DTS form expects); "" stays "" (= today)
function dtsDateLabel(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
  return m ? `${m[3]}/${m[2]}/${m[1]}` : "";
}

// In WFH mode every row is a plain custom From/To time, whatever was picked in office mode.
function dtsEffectiveRows(cfg) {
  if (cfg.mode === "office") return cfg.rows;
  return cfg.rows.map((r) => ({ ...r, fromType: "time", toType: "time" }));
}

function dtsNeedsSystemTimes(rows) {
  return {
    inTime: rows.some((r) => r.fromType === "intime"),
    outTime: rows.some((r) => r.toType === "outtime"),
  };
}

// Turns rows into concrete minutes.
//   ctx = null                      -> static check (popup): system times are "unknown", not an error
//   ctx = { inMin, outMin }         -> run-time resolution; a needed but missing system time is an error
// Returns { rows: [{fromMin, toMin, comment}], errors: [...] } (fromMin/toMin are null when unknown).
function dtsResolveRows(rows, ctx, maxHours) {
  const errors = [];
  const out = [];
  const maxMinutes = Math.round((Number(maxHours) || 0) * 60);
  let prevTo = null; // null = unknown or no previous row

  rows.forEach((row, i) => {
    const n = i + 1;
    const fromType = row.fromType || "time";
    const toType = row.toType || "time";
    let from = null;
    let to = null;

    if (fromType === "time") {
      from = dtsToMin(row.from);
      if (from === null) errors.push(`Row ${n}: enter a From time.`);
    } else if (fromType === "intime") {
      from = ctx ? (Number.isFinite(ctx.inMin) ? ctx.inMin : null) : null;
      if (ctx && from === null) errors.push(`Row ${n}: the form has no in-time for this date.`);
    } else if (fromType === "prev") {
      const gap = Number(row.gap);
      if (i === 0) errors.push("Row 1: can't start 'after previous row'.");
      else if (!Number.isFinite(gap) || gap < 0) errors.push(`Row ${n}: enter a valid gap in minutes.`);
      else from = prevTo === null ? null : prevTo + gap;
    }

    if (toType === "time") {
      to = dtsToMin(row.to);
      if (to === null) errors.push(`Row ${n}: enter a To time.`);
    } else if (toType === "outtime") {
      to = ctx ? (Number.isFinite(ctx.outMin) ? ctx.outMin : null) : null;
      if (ctx && to === null) errors.push(`Row ${n}: the form has no out-time for this date.`);
    } else if (toType === "hours") {
      const h = Number(row.hours);
      if (!Number.isFinite(h) || h <= 0) errors.push(`Row ${n}: enter a valid number of hours.`);
      else to = from === null ? null : from + Math.round(h * 60);
    }

    if (from !== null && to !== null) {
      if (to <= from) {
        errors.push(`Row ${n}: FromTime cannot be more than or equal to ToTime.`);
      } else if (to - from > maxMinutes) {
        errors.push(`Row ${n}: can't be longer than ${maxHours} hour(s).`);
      }
    }
    if (from !== null && prevTo !== null && from < prevTo) {
      errors.push(`Row ${n}: starts before row ${n - 1} ends.`);
    }
    prevTo = to;
    out.push({ fromMin: from, toMin: to, comment: row.comment || "" });
  });
  return { rows: out, errors };
}

// Static validation of the whole config (what the popup can know before running).
function dtsValidate(cfg) {
  if (!Array.isArray(cfg.rows) || cfg.rows.length === 0) return ["Add at least one time row."];
  const errors = [];
  if (cfg.date && !dtsDateLabel(cfg.date)) errors.push("Date is invalid.");
  if (!["none", "submit"].includes(cfg.submitAction || "none")) errors.push("Invalid submit option.");
  if (!(Number(cfg.maxHours) > 0)) errors.push("Maximum hours per row must be more than 0.");
  if (!Array.isArray(cfg.profiles) || cfg.profiles.length === 0) {
    errors.push("Add at least one profile.");
  } else {
    const names = new Set();
    cfg.profiles.forEach((p, i) => {
      const label = `Profile "${p.name || i + 1}"`;
      const name = String(p.name || "").trim().toLowerCase();
      if (!name) errors.push(`Profile ${i + 1}: enter a name.`);
      else if (names.has(name)) errors.push(`${label}: name is used twice.`);
      names.add(name);
      for (const [key, text] of [["project", "Project"], ["module", "Module"], ["activityType", "Type of activity"], ["activity", "Activity"]]) {
        if (!String(p[key] || "").trim()) errors.push(`${label}: ${text} can't be empty.`);
      }
      if (p.status !== "progress" && p.status !== "complete") errors.push(`${label}: pick a status.`);
    });
  }
  errors.push(...dtsResolveRows(dtsEffectiveRows(cfg), null, cfg.maxHours).errors);
  return errors;
}

// =====================================================================
// Filling a range of days
//   range = {
//     from, to: "YYYY-MM-DD",
//     oldMethod: "auto" | "direct" | "draft",
//     stdIn, stdOut: "HH:MM",            // used when the form shows no in/out-time
//     days: { "YYYY-MM-DD": { on: bool, mode: "auto"|"wfh"|"office", comments: ["", ...] } }
//   }
//   comments[i] belongs to time row i; blank = that row's own comment.
// =====================================================================

const DTS_RANGE_MAX_DAYS = 62;
const DTS_MIN_BLOCK_MINUTES = 15; // don't create a leftover row shorter than this
const DTS_BREAK_MINUTES = 30;

function dtsIsoDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function dtsTodayIso() {
  return dtsIsoDate(new Date());
}

function dtsNormalizeRange(saved) {
  const r = { from: "", to: "", oldMethod: "auto", stdIn: "09:30", stdOut: "18:00", ...(saved || {}) };
  r.days = { ...(saved?.days || {}) };
  return r;
}

// All dates from..to inclusive, oldest first ([] if invalid; stops just past the maximum).
function dtsRangeDates(from, to) {
  const out = [];
  if (!dtsDateLabel(from) || !dtsDateLabel(to)) return out;
  const d = new Date(from + "T12:00:00");
  while (dtsIsoDate(d) <= to && out.length <= DTS_RANGE_MAX_DAYS) {
    out.push(dtsIsoDate(d));
    d.setDate(d.getDate() + 1);
  }
  return out;
}

function dtsIsWeekend(iso) {
  return [0, 6].includes(new Date(iso + "T12:00:00").getDay());
}

// Settings for one day, with defaults (weekends start unticked).
function dtsDaySettings(range, iso) {
  const d = range.days[iso] || {};
  return { on: d.on ?? !dtsIsWeekend(iso), mode: d.mode || "auto", comments: d.comments || [] };
}

function dtsSelectedDates(range) {
  return dtsRangeDates(range.from, range.to).filter((iso) => dtsDaySettings(range, iso).on);
}

function dtsValidateRange(range) {
  const errors = [];
  if (!range.from || !range.to) return ["Pick a From and a To date."];
  if (range.from > range.to) return ["The From date is after the To date."];
  if (range.to > dtsTodayIso()) errors.push("The range can't go past today.");
  if (dtsRangeDates(range.from, range.to).length > DTS_RANGE_MAX_DAYS) {
    errors.push(`The range can't be longer than ${DTS_RANGE_MAX_DAYS} days.`);
  } else if (!dtsSelectedDates(range).length) {
    errors.push("Tick at least one day.");
  }
  const a = dtsToMin(range.stdIn);
  const b = dtsToMin(range.stdOut);
  if (a === null || b === null || b <= a) errors.push("Standard in-time must be before standard out-time.");
  return errors;
}

// Splits in..out into rows of at most maxHours, with a break after the first one.
function dtsBuildBlocks(inMin, outMin, maxHours) {
  const max = Math.round((Number(maxHours) || 4) * 60);
  const rows = [];
  let at = inMin;
  while (outMin - at >= DTS_MIN_BLOCK_MINUTES || (!rows.length && outMin > at)) {
    const end = Math.min(at + max, outMin);
    rows.push({ fromMin: at, toMin: end });
    at = rows.length === 1 ? end + DTS_BREAK_MINUTES : end;
  }
  return rows;
}

// Decides WFH/office for a day and works out its rows. Always ends up with usable rows:
//   in/out-time on the form -> office; neither -> WFH (or standard office when filled via a draft,
//   because the form never shows in/out-times there).
//   sys = { inMin, outMin, viaDraft }
function dtsPlanDay(cfg, range, iso, sys) {
  const day = dtsDaySettings(range, iso);
  const notes = [];
  const stdIn = dtsToMin(range.stdIn);
  const stdOut = dtsToMin(range.stdOut);
  const hasIn = Number.isFinite(sys.inMin);
  const hasOut = Number.isFinite(sys.outMin);
  const kind = day.mode !== "auto" ? day.mode : hasIn || hasOut || sys.viaDraft ? "office" : "wfh";
  const usable = (res) => res.errors.length === 0 && res.rows.every((r) => r.toMin !== null && r.toMin < 1440);

  let rows = null;
  if (kind === "wfh") {
    if (cfg.mode !== "office") {
      const res = dtsResolveRows(dtsEffectiveRows(cfg), null, cfg.maxHours);
      if (usable(res)) rows = res.rows;
    }
    if (!rows) {
      rows = dtsBuildBlocks(stdIn, stdOut, cfg.maxHours);
      notes.push("used the standard times");
    }
  } else {
    const length = stdOut - stdIn;
    let inMin = hasIn ? sys.inMin : hasOut ? Math.max(0, sys.outMin - length) : stdIn;
    let outMin = hasOut ? sys.outMin : Math.min(1439, inMin + length);
    if (!hasIn && !hasOut) notes.push("no in/out-time, used the standard ones");
    else if (!hasIn) notes.push(`no in-time, assumed ${dtsFromMin(inMin)}`);
    else if (!hasOut) notes.push(`no out-time, assumed ${dtsFromMin(outMin)}`);
    if (outMin <= inMin) {
      outMin = Math.min(1439, inMin + length);
      notes.push(`out-time wasn't after in-time, assumed ${dtsFromMin(outMin)}`);
    }
    if (cfg.mode === "office") {
      const res = dtsResolveRows(cfg.rows, { inMin, outMin }, cfg.maxHours);
      if (usable(res)) rows = res.rows;
      else notes.push("your time rows didn't fit this day, split it automatically");
    }
    if (!rows) rows = dtsBuildBlocks(inMin, outMin, cfg.maxHours);
  }

  return {
    kind,
    notes,
    rows: rows.map((r, i) => {
      // more rows than configured -> the extra ones follow the last configured row
      const src = Math.min(i, cfg.rows.length - 1);
      return {
        fromMin: r.fromMin,
        toMin: r.toMin,
        comment: (day.comments[src] || "").trim() || cfg.rows[src].comment || "",
        profile: dtsProfileFor(cfg, cfg.rows[src]),
      };
    }),
  };
}
