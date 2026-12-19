/* My Planner — Google sign-in, Drive storage and Calendar.
   Privacy: least-privilege scopes (drive.file = only files this app creates),
   Calendar is asked for only when the person first taps "Send to Calendar",
   the access token lives in memory only and is never written to disk. */
"use strict";
(function () {
  const MP = window.MP;
  const CFG = window.MP_CONFIG || {};
  const BASE = "openid email profile https://www.googleapis.com/auth/drive.file";
  const CAL = "https://www.googleapis.com/auth/calendar.events";
  /* 1.13: only asked for when the person taps "Choose calendars", to list their other calendars (family, work, holidays) */
  const CALLIST = "https://www.googleapis.com/auth/calendar.calendarlist.readonly";
  const G = (MP.G = { user: null, token: null, exp: 0, hasCal: false, hasList: false, folderId: null, files: {}, status: "off" });

  let client = null;
  const ready = () => new Promise((res, rej) => {
    let n = 0;
    const t = setInterval(() => {
      if (window.google && google.accounts && google.accounts.oauth2) { clearInterval(t); res(); }
      else if (++n > 100) { clearInterval(t); rej(new Error("Google sign-in could not load. Check your internet connection.")); }
    }, 100);
  });

  /* Must be called from a tap/click (browsers block pop-ups otherwise). */
  G.authorize = async (extraCal, wantList) => {
    if (!CFG.clientId) throw new Error("This copy of My Planner has no Google client ID yet (see the setup guide).");
    await ready();
    return new Promise((res, rej) => {
      const scope = (extraCal || G.hasCal ? BASE + " " + CAL : BASE) + (wantList || G.hasList ? " " + CALLIST : "");
      client = google.accounts.oauth2.initTokenClient({
        client_id: CFG.clientId, scope, include_granted_scopes: true,
        callback: (r) => {
          if (r.error) return rej(new Error(r.error_description || r.error));
          G.token = r.access_token;
          G.exp = Date.now() + (Number(r.expires_in || 3600) - 120) * 1000;
          G.hasCal = google.accounts.oauth2.hasGrantedAllScopes(r, CAL);
          G.hasList = google.accounts.oauth2.hasGrantedAllScopes(r, CALLIST);
          res(G.token);
        },
        error_callback: (e) => rej(new Error(e && e.type === "popup_closed" ? "Sign-in window was closed." : "Sign-in was blocked or cancelled."))
      });
      const hint = MP.pref.get("hint");
      client.requestAccessToken(Object.assign({ prompt: "" }, hint ? { login_hint: hint } : {}));
    });
  };
  G.valid = () => !!G.token && Date.now() < G.exp;

  G.signOutToken = () => {
    if (G.token && window.google && google.accounts) { try { google.accounts.oauth2.revoke(G.token, () => {}); } catch (e) {} }
    G.token = null; G.exp = 0; G.user = null; G.folderId = null; G.files = {}; G.status = "off";
  };

  async function api(url, opts = {}) {
    if (!G.valid()) { const e = new Error("reauth"); e.reauth = true; throw e; }
    const r = await fetch(url, Object.assign({}, opts, { headers: Object.assign({ Authorization: "Bearer " + G.token }, opts.headers || {}) }));
    if (r.status === 401) { G.token = null; const e = new Error("reauth"); e.reauth = true; throw e; }
    if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error("Google returned " + r.status + (t ? ": " + t.slice(0, 160) : "")); }
    return r.status === 204 ? null : r;
  }
  G.api = api;

  G.userinfo = async () => {
    const r = await api("https://www.googleapis.com/oauth2/v3/userinfo");
    const u = await r.json();
    G.user = { sub: u.sub, email: String(u.email || "").toLowerCase(), name: u.name || "", picture: u.picture || "" };
    return G.user;
  };

  G.allowed = (email) => {
    const list = (CFG.allowedEmails || []).map((x) => String(x).toLowerCase().trim()).filter(Boolean);
    return !list.length || list.includes(String(email).toLowerCase());
  };

  /* ---------- Drive ---------- */
  const DRV = "https://www.googleapis.com/drive/v3/files";
  const UPL = "https://www.googleapis.com/upload/drive/v3/files";
  const q = (s) => encodeURIComponent(s);

  G.ensureFolder = async () => {
    if (G.folderId) return G.folderId;
    const r = await api(`${DRV}?q=${q("name='My Planner' and mimeType='application/vnd.google-apps.folder' and trashed=false")}&fields=files(id)&spaces=drive`);
    const j = await r.json();
    if (j.files && j.files.length) return (G.folderId = j.files[0].id);
    const c = await api(DRV + "?fields=id", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "My Planner", mimeType: "application/vnd.google-apps.folder", description: "Private data for the My Planner app. Only you can see it unless you share it." }) });
    return (G.folderId = (await c.json()).id);
  };

  G.listFiles = async () => {
    const f = await G.ensureFolder();
    const r = await api(`${DRV}?q=${q(`'${f}' in parents and trashed=false and not name contains 'img-'`)}&fields=files(id,name,version,mimeType)&pageSize=200&spaces=drive`); /* 1.20: diary photos (img-…) live in the same folder; list only the data files */
    const j = await r.json();
    const map = {};
    (j.files || []).forEach((x) => { map[x.name] = x; });
    return map;
  };

  G.download = async (id) => (await api(`${DRV}/${id}?alt=media`)).json();

  G.upload = async (name, obj, id) => {
    const body = JSON.stringify(obj);
    if (id) {
      const r = await api(`${UPL}/${id}?uploadType=media&fields=id,version`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body });
      return r.json();
    }
    const f = await G.ensureFolder();
    const bnd = "mp" + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name, parents: [f], mimeType: "application/json" });
    const r = await api(`${UPL}?uploadType=multipart&fields=id,version`, { method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + bnd }, body: `--${bnd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bnd}\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${bnd}--` });
    return r.json();
  };

  /* 1.25.3: earlier copies of planner.json that Drive keeps (about 30 days), to put back lost settings */
  G.revisions = async () => {
    const files = await G.listFiles(), f = files["planner.json"]; if (!f) return { id: null, list: [] };
    const r = await api(`${DRV}/${f.id}/revisions?fields=revisions(id,modifiedTime,size)&pageSize=200`);
    return { id: f.id, list: ((await r.json()).revisions || []).reverse() };
  };
  G.revision = async (fid, rid) => (await api(`${DRV}/${fid}/revisions/${rid}?alt=media`)).json();
  G.deleteFile = (id) => api(`${DRV}/${id}`, { method: "DELETE" });
  /* 1.20: diary photos and imports, stored as image files in the same My Planner folder */
  G.uploadBin = async (name, blob, mime) => {
    const f = await G.ensureFolder(), bnd = "mp" + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name, parents: [f], mimeType: mime });
    const body = new Blob([`--${bnd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bnd}\r\nContent-Type: ${mime}\r\n\r\n`, blob, `\r\n--${bnd}--`]);
    const r = await api(`${UPL}?uploadType=multipart&fields=id`, { method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + bnd }, body });
    return (await r.json()).id;
  };
  G.downloadBin = async (id) => (await api(`${DRV}/${id}?alt=media`)).blob();

  /* ---------- Sync engine: data split into parts so ink (handwriting) never slows the main file ---------- */
  G.parts = (S) => {
    const main = {}; Object.keys(S).forEach((k) => { if (k !== "ink" && k !== "dpages") main[k] = S[k]; });
    const p = { "planner.json": main };
    if (S.dpages && Object.keys(S.dpages).length) p["diary.json"] = { v: 1, dpages: S.dpages }; /* 1.19: diary pages in their own file */
    Object.keys(S.ink).forEach((key) => {
      const m = (key.match(/\d{4}-\d{2}/) || ["misc"])[0];
      const n = `ink-${m}.json`;
      (p[n] = p[n] || { v: 1, ink: {} }).ink[key] = S.ink[key];
    });
    return p;
  };

  const pushed = {};     // part name -> hash of last uploaded content
  const versions = {};   // part name -> Drive version last seen
  G.resetSync = () => { Object.keys(pushed).forEach((k) => delete pushed[k]); Object.keys(versions).forEach((k) => delete versions[k]); };

  /* Pull remote changes, merge (newer record wins), then push anything that differs. Returns merged state. */
  G.sync = async (S) => {
    const files = await G.listFiles();
    let merged = S;
    for (const name of Object.keys(files)) {
      if (!/^planner\.json$|^diary\.json$|^ink-[\w-]+\.json$/.test(name)) continue;
      const f = files[name];
      if (versions[name] === f.version) continue;
      const remote = await G.download(f.id);
      if (name === "planner.json") merged = MP.merge(merged, Object.assign({}, remote, { v: 1, ink: {}, dpages: {} }));
      else if (name === "diary.json") { const r = MP.blank(); r.dpages = (remote && remote.dpages) || {}; r.profile.u = -1; merged = MP.merge(merged, r); }
      else { const r = MP.blank(); r.ink = (remote && remote.ink) || {}; r.profile.u = -1; merged = MP.merge(merged, r); }
      versions[name] = f.version;
    }
    const parts = G.parts(merged);
    for (const name of Object.keys(parts)) {
      const h = MP.hash(JSON.stringify(parts[name]));
      if (pushed[name] === h) continue;
      const res = await G.upload(name, parts[name], files[name] && files[name].id);
      files[name] = { id: res.id, version: res.version };
      versions[name] = res.version; pushed[name] = h;
    }
    /* Buddy OS bridge (opt-in): publish a structured feed and read suggestions from Buddy's inbox file. */
    const L = merged.profile.links && merged.profile.links.buddy;
    if (L && L.on && MP.buildFeed) {
      const feed = MP.buildFeed(merged);
      const fh = MP.hash(JSON.stringify(feed.data));
      if (pushed["buddy-feed.json"] !== fh) { const r = await G.upload("buddy-feed.json", feed, files["buddy-feed.json"] && files["buddy-feed.json"].id); files["buddy-feed.json"] = r; pushed["buddy-feed.json"] = fh; }
      const auto = L.auto !== false; /* "Add what I tell Buddy without asking" (default on) */
      if ((L.inbox || auto) && files["buddy-inbox.json"] && versions["buddy-inbox.json"] !== files["buddy-inbox.json"].version) {
        const box = await G.download(files["buddy-inbox.json"].id);
        versions["buddy-inbox.json"] = files["buddy-inbox.json"].version;
        (Array.isArray(box && box.items) ? box.items : []).slice(0, 100).forEach((it) => {
          if (!it || !it.id || merged.inbox[String(it.id).slice(0, 80)]) return;
          const by = it.by === "owner" ? "owner" : it.by === "buddy" ? "buddy" : "";
          if (!L.inbox && !(auto && by === "owner")) return; /* suggestions are off: only what the person told Buddy */
          const kind = ["task", "event", "reminder", "study", "habit", "affirmation", "note", "mood", "journal"].includes(it.kind) ? it.kind : "note";
          const hm = (x) => (/^\d{2}:\d{2}$/.test(x || "") ? x : "");
          merged.inbox[String(it.id).slice(0, 80)] = { kind, title: String(it.title || "").slice(0, 160), date: /^\d{4}-\d{2}-\d{2}$/.test(it.date || "") ? it.date : "", time: hm(it.time), end: hm(it.end), priority: ["low", "med", "high", "urgent"].includes(it.priority) ? it.priority : "", due: /^\d{4}-\d{2}-\d{2}$/.test(it.due || "") ? it.due : "", why: String(it.why || "").slice(0, 240), note: String(it.note || "").slice(0, 4000), by, status: "pending", u: Date.now() };
        });
        /* Buddy can take back a suggestion the person hasn't decided on yet */
        (Array.isArray(box && box.withdrawn) ? box.withdrawn : []).slice(0, 200).forEach((wid) => { const x = merged.inbox[String(wid).slice(0, 80)]; if (x && x.status === "pending") { x.status = "withdrawn"; x.u = Date.now(); } });
        /* 1.26.1: Buddy can tick off a to-do the person finished ("mark X as done"). Each entry is a
           task id, Buddy's own inbox id, or the exact title; or {id|title, at} where at = when the person
           told Buddy. Handled once; the result goes back in the feed's inboxDecisions. */
        (Array.isArray(box && box.completed) ? box.completed : []).slice(0, 200).forEach((c) => {
          const o = c && typeof c === "object" ? c : { id: c }, ref = String(o.id || o.title || "").slice(0, 160).trim(); if (!ref) return;
          const key = ("done:" + ref).slice(0, 80); if (merged.inbox[key]) return;
          const open = (id) => { const v = merged.tasks[id]; return v && !v.del ? id : null; };
          let tid = open(ref) || open("bd-" + ref.replace(/[^\w-]/g, "").slice(0, 60));
          if (!tid) { const lo = ref.toLowerCase(), hits = Object.entries(merged.tasks).filter(([, v]) => v && !v.del && !v.done && String(v.t || "").trim().toLowerCase() === lo); if (hits.length === 1) tid = hits[0][0]; else if (hits.length > 1) { merged.inbox[key] = { kind: "done", ref, task: "", title: "", status: "ambiguous", by: "owner", u: Date.now() }; return; } }
          const pend = merged.inbox[ref.slice(0, 80)];
          if (!tid && pend && pend.status === "pending" && pend.kind === "task") { /* added and finished before it reached the planner: add it ticked */
            tid = "bd-" + ref.replace(/[^\w-]/g, "").slice(0, 60); const pri = pend.priority || "";
            merged.tasks[tid] = { t: pend.title, d: pend.date || MP.api.iso(MP.api.today()), due: pend.due || "", done: false, urg: pri === "high" || pri === "urgent", imp: pri !== "low", c: Date.now(), u: 0 };
            pend.status = "approved"; pend.u = Date.now();
          }
          const at = Date.parse(o.at || "") || 0, x = tid && merged.tasks[tid];
          let st = "not-found";
          if (x && x.done) st = "already-done";
          else if (x && at && (x.u || 0) > at) st = "changed"; /* edited in the planner after the person told Buddy: leave it */
          else if (x) { x.done = true; x.doneAt = Date.now(); x.u = Date.now(); st = "completed"; }
          merged.inbox[key] = { kind: "done", ref, task: tid || "", title: x ? String(x.t || "").slice(0, 160) : "", status: st, by: "owner", u: Date.now() };
        });
      }
    } else if (files["buddy-feed.json"]) { try { await G.deleteFile(files["buddy-feed.json"].id); } catch (e) {} delete pushed["buddy-feed.json"]; }
    return merged;
  };

  G.deleteEverything = async () => {
    const files = await G.listFiles();
    for (const n of Object.keys(files)) await G.deleteFile(files[n].id);
    if (G.folderId) await G.deleteFile(G.folderId);
    G.folderId = null;
  };

  /* ---------- Calendar (only items the person chooses) ---------- */
  G.ensureCal = async () => { if (!G.hasCal || !G.valid()) await G.authorize(true); if (!G.hasCal) throw new Error("Calendar permission was not given."); };
  /* Calendar writes. q = extra query, e.g. "sendUpdates=all&conferenceDataVersion=1" for invites and Meet links. */
  const EVURL = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
  G.calInsert = async (ev, qs) => {
    await G.ensureCal();
    const r = await api(EVURL + (qs ? "?" + qs : ""), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ev) });
    const j = await r.json(); G.lastEv = j; return j.id;
  };
  G.calPatch = async (id, ev, qs) => { await G.ensureCal(); const r = await api(EVURL + "/" + encodeURIComponent(id) + (qs ? "?" + qs : ""), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(ev) }); const j = await r.json(); G.lastEv = j; return j; };
  G.calDelete = async (id, qs) => { await G.ensureCal(); try { await api(EVURL + "/" + encodeURIComponent(id) + (qs ? "?" + qs : ""), { method: "DELETE" }); } catch (e) { if (!/ 410| 404/.test(e.message)) throw e; } };
  /* Calendar reads (1.13): events shown inside the planner. Read-only, never copied to Drive. Never prompts. */
  G.calList = async (calId, timeMin, timeMax) => {
    if (!G.hasCal || !G.valid()) return null;
    const out = []; let page = "";
    for (let n = 0; n < 5; n++) {
      const u = `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calId)}/events?singleEvents=true&orderBy=startTime&maxResults=2500&timeMin=${encodeURIComponent(timeMin)}&timeMax=${encodeURIComponent(timeMax)}&fields=nextPageToken,items(id,status,summary,start,end,htmlLink,location,description,attendees(email,responseStatus,self),hangoutLink,recurringEventId,organizer(self))` + (page ? "&pageToken=" + encodeURIComponent(page) : "");
      const j = await (await api(u)).json(); out.push(...(j.items || [])); if (!j.nextPageToken) break; page = j.nextPageToken;
    }
    return out;
  };
  G.calCalendars = async () => { if (!G.hasList || !G.valid()) return null; const j = await (await api("https://www.googleapis.com/calendar/v3/users/me/calendarList?fields=items(id,summary,primary,backgroundColor)&minAccessRole=reader")).json(); return j.items || []; };

  /* ---------- Opt-in family progress summary (a view-only Google Doc, no entries or mood) ---------- */
  G.writeSummaryDoc = async (html, docId, title) => {
    if (docId) {
      try { await api(`${UPL}/${docId}?uploadType=media`, { method: "PATCH", headers: { "Content-Type": "text/html; charset=UTF-8" }, body: html }); return docId; }
      catch (e) { if (e.reauth) throw e; }
    }
    const f = await G.ensureFolder();
    const bnd = "mp" + Math.random().toString(36).slice(2);
    const meta = JSON.stringify({ name: title, parents: [f], mimeType: "application/vnd.google-apps.document" });
    const r = await api(`${UPL}?uploadType=multipart&fields=id`, { method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + bnd }, body: `--${bnd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bnd}\r\nContent-Type: text/html; charset=UTF-8\r\n\r\n${html}\r\n--${bnd}--` });
    return (await r.json()).id;
  };
  G.shareReader = (fileId, email) => api(`${DRV}/${fileId}/permissions?sendNotificationEmail=true&fields=id`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ type: "user", role: "reader", emailAddress: email }) });
})();
