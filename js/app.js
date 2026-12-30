// ============================================================
// FocusFlow Study Planner — main app (vanilla JS, no framework)
//
// Data model: ONE state object holds everything for a student.
//  - Guest mode:    state is saved in this browser (localStorage).
//  - Signed in:     every change is saved on this device FIRST,
//                   then synced to Supabase when internet is
//                   available (table public.user_state, one row
//                   per student). Offline changes are marked
//                   "dirty" on the device, survive closing the
//                   app, and upload automatically on reconnect.
// That is why guest -> account import and export/import are easy:
// they all move the same JSON document around.
// ============================================================
(function () {
  "use strict";

  var GUEST_KEY = "focusflow_guest_v1";
  var GUEST_WARNING_KEY = "focusflow_guest_warning_ack_v1";
  var LAST_BACKUP_KEY = "focusflow_last_backup_v1";
  var CLOUD_CACHE_PREFIX = "focusflow_cloud_cache_";
  var CLOUD_DIRTY_PREFIX = "focusflow_cloud_dirty_"; // unsynced offline changes
  var CLOUD_BASE_PREFIX = "focusflow_cloud_base_";   // last cloud updated_at seen
  var MAX_STATE_BYTES = 1500000; // stay well under the database guard
  var DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
  var COURSE_COLORS = ["#2dbd91", "#4f9de0", "#e0a83c", "#c86dd7", "#e5604f", "#5ad0c8", "#a3d65c", "#f08bb4"];

  // ---------- small helpers ----------
  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }
  function esc(value) {
    // Escape ALL user-entered text before it goes into HTML.
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }
  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function todayStr(d) {
    d = d || new Date();
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  }
  function addDays(dateStr, days) {
    var d = new Date(dateStr + "T12:00:00");
    d.setDate(d.getDate() + days);
    return todayStr(d);
  }
  function fmtDate(dateStr) {
    if (!dateStr) return "";
    var d = new Date(dateStr.slice(0, 10) + "T12:00:00");
    return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  }
  function minutesOf(time) { // "13:30" -> 810
    var p = String(time || "0:0").split(":");
    return (parseInt(p[0], 10) || 0) * 60 + (parseInt(p[1], 10) || 0);
  }
  function timeOf(minutes) { return pad(Math.floor(minutes / 60)) + ":" + pad(minutes % 60); }
  function clamp(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }

  // ---------- state ----------
  function defaultState() {
    return {
      version: 1,
      profile: { name: "", year: 1, semester: 1, onboarded: false },
      settings: {
        theme: "dark", dailyGoal: 120,
        quietStart: "22:00", quietEnd: "07:00", notifications: false,
        planner: { dailyMinutes: 120, sessionMinutes: 45, breakMinutes: 10,
                   startTime: "16:00", endTime: "21:00", restDays: [0], maxSessions: 3 }
      },
      courses: [], meetings: [], tasks: [], focus: [], plans: [],
      events: [], notes: [], chapters: [], assessments: [], reviews: [],
      remindersState: {}, completions: {}
    };
  }
  function normalize(raw) {
    var s = defaultState();
    if (!raw || typeof raw !== "object") return s;
    ["profile", "settings"].forEach(function (k) {
      if (raw[k] && typeof raw[k] === "object") Object.assign(s[k], raw[k]);
    });
    if (raw.settings && raw.settings.planner) {
      s.settings.planner = Object.assign(defaultState().settings.planner, raw.settings.planner);
    }
    ["courses", "meetings", "tasks", "focus", "plans", "events", "notes",
     "chapters", "assessments", "reviews"].forEach(function (k) {
      if (Array.isArray(raw[k])) s[k] = raw[k];
    });
    if (raw.remindersState && typeof raw.remindersState === "object") s.remindersState = raw.remindersState;
    if (raw.completions && typeof raw.completions === "object") s.completions = raw.completions;
    return s;
  }
  function hasData(s) {
    return !!(s.profile.onboarded || s.courses.length || s.tasks.length ||
      s.notes.length || s.events.length || s.focus.length || s.plans.length);
  }

  var state = loadGuest();
  var view = "dashboard";
  var viewParam = null;          // e.g. course id for progress detail
  var suggestions = [];          // smart planner suggestions (not saved until accepted)
  var syncStatus = "guest";      // guest | syncing | synced | offline | error
  var lastCloudUpdatedAt = null; // for conflict detection
  var pushTimer = null;
  var pushQueued = false;

  function loadGuest() {
    try { return normalize(JSON.parse(localStorage.getItem(GUEST_KEY) || "null")); }
    catch (e) { return defaultState(); }
  }
  function session() { return window.FocusFlowCloud.session(); }
  function signedIn() { var s = session(); return !!(s && s.user && s.user.id); }

  function persistLocal() {
    var json = JSON.stringify(state);
    if (signedIn()) localStorage.setItem(CLOUD_CACHE_PREFIX + session().user.id, json);
    else localStorage.setItem(GUEST_KEY, json);
  }
  // Offline-first bookkeeping, stored per account on this device:
  // "dirty" = changes exist here that the cloud has not received.
  // It survives closing/reloading the app, so init() knows to
  // upload them instead of overwriting them with the cloud copy.
  function markDirty(userId) {
    try { localStorage.setItem(CLOUD_DIRTY_PREFIX + userId, "1"); } catch (e) {}
  }
  function clearDirty(userId) {
    try { localStorage.removeItem(CLOUD_DIRTY_PREFIX + userId); } catch (e) {}
  }
  function isDirty(userId) {
    try { return localStorage.getItem(CLOUD_DIRTY_PREFIX + userId) === "1"; }
    catch (e) { return false; }
  }
  function saveBase(userId, updatedAt) {
    lastCloudUpdatedAt = updatedAt || null;
    try {
      if (updatedAt) localStorage.setItem(CLOUD_BASE_PREFIX + userId, updatedAt);
      else localStorage.removeItem(CLOUD_BASE_PREFIX + userId);
    } catch (e) {}
  }
  function loadBase(userId) {
    try { lastCloudUpdatedAt = localStorage.getItem(CLOUD_BASE_PREFIX + userId); }
    catch (e) { lastCloudUpdatedAt = null; }
    return lastCloudUpdatedAt;
  }

  // save() is called after every change: write locally at once,
  // then (if signed in) push to Supabase after a short debounce.
  function save() {
    var json = JSON.stringify(state);
    if (json.length > MAX_STATE_BYTES) {
      toast("Your data is very large. Export a backup and delete old notes.");
    }
    persistLocal();
    if (signedIn()) schedulePush();
    renderSyncPill();
  }
  function schedulePush() {
    pushQueued = true;
    if (signedIn()) markDirty(session().user.id);
    setSync(navigator.onLine ? "syncing" : "offline");
    clearTimeout(pushTimer);
    pushTimer = setTimeout(pushNow, 900);
  }
  function pushNow(force) {
    if (!signedIn() || !pushQueued && !force) return Promise.resolve();
    if (!navigator.onLine) { setSync("offline"); return Promise.resolve(); }
    var userId = session().user.id;
    setSync("syncing");
    return window.FocusFlowCloud.ensureFreshSession().then(function (s) {
      if (!s) { setSync("error"); toast("Session expired. Please sign in again."); render(); return; }
      // Conflict guard: if another device saved since our last
      // pull/push, ask instead of silently overwriting it.
      return window.FocusFlowCloud.pullState(userId).then(function (row) {
        if (!force && row && lastCloudUpdatedAt && row.updated_at !== lastCloudUpdatedAt) {
          return askConflict(row);
        }
        return doPush(userId);
      });
    }).catch(function (err) {
      setSync(navigator.onLine ? "error" : "offline");
      console.warn("Sync failed:", err.message);
    });
  }
  function doPush(userId) {
    return window.FocusFlowCloud.pushState(userId, state).then(function (row) {
      pushQueued = false;
      clearDirty(userId);
      if (row) saveBase(userId, row.updated_at);
      setSync("synced");
    });
  }
  function askConflict(row) {
    return showChoice({
      title: "Your data changed on another device",
      body: "FocusFlow found a newer saved version in your account. " +
            "Keep the account version (this device's unsynced changes are lost), " +
            "or overwrite the account with this device's version?",
      choices: [
        { id: "cloud", label: "Keep account version" },
        { id: "mine", label: "Overwrite with this device" }
      ]
    }).then(function (choice) {
      if (choice === "cloud") {
        state = normalize(row.state);
        saveBase(session().user.id, row.updated_at);
        pushQueued = false;
        clearDirty(session().user.id);
        persistLocal(); applyTheme(); setSync("synced"); render();
      } else if (choice === "mine") {
        return doPush(session().user.id);
      } else {
        setSync("error"); // student cancelled; will ask again next save
      }
    });
  }
  window.addEventListener("online", function () { if (pushQueued) pushNow(); renderSyncPill(); });
  window.addEventListener("offline", function () { renderSyncPill(); });

  function setSync(status) { syncStatus = status; renderSyncPill(); }
  function syncLabel() {
    if (!signedIn()) return "Guest · this device";
    if (!navigator.onLine) return "Offline · will sync";
    return { syncing: "Syncing…", synced: "Synced", offline: "Offline · will sync",
             error: "Sync problem", guest: "Guest · this device" }[syncStatus] || syncStatus;
  }
  function renderSyncPill() {
    var el = $("#sync-pill");
    if (!el) return;
    el.textContent = syncLabel();
    el.className = "sync-pill" + (syncStatus === "synced" && signedIn() ? " ok" :
      (syncStatus === "error" || syncStatus === "offline") && signedIn() ? " warn" : "");
  }

  // ---------- toast + modal ----------
  function toast(msg) {
    var root = $("#toast-root");
    var el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    root.appendChild(el);
    setTimeout(function () { el.remove(); }, 3400);
  }
  function openModal(html) {
    $("#modal-root").innerHTML =
      '<div class="modal-back" data-act="modal-back"><div class="modal" role="dialog" aria-modal="true">' +
      html + "</div></div>";
  }
  function closeModal() { $("#modal-root").innerHTML = ""; }
  var choiceResolver = null;
  function showChoice(opts) {
    return new Promise(function (resolve) {
      choiceResolver = resolve;
      openModal("<h2>" + esc(opts.title) + "</h2><p>" + esc(opts.body) + "</p>" +
        opts.choices.map(function (c) {
          return '<p><button class="primary" data-act="choice" data-id="' + esc(c.id) +
            '" style="width:100%">' + esc(c.label) + "</button></p>";
        }).join("") +
        '<p><button data-act="choice" data-id="" style="width:100%">Cancel</button></p>');
    });
  }

  // ---------- navigation ----------
  var NAV = [
    ["dashboard", "🏠", "Home"], ["courses", "📚", "My Courses"],
    ["tasks", "✅", "Tasks"], ["planner", "🗓️", "Planner"],
    ["focus", "⏱️", "Focus"], ["progress", "📈", "Progress"],
    ["events", "📝", "Assignments"], ["notes", "🗒️", "Notes"],
    ["curriculum", "🎓", "Curriculum"], ["academic", "🏛️", "Academic"],
    ["reminders", "🔔", "Reminders"], ["more", "☰", "More"]
  ];
  var BOTTOM = ["dashboard", "tasks", "focus", "planner", "more"];
  var LOGO = '<svg class="logo" viewBox="0 0 128 128" aria-hidden="true">' +
    '<rect width="128" height="128" rx="26" fill="#0a100e"/>' +
    '<polygon points="64,26 112,48 64,70 16,48" fill="#2dbd91"/>' +
    '<path d="M38 58 L38 82 C38 94 90 94 90 82 L90 58 L64 70 Z" fill="#116b50"/>' +
    '<line x1="112" y1="48" x2="112" y2="76" stroke="#36d3a2" stroke-width="5" stroke-linecap="round"/>' +
    '<circle cx="112" cy="82" r="6" fill="#36d3a2"/>' +
    '<path d="M48 100 L64 112 L80 100 L80 108 L64 120 L48 108 Z" fill="#f1f5f3"/></svg>';

  function renderNav() {
    $("#sidebar").innerHTML =
      '<div class="side-head">' + LOGO +
      '<div class="brand">FocusFlow<small>by Enter Tech</small></div></div>' +
      NAV.map(function (n) {
        return '<button class="side-btn' + (view === n[0] ? " active" : "") +
          '" data-act="nav" data-id="' + n[0] + '"><span class="ico">' + n[1] +
          "</span>" + n[2] + "</button>";
      }).join("");
    $("#bottomnav").innerHTML = BOTTOM.map(function (id) {
      var n = NAV.filter(function (x) { return x[0] === id; })[0];
      var active = view === id || (id === "more" && BOTTOM.indexOf(view) === -1);
      return '<button class="' + (active ? "active" : "") + '" data-act="nav" data-id="' +
        id + '"><span class="ico">' + n[1] + "</span>" + n[2] + "</button>";
    }).join("");
    $("#topbar").innerHTML = LOGO +
      '<div class="brand">FocusFlow<small>Study Planner · Enter Tech</small></div>' +
      '<div class="spacer"></div><span id="sync-pill" class="sync-pill"></span>' +
      '<button class="small-btn" data-act="nav" data-id="account">' +
      (signedIn() ? "Account" : "Sign in") + "</button>";
    renderSyncPill();
  }
  function go(nextView, param) {
    view = nextView; viewParam = param || null;
    render();
    $("#view").focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
  function applyTheme() {
    document.documentElement.setAttribute("data-theme",
      state.settings.theme === "light" ? "light" : "dark");
  }

  // ---------- course helpers ----------
  function activeCourses() { return state.courses.filter(function (c) { return !c.archived; }); }
  function courseById(id) {
    return state.courses.filter(function (c) { return c.id === id; })[0] || null;
  }
  function courseLabel(id) {
    var c = courseById(id);
    return c ? (c.code ? c.code + " · " : "") + c.title : "No course";
  }
  function courseOptions(selectedId, allowNone) {
    var html = allowNone ? '<option value="">No course</option>' : "";
    return html + activeCourses().map(function (c) {
      return '<option value="' + esc(c.id) + '"' + (c.id === selectedId ? " selected" : "") +
        ">" + esc(courseLabel(c.id)) + "</option>";
    }).join("");
  }
  function focusMinutesOn(dateStr, courseId) {
    return state.focus.filter(function (f) {
      return f.date === dateStr && (!courseId || f.courseId === courseId);
    }).reduce(function (sum, f) { return sum + (f.minutes || 0); }, 0);
  }
  function courseProgress(course) {
    // Transparent formula, labelled in the UI:
    // 50% chapter coverage + 30% study activity + 20% tasks/confidence/tests.
    // Missing parts are dropped and the rest re-weighted, never faked.
    var chapters = state.chapters.filter(function (ch) { return ch.courseId === course.id; });
    var weights = { "not-started": 0, learning: 0.4, reviewed: 0.75, confident: 1 };
    var chapterPart = chapters.length
      ? chapters.reduce(function (s, ch) { return s + (weights[ch.status] || 0); }, 0) / chapters.length
      : null;
    var focusTotal = state.focus.filter(function (f) { return f.courseId === course.id; })
      .reduce(function (s, f) { return s + (f.minutes || 0); }, 0);
    var target = course.focusTarget || 1200;
    var plans = state.plans.filter(function (p) { return p.courseId === course.id; });
    var activityPart = clamp(focusTotal / target, 0, 1);
    if (plans.length) {
      var doneRatio = plans.filter(function (p) { return p.done; }).length / plans.length;
      activityPart = 0.7 * activityPart + 0.3 * doneRatio;
    }
    var bits = [];
    var tasks = state.tasks.filter(function (t) { return t.courseId === course.id; });
    if (tasks.length) bits.push(tasks.filter(function (t) { return t.done; }).length / tasks.length);
    if (course.confidence) bits.push(course.confidence / 5);
    var tests = state.assessments.filter(function (a) { return a.courseId === course.id; });
    if (tests.length) {
      bits.push(tests.reduce(function (s, a) { return s + a.percent; }, 0) / tests.length / 100);
    }
    var thirdPart = bits.length
      ? bits.reduce(function (s, b) { return s + b; }, 0) / bits.length : null;
    var parts = [];
    if (chapterPart !== null) parts.push([0.5, chapterPart]);
    parts.push([0.3, activityPart]);
    if (thirdPart !== null) parts.push([0.2, thirdPart]);
    var wSum = parts.reduce(function (s, p) { return s + p[0]; }, 0);
    var total = parts.reduce(function (s, p) { return s + p[0] * p[1]; }, 0) / wSum;
    return { total: Math.round(total * 100), chapterPart: chapterPart,
             activityPart: activityPart, thirdPart: thirdPart, focusTotal: focusTotal };
  }
  function progressBar(percent) {
    return '<div class="bar" role="progressbar" aria-valuenow="' + percent +
      '" aria-valuemin="0" aria-valuemax="100"><div style="width:' + clamp(percent, 0, 100) + '%"></div></div>';
  }


  function announcementCard(dismissible) {
    if (dismissible && state.settings.announcementDismissed) return "";
    return '<div class="card" style="border-color:var(--emerald)"><h2>📣 Announcement</h2>' +
      "<p>FocusFlow is currently for <strong>Computer Science students only</strong>. " +
      "Updates for other departments are coming soon. Join our Telegram community — " +
      "we will post updates there.</p>" +
      '<p class="row"><a class="btn btn-primary" href="https://t.me/Enter_CS" target="_blank" ' +
      'rel="noopener noreferrer">Join on Telegram</a>' +
      (dismissible ? '<button data-act="announcement-dismiss">Got it, dismiss</button>' : "") +
      "</p></div>";
  }

  function guestWarningCard() {
    if (signedIn()) return "";
    var acknowledged = false;
    var lastBackup = "";
    try {
      acknowledged = localStorage.getItem(GUEST_WARNING_KEY) === "1";
      lastBackup = localStorage.getItem(LAST_BACKUP_KEY) || "";
    } catch (e) {}
    var backupDue = hasData(state) && (!lastBackup || (Date.now() - Date.parse(lastBackup)) > 7 * 24 * 60 * 60 * 1000);
    if (acknowledged && !backupDue) return "";
    return '<div class="card guest-warning" role="alert">' +
      '<h2>⚠️ Guest mode: protect your data</h2>' +
      '<p><strong>Without an account, FocusFlow does not save your data in the cloud.</strong> ' +
      'Your courses, timetable, tasks, notes and progress are saved only in this browser on this device. ' +
      'Closing the app or website will not delete them, but they can be lost if you clear browser/site data, ' +
      'use private/incognito mode, change phone or browser, or reset the device. Guest data also does not sync ' +
      'to another device and cannot be recovered by Enter Tech.</p>' +
      '<p>Create a free account for cloud saving and sync, or download a backup file and keep it somewhere safe. ' +
      'You can import that file later to restore your data.</p>' +
      (lastBackup ? '<p class="small secondary">Last backup downloaded: ' + esc(fmtDate(lastBackup.slice(0, 10))) + '</p>' : '') +
      '<p class="row"><button class="primary" data-act="nav" data-id="account">Create free account</button>' +
      '<button data-act="export">Download backup file</button>' +
      '<label class="btn" for="guest-import-file" style="margin:0">Import backup file</label>' +
      '<input id="guest-import-file" type="file" accept="application/json,.json" data-act-change="import" style="display:none">' +
      '<button data-act="guest-warning-ack">I understand, continue as guest</button></p></div>';
  }

  // ---------- dashboard ----------
  function viewDashboard() {
    var today = todayStr();
    var dow = new Date().getDay();
    var classes = state.meetings.filter(function (m) { return m.day === dow; })
      .sort(function (a, b) { return minutesOf(a.start) - minutesOf(b.start); });
    var topTasks = state.tasks.filter(function (t) { return !t.done && t.top; })
      .concat(state.tasks.filter(function (t) { return !t.done && !t.top; }))
      .slice(0, 3);
    var upcoming = state.events.filter(function (e) {
      return e.status !== "done" && e.due && e.due.slice(0, 10) >= today;
    }).sort(function (a, b) { return a.due < b.due ? -1 : 1; }).slice(0, 4);
    var focusToday = focusMinutesOn(today);
    var goal = state.settings.dailyGoal || 120;
    var courses = activeCourses();
    var avgProgress = courses.length
      ? Math.round(courses.reduce(function (s, c) { return s + courseProgress(c).total; }, 0) / courses.length)
      : 0;
    var name = state.profile.name ? ", " + esc(state.profile.name.split(" ")[0]) : "";

    var html = '<div class="hero"><h1>Good day' + name + " 👋</h1>" +
      "<p>" + esc(fmtDate(today)) + " · Year " + state.profile.year +
      " Semester " + state.profile.semester + "</p>" +
      (signedIn()
        ? '<p class="small">Signed in — your data syncs to your account.</p>'
        : '<p class="small">Guest mode — data stays on this device. ' +
          '<a href="#" data-act="nav" data-id="account">Create a free account</a> to sync.</p>') +
      "</div>";

    html += guestWarningCard();
    html += announcementCard(true);
    if (!state.profile.onboarded) {
      html += '<div class="card"><h2>Start here</h2>' +
        "<p>Choose your year and confirm your actual courses. It takes one minute, " +
        "and everything else (timetable, planner, progress) builds on it.</p>" +
        '<p><button class="primary" data-act="nav" data-id="setup">Set up my courses</button></p></div>';
    }

    html += '<div class="grid three">' +
      '<div class="card"><div class="stat">' + focusToday + "m</div>" +
      '<p class="secondary">Focus today · goal ' + goal + "m</p>" + progressBar(goal ? focusToday / goal * 100 : 0) + "</div>" +
      '<div class="card"><div class="stat">' + courses.length + "</div>" +
      '<p class="secondary">Active courses</p></div>' +
      '<div class="card"><div class="stat">' + avgProgress + "%</div>" +
      '<p class="secondary">Average course progress</p>' + progressBar(avgProgress) + "</div></div>";

    html += '<div class="grid two"><div class="card"><h2>🎯 Top 3 priorities</h2>';
    html += topTasks.length ? '<ul class="list">' + topTasks.map(function (t) {
      return '<li><div class="row"><input type="checkbox" data-act-change="task-toggle" data-id="' + esc(t.id) + '"' +
        (t.done ? " checked" : "") + '><div class="grow"><strong>' + esc(t.title) + "</strong>" +
        '<div class="small muted">' + esc(courseLabel(t.courseId)) +
        (t.due ? " · due " + esc(fmtDate(t.due)) : "") + "</div></div>" +
        (t.top ? '<span class="badge hot">Top</span>' : "") + "</div></li>";
    }).join("") + "</ul>"
      : '<p class="secondary">No open tasks. Add one and mark it Top priority.</p>';
    html += '<p><button data-act="nav" data-id="tasks">Open tasks</button></p></div>';

    html += '<div class="card"><h2>🏫 Today\'s classes</h2>';
    html += classes.length ? '<ul class="list">' + classes.map(function (m) {
      return "<li><strong>" + esc(m.start) + "–" + esc(m.end) + "</strong> " +
        esc(courseLabel(m.courseId)) +
        (m.room ? ' <span class="badge">' + esc(m.room) + "</span>" : "") + "</li>";
    }).join("") + "</ul>"
      : '<p class="secondary">No classes in your timetable today.</p>';
    html += '<p><button data-act="nav" data-id="courses">My courses & timetable</button></p></div></div>';

    html += '<div class="card"><h2>📝 Upcoming assignments & exams</h2>';
    html += upcoming.length ? '<ul class="list">' + upcoming.map(function (e) {
      return "<li><strong>" + esc(e.title) + '</strong> <span class="badge">' + esc(e.type) + "</span>" +
        '<div class="small muted">' + esc(courseLabel(e.courseId)) + " · " + esc(fmtDate(e.due)) +
        (e.weight ? " · " + esc(e.weight) + "%" : "") + "</div></li>";
    }).join("") + "</ul>"
      : '<p class="secondary">Nothing upcoming. Add assignments and exams so the planner can prepare you.</p>';
    html += '<p><button data-act="nav" data-id="events">Open assignments</button></p></div>';
    return html;
  }

  // ---------- setup / courses / timetable ----------
  function viewSetup() {
    var year = state.profile.year, sem = state.profile.semester;
    var suggested = window.CURRICULUM.filter(function (c) {
      return c.year === year && c.semester === sem;
    });
    var enrolledCodes = {};
    state.courses.forEach(function (c) { if (c.code) enrolledCodes[c.code] = true; });
    return "<h1>Set up my courses</h1>" + announcementCard(true) +
      '<p class="secondary">Students move up every year, so FocusFlow asks your ' +
      "<strong>year</strong> (1–4), not a fixed batch. Confirm only the courses " +
      "you actually take — remove any you don't, and add special/repeat/elective " +
      "courses afterwards in My Courses.</p>" +
      '<div class="card"><form data-form="setup">' +
      '<div class="form-grid"><div><label for="su-name">Your name (optional)</label>' +
      '<input id="su-name" name="name" value="' + esc(state.profile.name) + '" autocomplete="name"></div>' +
      '<div><label for="su-year">Year</label><select id="su-year" name="year" data-act-change="setup-year">' +
      [1, 2, 3, 4].map(function (y) {
        return '<option value="' + y + '"' + (y === year ? " selected" : "") + ">Year " + y + "</option>";
      }).join("") + "</select></div>" +
      '<div><label for="su-sem">Semester</label><select id="su-sem" name="semester" data-act-change="setup-year">' +
      [1, 2, 3].map(function (s) {
        return '<option value="' + s + '"' + (s === sem ? " selected" : "") + ">Semester " + s +
          (s === 3 ? " (if your term has one)" : "") + "</option>";
      }).join("") + "</select></div></div>" +
      "<h3 style=\"margin-top:1rem\">Suggested courses — Year " + year + " Semester " + sem + "</h3>" +
      (suggested.length ? suggested.map(function (c) {
        var checked = enrolledCodes[c.code] || !state.profile.onboarded;
        return '<div class="check-row"><input type="checkbox" name="course" value="' + esc(c.code) + '"' +
          (checked ? " checked" : "") + ' id="su-' + esc(c.code) + '">' +
          '<label for="su-' + esc(c.code) + '"><strong>' + esc(c.code) + "</strong> " + esc(c.title) +
          ' <span class="muted small">' + c.credits + " cr" +
          (c.prerequisites.length ? " · needs " + esc(c.prerequisites.join(", ")) : "") +
          "</span></label></div>";
      }).join("") : '<p class="secondary">No curriculum courses for this term. Add custom courses in My Courses.</p>') +
      '<p style="margin-top:1rem"><button class="primary" type="submit">Save my courses</button> ' +
      '<button type="button" data-act="nav" data-id="dashboard">Skip for now</button></p>' +
      "</form></div>";
  }

  function viewCourses() {
    var courses = state.courses.slice().sort(function (a, b) {
      return (a.archived === b.archived) ? 0 : a.archived ? 1 : -1;
    });
    var html = "<h1>My Courses</h1>" +
      '<p class="secondary">Year ' + state.profile.year + " Semester " + state.profile.semester +
      ' · <a href="#" data-act="nav" data-id="setup">Change year / courses</a></p>';
    html += '<div class="card"><h2>Add a course</h2>' +
      '<p class="small secondary">For special, repeat, elective or custom courses the curriculum list missed.</p>' +
      '<form data-form="course-add"><div class="form-grid">' +
      '<div><label>Course title *</label><input name="title" required maxlength="120"></div>' +
      '<div><label>Code (optional)</label><input name="code" maxlength="20"></div>' +
      '<div><label>Credits</label><input name="credits" type="number" min="0" max="10" value="3"></div>' +
      '<div><label>Type</label><select name="type">' +
      ["regular", "special", "repeat", "elective", "custom"].map(function (t) {
        return '<option value="' + t + '">' + t + "</option>";
      }).join("") + "</select></div></div>" +
      '<p><button class="primary" type="submit">Add course</button></p></form></div>';

    html += '<div class="card"><h2>Your courses (' + activeCourses().length + " active)</h2>";
    html += courses.length ? '<ul class="list">' + courses.map(function (c) {
      var p = courseProgress(c);
      return "<li><div class=\"row\"><span class=\"dot\" style=\"background:" + esc(c.color || "#2dbd91") +
        '"></span><div class="grow"><strong>' + esc(courseLabel(c.id)) + "</strong> " +
        '<span class="badge">' + esc(c.type || "regular") + "</span>" +
        (c.archived ? ' <span class="badge">archived</span>' : "") +
        '<div class="small muted">' + (c.credits || 0) + " credits · progress " + p.total + "%</div>" +
        progressBar(p.total) + "</div>" +
        '<button class="small-btn" data-act="course-progress" data-id="' + esc(c.id) + '">Progress</button>' +
        '<button class="small-btn" data-act="course-archive" data-id="' + esc(c.id) + '">' +
        (c.archived ? "Restore" : "Archive") + "</button></div></li>";
    }).join("") + "</ul>"
      : '<p class="secondary">No courses yet. Use Set up, or add one above.</p>';
    html += "</div>";

    // Timetable: entered by the student, because university timetables change.
    var meetings = state.meetings.slice().sort(function (a, b) {
      return a.day - b.day || minutesOf(a.start) - minutesOf(b.start);
    });
    html += '<div class="card"><h2>🗓️ My weekly timetable</h2>' +
      '<p class="small secondary">Enter your own class times — you can change them any time ' +
      "the college changes the schedule. The study planner avoids these hours.</p>" +
      '<form data-form="meeting-add"><div class="form-grid">' +
      "<div><label>Course</label><select name=\"courseId\">" + courseOptions(null, false) + "</select></div>" +
      '<div><label>Day</label><select name="day">' +
      [1, 2, 3, 4, 5, 6, 0].map(function (d) {
        return '<option value="' + d + '">' + DAYS[d] + "</option>";
      }).join("") + "</select></div>" +
      '<div><label>Start</label><input name="start" type="time" required value="08:30"></div>' +
      '<div><label>End</label><input name="end" type="time" required value="10:20"></div>' +
      '<div><label>Room (optional)</label><input name="room" maxlength="20"></div></div>' +
      '<p><button class="primary" type="submit">Add class time</button></p></form>';
    html += meetings.length ? '<ul class="list">' + meetings.map(function (m) {
      return "<li><div class=\"row\"><div class=\"grow\"><strong>" + DAYS[m.day] + " " +
        esc(m.start) + "–" + esc(m.end) + "</strong> " + esc(courseLabel(m.courseId)) +
        (m.room ? ' <span class="badge">' + esc(m.room) + "</span>" : "") + "</div>" +
        '<button class="small-btn danger" data-act="meeting-delete" data-id="' + esc(m.id) +
        '">Delete</button></div></li>';
    }).join("") + "</ul>" : '<p class="secondary">No class times yet.</p>';
    html += "</div>";
    return html;
  }

  // ---------- curriculum explorer + academic overview ----------
  var currFilter = { q: "", year: "", category: "" };
  function viewCurriculum() {
    var list = window.CURRICULUM.filter(function (c) {
      if (currFilter.year && c.year !== parseInt(currFilter.year, 10)) return false;
      if (currFilter.category && c.category !== currFilter.category) return false;
      if (currFilter.q) {
        var q = currFilter.q.toLowerCase();
        return (c.code + " " + c.title).toLowerCase().indexOf(q) !== -1;
      }
      return true;
    });
    var enrolled = {};
    state.courses.forEach(function (c) { if (c.code && !c.archived) enrolled[c.code] = true; });
    return "<h1>Curriculum</h1>" +
      '<p class="secondary">Unity University Computer Science — ' + window.CURRICULUM.length +
      " courses. Add any course to My Courses, or mark courses you already completed " +
      "in Academic.</p>" +
      '<div class="card"><div class="form-grid">' +
      '<div><label>Search</label><input id="curr-q" value="' + esc(currFilter.q) +
      '" placeholder="Code or title…" data-act-input="curr-q"></div>' +
      '<div><label>Year</label><select data-act-change="curr-year"><option value="">All years</option>' +
      [1, 2, 3, 4].map(function (y) {
        return '<option value="' + y + '"' + (String(y) === currFilter.year ? " selected" : "") +
          ">Year " + y + "</option>";
      }).join("") + "</select></div>" +
      '<div><label>Category</label><select data-act-change="curr-cat"><option value="">All</option>' +
      [["C", "Common"], ["S", "Supportive"], ["M", "Major"], ["E", "Elective"]].map(function (pair) {
        return '<option value="' + pair[0] + '"' + (pair[0] === currFilter.category ? " selected" : "") +
          ">" + pair[1] + "</option>";
      }).join("") + "</select></div></div></div>" +
      '<div class="card"><p class="secondary">' + list.length + " courses shown</p>" +
      '<ul class="list">' + list.map(function (c) {
        var done = state.completions[c.code] && state.completions[c.code].done;
        return "<li><div class=\"row\"><div class=\"grow\"><strong>" + esc(c.code) + "</strong> " +
          esc(c.title) + '<div class="small muted">Year ' + c.year + " Sem " + c.semester +
          " · " + c.credits + " cr · " + esc(c.category) +
          (c.gradeType === "P" ? " · pass/fail" : "") +
          (c.prerequisites.length ? " · needs " + esc(c.prerequisites.join(", ")) : "") + "</div></div>" +
          (done ? '<span class="badge good">Completed</span>' : "") +
          (enrolled[c.code] ? '<span class="badge">In My Courses</span>'
            : '<button class="small-btn" data-act="curr-enroll" data-id="' + esc(c.code) + '">Add</button>') +
          "</div></li>";
      }).join("") + "</ul></div>";
  }

  function viewAcademic() {
    var cats = { C: "Common", S: "Supportive", M: "Major", E: "Elective" };
    var totals = {}, doneCredits = 0, totalCredits = 0;
    var gpaPoints = 0, gpaCredits = 0;
    window.CURRICULUM.forEach(function (c) {
      totals[c.category] = totals[c.category] || { total: 0, done: 0 };
      totals[c.category].total += c.credits;
      totalCredits += c.credits;
      var comp = state.completions[c.code];
      if (comp && comp.done) {
        totals[c.category].done += c.credits;
        doneCredits += c.credits;
        if (typeof comp.gradePoint === "number" && c.credits > 0) {
          gpaPoints += comp.gradePoint * c.credits;
          gpaCredits += c.credits;
        }
      }
    });
    var html = "<h1>Academic overview</h1>" +
      '<div class="grid three">' +
      '<div class="card"><div class="stat">' + doneCredits + " / " + totalCredits + "</div>" +
      '<p class="secondary">Curriculum credits completed</p>' +
      progressBar(totalCredits ? doneCredits / totalCredits * 100 : 0) + "</div>" +
      '<div class="card"><div class="stat">' +
      (gpaCredits ? (gpaPoints / gpaCredits).toFixed(2) : "—") + "</div>" +
      '<p class="secondary">GPA estimate (only from grade points you enter below)</p></div>' +
      '<div class="card"><div class="stat">' + activeCourses().length + "</div>" +
      '<p class="secondary">Courses this term</p></div></div>';
    html += '<div class="card"><h2>Credits by category</h2><table>' +
      "<tr><th>Category</th><th>Completed</th><th>Total</th></tr>" +
      Object.keys(cats).map(function (k) {
        return "<tr><td>" + cats[k] + "</td><td>" + (totals[k] ? totals[k].done : 0) +
          "</td><td>" + (totals[k] ? totals[k].total : 0) + "</td></tr>";
      }).join("") + "</table></div>";
    html += '<div class="card"><h2>Mark completed courses</h2>' +
      '<p class="small secondary">Tick courses you finished. Grade point is optional ' +
      "(for example 4.0, 3.7, 3.3) and only used for the GPA estimate above.</p>" +
      [1, 2, 3, 4].map(function (year) {
        return "<h3>Year " + year + '</h3><ul class="list">' +
          window.CURRICULUM.filter(function (c) { return c.year === year; }).map(function (c) {
            var comp = state.completions[c.code] || {};
            return '<li><div class="row"><input type="checkbox" data-act-change="completion-toggle" data-id="' +
              esc(c.code) + '"' + (comp.done ? " checked" : "") + '>' +
              '<div class="grow"><strong>' + esc(c.code) + "</strong> " + esc(c.title) +
              ' <span class="muted small">Sem ' + c.semester + " · " + c.credits + " cr</span></div>" +
              '<input type="number" step="0.1" min="0" max="4" placeholder="GP" style="width:76px" ' +
              'data-act-change="completion-gp" data-id="' + esc(c.code) + '" value="' +
              (typeof comp.gradePoint === "number" ? comp.gradePoint : "") + '"></div></li>';
          }).join("") + "</ul>";
      }).join("") + "</div>";
    return html;
  }

  // ---------- tasks ----------
  var editingTaskId = null;
  function viewTasks() {
    var t = editingTaskId
      ? state.tasks.filter(function (x) { return x.id === editingTaskId; })[0] : null;
    var tasks = state.tasks.slice().sort(function (a, b) {
      if (a.done !== b.done) return a.done ? 1 : -1;
      if (!!a.top !== !!b.top) return a.top ? -1 : 1;
      return String(a.due || "9999") < String(b.due || "9999") ? -1 : 1;
    });
    return "<h1>Tasks</h1>" +
      '<div class="card"><h2>' + (t ? "Edit task" : "Add a task") + "</h2>" +
      '<form data-form="task-save"><input type="hidden" name="id" value="' + esc(t ? t.id : "") + '">' +
      '<div class="form-grid">' +
      '<div><label>Task *</label><input name="title" required maxlength="160" value="' + esc(t ? t.title : "") + '"></div>' +
      '<div><label>Course</label><select name="courseId">' + courseOptions(t ? t.courseId : null, true) + "</select></div>" +
      '<div><label>Priority</label><select name="priority">' +
      ["low", "normal", "high"].map(function (p) {
        return '<option value="' + p + '"' + (t && t.priority === p ? " selected" : "") + ">" + p + "</option>";
      }).join("") + "</select></div>" +
      '<div><label>Due date</label><input name="due" type="date" value="' + esc(t ? t.due || "" : "") + '"></div></div>' +
      '<div class="check-row"><input type="checkbox" name="top" id="task-top"' + (t && t.top ? " checked" : "") +
      '><label for="task-top">⭐ Top priority (shows on dashboard Top 3)</label></div>' +
      '<p><button class="primary" type="submit">' + (t ? "Save task" : "Add task") + "</button>" +
      (t ? ' <button type="button" data-act="task-cancel-edit">Cancel</button>' : "") + "</p></form></div>" +
      '<div class="card"><h2>Your tasks</h2>' +
      (tasks.length ? '<ul class="list">' + tasks.map(function (task) {
        return '<li><div class="row"><input type="checkbox" data-act-change="task-toggle" data-id="' +
          esc(task.id) + '"' + (task.done ? " checked" : "") + '>' +
          '<div class="grow"><strong class="' + (task.done ? "done-text" : "") + '">' + esc(task.title) + "</strong>" +
          (task.top ? ' <span class="badge hot">⭐ Top</span>' : "") +
          ' <span class="badge">' + esc(task.priority || "normal") + "</span>" +
          '<div class="small muted">' + esc(courseLabel(task.courseId)) +
          (task.due ? " · due " + esc(fmtDate(task.due)) : "") + "</div></div>" +
          '<button class="small-btn" data-act="task-edit" data-id="' + esc(task.id) + '">Edit</button>' +
          '<button class="small-btn danger" data-act="task-delete" data-id="' + esc(task.id) + '">Delete</button>' +
          "</div></li>";
      }).join("") + "</ul>" : '<p class="secondary">No tasks yet.</p>') + "</div>";
  }

  // ---------- focus timer ----------
  var timer = { total: 25 * 60, left: 25 * 60, running: false, interval: null, courseId: "" };
  function timerFace() {
    var m = Math.floor(timer.left / 60), s = timer.left % 60;
    return pad(m) + ":" + pad(s);
  }
  function viewFocus() {
    var today = todayStr();
    var focusToday = focusMinutesOn(today);
    var goal = state.settings.dailyGoal || 120;
    var recent = state.focus.slice().sort(function (a, b) {
      return a.date < b.date ? 1 : -1;
    }).slice(0, 10);
    return "<h1>Focus Timer</h1>" +
      '<div class="card"><div class="preset-row">' +
      [15, 25, 45, 60, 90].map(function (m) {
        return '<button data-act="timer-preset" data-id="' + m + '"' +
          (timer.total === m * 60 ? ' class="active"' : "") + ">" + m + " min</button>";
      }).join("") + "</div>" +
      '<div class="timer-face" id="timer-face">' + timerFace() + "</div>" +
      '<div class="form-grid"><div><label>Custom minutes</label>' +
      '<input id="timer-custom" type="number" min="1" max="480" value="' + Math.round(timer.total / 60) + '"></div>' +
      '<div><label>Course for this session</label><select id="timer-course">' +
      courseOptions(timer.courseId, true) + "</select></div></div>" +
      '<p class="row" style="justify-content:center;margin-top:1rem">' +
      '<button class="primary" data-act="timer-start" id="timer-start-btn">' +
      (timer.running ? "Pause" : "Start") + "</button>" +
      '<button data-act="timer-reset">Reset</button>' +
      '<button data-act="timer-log">Finish & log session</button></p>' +
      '<p class="small secondary" style="text-align:center">When the timer reaches zero, ' +
      "the session is logged automatically. “Finish & log” logs the minutes you already studied.</p></div>" +
      '<div class="card"><h2>Today</h2><p><strong>' + focusToday + " minutes</strong> of " +
      goal + " minute goal</p>" + progressBar(goal ? focusToday / goal * 100 : 0) +
      '<form data-form="daily-goal"><label>Daily focus goal (minutes)</label>' +
      '<div class="row"><input name="goal" type="number" min="5" max="720" value="' + goal +
      '" style="max-width:140px"><button type="submit">Save goal</button></div></form></div>' +
      '<div class="card"><h2>Recent sessions</h2>' +
      (recent.length ? '<ul class="list">' + recent.map(function (f) {
        return "<li><div class=\"row\"><div class=\"grow\"><strong>" + f.minutes + " min</strong> " +
          esc(courseLabel(f.courseId)) + '<div class="small muted">' + esc(fmtDate(f.date)) + "</div></div>" +
          '<button class="small-btn danger" data-act="focus-delete" data-id="' + esc(f.id) +
          '">Delete</button></div></li>';
      }).join("") + "</ul>" : '<p class="secondary">No focus sessions logged yet.</p>') + "</div>";
  }
  function stopTimerInterval() {
    if (timer.interval) clearInterval(timer.interval);
    timer.interval = null; timer.running = false;
  }
  function logFocus(minutes, courseId) {
    if (minutes < 1) { toast("Study at least 1 minute first."); return; }
    state.focus.push({ id: uid(), courseId: courseId || "", minutes: Math.round(minutes), date: todayStr() });
    save();
    toast("Logged " + Math.round(minutes) + " focus minutes. Well done!");
  }

  // ---------- study planner ----------
  function busyBlocks(dateStr) {
    var dow = new Date(dateStr + "T12:00:00").getDay();
    var blocks = state.meetings.filter(function (m) { return m.day === dow; })
      .map(function (m) { return [minutesOf(m.start), minutesOf(m.end), "class"]; });
    state.plans.filter(function (p) { return p.date === dateStr; })
      .forEach(function (p) {
        blocks.push([minutesOf(p.start), minutesOf(p.start) + (p.duration || 45), "plan"]);
      });
    return blocks.sort(function (a, b) { return a[0] - b[0]; });
  }
  function generateSuggestions() {
    // Transparent rules, shown to the student:
    // next 7 days, skip rest days, stay inside the study window,
    // never overlap classes or existing plans, respect the daily
    // minute limit and session cap, prefer courses with near exams
    // and higher difficulty.
    var prefs = state.settings.planner;
    var courses = activeCourses().slice().sort(function (a, b) {
      var nextEvent = function (c) {
        var ev = state.events.filter(function (e) {
          return e.courseId === c.id && e.status !== "done" && e.due >= todayStr();
        }).sort(function (x, y) { return x.due < y.due ? -1 : 1; })[0];
        return ev ? ev.due : "9999";
      };
      var ea = nextEvent(a), eb = nextEvent(b);
      if (ea !== eb) return ea < eb ? -1 : 1;
      return (b.difficulty || 3) - (a.difficulty || 3);
    });
    suggestions = [];
    if (!courses.length) return;
    var courseIndex = 0;
    for (var offset = 0; offset < 7 && suggestions.length < 12; offset++) {
      var date = addDays(todayStr(), offset);
      var dow = new Date(date + "T12:00:00").getDay();
      if ((prefs.restDays || []).indexOf(dow) !== -1) continue;
      var dayMinutes = state.plans.filter(function (p) { return p.date === date; })
        .reduce(function (s, p) { return s + (p.duration || 0); }, 0);
      var daySessions = state.plans.filter(function (p) { return p.date === date; }).length;
      var cursor = minutesOf(prefs.startTime);
      var windowEnd = minutesOf(prefs.endTime);
      var blocks = busyBlocks(date);
      while (dayMinutes + prefs.sessionMinutes <= prefs.dailyMinutes &&
             daySessions < prefs.maxSessions && suggestions.length < 12) {
        var start = cursor;
        var end = start + prefs.sessionMinutes;
        if (end > windowEnd) break;
        var clash = blocks.filter(function (b) { return start < b[1] && end > b[0]; })[0];
        if (clash) { cursor = clash[1] + prefs.breakMinutes; continue; }
        var course = courses[courseIndex % courses.length];
        courseIndex++;
        suggestions.push({
          id: uid(), courseId: course.id, date: date, start: timeOf(start),
          duration: prefs.sessionMinutes,
          reason: "Free slot after your classes · " + courseLabel(course.id)
        });
        blocks.push([start, end, "suggestion"]);
        blocks.sort(function (a, b) { return a[0] - b[0]; });
        dayMinutes += prefs.sessionMinutes;
        daySessions++;
        cursor = end + prefs.breakMinutes;
      }
    }
  }
  function viewPlanner() {
    var prefs = state.settings.planner;
    var plans = state.plans.slice().sort(function (a, b) {
      return (a.date + a.start) < (b.date + b.start) ? -1 : 1;
    }).filter(function (p) { return p.date >= addDays(todayStr(), -1); });
    var html = "<h1>Study Planner</h1>" +
      '<div class="card"><h2>Plan a session</h2><form data-form="plan-add">' +
      '<div class="form-grid">' +
      '<div><label>Course</label><select name="courseId">' + courseOptions(null, true) + "</select></div>" +
      '<div><label>Title (optional)</label><input name="title" maxlength="120" placeholder="e.g. Chapter 3 exercises"></div>' +
      '<div><label>Date</label><input name="date" type="date" required value="' + todayStr() + '"></div>' +
      '<div><label>Start</label><input name="start" type="time" required value="16:00"></div>' +
      '<div><label>Minutes</label><input name="duration" type="number" min="5" max="480" value="45"></div></div>' +
      '<p><button class="primary" type="submit">Add session</button></p></form></div>';

    html += '<div class="card"><h2>✨ Smart suggestions</h2>' +
      '<p class="small secondary">How it works: looks at the next 7 days, skips your rest days, ' +
      "never overlaps your timetable classes or existing plans, and respects your daily limit (" +
      prefs.dailyMinutes + " min), session length (" + prefs.sessionMinutes +
      " min) and study window (" + esc(prefs.startTime) + "–" + esc(prefs.endTime) +
      "). Courses with near exams come first. Nothing is added until you accept.</p>" +
      '<p><button class="primary" data-act="suggest">Generate suggestions</button></p>';
    if (suggestions.length) {
      html += '<ul class="list">' + suggestions.map(function (s) {
        return "<li><div class=\"row\"><div class=\"grow\"><strong>" + esc(fmtDate(s.date)) +
          " " + esc(s.start) + "</strong> · " + s.duration + " min · " + esc(courseLabel(s.courseId)) +
          '<div class="small muted">' + esc(s.reason) + "</div></div>" +
          '<button class="small-btn primary" data-act="suggest-accept" data-id="' + esc(s.id) + '">Accept</button>' +
          '<button class="small-btn" data-act="suggest-dismiss" data-id="' + esc(s.id) + '">Dismiss</button>' +
          "</div></li>";
      }).join("") + "</ul>";
    }
    html += "</div>";

    html += '<div class="card"><h2>Planned sessions</h2>' +
      (plans.length ? '<ul class="list">' + plans.map(function (p) {
        return '<li><div class="row"><input type="checkbox" data-act-change="plan-toggle" data-id="' +
          esc(p.id) + '"' + (p.done ? " checked" : "") + '>' +
          '<div class="grow"><strong class="' + (p.done ? "done-text" : "") + '">' +
          esc(fmtDate(p.date)) + " " + esc(p.start) + "</strong> · " + p.duration + " min · " +
          esc(courseLabel(p.courseId)) +
          (p.title ? '<div class="small muted">' + esc(p.title) + "</div>" : "") + "</div>" +
          '<button class="small-btn" data-act="plan-reschedule" data-id="' + esc(p.id) + '">Tomorrow</button>' +
          '<button class="small-btn danger" data-act="plan-delete" data-id="' + esc(p.id) + '">Delete</button>' +
          "</div></li>";
      }).join("") + "</ul>" : '<p class="secondary">No planned sessions yet.</p>') + "</div>";

    html += '<div class="card"><h2>Planner preferences</h2><form data-form="planner-prefs">' +
      '<div class="form-grid">' +
      '<div><label>Daily study limit (minutes)</label><input name="dailyMinutes" type="number" min="15" max="720" value="' + prefs.dailyMinutes + '"></div>' +
      '<div><label>Session length (minutes)</label><input name="sessionMinutes" type="number" min="10" max="240" value="' + prefs.sessionMinutes + '"></div>' +
      '<div><label>Break (minutes)</label><input name="breakMinutes" type="number" min="0" max="120" value="' + prefs.breakMinutes + '"></div>' +
      '<div><label>Max sessions per day</label><input name="maxSessions" type="number" min="1" max="10" value="' + prefs.maxSessions + '"></div>' +
      '<div><label>Study window start</label><input name="startTime" type="time" value="' + esc(prefs.startTime) + '"></div>' +
      '<div><label>Study window end</label><input name="endTime" type="time" value="' + esc(prefs.endTime) + '"></div></div>' +
      "<label>Rest days (no suggestions)</label>" +
      [0, 1, 2, 3, 4, 5, 6].map(function (d) {
        return '<span class="check-row" style="display:inline-flex;margin-right:.8rem">' +
          '<input type="checkbox" name="restDay" value="' + d + '"' +
          ((prefs.restDays || []).indexOf(d) !== -1 ? " checked" : "") + "> " + DAYS[d].slice(0, 3) + "</span>";
      }).join("") +
      '<p><button class="primary" type="submit">Save preferences</button></p></form></div>';
    return html;
  }

  // ---------- progress tracker (chapters, no course notes needed) ----------
  function scheduleReviews(chapter) {
    // When a chapter becomes reviewed/confident, plan gentle
    // reviews after 1, 7 and 30 days (spaced repetition).
    [1, 7, 30].forEach(function (days) {
      var due = addDays(todayStr(), days);
      var exists = state.reviews.some(function (r) {
        return r.chapterId === chapter.id && r.due === due && !r.done;
      });
      if (!exists) {
        state.reviews.push({ id: uid(), chapterId: chapter.id, courseId: chapter.courseId,
                             due: due, done: false, label: days + "-day review" });
      }
    });
  }
  function viewProgress() {
    var courses = activeCourses();
    if (!courses.length) {
      return "<h1>Progress Tracker</h1><div class=\"card\"><p>Add courses first, " +
        "then list each course's chapters here and mark your coverage.</p>" +
        '<p><button class="primary" data-act="nav" data-id="setup">Set up my courses</button></p></div>';
    }
    var selected = courseById(viewParam) || courses[0];
    var html = "<h1>Progress Tracker</h1>" +
      '<p class="secondary">No need to store course notes here. List chapter/topic ' +
      "names, mark coverage, and FocusFlow combines it transparently: " +
      "<strong>50% chapter coverage + 30% study activity + 20% tasks, confidence and test results</strong>. " +
      "If a part is missing, it is labelled and the rest is re-weighted — never invented.</p>" +
      '<div class="card"><label>Course</label><select data-act-change="progress-course">' +
      courses.map(function (c) {
        return '<option value="' + esc(c.id) + '"' + (c.id === selected.id ? " selected" : "") +
          ">" + esc(courseLabel(c.id)) + "</option>";
      }).join("") + "</select></div>";

    courses.forEach(function (c) {
      var p = courseProgress(c);
      html += '<div class="card"><div class="row"><span class="dot" style="background:' +
        esc(c.color || "#2dbd91") + '"></span><div class="grow"><strong>' + esc(courseLabel(c.id)) +
        "</strong></div><strong>" + p.total + "%</strong></div>" + progressBar(p.total) +
        '<p class="small muted">Chapters: ' +
        (p.chapterPart === null ? "no chapters listed yet" : Math.round(p.chapterPart * 100) + "%") +
        " · Study activity: " + Math.round(p.activityPart * 100) + "% (" + p.focusTotal +
        " focus min) · Tasks/confidence/tests: " +
        (p.thirdPart === null ? "no data yet" : Math.round(p.thirdPart * 100) + "%") + "</p></div>";
    });

    var chapters = state.chapters.filter(function (ch) { return ch.courseId === selected.id; })
      .sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
    html += '<div class="card"><h2>Chapters — ' + esc(courseLabel(selected.id)) + "</h2>" +
      '<form data-form="chapter-add"><input type="hidden" name="courseId" value="' + esc(selected.id) + '">' +
      '<label>Add chapters (one per line)</label>' +
      '<textarea name="titles" placeholder="Chapter 1: Introduction&#10;Chapter 2: ..."></textarea>' +
      '<p><button class="primary" type="submit">Add chapters</button></p></form>';
    html += chapters.length ? '<ul class="list">' + chapters.map(function (ch, i) {
      return '<li><div class="row"><div class="grow"><strong>' + esc(ch.title) + "</strong></div>" +
        '<select data-act-change="chapter-status" data-id="' + esc(ch.id) + '" style="width:auto">' +
        [["not-started", "Not started"], ["learning", "Learning"],
         ["reviewed", "Reviewed"], ["confident", "Confident"]].map(function (pair) {
          return '<option value="' + pair[0] + '"' + (ch.status === pair[0] ? " selected" : "") +
            ">" + pair[1] + "</option>";
        }).join("") + "</select>" +
        '<button class="small-btn" data-act="chapter-up" data-id="' + esc(ch.id) + '"' +
        (i === 0 ? " disabled" : "") + ">↑</button>" +
        '<button class="small-btn danger" data-act="chapter-delete" data-id="' + esc(ch.id) +
        '">Delete</button></div></li>';
    }).join("") + "</ul>"
      : '<p class="secondary">No chapters yet. Copy the chapter names from your course outline.</p>';
    html += "</div>";

    var tests = state.assessments.filter(function (a) { return a.courseId === selected.id; });
    html += '<div class="card"><h2>Confidence, difficulty & tests — ' + esc(selected.code || selected.title) + "</h2>" +
      '<form data-form="course-ratings"><input type="hidden" name="courseId" value="' + esc(selected.id) + '">' +
      '<div class="form-grid">' +
      '<div><label>Confidence (1–5, blank = not set)</label>' +
      '<input name="confidence" type="number" min="1" max="5" value="' + (selected.confidence || "") + '"></div>' +
      '<div><label>Difficulty (1–5)</label>' +
      '<input name="difficulty" type="number" min="1" max="5" value="' + (selected.difficulty || 3) + '"></div>' +
      '<div><label>Focus target this term (minutes)</label>' +
      '<input name="focusTarget" type="number" min="30" max="20000" value="' + (selected.focusTarget || 1200) + '"></div></div>' +
      '<p><button class="primary" type="submit">Save ratings</button></p></form>' +
      '<form data-form="assessment-add"><input type="hidden" name="courseId" value="' + esc(selected.id) + '">' +
      '<div class="form-grid"><div><label>Result type</label><select name="type">' +
      ["quiz", "assignment", "test", "midterm", "final"].map(function (t) {
        return '<option value="' + t + '">' + t + "</option>";
      }).join("") + "</select></div>" +
      '<div><label>Score %</label><input name="percent" type="number" min="0" max="100" required></div></div>' +
      '<p><button type="submit">Add result</button></p></form>' +
      (tests.length ? '<ul class="list">' + tests.map(function (a) {
        return "<li><div class=\"row\"><div class=\"grow\">" + esc(a.type) + " — <strong>" +
          a.percent + "%</strong> " + '<span class="muted small">' + esc(fmtDate(a.date)) + "</span></div>" +
          '<button class="small-btn danger" data-act="assessment-delete" data-id="' + esc(a.id) +
          '">Delete</button></div></li>';
      }).join("") + "</ul>" : '<p class="secondary">No quiz/test results yet.</p>') +
      "</div>";
    return html;
  }

  // ---------- assignments & exams ----------
  var editingEventId = null;
  function viewEvents() {
    var e = editingEventId
      ? state.events.filter(function (x) { return x.id === editingEventId; })[0] : null;
    var events = state.events.slice().sort(function (a, b) {
      return String(a.due) < String(b.due) ? -1 : 1;
    });
    return "<h1>Assignments & Exams</h1>" +
      '<div class="card"><h2>' + (e ? "Edit" : "Add") + " assignment / exam</h2>" +
      '<form data-form="event-save"><input type="hidden" name="id" value="' + esc(e ? e.id : "") + '">' +
      '<div class="form-grid">' +
      '<div><label>Title *</label><input name="title" required maxlength="160" value="' + esc(e ? e.title : "") + '"></div>' +
      '<div><label>Type</label><select name="type">' +
      ["assignment", "quiz", "test", "midterm", "final", "project", "presentation", "other"].map(function (t) {
        return '<option value="' + t + '"' + (e && e.type === t ? " selected" : "") + ">" + t + "</option>";
      }).join("") + "</select></div>" +
      '<div><label>Course</label><select name="courseId">' + courseOptions(e ? e.courseId : null, true) + "</select></div>" +
      '<div><label>Due date</label><input name="due" type="date" required value="' +
      esc(e ? String(e.due || "").slice(0, 10) : todayStr()) + '"></div>' +
      '<div><label>Weight % (optional)</label><input name="weight" type="number" min="0" max="100" value="' +
      esc(e && e.weight != null ? e.weight : "") + '"></div>' +
      '<div><label>Status</label><select name="status">' +
      [["todo", "To do"], ["in-progress", "In progress"], ["done", "Done"]].map(function (pair) {
        return '<option value="' + pair[0] + '"' + (e && e.status === pair[0] ? " selected" : "") +
          ">" + pair[1] + "</option>";
      }).join("") + "</select></div>" +
      '<div><label>Score % (optional)</label><input name="score" type="number" min="0" max="100" value="' +
      esc(e && e.score != null ? e.score : "") + '"></div></div>' +
      '<p><button class="primary" type="submit">' + (e ? "Save" : "Add") + "</button>" +
      (e ? ' <button type="button" data-act="event-cancel-edit">Cancel</button>' : "") +
      "</p></form></div>" +
      '<div class="card"><h2>All assignments & exams</h2>' +
      (events.length ? '<ul class="list">' + events.map(function (ev) {
        return "<li><div class=\"row\"><div class=\"grow\"><strong class=\"" +
          (ev.status === "done" ? "done-text" : "") + '">' + esc(ev.title) + "</strong> " +
          '<span class="badge">' + esc(ev.type) + '</span> <span class="badge">' + esc(ev.status) + "</span>" +
          '<div class="small muted">' + esc(courseLabel(ev.courseId)) + " · due " + esc(fmtDate(ev.due)) +
          (ev.weight != null && ev.weight !== "" ? " · " + esc(ev.weight) + "%" : "") +
          (ev.score != null && ev.score !== "" ? " · scored " + esc(ev.score) + "%" : "") + "</div></div>" +
          '<button class="small-btn" data-act="event-edit" data-id="' + esc(ev.id) + '">Edit</button>' +
          '<button class="small-btn danger" data-act="event-delete" data-id="' + esc(ev.id) + '">Delete</button>' +
          "</div></li>";
      }).join("") + "</ul>" : '<p class="secondary">Nothing here yet.</p>') + "</div>";
  }

  // ---------- notes ----------
  var editingNoteId = null;
  function viewNotes() {
    var n = editingNoteId
      ? state.notes.filter(function (x) { return x.id === editingNoteId; })[0] : null;
    var notes = state.notes.slice().sort(function (a, b) {
      if (!!a.pinned !== !!b.pinned) return a.pinned ? -1 : 1;
      return String(b.updatedAt || "") < String(a.updatedAt || "") ? -1 : 1;
    });
    return "<h1>Study Notes</h1>" +
      '<div class="card"><h2>' + (n ? "Edit note" : "New note") + "</h2>" +
      '<form data-form="note-save"><input type="hidden" name="id" value="' + esc(n ? n.id : "") + '">' +
      '<label>Title *</label><input name="title" required maxlength="160" value="' + esc(n ? n.title : "") + '">' +
      '<label>Course</label><select name="courseId">' + courseOptions(n ? n.courseId : null, true) + "</select>" +
      '<label>Note</label><textarea name="body" maxlength="20000">' + esc(n ? n.body : "") + "</textarea>" +
      '<p><button class="primary" type="submit">' + (n ? "Save note" : "Add note") + "</button>" +
      (n ? ' <button type="button" data-act="note-cancel-edit">Cancel</button>' : "") +
      "</p></form></div>" +
      '<div class="card"><h2>Your notes</h2>' +
      (notes.length ? '<ul class="list">' + notes.map(function (note) {
        return "<li><div class=\"row\"><div class=\"grow\"><strong>" +
          (note.pinned ? "📌 " : "") + esc(note.title) + "</strong>" +
          '<div class="small muted">' + esc(courseLabel(note.courseId)) + "</div>" +
          '<p class="small" style="white-space:pre-wrap">' + esc(note.body) + "</p></div>" +
          '<button class="small-btn" data-act="note-pin" data-id="' + esc(note.id) + '">' +
          (note.pinned ? "Unpin" : "Pin") + "</button>" +
          '<button class="small-btn" data-act="note-edit" data-id="' + esc(note.id) + '">Edit</button>' +
          '<button class="small-btn danger" data-act="note-delete" data-id="' + esc(note.id) + '">Delete</button>' +
          "</div></li>";
      }).join("") + "</ul>" : '<p class="secondary">No notes yet.</p>') + "</div>";
  }

  // ---------- reminders + chapter reviews ----------
  function reminderItems() {
    var today = todayStr(), soon = addDays(today, 3), items = [];
    state.events.forEach(function (e) {
      if (e.status !== "done" && e.due && e.due.slice(0, 10) <= soon) {
        items.push({ key: "event-" + e.id, title: e.title + " (" + e.type + ")",
                     detail: courseLabel(e.courseId) + " · due " + fmtDate(e.due) });
      }
    });
    state.tasks.forEach(function (t) {
      if (!t.done && t.due && t.due <= soon) {
        items.push({ key: "task-" + t.id, title: t.title,
                     detail: courseLabel(t.courseId) + " · due " + fmtDate(t.due) });
      }
    });
    state.reviews.forEach(function (r) {
      if (!r.done && r.due <= today) {
        var ch = state.chapters.filter(function (c) { return c.id === r.chapterId; })[0];
        items.push({ key: "review-" + r.id, reviewId: r.id,
                     title: "Review: " + (ch ? ch.title : "chapter"),
                     detail: courseLabel(r.courseId) + " · " + (r.label || "review") +
                             " · due " + fmtDate(r.due) });
      }
    });
    return items.filter(function (item) {
      var st = state.remindersState[item.key];
      if (!st) return true;
      if (st.dismissed) return false;
      return !(st.snoozedUntil && st.snoozedUntil > today);
    });
  }
  function inQuietHours() {
    var now = new Date();
    var cur = now.getHours() * 60 + now.getMinutes();
    var start = minutesOf(state.settings.quietStart || "22:00");
    var end = minutesOf(state.settings.quietEnd || "07:00");
    return start <= end ? (cur >= start && cur < end) : (cur >= start || cur < end);
  }
  function viewReminders() {
    var items = reminderItems();
    var reviews = state.reviews.filter(function (r) { return !r.done; })
      .sort(function (a, b) { return a.due < b.due ? -1 : 1; }).slice(0, 15);
    return "<h1>Reminders</h1>" +
      '<div class="card"><h2>Needs attention</h2>' +
      (items.length ? '<ul class="list">' + items.map(function (item) {
        return "<li><div class=\"row\"><div class=\"grow\"><strong>" + esc(item.title) + "</strong>" +
          '<div class="small muted">' + esc(item.detail) + "</div></div>" +
          (item.reviewId
            ? '<button class="small-btn primary" data-act="review-complete" data-id="' + esc(item.reviewId) + '">Done</button>'
            : "") +
          '<button class="small-btn" data-act="reminder-snooze" data-id="' + esc(item.key) + '">Snooze 1 day</button>' +
          '<button class="small-btn" data-act="reminder-dismiss" data-id="' + esc(item.key) + '">Dismiss</button>' +
          "</div></li>";
      }).join("") + "</ul>"
        : '<p class="secondary">All clear. Nothing due in the next 3 days.</p>') + "</div>" +
      '<div class="card"><h2>Upcoming chapter reviews</h2>' +
      '<p class="small secondary">When you mark a chapter Reviewed or Confident, FocusFlow ' +
      "schedules reviews after 1, 7 and 30 days.</p>" +
      (reviews.length ? '<ul class="list">' + reviews.map(function (r) {
        var ch = state.chapters.filter(function (c) { return c.id === r.chapterId; })[0];
        return "<li><div class=\"row\"><div class=\"grow\"><strong>" +
          esc(ch ? ch.title : "Chapter") + "</strong>" +
          '<div class="small muted">' + esc(courseLabel(r.courseId)) + " · " + esc(r.label || "") +
          " · " + esc(fmtDate(r.due)) + "</div></div>" +
          '<button class="small-btn primary" data-act="review-complete" data-id="' + esc(r.id) + '">Done</button>' +
          '<button class="small-btn" data-act="review-snooze" data-id="' + esc(r.id) + '">+1 day</button>' +
          "</div></li>";
      }).join("") + "</ul>" : '<p class="secondary">No reviews scheduled yet.</p>') + "</div>" +
      '<div class="card"><h2>Quiet hours & notifications</h2>' +
      '<form data-form="quiet-settings"><div class="form-grid">' +
      '<div><label>Quiet from</label><input name="quietStart" type="time" value="' + esc(state.settings.quietStart) + '"></div>' +
      '<div><label>Quiet until</label><input name="quietEnd" type="time" value="' + esc(state.settings.quietEnd) + '"></div></div>' +
      '<p class="small secondary">Browser notifications are optional and only work with your permission. ' +
      "They are never sent during quiet hours." +
      (inQuietHours() ? " <strong>Quiet hours are active right now.</strong>" : "") + "</p>" +
      '<p><button class="primary" type="submit">Save quiet hours</button> ' +
      '<button type="button" data-act="notify-permission">Enable browser notifications</button></p></form></div>';
  }

  // ---------- account / auth ----------
  var authMessage = "";
  function viewAccount() {
    var cloud = window.FocusFlowCloud;
    if (signedIn()) {
      return "<h1>Account</h1><div class=\"card\">" +
        "<p>Signed in as <strong>" + esc(session().user.email || "") + "</strong></p>" +
        '<p class="secondary">Sync status: ' + esc(syncLabel()) + ". Your courses, tasks, " +
        "timetable, notes and progress sync to your private account row. " +
        "No other student can read it (Row Level Security).</p>" +
        '<p><button data-act="sync-now">Sync now</button> ' +
        '<button data-act="sign-out">Sign out</button></p>' +
        (authMessage ? '<p class="success">' + esc(authMessage) + "</p>" : "") +
        "</div>" + dataCard();
    }
    if (!cloud.configured()) {
      return "<h1>Account</h1><div class=\"card\">" +
        "<h2>Cloud accounts are not configured yet</h2>" +
        '<p class="secondary">You can use everything in guest mode on this device. ' +
        "The site owner still needs to add the Supabase project URL and anon key in " +
        "<code>config.js</code> (see README-DEPLOY.md) before sign-in and sync can work.</p></div>" +
        dataCard();
    }
    return "<h1>Account</h1>" +
      '<div class="card"><h2>Sign in</h2>' +
      '<p class="secondary"><strong>Without an account, your data is not saved in the cloud.</strong> ' +
      "Guest data stays only in this browser on this device and can be lost if browser/site data is cleared, " +
      "you change device/browser, or the device is reset. Create an account for cloud saving and sync, " +
      "or download a backup file below and keep it safe.</p>" +
      '<form data-form="sign-in"><label>Email</label>' +
      '<input name="email" type="email" required autocomplete="email">' +
      '<label>Password</label>' +
      '<input name="password" type="password" required autocomplete="current-password">' +
      '<p><button class="primary" type="submit">Sign in</button></p></form>' +
      '<form data-form="reset-request"><label>Forgot password? Enter your email</label>' +
      '<div class="row"><input name="email" type="email" required style="flex:1">' +
      '<button type="submit">Send reset link</button></div></form>' +
      (authMessage ? '<p class="success">' + esc(authMessage) + "</p>" : "") + "</div>" +
      '<div class="card"><h2>Create account</h2>' +
      '<form data-form="sign-up"><label>Email</label>' +
      '<input name="email" type="email" required autocomplete="email">' +
      '<label>Password (at least 8 characters)</label>' +
      '<input name="password" type="password" required minlength="8" autocomplete="new-password">' +
      '<p><button class="primary" type="submit">Create account</button></p>' +
      '<p class="small secondary">You may need to confirm your email before signing in. ' +
      "If you already used guest mode on this device, FocusFlow will ask before " +
      "importing that data into your account — nothing is overwritten silently.</p></form></div>" +
      dataCard();
  }
  function dataCard() {
    return '<div class="card"><h2>Your data</h2>' +
      '<p class="secondary">Download a backup file any time and keep it somewhere safe. ' +
      "Import that file later to restore your data on this or another device, or delete everything.</p>" +
      '<p class="row"><button data-act="export">Download backup file</button>' +
      '<label class="btn" for="import-file" style="margin:0">Import backup file</label>' +
      '<input id="import-file" type="file" accept="application/json" data-act-change="import" style="display:none"></p>' +
      '<p><button class="danger" data-act="delete-data">Delete my data</button></p></div>';
  }
  function downloadJson(filename, obj) {
    var blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 2000);
  }
  function mergeStates(cloudState, guestState) {
    // Merge by id: cloud items stay, guest items with new ids are added.
    var merged = normalize(cloudState);
    ["courses", "meetings", "tasks", "focus", "plans", "events",
     "notes", "chapters", "assessments", "reviews"].forEach(function (k) {
      var ids = {};
      merged[k].forEach(function (item) { ids[item.id] = true; });
      (guestState[k] || []).forEach(function (item) {
        if (!ids[item.id]) merged[k].push(item);
      });
    });
    Object.keys(guestState.completions || {}).forEach(function (code) {
      if (!merged.completions[code]) merged.completions[code] = guestState.completions[code];
    });
    if (!merged.profile.onboarded && guestState.profile.onboarded) {
      merged.profile = guestState.profile;
    }
    return merged;
  }
  function afterSignIn() {
    // Pull cloud data. If this device has guest data too, ASK.
    var userId = session().user.id;
    var guestState = loadGuest();
    setSync("syncing");
    return window.FocusFlowCloud.pullState(userId).then(function (row) {
      if (!row) {
        // First sign-in ever: current device state becomes the account state.
        saveBase(userId, null);
        persistLocal();
        return doPush(userId).then(function () {
          toast("Account ready. Your data now syncs.");
          go("dashboard");
        });
      }
      saveBase(userId, row.updated_at);
      var cloudState = normalize(row.state);
      if (hasData(guestState) && JSON.stringify(guestState) !== JSON.stringify(cloudState)) {
        return showChoice({
          title: "Import this device's guest data?",
          body: "Your account already has saved data, and this device has guest data. " +
                "Choose what to do — nothing is overwritten without your choice.",
          choices: [
            { id: "merge", label: "Merge guest data into my account" },
            { id: "cloud", label: "Use account data only (download guest backup)" },
            { id: "replace", label: "Replace account data with guest data" }
          ]
        }).then(function (choice) {
          if (choice === "merge") {
            state = mergeStates(cloudState, guestState);
          } else if (choice === "replace") {
            state = guestState;
          } else {
            downloadJson("focusflow-guest-backup.json", guestState);
            state = cloudState;
          }
          localStorage.removeItem(GUEST_KEY);
          persistLocal(); applyTheme();
          pushQueued = true;
          markDirty(userId);
          return pushNow(true).then(function () { go("dashboard"); });
        });
      }
      state = cloudState;
      localStorage.removeItem(GUEST_KEY);
      clearDirty(userId);
      persistLocal(); applyTheme(); setSync("synced");
      toast("Welcome back. Data synced.");
      go("dashboard");
    }).catch(function (err) {
      setSync("error");
      toast("Could not load account data: " + err.message);
      render();
    });
  }

  // ---------- more / settings / about ----------
  function viewMore() {
    return "<h1>More</h1><div class=\"card\">" +
      NAV.filter(function (n) { return BOTTOM.indexOf(n[0]) === -1; }).map(function (n) {
        return '<button class="menu-link" data-act="nav" data-id="' + n[0] + '">' +
          '<span>' + n[1] + "</span> " + n[2] + "</button>";
      }).join("") +
      '<button class="menu-link" data-act="nav" data-id="account">👤 Account & sync</button>' +
      '<button class="menu-link" data-act="nav" data-id="settings">⚙️ Settings</button>' +
      '<button class="menu-link" data-act="nav" data-id="about">ℹ️ Help & About</button>' +
      "</div>";
  }
  function viewSettings() {
    return "<h1>Settings</h1><div class=\"card\">" +
      '<form data-form="settings">' +
      '<label>Display name</label><input name="name" value="' + esc(state.profile.name) + '" maxlength="60">' +
      '<div class="form-grid"><div><label>Year</label><select name="year">' +
      [1, 2, 3, 4].map(function (y) {
        return '<option value="' + y + '"' + (state.profile.year === y ? " selected" : "") + ">Year " + y + "</option>";
      }).join("") + "</select></div>" +
      '<div><label>Semester</label><select name="semester">' +
      [1, 2, 3].map(function (s) {
        return '<option value="' + s + '"' + (state.profile.semester === s ? " selected" : "") + ">Semester " + s + "</option>";
      }).join("") + "</select></div>" +
      '<div><label>Theme</label><select name="theme">' +
      '<option value="dark"' + (state.settings.theme === "dark" ? " selected" : "") + ">Dark</option>" +
      '<option value="light"' + (state.settings.theme === "light" ? " selected" : "") + ">Light</option></select></div>" +
      '<div><label>Daily focus goal (minutes)</label>' +
      '<input name="dailyGoal" type="number" min="5" max="720" value="' + state.settings.dailyGoal + '"></div></div>' +
      '<p><button class="primary" type="submit">Save settings</button></p></form></div>' +
      dataCard();
  }
  function viewAbout() {
    return "<h1>Help & About</h1>" + announcementCard(false) +
      '<div class="card"><h2>Student guide</h2>' +
      "<p><strong>1. Set up:</strong> choose your year and confirm your actual courses.</p>" +
      "<p><strong>2. Timetable:</strong> enter your own class times in My Courses. " +
      "Update them whenever the college changes the schedule.</p>" +
      "<p><strong>3. Every day:</strong> check Top 3 priorities, study with the Focus Timer, " +
      "and accept smart planner sessions that fit around your classes.</p>" +
      "<p><strong>4. Progress:</strong> list chapter names per course and mark coverage. " +
      "Reviews come back after 1, 7 and 30 days.</p>" +
      "<p><strong>5. Account:</strong> guest mode saves on this device only. " +
      "Create a free account to sync between phone and computer.</p></div>" +
      '<div class="card"><h2>About Enter Tech</h2>' +
      "<p>Enter Tech is an Ethiopian community for students who want more than a degree. " +
      "Explore computer science beyond the classroom with study guides, hands-on labs, " +
      "and projects you can build with others.</p>" +
      "<p>Want to learn with others? Join the Enter Tech community on Telegram to connect " +
      "with students, share ideas, and build together.</p>" +
      '<p><a class="btn btn-primary" href="https://t.me/Enter_CS" target="_blank" ' +
      'rel="noopener noreferrer">Join on Telegram</a></p></div>' +
      '<div class="card"><h2>Privacy</h2>' +
      '<p class="secondary">Guest data never leaves this device. Account data is stored ' +
      "in your own private database row; other students cannot read it. " +
      "Export or delete your data any time from Account.</p></div>";
  }

  // ---------- render router ----------
  var VIEWS = {
    dashboard: viewDashboard, setup: viewSetup, courses: viewCourses,
    tasks: viewTasks, planner: viewPlanner, focus: viewFocus,
    progress: viewProgress, events: viewEvents, notes: viewNotes,
    curriculum: viewCurriculum, academic: viewAcademic,
    reminders: viewReminders, more: viewMore, settings: viewSettings,
    about: viewAbout, account: viewAccount
  };
  function render() {
    renderNav();
    var fn = VIEWS[view] || viewDashboard;
    $("#view").innerHTML = fn();
  }

  // ---------- actions ----------
  function removeById(list, id) {
    return list.filter(function (item) { return item.id !== id; });
  }
  function formData(form) {
    var out = {};
    new FormData(form).forEach(function (value, key) {
      if (out[key] === undefined) out[key] = value;
      else if (Array.isArray(out[key])) out[key].push(value);
      else out[key] = [out[key], value];
    });
    return out;
  }
  function overlaps(day, start, end, ignorePlanDate) {
    return state.meetings.some(function (m) {
      return m.day === day && minutesOf(start) < minutesOf(m.end) && minutesOf(end) > minutesOf(m.start);
    });
  }

  document.addEventListener("click", function (event) {
    var el = event.target.closest("[data-act]");
    if (!el) return;
    var act = el.getAttribute("data-act");
    var id = el.getAttribute("data-id");
    if (act === "nav") { event.preventDefault(); go(id); }
    else if (act === "modal-back" && event.target === el) {
      closeModal();
      if (choiceResolver) { choiceResolver(""); choiceResolver = null; }
    }
    else if (act === "choice") {
      closeModal();
      if (choiceResolver) { choiceResolver(id); choiceResolver = null; }
    }
    else if (act === "announcement-dismiss") {
      state.settings.announcementDismissed = true; save(); render();
    }
    else if (act === "course-progress") go("progress", id);
    else if (act === "course-archive") {
      var c = courseById(id);
      if (c) { c.archived = !c.archived; save(); render(); }
    }
    else if (act === "meeting-delete") { state.meetings = removeById(state.meetings, id); save(); render(); }
    else if (act === "curr-enroll") {
      var curr = window.CURRICULUM.filter(function (x) { return x.code === id; })[0];
      if (curr && !state.courses.some(function (x) { return x.code === id && !x.archived; })) {
        var existing = state.courses.filter(function (x) { return x.code === id; })[0];
        if (existing) existing.archived = false;
        else state.courses.push({ id: uid(), code: curr.code, title: curr.title,
          credits: curr.credits, type: curr.category === "E" ? "elective" : "regular",
          color: COURSE_COLORS[state.courses.length % COURSE_COLORS.length],
          archived: false, difficulty: 3, focusTarget: 1200 });
        save(); toast(curr.code + " added to My Courses.");
      }
      render();
    }
    else if (act === "task-edit") { editingTaskId = id; render(); window.scrollTo(0, 0); }
    else if (act === "task-cancel-edit") { editingTaskId = null; render(); }
    else if (act === "task-delete") { state.tasks = removeById(state.tasks, id); save(); render(); }
    else if (act === "event-edit") { editingEventId = id; render(); window.scrollTo(0, 0); }
    else if (act === "event-cancel-edit") { editingEventId = null; render(); }
    else if (act === "event-delete") { state.events = removeById(state.events, id); save(); render(); }
    else if (act === "note-edit") { editingNoteId = id; render(); window.scrollTo(0, 0); }
    else if (act === "note-cancel-edit") { editingNoteId = null; render(); }
    else if (act === "note-delete") { state.notes = removeById(state.notes, id); save(); render(); }
    else if (act === "note-pin") {
      var note = state.notes.filter(function (n) { return n.id === id; })[0];
      if (note) { note.pinned = !note.pinned; save(); render(); }
    }
    else if (act === "focus-delete") { state.focus = removeById(state.focus, id); save(); render(); }
    else if (act === "timer-preset") {
      stopTimerInterval();
      timer.total = timer.left = parseInt(id, 10) * 60;
      render();
    }
    else if (act === "timer-start") {
      var courseSel = $("#timer-course");
      if (courseSel) timer.courseId = courseSel.value;
      var custom = $("#timer-custom");
      if (!timer.running && custom && parseInt(custom.value, 10) * 60 !== timer.total &&
          timer.left === timer.total) {
        timer.total = timer.left = clamp(parseInt(custom.value, 10) || 25, 1, 480) * 60;
      }
      if (timer.running) { stopTimerInterval(); render(); return; }
      timer.running = true;
      timer.interval = setInterval(function () {
        timer.left--;
        var face = $("#timer-face");
        if (face) face.textContent = timerFace();
        if (timer.left <= 0) {
          stopTimerInterval();
          logFocus(timer.total / 60, timer.courseId);
          timer.left = timer.total;
          if (view === "focus") render();
        }
      }, 1000);
      render();
    }
    else if (act === "timer-reset") {
      stopTimerInterval(); timer.left = timer.total; render();
    }
    else if (act === "timer-log") {
      var studied = Math.round((timer.total - timer.left) / 60);
      var sel = $("#timer-course");
      stopTimerInterval();
      logFocus(studied, sel ? sel.value : timer.courseId);
      timer.left = timer.total;
      render();
    }
    else if (act === "suggest") {
      generateSuggestions();
      if (!suggestions.length) toast("No free slots found. Check planner preferences and timetable.");
      render();
    }
    else if (act === "suggest-accept") {
      var s = suggestions.filter(function (x) { return x.id === id; })[0];
      if (s) {
        state.plans.push({ id: uid(), courseId: s.courseId, title: "", date: s.date,
                           start: s.start, duration: s.duration, done: false });
        suggestions = removeById(suggestions, id);
        save(); toast("Session added to your planner.");
      }
      render();
    }
    else if (act === "suggest-dismiss") { suggestions = removeById(suggestions, id); render(); }
    else if (act === "plan-delete") { state.plans = removeById(state.plans, id); save(); render(); }
    else if (act === "plan-reschedule") {
      var plan = state.plans.filter(function (p) { return p.id === id; })[0];
      if (plan) { plan.date = addDays(plan.date, 1); plan.done = false; save(); render(); }
    }
    else if (act === "chapter-delete") {
      state.chapters = removeById(state.chapters, id);
      state.reviews = state.reviews.filter(function (r) { return r.chapterId !== id; });
      save(); render();
    }
    else if (act === "chapter-up") {
      var ch = state.chapters.filter(function (x) { return x.id === id; })[0];
      if (ch) {
        var siblings = state.chapters.filter(function (x) { return x.courseId === ch.courseId; })
          .sort(function (a, b) { return (a.order || 0) - (b.order || 0); });
        var idx = siblings.indexOf(ch);
        if (idx > 0) {
          var other = siblings[idx - 1];
          var tmp = ch.order; ch.order = other.order; other.order = tmp;
          save(); render();
        }
      }
    }
    else if (act === "assessment-delete") { state.assessments = removeById(state.assessments, id); save(); render(); }
    else if (act === "review-complete") {
      var rev = state.reviews.filter(function (r) { return r.id === id; })[0];
      if (rev) { rev.done = true; save(); toast("Review done. Keep going!"); render(); }
    }
    else if (act === "review-snooze") {
      var rev2 = state.reviews.filter(function (r) { return r.id === id; })[0];
      if (rev2) { rev2.due = addDays(rev2.due, 1); save(); render(); }
    }
    else if (act === "reminder-snooze") {
      state.remindersState[id] = { snoozedUntil: addDays(todayStr(), 1) };
      save(); render();
    }
    else if (act === "reminder-dismiss") {
      state.remindersState[id] = { dismissed: true };
      save(); render();
    }
    else if (act === "notify-permission") {
      if (!("Notification" in window)) { toast("This browser does not support notifications."); return; }
      Notification.requestPermission().then(function (perm) {
        state.settings.notifications = perm === "granted";
        save();
        toast(perm === "granted" ? "Notifications enabled." : "Notifications not enabled.");
        if (perm === "granted" && !inQuietHours()) {
          new Notification("FocusFlow", { body: "Reminders are on. Quiet hours are respected." });
        }
      });
    }
    else if (act === "sync-now") {
      pushQueued = true;
      if (signedIn()) markDirty(session().user.id);
      pushNow(); toast(navigator.onLine ? "Syncing…" : "Offline. Changes are saved on this device and will sync when internet returns.");
    }
    else if (act === "sign-out") {
      window.FocusFlowCloud.signOut().then(function () {
        state = loadGuest();
        lastCloudUpdatedAt = null;
        setSync("guest"); applyTheme();
        toast("Signed out. Guest mode on this device.");
        go("dashboard");
      });
    }
    else if (act === "guest-warning-ack") {
      try { localStorage.setItem(GUEST_WARNING_KEY, "1"); } catch (e) {}
      render();
    }
    else if (act === "export") {
      downloadJson("focusflow-backup-" + todayStr() + ".json", state);
      try { localStorage.setItem(LAST_BACKUP_KEY, new Date().toISOString()); } catch (e) {}
      toast("Backup file downloaded. Keep it somewhere safe.");
      render();
    }
    else if (act === "delete-data") {
      showChoice({
        title: "Delete my data?",
        body: signedIn()
          ? "This permanently deletes your account data row in the cloud and this device's copy. Export a backup first if unsure."
          : "This permanently deletes all guest data on this device. Export a backup first if unsure.",
        choices: [{ id: "delete", label: "Yes, delete everything" }]
      }).then(function (choice) {
        if (choice !== "delete") return;
        var finish = function () {
          localStorage.removeItem(GUEST_KEY);
          Object.keys(localStorage).forEach(function (k) {
            if (k.indexOf(CLOUD_CACHE_PREFIX) === 0 ||
                k.indexOf(CLOUD_DIRTY_PREFIX) === 0 ||
                k.indexOf(CLOUD_BASE_PREFIX) === 0) localStorage.removeItem(k);
          });
          pushQueued = false;
          state = defaultState();
          setSync("guest"); applyTheme(); go("dashboard");
          toast("Your data was deleted.");
        };
        if (signedIn()) {
          var uidToDelete = session().user.id;
          window.FocusFlowCloud.deleteState(uidToDelete)
            .then(function () { return window.FocusFlowCloud.signOut(); })
            .then(finish)
            .catch(function (err) { toast("Delete failed: " + err.message); });
        } else finish();
      });
    }
  });

  document.addEventListener("change", function (event) {
    var el = event.target.closest("[data-act-change]");
    if (!el) return;
    var act = el.getAttribute("data-act-change");
    var id = el.getAttribute("data-id");
    if (act === "task-toggle") {
      var t = state.tasks.filter(function (x) { return x.id === id; })[0];
      if (t) { t.done = el.checked; save(); render(); }
    }
    else if (act === "plan-toggle") {
      var p = state.plans.filter(function (x) { return x.id === id; })[0];
      if (p) {
        p.done = el.checked;
        if (p.done) {
          state.focus.push({ id: uid(), courseId: p.courseId || "",
                             minutes: p.duration || 0, date: todayStr() });
          toast("Session done and logged as focus time.");
        }
        save(); render();
      }
    }
    else if (act === "setup-year") {
      var form = el.closest("form");
      state.profile.year = parseInt(form.elements.namedItem('year').value, 10);
      state.profile.semester = parseInt(form.elements.namedItem('semester').value, 10);
      render();
    }
    else if (act === "curr-year") { currFilter.year = el.value; render(); }
    else if (act === "curr-cat") { currFilter.category = el.value; render(); }
    else if (act === "progress-course") { viewParam = el.value; render(); }
    else if (act === "chapter-status") {
      var ch = state.chapters.filter(function (x) { return x.id === id; })[0];
      if (ch) {
        ch.status = el.value;
        if (el.value === "reviewed" || el.value === "confident") scheduleReviews(ch);
        save(); render();
      }
    }
    else if (act === "completion-toggle") {
      state.completions[id] = state.completions[id] || {};
      state.completions[id].done = el.checked;
      save(); render();
    }
    else if (act === "completion-gp") {
      state.completions[id] = state.completions[id] || {};
      var gp = parseFloat(el.value);
      if (isNaN(gp)) delete state.completions[id].gradePoint;
      else state.completions[id].gradePoint = clamp(gp, 0, 4);
      save(); render();
    }
    else if (act === "import") {
      var file = el.files && el.files[0];
      if (!file) return;
      file.text().then(function (text) {
        var imported = normalize(JSON.parse(text));
        return showChoice({
          title: "Replace current data with this backup?",
          body: "Importing replaces the data shown in FocusFlow on this device" +
                (signedIn() ? " and then syncs it to your account." : "."),
          choices: [{ id: "import", label: "Yes, import backup" }]
        }).then(function (choice) {
          if (choice !== "import") return;
          state = imported;
          save(); applyTheme(); go("dashboard");
          toast("Backup imported.");
        });
      }).catch(function () { toast("That file is not a valid FocusFlow backup."); });
    }
  });

  document.addEventListener("input", function (event) {
    var el = event.target.closest("[data-act-input]");
    if (!el) return;
    if (el.getAttribute("data-act-input") === "curr-q") {
      currFilter.q = el.value;
      var pos = el.selectionStart;
      render();
      var again = $("#curr-q");
      if (again) { again.focus(); again.setSelectionRange(pos, pos); }
    }
  });

  document.addEventListener("submit", function (event) {
    var form = event.target.closest("[data-form]");
    if (!form) return;
    event.preventDefault();
    var kind = form.getAttribute("data-form");
    var d = formData(form);

    if (kind === "setup") {
      state.profile.name = String(d.name || "").trim();
      state.profile.year = parseInt(d.year, 10) || 1;
      state.profile.semester = parseInt(d.semester, 10) || 1;
      var chosen = d.course ? (Array.isArray(d.course) ? d.course : [d.course]) : [];
      var suggested = window.CURRICULUM.filter(function (c) {
        return c.year === state.profile.year && c.semester === state.profile.semester;
      });
      suggested.forEach(function (c) {
        var existing = state.courses.filter(function (x) { return x.code === c.code; })[0];
        if (chosen.indexOf(c.code) !== -1) {
          if (existing) existing.archived = false;
          else state.courses.push({ id: uid(), code: c.code, title: c.title, credits: c.credits,
            type: c.category === "E" ? "elective" : "regular",
            color: COURSE_COLORS[state.courses.length % COURSE_COLORS.length],
            archived: false, difficulty: 3, focusTarget: 1200 });
        } else if (existing) existing.archived = true;
      });
      state.profile.onboarded = true;
      save(); toast("Courses saved. Now add your timetable in My Courses.");
      go("courses");
    }
    else if (kind === "course-add") {
      state.courses.push({ id: uid(), code: String(d.code || "").trim(),
        title: String(d.title || "").trim(), credits: clamp(parseInt(d.credits, 10) || 0, 0, 10),
        type: d.type || "custom",
        color: COURSE_COLORS[state.courses.length % COURSE_COLORS.length],
        archived: false, difficulty: 3, focusTarget: 1200 });
      state.profile.onboarded = true;
      save(); render();
    }
    else if (kind === "meeting-add") {
      if (minutesOf(d.end) <= minutesOf(d.start)) { toast("End time must be after start time."); return; }
      if (overlaps(parseInt(d.day, 10), d.start, d.end) &&
          !window.confirm("This overlaps another class that day. Add it anyway?")) return;
      state.meetings.push({ id: uid(), courseId: d.courseId, day: parseInt(d.day, 10),
                            start: d.start, end: d.end, room: String(d.room || "").trim() });
      save(); render();
    }
    else if (kind === "task-save") {
      var task = { id: d.id || uid(), title: String(d.title || "").trim(),
                   courseId: d.courseId || "", priority: d.priority || "normal",
                   due: d.due || "", top: !!d.top,
                   done: false };
      var old = state.tasks.filter(function (x) { return x.id === task.id; })[0];
      if (old) { task.done = old.done; Object.assign(old, task); }
      else state.tasks.push(task);
      editingTaskId = null;
      save(); render();
    }
    else if (kind === "daily-goal") {
      state.settings.dailyGoal = clamp(parseInt(d.goal, 10) || 120, 5, 720);
      save(); render();
    }
    else if (kind === "plan-add") {
      var endTime = timeOf(minutesOf(d.start) + (parseInt(d.duration, 10) || 45));
      var dow = new Date(d.date + "T12:00:00").getDay();
      if (overlaps(dow, d.start, endTime) &&
          !window.confirm("This overlaps a class in your timetable. Add it anyway?")) return;
      state.plans.push({ id: uid(), courseId: d.courseId || "",
                         title: String(d.title || "").trim(), date: d.date,
                         start: d.start, duration: clamp(parseInt(d.duration, 10) || 45, 5, 480),
                         done: false });
      save(); render();
    }
    else if (kind === "planner-prefs") {
      var rest = d.restDay ? (Array.isArray(d.restDay) ? d.restDay : [d.restDay]) : [];
      state.settings.planner = {
        dailyMinutes: clamp(parseInt(d.dailyMinutes, 10) || 120, 15, 720),
        sessionMinutes: clamp(parseInt(d.sessionMinutes, 10) || 45, 10, 240),
        breakMinutes: clamp(parseInt(d.breakMinutes, 10) || 0, 0, 120),
        maxSessions: clamp(parseInt(d.maxSessions, 10) || 3, 1, 10),
        startTime: d.startTime || "16:00", endTime: d.endTime || "21:00",
        restDays: rest.map(function (x) { return parseInt(x, 10); })
      };
      suggestions = [];
      save(); toast("Planner preferences saved."); render();
    }
    else if (kind === "chapter-add") {
      var lines = String(d.titles || "").split("\n")
        .map(function (s) { return s.trim(); }).filter(Boolean);
      var base = state.chapters.filter(function (c) { return c.courseId === d.courseId; }).length;
      lines.forEach(function (title, i) {
        state.chapters.push({ id: uid(), courseId: d.courseId, title: title,
                              status: "not-started", order: base + i });
      });
      save(); render();
    }
    else if (kind === "course-ratings") {
      var course = courseById(d.courseId);
      if (course) {
        var conf = parseInt(d.confidence, 10);
        course.confidence = isNaN(conf) ? null : clamp(conf, 1, 5);
        course.difficulty = clamp(parseInt(d.difficulty, 10) || 3, 1, 5);
        course.focusTarget = clamp(parseInt(d.focusTarget, 10) || 1200, 30, 20000);
        save(); toast("Ratings saved."); render();
      }
    }
    else if (kind === "assessment-add") {
      state.assessments.push({ id: uid(), courseId: d.courseId, type: d.type,
        percent: clamp(parseFloat(d.percent) || 0, 0, 100), date: todayStr() });
      save(); render();
    }
    else if (kind === "event-save") {
      var ev = { id: d.id || uid(), title: String(d.title || "").trim(), type: d.type,
                 courseId: d.courseId || "", due: d.due, status: d.status || "todo",
                 weight: d.weight === "" ? null : clamp(parseFloat(d.weight) || 0, 0, 100),
                 score: d.score === "" ? null : clamp(parseFloat(d.score) || 0, 0, 100) };
      var oldEv = state.events.filter(function (x) { return x.id === ev.id; })[0];
      if (oldEv) Object.assign(oldEv, ev); else state.events.push(ev);
      if (ev.status === "done" && ev.score !== null && ev.courseId) {
        state.assessments.push({ id: uid(), courseId: ev.courseId, type: ev.type,
                                 percent: ev.score, date: todayStr() });
      }
      editingEventId = null;
      save(); render();
    }
    else if (kind === "note-save") {
      var oldNote = state.notes.filter(function (x) { return x.id === d.id; })[0];
      if (oldNote) {
        oldNote.title = String(d.title || "").trim();
        oldNote.body = String(d.body || "");
        oldNote.courseId = d.courseId || "";
        oldNote.updatedAt = new Date().toISOString();
      } else {
        state.notes.push({ id: uid(), title: String(d.title || "").trim(),
                           body: String(d.body || ""), courseId: d.courseId || "",
                           pinned: false, updatedAt: new Date().toISOString() });
      }
      editingNoteId = null;
      save(); render();
    }
    else if (kind === "quiet-settings") {
      state.settings.quietStart = d.quietStart || "22:00";
      state.settings.quietEnd = d.quietEnd || "07:00";
      save(); toast("Quiet hours saved."); render();
    }
    else if (kind === "settings") {
      state.profile.name = String(d.name || "").trim();
      state.profile.year = parseInt(d.year, 10) || 1;
      state.profile.semester = parseInt(d.semester, 10) || 1;
      state.settings.theme = d.theme === "light" ? "light" : "dark";
      state.settings.dailyGoal = clamp(parseInt(d.dailyGoal, 10) || 120, 5, 720);
      save(); applyTheme(); toast("Settings saved."); render();
    }
    else if (kind === "sign-in") {
      authMessage = "";
      window.FocusFlowCloud.signIn(String(d.email).trim(), String(d.password))
        .then(function () { return window.FocusFlowCloud.currentUser(); })
        .then(afterSignIn)
        .catch(function (err) { toast("Sign-in failed: " + err.message); });
    }
    else if (kind === "sign-up") {
      authMessage = "";
      window.FocusFlowCloud.signUp(String(d.email).trim(), String(d.password))
        .then(function (result) {
          if (result.needsConfirmation) {
            authMessage = "Account created. Check your email to confirm, then sign in here.";
            render();
          } else {
            return window.FocusFlowCloud.currentUser().then(afterSignIn);
          }
        })
        .catch(function (err) { toast("Sign-up failed: " + err.message); });
    }
    else if (kind === "reset-request") {
      window.FocusFlowCloud.requestPasswordReset(String(d.email).trim())
        .then(function () {
          authMessage = "If that email has an account, a password reset link was sent.";
          render();
        })
        .catch(function (err) { toast("Reset failed: " + err.message); });
    }
    else if (kind === "new-password") {
      window.FocusFlowCloud.updatePassword(String(d.password))
        .then(function () {
          closeModal();
          toast("Password updated.");
          return window.FocusFlowCloud.currentUser().then(afterSignIn);
        })
        .catch(function (err) { toast("Password update failed: " + err.message); });
    }
  });

  // ---------- init ----------
  function init() {
    applyTheme();
    render();
    if ("serviceWorker" in navigator &&
        (window.location.protocol === "https:" || window.location.hostname === "localhost")) {
      navigator.serviceWorker.register("sw.js").catch(function () { /* offline cache is optional */ });
    }
    var cloud = window.FocusFlowCloud;
    if (!cloud.configured()) { setSync("guest"); return; }
    var captured = cloud.captureHashSession();

    // Offline-first start: if this device already has a signed-in
    // student's cached data, show it immediately, even with no
    // internet. Their changes keep saving on the device.
    var existing = cloud.session();
    if (existing && existing.user && existing.user.id && !captured) {
      try {
        var cached0 = localStorage.getItem(CLOUD_CACHE_PREFIX + existing.user.id);
        if (cached0) { state = normalize(JSON.parse(cached0)); applyTheme(); render(); }
      } catch (e) { /* cache is a speed-up; cloud pull below still runs */ }
      loadBase(existing.user.id);
      if (isDirty(existing.user.id)) {
        pushQueued = true;
        setSync(navigator.onLine ? "syncing" : "offline");
      }
    }

    cloud.ensureFreshSession().then(function (s) {
      if (!s) { setSync("guest"); render(); return; }
      // Only call the server for the user record when we do not
      // already know who this is (e.g. fresh email-confirm link).
      // That keeps a returning student working fully offline.
      var known = s.user && s.user.id;
      var ready = known ? Promise.resolve(s.user) : cloud.currentUser();
      return ready.then(function () {
        if (captured && captured.type === "recovery") {
          openModal("<h2>Set a new password</h2>" +
            '<form data-form="new-password"><label>New password (at least 8 characters)</label>' +
            '<input name="password" type="password" required minlength="8" autocomplete="new-password">' +
            '<p><button class="primary" type="submit">Save new password</button></p></form>');
          render();
          return;
        }
        if (captured) { afterSignIn(); return; }
        var userId = session().user.id;
        try {
          var cached = localStorage.getItem(CLOUD_CACHE_PREFIX + userId);
          if (cached) { state = normalize(JSON.parse(cached)); applyTheme(); render(); }
        } catch (e) { /* cache is a speed-up; cloud pull below still runs */ }
        loadBase(userId);
        // Unsynced offline changes on this device must NEVER be
        // overwritten by the older cloud copy. Upload them first
        // (pushNow checks for a newer cloud version and asks).
        if (isDirty(userId)) {
          pushQueued = true;
          if (navigator.onLine) { setSync("syncing"); return pushNow(); }
          setSync("offline");
          render();
          return;
        }
        if (!navigator.onLine) { setSync("offline"); render(); return; }
        setSync("syncing");
        return cloud.pullState(userId).then(function (row) {
          if (row) {
            state = normalize(row.state);
            saveBase(userId, row.updated_at);
            clearDirty(userId);
            persistLocal(); applyTheme();
          }
          setSync("synced");
          render();
        });
      });
    }).catch(function () {
      // Network failure must not sign the student out or hide
      // their on-device data. It will sync on reconnect.
      setSync(signedIn() ? (navigator.onLine ? "error" : "offline") : "guest");
      render();
    });
  }
  init();
})();
