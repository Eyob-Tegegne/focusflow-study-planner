// ============================================================
// FocusFlow cloud client: Supabase Auth + Postgres sync,
// written with plain fetch() so you can read every request.
//
// How it works:
//  - Auth API  {SUPABASE_URL}/auth/v1/...   (sign up / in / out)
//  - Data API  {SUPABASE_URL}/rest/v1/user_state
//    One row per student; Row Level Security in schema.sql makes
//    sure a student can only read/write their own row.
//
// The anon key in config.js is public by design. The access
// token (JWT) a student gets after sign-in is what identifies
// them to the database. Never use the service_role key here.
// ============================================================
(function () {
  "use strict";
  var cfg = window.FOCUSFLOW_CONFIG || {};
  var SESSION_KEY = "focusflow_session_v1";

  function configured() {
    return typeof cfg.SUPABASE_URL === "string" &&
      cfg.SUPABASE_URL.indexOf("YOUR-PROJECT-REF") === -1 &&
      cfg.SUPABASE_URL.indexOf("https://") === 0 &&
      typeof cfg.SUPABASE_ANON_KEY === "string" &&
      cfg.SUPABASE_ANON_KEY.length > 20 &&
      cfg.SUPABASE_ANON_KEY.indexOf("YOUR-") === -1;
  }

  function base() { return cfg.SUPABASE_URL.replace(/\/+$/, ""); }

  function saveSession(session) {
    if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else localStorage.removeItem(SESSION_KEY);
  }
  function loadSession() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY) || "null"); }
    catch (e) { return null; }
  }

  // One helper for every Supabase request, so headers stay consistent.
  function request(path, options) {
    options = options || {};
    var session = loadSession();
    var headers = {
      "apikey": cfg.SUPABASE_ANON_KEY,
      "Content-Type": "application/json"
    };
    if (options.auth !== false && session && session.access_token) {
      headers["Authorization"] = "Bearer " + session.access_token;
    }
    if (options.prefer) headers["Prefer"] = options.prefer;
    return fetch(base() + path, {
      method: options.method || "GET",
      headers: headers,
      body: options.body ? JSON.stringify(options.body) : undefined
    }).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
        if (!res.ok) {
          var msg = (data && (data.msg || data.message || data.error_description || data.error)) ||
            ("Request failed (" + res.status + ")");
          var err = new Error(msg);
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function sessionFrom(data) {
    if (!data || !data.access_token) return null;
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + ((data.expires_in || 3600) * 1000),
      user: data.user ? { id: data.user.id, email: data.user.email } : null
    };
  }

  var Cloud = {
    configured: configured,
    session: loadSession,

    signUp: function (email, password) {
      // redirectTo brings the student back to this site after they
      // click the confirmation link in their email. That exact URL
      // must also be allowed in Supabase Auth -> URL Configuration.
      var redirect = encodeURIComponent(window.location.origin + window.location.pathname);
      return request("/auth/v1/signup?redirect_to=" + redirect, {
        method: "POST", auth: false,
        body: { email: email, password: password }
      }).then(function (data) {
        var s = sessionFrom(data);
        if (s) saveSession(s);
        return { session: s, needsConfirmation: !s };
      });
    },

    signIn: function (email, password) {
      return request("/auth/v1/token?grant_type=password", {
        method: "POST", auth: false,
        body: { email: email, password: password }
      }).then(function (data) {
        var s = sessionFrom(data);
        if (!s) throw new Error("Sign-in did not return a session.");
        saveSession(s);
        return s;
      });
    },

    signOut: function () {
      var done = function () { saveSession(null); };
      if (!configured() || !loadSession()) { done(); return Promise.resolve(); }
      return request("/auth/v1/logout", { method: "POST" })
        .then(done, done); // clear locally even if network fails
    },

    requestPasswordReset: function (email) {
      var redirect = encodeURIComponent(window.location.origin + window.location.pathname);
      return request("/auth/v1/recover?redirect_to=" + redirect, {
        method: "POST", auth: false, body: { email: email }
      });
    },

    updatePassword: function (newPassword) {
      return request("/auth/v1/user", {
        method: "PUT", body: { password: newPassword }
      });
    },

    // Refresh the access token before it expires. Returns the
    // session, or null if the student must sign in again.
    ensureFreshSession: function () {
      var s = loadSession();
      if (!s) return Promise.resolve(null);
      if (s.expires_at && s.expires_at - Date.now() > 60000) return Promise.resolve(s);
      if (!s.refresh_token) { saveSession(null); return Promise.resolve(null); }
      return request("/auth/v1/token?grant_type=refresh_token", {
        method: "POST", auth: false, body: { refresh_token: s.refresh_token }
      }).then(function (data) {
        var fresh = sessionFrom(data);
        if (fresh && !fresh.user && s.user) fresh.user = s.user;
        saveSession(fresh);
        return fresh;
      }).catch(function (err) {
        // Offline-first: a network failure (no HTTP status) must
        // NOT sign the student out. Keep the saved session so
        // they can keep working on the device; sync retries when
        // internet returns. Only a real auth rejection clears it.
        if (err && (err.status === 400 || err.status === 401 || err.status === 403)) {
          saveSession(null);
          return null;
        }
        return s;
      });
    },

    currentUser: function () {
      return request("/auth/v1/user").then(function (user) {
        var s = loadSession();
        if (s && user) { s.user = { id: user.id, email: user.email }; saveSession(s); }
        return user;
      });
    },

    // Read my cloud row. Returns null when I have no row yet.
    pullState: function (userId) {
      return request("/rest/v1/user_state?select=state,updated_at&user_id=eq." +
        encodeURIComponent(userId))
        .then(function (rows) { return rows && rows.length ? rows[0] : null; });
    },

    // Insert or update my cloud row (upsert on the primary key).
    pushState: function (userId, state) {
      return request("/rest/v1/user_state", {
        method: "POST",
        prefer: "resolution=merge-duplicates,return=representation",
        body: { user_id: userId, state: state }
      }).then(function (rows) { return rows && rows.length ? rows[0] : null; });
    },

    deleteState: function (userId) {
      return request("/rest/v1/user_state?user_id=eq." + encodeURIComponent(userId), {
        method: "DELETE"
      });
    },

    // After email confirmation / password-reset links, Supabase
    // sends the student back here with tokens in the URL hash.
    // We save them as a session and clean the URL.
    captureHashSession: function () {
      if (!window.location.hash || window.location.hash.length < 2) return null;
      var params = new URLSearchParams(window.location.hash.slice(1));
      var access = params.get("access_token");
      if (!access) return null;
      var type = params.get("type") || "";
      var s = {
        access_token: access,
        refresh_token: params.get("refresh_token") || "",
        expires_at: Date.now() + (parseInt(params.get("expires_in") || "3600", 10) * 1000),
        user: null
      };
      saveSession(s);
      history.replaceState(null, "", window.location.pathname + window.location.search);
      return { type: type };
    },

    saveSession: saveSession
  };

  window.FocusFlowCloud = Cloud;
})();
