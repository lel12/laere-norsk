/* LÆRE NORSK v1.2.2 — Offline-first Anki-style PWA (Bokmål -> Latviešu)
 * Security & QoL guarantees:
 * - Zero innerHTML for any word, custom word, or imported data (pure DOM + textContent).
 * - Zero inline styles (CSP style-src 'self' clean via .hidden classes + native <progress>).
 * - Bulletproof atomic backup validation (2 MB cap, strict ID regex, zero prototype pollution).
 * - Direct-tap write-only clipboard copy on Google Translate + sessionStorage search persistence.
 * - Spoiler-free front of card + gentle zero-guilt retention engine (LaereScheduler).
 */
(() => {
  const S = window.LaereScheduler;
  const APP_VERSION = "1.3.2";
  const AUDIO_CACHE_NAME = "laere-norsk-audio-v1";
  const SS_SW_RELOAD_KEY = "laere_norsk_sw_reload_ts_v1";
  const SS_SITTING_KEY = "laere_norsk_sitting_v1";
  const DB_NAME = "NorveguMacibuDB";
  const DB_VERSION = 2;
  const STORE_PROG = "progress";
  const STORE_CUSTOM = "custom_words";
  const LS_PROG_KEY = "norvegu_vardi_progress_v1";
  const LS_CUSTOM_KEY = "laere_norsk_custom_v1";
  const SS_SEARCH_KEY = "laere_norsk_search_q_v1";
  const SS_SCREEN_KEY = "laere_norsk_screen_v1";

  const MAX_BACKUP_BYTES = 2 * 1024 * 1024;
  const MAX_CUSTOM_WORDS = 2000;
  const MAX_WORD_LEN = 140;
  const MAX_EXAMPLE_LEN = 240;
  const SAFE_ID_RE = /^(nb_\d{4}|u_[a-z0-9]{1,24})$/;
  const SAFE_CUSTOM_ID_RE = /^u_[a-z0-9]{1,24}$/;
  const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

  let pack = { pack_version: APP_VERSION, words: [] };
  let customWords = [];
  let progress = Object.create(null);
  let currentMode = "session"; // "session" | "hard" | "known"
  let sessionQueue = [];
  let sessionIdx = 0;
  let browseIdx = 0;
  let activeKey = null;
  let revealed = false;
  let revealGuardUntil = 0;
  let lastUndo = null;
  let actionBusy = false;
  let pendingSwReload = false;
  const audioPlayer = typeof Audio !== "undefined" ? new Audio() : null;
  let expandedDictId = null;
  let filterMineOnly = false;

  // ========================================================= Helpers
  function setHidden(el, isHidden) {
    if (el) el.classList.toggle("hidden", !!isHidden);
  }

  function makeEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  const SVG_NS = "http://www.w3.org/2000/svg";
  const ICON_PATHS = {
    arrow: ["M4 12h16", "M13 5l7 7-7 7"],
    check: ["M4 12.5l5.5 5.5L20 6.5"],
    retry: ["M21 12a9 9 0 1 1-3-6.7L21 8", "M21 3v5h-5"],
    undo: ["M9 14L4 9l5-5", "M4 9h10.5a5.5 5.5 0 0 1 0 11H11"],
  };

  function createIcon(kind) {
    const svg = document.createElementNS(SVG_NS, "svg");
    svg.setAttribute("class", `btn-icon icon-${kind}`);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    for (const d of ICON_PATHS[kind] || []) {
      const p = document.createElementNS(SVG_NS, "path");
      p.setAttribute("d", d);
      svg.appendChild(p);
    }
    return svg;
  }

  function setBtnLabel(btn, text) {
    if (!btn) return;
    const lbl = btn.querySelector(".btn-label");
    if (lbl) lbl.textContent = String(text);
    else btn.textContent = String(text);
  }

  function allWords() {
    return [...pack.words, ...customWords];
  }

  function wordById(id) {
    return pack.words.find((w) => w.id === id) || customWords.find((w) => w.id === id) || null;
  }

  function foldText(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/æ/g, "ae")
      .replace(/ø/g, "o")
      .replace(/å/g, "a")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  function stopAudio() {
    if (!audioPlayer) return;
    try {
      audioPlayer.pause();
      audioPlayer.currentTime = 0;
    } catch {}
  }

  function playAudio(src, rate = 1.0) {
    if (!audioPlayer) return;
    stopAudio();
    audioPlayer.src = src;
    audioPlayer.playbackRate = rate;
    audioPlayer.play().catch(() => {});
  }

  function safeSessionGet(key) {
    try { return sessionStorage.getItem(key) || ""; } catch { return ""; }
  }

  function safeSessionSet(key, val) {
    try {
      if (val) sessionStorage.setItem(key, val);
      else sessionStorage.removeItem(key);
    } catch {}
  }

  // Write-only clipboard helper — MUST be called synchronously inside a user tap!
  function showCopyFeedback(ok, text) {
    const el = document.getElementById("extCopyMsg");
    if (!el) return;
    el.textContent = text;
    el.className = "copy-msg " + (ok ? "ok" : "err");
    setHidden(el, false);
  }

  function copyTextDirect(rawText) {
    const value = String(rawText || "").trim();
    if (!value) return;

    // 1. Primary: Modern write-only Clipboard API called synchronously on tap
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        navigator.clipboard.writeText(value).then(
          () => showCopyFeedback(true, `✓ Nokopēts: “${value}” — ja tulkotājs atveras tukšs, nospied “Ielīmēt”.`),
          () => fallbackExecCopy(value)
        );
        return;
      } catch {
        // Fall through to execCommand fallback
      }
    }
    fallbackExecCopy(value);
  }

  function fallbackExecCopy(value) {
    let copied = false;
    try {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.setAttribute("readonly", "");
      ta.className = "sr-copy-helper";
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      copied = document.execCommand("copy");
      ta.remove();
    } catch {
      copied = false;
    }
    if (copied) {
      showCopyFeedback(true, `✓ Nokopēts: “${value}” — ja tulkotājs atveras tukšs, nospied “Ielīmēt”.`);
    } else {
      showCopyFeedback(false, `Neizdevās automātiski nokopēt — vari pieskarties vārdam “${value}” augstāk un nokopēt manuāli.`);
    }
  }

  // ========================================================= IndexedDB (Authoritative) + Fallback
  function openDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") return reject(new Error("no indexedDB"));
      const timer = setTimeout(() => reject(new Error("indexedDB timeout")), 1800);
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PROG)) db.createObjectStore(STORE_PROG, { keyPath: "id" });
        if (!db.objectStoreNames.contains(STORE_CUSTOM)) db.createObjectStore(STORE_CUSTOM, { keyPath: "id" });
      };
      req.onsuccess = () => { clearTimeout(timer); resolve(req.result); };
      req.onerror = () => { clearTimeout(timer); reject(req.error); };
    });
  }

  function plainProgressCopy(mapObj) {
    const out = {};
    for (const id of Object.keys(mapObj)) {
      if (SAFE_ID_RE.test(id)) out[id] = mapObj[id];
    }
    return out;
  }

  async function loadAllData() {
    const now = Date.now();
    let loadedProg = null;
    let loadedCustom = null;
    try {
      const db = await openDB();
      loadedProg = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_PROG, "readonly");
        const req = tx.objectStore(STORE_PROG).getAll();
        req.onsuccess = () => {
          const map = Object.create(null);
          for (const row of req.result || []) {
            if (row && typeof row.id === "string" && SAFE_ID_RE.test(row.id)) {
              const norm = S.normalizeRecord(row, now);
              if (norm) map[row.id] = norm;
            }
          }
          resolve(map);
        };
        req.onerror = () => reject(req.error);
      });
      loadedCustom = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_CUSTOM, "readonly");
        const req = tx.objectStore(STORE_CUSTOM).getAll();
        req.onsuccess = () => {
          const out = [];
          for (const w of req.result || []) {
            if (w && typeof w.id === "string" && SAFE_CUSTOM_ID_RE.test(w.id) && typeof w.nb === "string" && typeof w.lv === "string") {
              const nb = w.nb.trim().slice(0, MAX_WORD_LEN);
              const lv = w.lv.trim().slice(0, MAX_WORD_LEN);
              if (nb && lv) {
                out.push({
                  id: w.id,
                  category: "Mani vārdi",
                  nb,
                  lv,
                  example_nb: typeof w.example_nb === "string" ? w.example_nb.trim().slice(0, MAX_EXAMPLE_LEN) : "",
                  example_lv: typeof w.example_lv === "string" ? w.example_lv.trim().slice(0, MAX_EXAMPLE_LEN) : "",
                  isCustom: true,
                });
              }
            }
          }
          resolve(out.slice(0, MAX_CUSTOM_WORDS));
        };
        req.onerror = () => reject(req.error);
      });
    } catch {
      loadedProg = Object.create(null);
      try {
        const rawP = JSON.parse(localStorage.getItem(LS_PROG_KEY) || "{}") || {};
        if (rawP && typeof rawP === "object" && !Array.isArray(rawP)) {
          for (const id of Object.keys(rawP)) {
            if (SAFE_ID_RE.test(id)) {
              const norm = S.normalizeRecord(rawP[id], now);
              if (norm) loadedProg[id] = norm;
            }
          }
        }
      } catch {}
      loadedCustom = [];
      try {
        const rawC = JSON.parse(localStorage.getItem(LS_CUSTOM_KEY) || "[]") || [];
        if (Array.isArray(rawC)) {
          for (const w of rawC.slice(0, MAX_CUSTOM_WORDS)) {
            if (w && typeof w.id === "string" && SAFE_CUSTOM_ID_RE.test(w.id) && typeof w.nb === "string" && typeof w.lv === "string") {
              const nb = w.nb.trim().slice(0, MAX_WORD_LEN);
              const lv = w.lv.trim().slice(0, MAX_WORD_LEN);
              if (nb && lv) {
                loadedCustom.push({
                  id: w.id,
                  category: "Mani vārdi",
                  nb,
                  lv,
                  example_nb: typeof w.example_nb === "string" ? w.example_nb.trim().slice(0, MAX_EXAMPLE_LEN) : "",
                  example_lv: typeof w.example_lv === "string" ? w.example_lv.trim().slice(0, MAX_EXAMPLE_LEN) : "",
                  isCustom: true,
                });
              }
            }
          }
        }
      } catch {}
    }
    return { progress: loadedProg || Object.create(null), customWords: loadedCustom || [] };
  }

  async function saveProgressRecord(id, rec) {
    if (!SAFE_ID_RE.test(id)) return;
    if (!rec) delete progress[id];
    else progress[id] = rec;
    try { localStorage.setItem(LS_PROG_KEY, JSON.stringify(plainProgressCopy(progress))); } catch {}
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_PROG, "readwrite");
        const st = tx.objectStore(STORE_PROG);
        if (!rec) st.delete(id);
        else st.put({ id, ...rec });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {}
  }

  async function saveCustomWord(wordObj) {
    if (!wordObj || !SAFE_CUSTOM_ID_RE.test(wordObj.id)) return;
    const idx = customWords.findIndex((w) => w.id === wordObj.id);
    if (idx >= 0) customWords[idx] = wordObj;
    else customWords.push(wordObj);
    try { localStorage.setItem(LS_CUSTOM_KEY, JSON.stringify(customWords)); } catch {}
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_CUSTOM, "readwrite");
        tx.objectStore(STORE_CUSTOM).put(wordObj);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {}
  }

  async function deleteCustomWord(id) {
    if (!SAFE_CUSTOM_ID_RE.test(id)) return;
    customWords = customWords.filter((w) => w.id !== id);
    delete progress[id];
    try {
      localStorage.setItem(LS_CUSTOM_KEY, JSON.stringify(customWords));
      localStorage.setItem(LS_PROG_KEY, JSON.stringify(plainProgressCopy(progress)));
    } catch {}
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_CUSTOM, STORE_PROG], "readwrite");
        tx.objectStore(STORE_CUSTOM).delete(id);
        tx.objectStore(STORE_PROG).delete(id);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {}
  }

  // ========================================================= Strict Atomic Backup Validation
  function hasForbiddenJsonKeys(rawText) {
    return /"(__proto__|constructor|prototype)"\s*:/.test(rawText);
  }

  function validateBackupText(rawText) {
    if (typeof rawText !== "string" || rawText.length === 0) {
      return { ok: false, error: "Kopijas fails ir tukšs." };
    }
    if (rawText.length > MAX_BACKUP_BYTES) {
      return { ok: false, error: "Kopijas fails ir pārāk liels (maksimums 2 MB)." };
    }
    if (hasForbiddenJsonKeys(rawText)) {
      return { ok: false, error: "Kopijas fails satur neatļautus laukus un netika ielādēts." };
    }

    let data;
    try {
      data = JSON.parse(rawText);
    } catch {
      return { ok: false, error: "Neizdevās nolasīt kopijas failu (nav derīgs JSON)." };
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return { ok: false, error: "Šis fails nav derīga progresa kopija." };
    }
    if (!data.progress || typeof data.progress !== "object" || Array.isArray(data.progress)) {
      return { ok: false, error: "Kopijas failā trūkst derīgu progresa datu." };
    }

    const now = Date.now();
    const cleanP = Object.create(null);
    const progKeys = Object.keys(data.progress);
    if (progKeys.length > 10000) {
      return { ok: false, error: "Kopijas failā ir pārāk daudz ierakstu." };
    }
    for (const id of progKeys) {
      if (FORBIDDEN_KEYS.has(id) || !SAFE_ID_RE.test(id)) {
        return { ok: false, error: "Kopijas fails satur nederīgu vārda identifikatoru." };
      }
      const norm = S.normalizeRecord(data.progress[id], now);
      if (!norm) {
        return { ok: false, error: "Kopijas fails satur bojātu progresa ierakstu." };
      }
      cleanP[id] = norm;
    }

    let cleanC = null;
    if (data.custom_words !== undefined) {
      if (!Array.isArray(data.custom_words)) {
        return { ok: false, error: "Kopijas faila paša vārdu saraksts ir bojāts." };
      }
      if (data.custom_words.length > MAX_CUSTOM_WORDS) {
        return { ok: false, error: "Kopijas failā ir pārāk daudz paša pievienoto vārdu." };
      }
      cleanC = [];
      for (const w of data.custom_words) {
        if (!w || typeof w !== "object" || Array.isArray(w)) {
          return { ok: false, error: "Kopijas failā atrasts nederīgs vārda ieraksts." };
        }
        if (typeof w.id !== "string" || !SAFE_CUSTOM_ID_RE.test(w.id)) {
          return { ok: false, error: "Kopijas failā atrasts nederīgs paša vārda ID." };
        }
        if (typeof w.nb !== "string" || typeof w.lv !== "string") {
          return { ok: false, error: "Kopijas failā vārdam trūkst teksta." };
        }
        const nb = w.nb.trim();
        const lv = w.lv.trim();
        const exNb = typeof w.example_nb === "string" ? w.example_nb.trim() : "";
        const exLv = typeof w.example_lv === "string" ? w.example_lv.trim() : "";
        if (!nb || !lv || nb.length > MAX_WORD_LEN || lv.length > MAX_WORD_LEN || exNb.length > MAX_EXAMPLE_LEN || exLv.length > MAX_EXAMPLE_LEN) {
          return { ok: false, error: "Kopijas failā ir pārāk garš vai tukšs vārds." };
        }
        cleanC.push({
          id: w.id,
          category: "Mani vārdi",
          nb,
          lv,
          example_nb: exNb,
          example_lv: exLv,
          isCustom: true,
        });
      }
    }

    return { ok: true, cleanP, cleanC };
  }

  async function commitValidatedBackup(cleanP, cleanC) {
    // Write to IndexedDB atomically in ONE transaction before updating live state
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const stores = cleanC !== null ? [STORE_PROG, STORE_CUSTOM] : [STORE_PROG];
        const tx = db.transaction(stores, "readwrite");
        const sp = tx.objectStore(STORE_PROG);
        sp.clear();
        for (const id of Object.keys(cleanP)) sp.put({ id, ...cleanP[id] });
        if (cleanC !== null) {
          const sc = tx.objectStore(STORE_CUSTOM);
          sc.clear();
          for (const cw of cleanC) sc.put(cw);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {}

    progress = cleanP;
    if (cleanC !== null) customWords = cleanC;
    try {
      localStorage.setItem(LS_PROG_KEY, JSON.stringify(plainProgressCopy(progress)));
      if (cleanC !== null) localStorage.setItem(LS_CUSTOM_KEY, JSON.stringify(customWords));
    } catch {}

    return {
      progCount: Object.keys(cleanP).length,
      customCount: cleanC !== null ? cleanC.length : 0,
    };
  }

  async function restoreBackupData(rawProg, rawCustom) {
    const payload = { progress: rawProg };
    if (rawCustom !== undefined) payload.custom_words = rawCustom;
    const v = validateBackupText(JSON.stringify(payload));
    if (!v.ok) throw new Error(v.error);
    return commitValidatedBackup(v.cleanP, v.cleanC);
  }

  async function importBackupText(rawText) {
    const v = validateBackupText(rawText);
    if (!v.ok) return { ok: false, error: v.error };
    const res = await commitValidatedBackup(v.cleanP, v.cleanC);
    if (!restoreSittingState()) startNewSession();
    renderLearn();
    renderSearch();
    return { ok: true, ...res };
  }

  // ========================================================= Session, Undo & Browse Logic
  function saveSittingState() {
    try {
      sessionStorage.setItem(SS_SITTING_KEY, JSON.stringify({ queue: sessionQueue, idx: sessionIdx }));
    } catch {}
  }

  function restoreSittingState() {
    try {
      const raw = JSON.parse(sessionStorage.getItem(SS_SITTING_KEY) || "null");
      if (!raw || !Array.isArray(raw.queue) || raw.queue.length === 0) return false;
      const validIds = new Set(allWords().map((w) => w.id));
      const cleanQ = raw.queue.filter((x) => x && typeof x.id === "string" && validIds.has(x.id));
      if (cleanQ.length === 0) return false;
      const idx = Number.isInteger(raw.idx) && raw.idx >= 0 ? Math.min(raw.idx, cleanQ.length) : 0;
      sessionQueue = cleanQ.map((x) => ({
        id: x.id,
        kind: ["new", "hard", "review", "retry"].includes(x.kind) ? x.kind : "new",
        isSessionRetry: !!x.isSessionRetry,
      }));
      sessionIdx = idx;
      activeKey = null;
      revealed = false;
      return true;
    } catch {
      return false;
    }
  }

  function startNewSession() {
    stopAudio();
    // Fresh seeded mix per sitting so every new sitting feels varied across topics!
    const sittingSeed = (Date.now() ^ (Object.keys(progress).length * 2654435761)) >>> 0;
    sessionQueue = S.buildSessionQueue(allWords(), progress, Date.now(), { maxCards: 10, seed: sittingSeed });
    sessionIdx = 0;
    activeKey = null;
    revealed = false;
    lastUndo = null;
    saveSittingState();
  }

  function captureUndoSnapshot(wordId, wasGraded) {
    const prevRec = progress[wordId] ? { ...progress[wordId] } : null;
    return {
      mode: currentMode,
      wordId,
      wasGraded: !!wasGraded,
      prevRecord: prevRec,
      prevQueue: sessionQueue.map((x) => ({ ...x })),
      prevSessionIdx: sessionIdx,
      prevBrowseIdx: browseIdx,
      wasRevealed: revealed,
    };
  }

  function setStudyButtonsDisabled(disabled) {
    ["btnKnown", "btnHard", "btnNext", "btnSkipPre", "btnUndo", "btnUndoEmpty"].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.disabled = !!disabled;
    });
  }

  async function performUndo() {
    if (!lastUndo || actionBusy) return;
    actionBusy = true;
    setStudyButtonsDisabled(true);
    stopAudio();
    const snap = lastUndo;
    lastUndo = null;
    try {
      if (snap.wasGraded) {
        await saveProgressRecord(snap.wordId, snap.prevRecord);
      }
      currentMode = snap.mode;
      sessionQueue = snap.prevQueue.map((x) => ({ ...x }));
      sessionIdx = snap.prevSessionIdx;
      browseIdx = snap.prevBrowseIdx;
      activeKey = `${currentMode}:${currentMode === "session" ? sessionIdx : browseIdx}:${snap.wordId}`;
      revealed = snap.wasRevealed;
      saveSittingState();
      renderLearn();
      renderSearch();
    } finally {
      actionBusy = false;
      setStudyButtonsDisabled(false);
    }
  }

  function browseList(mode) {
    return allWords().filter((w) => {
      const st = progress[w.id] ? progress[w.id].status : null;
      return mode === "hard" ? st === "hard" : st === "known";
    });
  }

  function updateCounts() {
    const words = allWords();
    let nHard = 0, nKnown = 0;
    for (const w of words) {
      const st = progress[w.id] ? progress[w.id].status : null;
      if (st === "hard") nHard += 1;
      else if (st === "known") nKnown += 1;
    }
    document.getElementById("cnt-hard").textContent = String(nHard);
    document.getElementById("cnt-known").textContent = String(nKnown);
    document.getElementById("cnt-custom").textContent = String(customWords.length);
    document.getElementById("statKnown").textContent = String(nKnown);
    document.getElementById("statHard").textContent = String(nHard);
    document.getElementById("statTotal").textContent = String(words.length);
    const packInfo = document.getElementById("packInfo");
    if (packInfo && pack.words) {
      packInfo.textContent = `LÆRE NORSK v${APP_VERSION} • ${pack.words.length} pārbaudīti vārdi + ${customWords.length} savi vārdi • Balss: ${pack.voice || ""}`;
    }
  }

  function renderLearn() {
    updateCounts();
    ["session", "hard", "known"].forEach((m) => {
      document.getElementById(`mode-${m}`).classList.toggle("active", currentMode === m);
    });

    const cardEl = document.getElementById("learnCard");
    const preEl = document.getElementById("preRevealActions");
    const postEl = document.getElementById("postRevealActions");
    const emptyEl = document.getElementById("learnEmpty");
    const mount = document.getElementById("answerMount");
    const progRow = document.getElementById("sessionProgressRow");
    const progText = document.getElementById("sessionProgressText");
    const progBar = document.getElementById("sessionProgress");
    const btnUndo = document.getElementById("btnUndo");
    const btnUndoEmpty = document.getElementById("btnUndoEmpty");

    const canUndoHere = !!(lastUndo && lastUndo.mode === currentMode);
    if (btnUndo) {
      setHidden(btnUndo, !canUndoHere);
      btnUndo.disabled = actionBusy || !canUndoHere;
      btnUndo.onclick = performUndo;
    }
    if (btnUndoEmpty) {
      setHidden(btnUndoEmpty, !canUndoHere);
      btnUndoEmpty.disabled = actionBusy || !canUndoHere;
      btnUndoEmpty.onclick = performUndo;
    }

    let item = null;
    if (currentMode === "session") {
      if (sessionIdx < sessionQueue.length) {
        const entry = sessionQueue[sessionIdx];
        const w = wordById(entry.id);
        if (w) {
          item = {
            word: w,
            kind: entry.kind,
            isSessionRetry: !!entry.isSessionRetry,
            posText: `${sessionIdx + 1} / ${sessionQueue.length}`,
          };
        }
      }
    } else {
      const list = browseList(currentMode);
      if (list.length) {
        if (browseIdx >= list.length) browseIdx = 0;
        const w = list[browseIdx];
        item = { word: w, kind: currentMode, isSessionRetry: false, posText: `${browseIdx + 1} / ${list.length}` };
      }
    }

    if (!item) {
      activeKey = null;
      revealed = false;
      mount.replaceChildren();
      setHidden(progRow, true);
      setHidden(cardEl, true);
      setHidden(preEl, true);
      setHidden(postEl, true);
      setHidden(emptyEl, false);

      const btnCont = document.getElementById("btnContinueSession");
      if (currentMode === "session") {
        const nextCheck = S.buildSessionQueue(allWords(), progress, Date.now(), { maxCards: 10 });
        if (nextCheck.length > 0) {
          document.getElementById("emptyTitle").textContent = "Lieliski! Šī nelielā daļa pabeigta.";
          document.getElementById("emptyDesc").textContent = "Mācies savā tempā — kad vēlies, vari turpināt ar nākamajiem vārdiem.";
          setBtnLabel(btnCont, `Turpināt (nākamie ${nextCheck.length} vārdi)`);
          btnCont.onclick = () => { startNewSession(); renderLearn(); };
        } else {
          document.getElementById("emptyTitle").textContent = "Šodien viss mierīgi apskatīts!";
          document.getElementById("emptyDesc").textContent = "Visi vārdi atgriezīsies īstajā laikā. Vari arī apskatīt zināmos vārdus vai vārdnīcu.";
          setBtnLabel(btnCont, "Apskatīt zināmos vārdus");
          btnCont.onclick = () => { currentMode = "known"; browseIdx = 0; renderLearn(); };
        }
      } else if (currentMode === "hard") {
        document.getElementById("emptyTitle").textContent = "Šobrīd nav neviena grūta vārda!";
        document.getElementById("emptyDesc").textContent = "Mācies savā tempā — bez steigas.";
        setBtnLabel(btnCont, "Atpakaļ uz mācīšanos");
        btnCont.onclick = () => { currentMode = "session"; startNewSession(); renderLearn(); };
      } else {
        document.getElementById("emptyTitle").textContent = "Vēl nav atzīmētu zināmo vārdu.";
        document.getElementById("emptyDesc").textContent = "Atzīmē pirmo vārdu ar Zinu, un tas parādīsies šeit.";
        setBtnLabel(btnCont, "Sākt mācīties");
        btnCont.onclick = () => { currentMode = "session"; startNewSession(); renderLearn(); };
      }
      return;
    }

    const w = item.word;
    const slotKey = `${currentMode}:${currentMode === "session" ? sessionIdx : browseIdx}:${w.id}`;
    if (slotKey !== activeKey) {
      activeKey = slotKey;
      revealed = false;
      try { window.scrollTo({ top: 0, behavior: "instant" }); } catch {}
    }

    if (currentMode === "session" && sessionQueue.length > 0) {
      setHidden(progRow, false);
      setHidden(progText, false);
      setHidden(progBar, false);
      progText.textContent = `Šodien: ${sessionIdx + 1} no ${sessionQueue.length}`;
      progBar.max = sessionQueue.length;
      progBar.value = sessionIdx + 1;
    } else if (canUndoHere) {
      setHidden(progRow, false);
      setHidden(progText, true);
      setHidden(progBar, true);
    } else {
      setHidden(progRow, true);
    }

    setHidden(cardEl, false);
    setHidden(emptyEl, true);

    // Front of card: ONLY Norwegian word + normal/slow audio (ZERO spoilers!)
    document.getElementById("cardTopic").textContent = w.category;
    document.getElementById("cardPos").textContent = item.posText;
    document.getElementById("cardNb").textContent = w.nb;

    const kindPill = document.getElementById("cardKindPill");
    if (item.kind === "review") {
      kindPill.textContent = "Atkārtojums";
      kindPill.className = "kind-pill";
      setHidden(kindPill, false);
    } else if (item.kind === "retry") {
      kindPill.textContent = "Atkārtosim vēlreiz";
      kindPill.className = "kind-pill hard";
      setHidden(kindPill, false);
    } else if (item.kind === "hard" && currentMode === "session") {
      kindPill.textContent = "Grūtais vārds";
      kindPill.className = "kind-pill hard";
      setHidden(kindPill, false);
    } else {
      setHidden(kindPill, true);
    }

    const audioRow = document.getElementById("wordAudioRow");
    if (w.isCustom) {
      setHidden(audioRow, true);
    } else {
      setHidden(audioRow, false);
      document.getElementById("btnPlayWord").onclick = () => playAudio(`./audio/${w.id}_word.mp3`, 1.0);
      document.getElementById("btnPlaySlow").onclick = () => playAudio(`./audio/${w.id}_word.mp3`, 0.75);
    }

    // CRITICAL ACTIVE-RECALL & SECURITY GUARANTEE:
    // Pure DOM nodes (textContent only, ZERO innerHTML), created ONLY after revealed === true!
    mount.replaceChildren();
    if (!revealed) {
      setHidden(preEl, false);
      setHidden(postEl, true);
    } else {
      const st = progress[w.id] ? progress[w.id].status : null;
      const wrap = makeEl("div", "answer-reveal");

      const lvBox = makeEl("div", "lv-box");
      lvBox.appendChild(makeEl("div", "lv-label", "Atbilde latviski"));
      lvBox.appendChild(makeEl("div", "lv-word", w.lv));
      if (st === "known") {
        lvBox.appendChild(makeEl("span", "status-badge known", "✓ Atzīmēts: Zinu"));
      } else if (st === "hard") {
        lvBox.appendChild(makeEl("span", "status-badge hard", "☆ Atzīmēts: Vēl grūti"));
      }
      wrap.appendChild(lvBox);

      if (w.example_nb) {
        const exBox = makeEl("div", "example-box");
        exBox.appendChild(makeEl("div", "lv-label", "Piemērs teikumā"));
        exBox.appendChild(makeEl("p", "example-nb", w.example_nb));
        if (w.example_lv) {
          exBox.appendChild(makeEl("p", "example-lv", w.example_lv));
        }
        if (!w.isCustom) {
          const sentBtn = makeEl("button", "btn btn-sent-audio", "🔊 Klausīties teikumu");
          sentBtn.id = "btnPlaySent";
          sentBtn.type = "button";
          sentBtn.onclick = () => playAudio(`./audio/${w.id}_sent.mp3`, 1.0);
          exBox.appendChild(sentBtn);
        }
        wrap.appendChild(exBox);
      }

      mount.appendChild(wrap);
      setHidden(preEl, true);
      setHidden(postEl, false);
    }

    document.getElementById("btnReveal").onclick = () => {
      revealed = true;
      revealGuardUntil = Date.now() + 380; // Prevent accidental mobile double-tap from immediately grading the revealed card
      renderLearn();
    };

    const advance = () => {
      if (actionBusy) return;
      stopAudio();
      lastUndo = captureUndoSnapshot(w.id, false);
      revealed = false;
      activeKey = null;
      if (currentMode === "session") {
        sessionIdx += 1;
        saveSittingState();
      } else {
        browseIdx = (browseIdx + 1) % Math.max(1, browseList(currentMode).length);
      }
      renderLearn();
      flushPendingSwReload();
    };

    document.getElementById("btnSkipPre").onclick = advance;
    document.getElementById("btnNext").onclick = advance;

    document.getElementById("btnKnown").onclick = async (e) => {
      if (actionBusy || (e && e.isTrusted && Date.now() < revealGuardUntil)) return;
      actionBusy = true;
      setStudyButtonsDisabled(true);
      stopAudio();
      const snap = captureUndoSnapshot(w.id, true);
      try {
        const nextRec = S.rateWord(progress[w.id], "known", Date.now(), { isSessionRetry: item.isSessionRetry });
        await saveProgressRecord(w.id, nextRec);
        lastUndo = snap;
        if (currentMode === "session") {
          sessionIdx += 1;
          saveSittingState();
        }
        revealed = false;
        activeKey = null;
        renderLearn();
        renderSearch();
        flushPendingSwReload();
      } finally {
        actionBusy = false;
        setStudyButtonsDisabled(false);
      }
    };

    document.getElementById("btnHard").onclick = async (e) => {
      if (actionBusy || (e && e.isTrusted && Date.now() < revealGuardUntil)) return;
      actionBusy = true;
      setStudyButtonsDisabled(true);
      stopAudio();
      const snap = captureUndoSnapshot(w.id, true);
      try {
        const nextRec = S.rateWord(progress[w.id], "hard", Date.now(), { isSessionRetry: item.isSessionRetry });
        await saveProgressRecord(w.id, nextRec);
        lastUndo = snap;
        if (currentMode === "session") {
          sessionQueue = S.insertSameSessionRetry(sessionQueue, sessionIdx, w.id);
          sessionIdx += 1;
          saveSittingState();
        } else {
          browseIdx = (browseIdx + 1) % Math.max(1, browseList(currentMode).length);
        }
        revealed = false;
        activeKey = null;
        renderLearn();
        renderSearch();
        flushPendingSwReload();
      } finally {
        actionBusy = false;
        setStudyButtonsDisabled(false);
      }
    };
  }

  // ========================================================= Dictionary / Search + Custom Words
  function openAddWordPanel(prefillWord) {
    const panel = document.getElementById("addWordPanel");
    const cMsg = document.getElementById("customMsg");
    const nbInput = document.getElementById("customNb");
    const lvInput = document.getElementById("customLv");

    setHidden(panel, false);
    cMsg.className = "backup-msg";
    cMsg.textContent = "";

    const wordToFill = String(prefillWord || document.getElementById("searchInput").value || "").trim();
    if (wordToFill) {
      nbInput.value = wordToFill.slice(0, MAX_WORD_LEN);
      lvInput.focus();
    } else {
      nbInput.focus();
    }
  }

  function renderSearch() {
    updateCounts();
    const qRaw = document.getElementById("searchInput").value.trim();
    safeSessionSet(SS_SEARCH_KEY, qRaw);
    const qFold = foldText(qRaw);

    document.getElementById("btnFilterMine").classList.toggle("active", filterMineOnly);
    const pool = filterMineOnly ? customWords : allWords();
    const matches = !qFold
      ? pool
      : pool.filter((w) => foldText(`${w.nb} ${w.lv} ${w.example_nb || ""} ${w.example_lv || ""} ${w.category}`).includes(qFold));

    // Google Translate QoL lookup bar (appears whenever 2+ chars typed)
    const extBox = document.getElementById("extLookupBox");
    const copyMsg = document.getElementById("extCopyMsg");
    if (qRaw.length >= 2) {
      document.getElementById("extQueryLabel").textContent = qRaw;
      const enc = encodeURIComponent(qRaw);
      const linkEl = document.getElementById("linkGTrans");
      linkEl.href = `https://translate.google.com/?sl=no&tl=lv&text=${enc}&op=translate`;
      // Synchronous write-only clipboard copy inside the direct tap gesture!
      linkEl.onclick = () => {
        copyTextDirect(qRaw);
      };
      const linkLvNo = document.getElementById("linkGTransLvNo");
      if (linkLvNo) {
        linkLvNo.href = `https://translate.google.com/?sl=lv&tl=no&text=${enc}&op=translate`;
        linkLvNo.onclick = () => {
          copyTextDirect(qRaw);
        };
      }
      document.getElementById("btnCopyQuery").onclick = () => copyTextDirect(qRaw);
      document.getElementById("btnQuickAdd").onclick = () => openAddWordPanel(qRaw);
      setHidden(extBox, false);
    } else {
      setHidden(extBox, true);
      if (copyMsg) setHidden(copyMsg, true);
    }

    document.getElementById("searchCount").textContent = filterMineOnly
      ? `Mani pievienotie vārdi: ${matches.length}`
      : `Atrasti vārdi: ${matches.length} no ${pool.length}`;

    const listEl = document.getElementById("dictList");
    listEl.replaceChildren();

    for (const w of matches) {
      const st = progress[w.id] ? progress[w.id].status : null;
      const div = makeEl("div", "dict-item");
      const tag = st === "known" ? " ✓" : st === "hard" ? " ☆" : "";

      const head = makeEl("div", "dict-head");
      const nbSpan = makeEl("span", "dict-nb", `${w.nb}${tag}`);
      if (w.isCustom) {
        nbSpan.appendChild(makeEl("span", "kind-pill mine-badge", "Mans vārds"));
      }
      const lvSpan = makeEl("span", "dict-lv", w.lv);
      head.appendChild(nbSpan);
      head.appendChild(lvSpan);
      head.onclick = () => {
        expandedDictId = expandedDictId === w.id ? null : w.id;
        renderSearch();
      };
      div.appendChild(head);

      if (expandedDictId === w.id) {
        const det = makeEl("div", "dict-details");
        if (w.example_nb) det.appendChild(makeEl("p", "example-nb", w.example_nb));
        if (w.example_lv) det.appendChild(makeEl("p", "example-lv", w.example_lv));

        if (!w.isCustom) {
          const aRow = makeEl("div", "audio-row");
          const bw = makeEl("button", "btn btn-audio", "🔊 Vārds");
          bw.type = "button";
          bw.onclick = () => playAudio(`./audio/${w.id}_word.mp3`, 1.0);
          const bs = makeEl("button", "btn btn-slow", "🔊 Teikums");
          bs.type = "button";
          bs.onclick = () => playAudio(`./audio/${w.id}_sent.mp3`, 1.0);
          aRow.appendChild(bw);
          aRow.appendChild(bs);
          det.appendChild(aRow);
        } else {
          det.appendChild(makeEl("p", "calm-note custom-no-audio-note", "Paša pievienots vārds (bez audio ieraksta)."));
        }

        const actGrid = makeEl("div", "action-grid");
        const bKnown = makeEl("button", "btn btn-known");
        bKnown.type = "button";
        bKnown.appendChild(createIcon("check"));
        bKnown.appendChild(makeEl("span", "btn-label", "Zinu"));
        bKnown.onclick = async () => {
          await saveProgressRecord(w.id, S.rateWord(progress[w.id], "known", Date.now()));
          renderLearn();
          renderSearch();
        };
        const bHard = makeEl("button", "btn btn-hard");
        bHard.type = "button";
        bHard.appendChild(createIcon("retry"));
        bHard.appendChild(makeEl("span", "btn-label", "Vēl grūti"));
        bHard.onclick = async () => {
          await saveProgressRecord(w.id, S.rateWord(progress[w.id], "hard", Date.now()));
          renderLearn();
          renderSearch();
        };
        actGrid.appendChild(bKnown);
        actGrid.appendChild(bHard);

        if (w.isCustom) {
          const bDel = makeEl("button", "btn btn-danger-soft btn-full", "Dzēst šo vārdu");
          bDel.type = "button";
          bDel.onclick = async () => {
            await deleteCustomWord(w.id);
            expandedDictId = null;
            startNewSession();
            renderLearn();
            renderSearch();
          };
          actGrid.appendChild(bDel);
        }
        det.appendChild(actGrid);
        div.appendChild(det);
      }
      listEl.appendChild(div);
    }
  }

  // ========================================================= Backup Export & Restore
  function showBackupMsg(text, isOk) {
    const el = document.getElementById("backupMsg");
    el.textContent = text;
    el.className = "backup-msg " + (isOk ? "ok" : "err");
  }

  function exportBackup() {
    const payload = {
      app: "laere-norsk-lv",
      schema_version: 2,
      pack_version: pack.pack_version || APP_VERSION,
      exported_at: new Date().toISOString(),
      progress: plainProgressCopy(progress),
      custom_words: customWords,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `laere-norsk-kopija-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showBackupMsg(`Kopija saglabāta! (${Object.keys(progress).length} vārdu progress, ${customWords.length} savi vārdi)`, true);
  }

  async function importBackupFile(file) {
    if (!file) return;
    if (file.size > MAX_BACKUP_BYTES) {
      showBackupMsg("Kopijas fails ir pārāk liels (maksimums 2 MB). Esošais progress netika mainīts.", false);
      return;
    }
    try {
      const rawText = await file.text();
      const res = await importBackupText(rawText);
      if (!res.ok) {
        showBackupMsg(`${res.error} Esošais progress netika mainīts.`, false);
        return;
      }
      showBackupMsg(
        `Kopija atjaunota! (${res.progCount} vārdu progress${res.customCount ? `, ${res.customCount} savi vārdi` : ""})`,
        true
      );
    } catch {
      showBackupMsg("Neizdevās nolasīt kopijas failu. Esošais progress netika mainīts.", false);
    }
  }

  // ========================================================= Navigation & Offline SW
  function showScreen(name) {
    stopAudio();
    const valid = ["learn", "search", "backup"].includes(name) ? name : "learn";
    safeSessionSet(SS_SCREEN_KEY, valid);
    ["learn", "search", "backup"].forEach((s) => {
      document.getElementById(`screen-${s}`).classList.toggle("active", s === valid);
      document.getElementById(`nav-${s}`).classList.toggle("active", s === valid);
    });
    if (valid === "search") renderSearch();
    if (valid === "backup") updateCounts();
  }

  function safeOneShotReload() {
    try {
      const lastTs = parseInt(sessionStorage.getItem(SS_SW_RELOAD_KEY) || "0", 10);
      if (Date.now() - lastTs < 15000) return; // Guard against reload loops
      sessionStorage.setItem(SS_SW_RELOAD_KEY, String(Date.now()));
    } catch {}
    window.location.reload();
  }

  function flushPendingSwReload() {
    if (pendingSwReload && !revealed) {
      pendingSwReload = false;
      safeOneShotReload();
    }
  }

  async function verifyOfflineCacheReady() {
    const pill = document.getElementById("offlineStatus");
    if (!("caches" in window)) return;
    try {
      const totalNeeded = pack.words.length * 2;
      if (totalNeeded <= 0) return;
      const audioCache = await caches.open(AUDIO_CACHE_NAME);
      const cachedReqs = await audioCache.keys();
      const mp3Count = cachedReqs.filter((r) => r.url.endsWith(".mp3")).length;
      if (mp3Count >= totalNeeded) pill.textContent = "Bezsaistē gatavs ✓";
      else pill.textContent = `Sagatavo bezsaisti (${mp3Count}/${totalNeeded})...`;
    } catch {}
  }

  async function registerOfflineSW() {
    const pill = document.getElementById("offlineStatus");
    if (!("serviceWorker" in navigator)) {
      pill.textContent = "Bezsaistes režīms";
      return;
    }

    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController) return; // Never reload on very first install
      if (revealed) {
        pendingSwReload = true; // Never interrupt mid-card answer!
      } else {
        safeOneShotReload();
      }
    });

    navigator.serviceWorker.addEventListener("message", (ev) => {
      const d = ev.data || {};
      if (d.type === "CACHE_PROGRESS") pill.textContent = `Sagatavo bezsaisti (${d.done}/${d.total})...`;
      else if (d.type === "CACHE_READY") pill.textContent = "Bezsaistē gatavs ✓";
    });

    try {
      const reg = await navigator.serviceWorker.register("./sw.js", { updateViaCache: "none" });
      let lastCheck = 0;
      const checkUpdate = () => {
        const now = Date.now();
        if (now - lastCheck < 30000) return;
        lastCheck = now;
        reg.update().catch(() => {});
      };
      checkUpdate();
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") checkUpdate();
      });
      window.addEventListener("focus", checkUpdate);
      window.addEventListener("pageshow", checkUpdate);

      await navigator.serviceWorker.ready;
      await verifyOfflineCacheReady();
      const activeSw = reg.active || navigator.serviceWorker.controller;
      if (activeSw) activeSw.postMessage({ type: "FILL_MISSING_AUDIO" });
    } catch {
      pill.textContent = "Darbojas lokāli";
    }
  }

  async function init() {
    window.__NORWEGIAN_APP__ = {
      version: APP_VERSION,
      isRevealed: () => revealed,
      canUndo: () => !!lastUndo,
      getProgress: () => plainProgressCopy(progress),
      getCustomWords: () => [...customWords],
      getSession: () => [...sessionQueue],
      getSessionIdx: () => sessionIdx,
      getAudioState: () => ({
        paused: !audioPlayer || audioPlayer.paused,
        currentTime: audioPlayer ? audioPlayer.currentTime : 0,
        src: audioPlayer ? audioPlayer.src : "",
      }),
      restoreBackupData,
      importBackupText,
      validateBackupText,
      foldText,
    };

    // Ask Android Chrome to keep local learning progress persistent when storage is tight
    if (navigator.storage && typeof navigator.storage.persist === "function") {
      navigator.storage.persist().catch(() => {});
    }

    const res = await fetch("./words.json");
    pack = await res.json();
    const loaded = await loadAllData();
    progress = loaded.progress;
    customWords = loaded.customWords;

    ["session", "hard", "known"].forEach((m) => {
      document.getElementById(`mode-${m}`).onclick = () => {
        stopAudio();
        lastUndo = null;
        currentMode = m;
        if (m === "session") startNewSession();
        else browseIdx = 0;
        activeKey = null;
        revealed = false;
        renderLearn();
      };
    });

    document.getElementById("nav-learn").onclick = () => showScreen("learn");
    document.getElementById("nav-search").onclick = () => showScreen("search");
    document.getElementById("nav-backup").onclick = () => showScreen("backup");

    const searchInput = document.getElementById("searchInput");
    searchInput.addEventListener("input", () => {
      setHidden(document.getElementById("extCopyMsg"), true);
      renderSearch();
    });
    document.getElementById("btnClearSearch").onclick = () => {
      searchInput.value = "";
      safeSessionSet(SS_SEARCH_KEY, "");
      setHidden(document.getElementById("extCopyMsg"), true);
      renderSearch();
    };

    // Custom word form handlers
    const panel = document.getElementById("addWordPanel");
    const cMsg = document.getElementById("customMsg");
    document.getElementById("btnOpenAdd").onclick = () => {
      if (panel.classList.contains("hidden")) openAddWordPanel();
      else setHidden(panel, true);
    };
    document.getElementById("btnCancelCustom").onclick = () => {
      setHidden(panel, true);
    };
    document.getElementById("btnSaveCustom").onclick = async () => {
      const nb = document.getElementById("customNb").value.trim().slice(0, MAX_WORD_LEN);
      const lv = document.getElementById("customLv").value.trim().slice(0, MAX_WORD_LEN);
      const ex = document.getElementById("customEx").value.trim().slice(0, MAX_EXAMPLE_LEN);
      if (!nb || !lv) {
        cMsg.textContent = "Lūdzu ieraksti gan norvēģu vārdu, gan nozīmi latviski.";
        cMsg.className = "backup-msg err";
        return;
      }
      if (customWords.length >= MAX_CUSTOM_WORDS) {
        cMsg.textContent = "Sasniegts maksimālais paša pievienoto vārdu skaits.";
        cMsg.className = "backup-msg err";
        return;
      }
      const wObj = {
        id: `u_${Date.now().toString(36)}`,
        category: "Mani vārdi",
        nb,
        lv,
        example_nb: ex,
        example_lv: "",
        isCustom: true,
      };
      await saveCustomWord(wObj);
      document.getElementById("customNb").value = "";
      document.getElementById("customLv").value = "";
      document.getElementById("customEx").value = "";
      setHidden(panel, true);
      startNewSession();
      renderLearn();
      renderSearch();
    };

    document.getElementById("btnFilterMine").onclick = () => {
      filterMineOnly = !filterMineOnly;
      renderSearch();
    };

    document.getElementById("btnExport").onclick = exportBackup;
    document.getElementById("btnImportTrigger").onclick = () => document.getElementById("importFile").click();
    document.getElementById("importFile").addEventListener("change", (e) => {
      if (e.target.files && e.target.files[0]) {
        importBackupFile(e.target.files[0]);
        e.target.value = "";
      }
    });

    // Restore search query & screen if learner came Back from Google Translate
    const savedQuery = safeSessionGet(SS_SEARCH_KEY);
    if (savedQuery) searchInput.value = savedQuery;

    if (!restoreSittingState()) startNewSession();
    renderLearn();
    renderSearch();

    const savedScreen = safeSessionGet(SS_SCREEN_KEY);
    if (savedScreen === "search" || savedScreen === "backup") {
      showScreen(savedScreen);
    }

    registerOfflineSW();
  }

  init();
})();
