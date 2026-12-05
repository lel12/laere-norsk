/* LÆRE NORSK — Offline-first Anki-style PWA (Bokmål -> Latviešu)
 * Active recall: BOTH Latvian translations stay absent from the DOM until 'Parādīt atbildi' is tapped.
 * Progress is stored under permanent immutable word IDs separately from words.json.
 */
(() => {
  const DB_NAME = "NorveguMacibuDB";
  const DB_VERSION = 1;
  const STORE = "progress";
  const LS_KEY = "norvegu_vardi_progress_v1";

  let pack = { pack_version: "1.1.0", words: [] };
  let progress = {}; // { [wordId]: { status: "known" | "hard", updated_at: ISO } }
  let currentMode = "new"; // "new" | "hard" | "known"
  let currentIndex = 0;
  let currentWordId = null;
  let revealed = false;
  let currentAudio = null;
  let expandedDictId = null;

  function readLocalFallback() {
    try {
      return JSON.parse(localStorage.getItem(LS_KEY) || "{}") || {};
    } catch {
      return {};
    }
  }

  function writeLocalFallback(map) {
    try {
      localStorage.setItem(LS_KEY, JSON.stringify(map));
    } catch {}
  }

  // ========================================================= IndexedDB + localStorage fallback
  function openDB() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("no indexedDB"));
        return;
      }
      const timer = setTimeout(() => reject(new Error("indexedDB timeout")), 1500);
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          db.createObjectStore(STORE, { keyPath: "id" });
        }
      };
      req.onsuccess = () => { clearTimeout(timer); resolve(req.result); };
      req.onerror = () => { clearTimeout(timer); reject(req.error); };
    });
  }

  async function loadProgress() {
    try {
      const db = await openDB();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readonly");
        const req = tx.objectStore(STORE).getAll();
        req.onsuccess = () => {
          const map = {};
          for (const row of req.result || []) {
            if (row && row.id && (row.status === "known" || row.status === "hard")) {
              map[row.id] = { status: row.status, updated_at: row.updated_at || "" };
            }
          }
          resolve(map);
        };
        req.onerror = () => reject(req.error);
      });
    } catch {
      return readLocalFallback();
    }
  }

  async function setWordStatus(id, status) {
    if (!status) delete progress[id];
    else progress[id] = { status, updated_at: new Date().toISOString() };
    writeLocalFallback(progress);
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        if (!status) store.delete(id);
        else store.put({ id, ...progress[id] });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {}
  }

  async function replaceAllProgress(newMap) {
    const clean = {};
    for (const [id, val] of Object.entries(newMap)) {
      const st = typeof val === "string" ? val : (val && val.status);
      if (st === "known" || st === "hard") {
        clean[id] = { status: st, updated_at: (val && val.updated_at) || new Date().toISOString() };
      }
    }
    progress = clean;
    writeLocalFallback(clean);
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE, "readwrite");
        const store = tx.objectStore(STORE);
        store.clear();
        for (const [id, rec] of Object.entries(clean)) {
          store.put({ id, ...rec });
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {}
    return Object.keys(clean).length;
  }

  // ========================================================= Offline Audio Playback
  function playAudio(src, rate = 1.0) {
    if (currentAudio) {
      currentAudio.pause();
      currentAudio = null;
    }
    const a = new Audio(src);
    a.playbackRate = rate;
    currentAudio = a;
    a.play().catch(() => {});
  }

  // ========================================================= Diacritic-insensitive Search (NB + LV)
  function foldText(s) {
    return String(s || "")
      .toLowerCase()
      .replace(/æ/g, "ae")
      .replace(/ø/g, "o")
      .replace(/å/g, "a")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "");
  }

  // ========================================================= Lists & Active-Recall Learn Screen
  function listForMode(mode) {
    return pack.words.filter((w) => {
      const st = progress[w.id] ? progress[w.id].status : null;
      if (mode === "new") return !st;
      if (mode === "hard") return st === "hard";
      if (mode === "known") return st === "known";
      return true;
    });
  }

  function updateCounts() {
    const nNew = listForMode("new").length;
    const nHard = listForMode("hard").length;
    const nKnown = listForMode("known").length;
    document.getElementById("cnt-new").textContent = nNew;
    document.getElementById("cnt-hard").textContent = nHard;
    document.getElementById("cnt-known").textContent = nKnown;
    document.getElementById("statKnown").textContent = nKnown;
    document.getElementById("statHard").textContent = nHard;
    document.getElementById("statTotal").textContent = pack.words.length;
  }

  function renderLearn() {
    updateCounts();
    ["new", "hard", "known"].forEach((m) => {
      document.getElementById(`mode-${m}`).classList.toggle("active", currentMode === m);
    });

    const items = listForMode(currentMode);
    const cardEl = document.getElementById("learnCard");
    const preEl = document.getElementById("preRevealActions");
    const postEl = document.getElementById("postRevealActions");
    const emptyEl = document.getElementById("learnEmpty");
    const revealBox = document.getElementById("answerReveal");

    if (!items.length) {
      currentWordId = null;
      revealed = false;
      cardEl.style.display = "none";
      preEl.style.display = "none";
      postEl.style.display = "none";
      emptyEl.style.display = "block";
      const titles = {
        new: "Visi jaunie vārdi apskatīti!",
        hard: "Šobrīd nav neviena grūta vārda!",
        known: "Vēl nav atzīmētu zināmo vārdu.",
      };
      document.getElementById("emptyTitle").textContent = titles[currentMode];
      return;
    }

    cardEl.style.display = "block";
    emptyEl.style.display = "none";

    if (currentIndex >= items.length) currentIndex = 0;
    const w = items[currentIndex];

    // CRITICAL: Reset revealed = false whenever the word ID changes, and scroll back to top!
    if (w.id !== currentWordId) {
      currentWordId = w.id;
      revealed = false;
      try { window.scrollTo({ top: 0, behavior: "instant" }); } catch {}
    }

    const st = progress[w.id] ? progress[w.id].status : null;

    // Front of card: ONLY Norwegian word + Norwegian example + audio
    document.getElementById("cardTopic").textContent = w.category;
    document.getElementById("cardPos").textContent = `${currentIndex + 1} / ${items.length}`;
    document.getElementById("cardNb").textContent = w.nb;
    document.getElementById("cardExNb").textContent = w.example_nb;

    document.getElementById("btnPlayWord").onclick = () => playAudio(`./audio/${w.id}_word.mp3`, 1.0);
    document.getElementById("btnPlaySlow").onclick = () => playAudio(`./audio/${w.id}_word.mp3`, 0.75);
    document.getElementById("btnPlaySent").onclick = () => playAudio(`./audio/${w.id}_sent.mp3`, 1.0);

    const lvWordEl = document.getElementById("cardLv");
    const lvSentEl = document.getElementById("cardExLv");
    const badgeEl = document.getElementById("cardStatusBadge");

    if (!revealed) {
      // Do NOT write Latvian text into the DOM before reveal (zero leaks to eye or screen reader!)
      lvWordEl.textContent = "";
      lvSentEl.textContent = "";
      badgeEl.innerHTML = "";
      revealBox.style.display = "none";
      preEl.style.display = "flex";
      postEl.style.display = "none";
    } else {
      lvWordEl.textContent = w.lv;
      lvSentEl.textContent = w.example_lv;
      if (st === "known") {
        badgeEl.innerHTML = '<span class="status-badge known">✓ Atzīmēts: Zinu</span>';
      } else if (st === "hard") {
        badgeEl.innerHTML = '<span class="status-badge hard">☆ Atzīmēts: Vēl grūti</span>';
      } else {
        badgeEl.innerHTML = "";
      }
      revealBox.style.display = "block";
      preEl.style.display = "none";
      postEl.style.display = "flex";
    }

    document.getElementById("btnReveal").onclick = () => {
      revealed = true;
      renderLearn();
    };

    const advanceNext = () => {
      revealed = false;
      currentWordId = null;
      currentIndex = (currentIndex + 1) % items.length;
      renderLearn();
    };

    document.getElementById("btnSkipPre").onclick = advanceNext;
    document.getElementById("btnNext").onclick = advanceNext;

    document.getElementById("btnKnown").onclick = async () => {
      revealed = false;
      currentWordId = null;
      await setWordStatus(w.id, "known");
      renderLearn();
      renderSearch();
    };

    document.getElementById("btnHard").onclick = async () => {
      revealed = false;
      currentWordId = null;
      await setWordStatus(w.id, "hard");
      if (currentMode === "hard") {
        currentIndex = (currentIndex + 1) % Math.max(1, listForMode("hard").length);
      }
      renderLearn();
      renderSearch();
    };
  }

  function renderSearch() {
    const qRaw = document.getElementById("searchInput").value.trim();
    const qFold = foldText(qRaw);
    const matches = !qFold
      ? pack.words
      : pack.words.filter((w) => {
          const hay = foldText(`${w.nb} ${w.lv} ${w.example_nb} ${w.example_lv} ${w.category}`);
          return hay.includes(qFold);
        });

    document.getElementById("searchCount").textContent = `Atrasti vārdi: ${matches.length} no ${pack.words.length}`;
    const listEl = document.getElementById("dictList");
    listEl.innerHTML = "";

    for (const w of matches) {
      const st = progress[w.id] ? progress[w.id].status : null;
      const div = document.createElement("div");
      div.className = "dict-item";
      const tag = st === "known" ? " ✓" : st === "hard" ? " ☆" : "";

      const head = document.createElement("div");
      head.className = "dict-head";
      head.innerHTML = `<span class="dict-nb">${escapeHtml(w.nb)}${tag}</span><span class="dict-lv">${escapeHtml(w.lv)}</span>`;
      head.onclick = () => {
        expandedDictId = expandedDictId === w.id ? null : w.id;
        renderSearch();
      };
      div.appendChild(head);

      if (expandedDictId === w.id) {
        const det = document.createElement("div");
        det.className = "dict-details";
        det.innerHTML = `
          <p class="example-nb">${escapeHtml(w.example_nb)}</p>
          <p class="example-lv">${escapeHtml(w.example_lv)}</p>
          <div class="audio-row">
            <button class="btn btn-audio" type="button" data-play="word">🔊 Vārds</button>
            <button class="btn btn-slow" type="button" data-play="sent">🔊 Teikums</button>
          </div>
          <div class="action-grid">
            <button class="btn btn-known" type="button" data-mark="known">✓ Zinu</button>
            <button class="btn btn-hard" type="button" data-mark="hard">☆ Vēl grūti</button>
          </div>
        `;
        det.querySelector('[data-play="word"]').onclick = () => playAudio(`./audio/${w.id}_word.mp3`, 1.0);
        det.querySelector('[data-play="sent"]').onclick = () => playAudio(`./audio/${w.id}_sent.mp3`, 1.0);
        det.querySelector('[data-mark="known"]').onclick = async () => {
          await setWordStatus(w.id, "known");
          renderLearn();
          renderSearch();
        };
        det.querySelector('[data-mark="hard"]').onclick = async () => {
          await setWordStatus(w.id, "hard");
          renderLearn();
          renderSearch();
        };
        div.appendChild(det);
      }
      listEl.appendChild(div);
    }
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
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
      schema_version: 1,
      pack_version: pack.pack_version,
      exported_at: new Date().toISOString(),
      progress,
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
    showBackupMsg(`Kopija saglabāta! (${Object.keys(progress).length} atzīmēti vārdi)`, true);
  }

  async function importBackupFile(file) {
    try {
      const txt = await file.text();
      const data = JSON.parse(txt);
      if (!data || typeof data.progress !== "object" || data.progress === null) {
        showBackupMsg("Šis fails nav derīga progresa kopija.", false);
        return;
      }
      const count = await replaceAllProgress(data.progress);
      revealed = false;
      currentWordId = null;
      renderLearn();
      renderSearch();
      showBackupMsg(`Kopija atjaunota! Atjaunoti ${count} vārdi.`, true);
    } catch {
      showBackupMsg("Neizdevās nolasīt kopijas failu.", false);
    }
  }

  // ========================================================= Navigation & Real Cache-Verified Offline Status
  function showScreen(name) {
    ["learn", "search", "backup"].forEach((s) => {
      document.getElementById(`screen-${s}`).classList.toggle("active", s === name);
      document.getElementById(`nav-${s}`).classList.toggle("active", s === name);
    });
    if (name === "search") renderSearch();
    if (name === "backup") updateCounts();
  }

  async function verifyOfflineCacheReady() {
    const pill = document.getElementById("offlineStatus");
    if (!("caches" in window)) return;
    try {
      const keys = await caches.keys();
      const activeKey = keys.find((k) => k.startsWith("laere-norsk-"));
      if (!activeKey) return;
      const cache = await caches.open(activeKey);
      const cachedReqs = await cache.keys();
      const mp3Count = cachedReqs.filter((r) => r.url.endsWith(".mp3")).length;
      const totalNeeded = pack.words.length * 2;
      if (totalNeeded > 0 && mp3Count >= totalNeeded) {
        pill.textContent = "Bezsaistē gatavs ✓";
      } else if (totalNeeded > 0) {
        pill.textContent = `Sagatavo bezsaisti (${mp3Count}/${totalNeeded})...`;
      }
    } catch {}
  }

  async function registerOfflineSW() {
    const pill = document.getElementById("offlineStatus");
    if (!("serviceWorker" in navigator)) {
      pill.textContent = "Bezsaistes režīms";
      return;
    }
    navigator.serviceWorker.addEventListener("message", (ev) => {
      const d = ev.data || {};
      if (d.type === "CACHE_PROGRESS") {
        pill.textContent = `Sagatavo bezsaisti (${d.done}/${d.total})...`;
      } else if (d.type === "CACHE_READY") {
        pill.textContent = "Bezsaistē gatavs ✓";
      }
    });
    try {
      await navigator.serviceWorker.register("./sw.js");
      await navigator.serviceWorker.ready;
      await verifyOfflineCacheReady();
    } catch {
      pill.textContent = "Darbojas lokāli";
    }
  }

  async function init() {
    window.__NORWEGIAN_APP__ = {
      setWordStatus,
      loadProgress,
      replaceAllProgress,
      foldText,
      isRevealed: () => revealed,
      getProgress: () => ({ ...progress }),
      getPack: () => pack,
    };

    const res = await fetch("./words.json");
    pack = await res.json();
    progress = await loadProgress();

    document.getElementById("packInfo").textContent =
      `Vārdu paka v${pack.pack_version} • ${pack.words.length} vārdi (Bokmål → Latviešu) • Balss: ${pack.voice}`;

    ["new", "hard", "known"].forEach((m) => {
      document.getElementById(`mode-${m}`).onclick = () => {
        currentMode = m;
        currentIndex = 0;
        currentWordId = null;
        revealed = false;
        renderLearn();
      };
    });

    document.getElementById("btnSwitchAll").onclick = () => {
      currentMode = listForMode("hard").length ? "hard" : (listForMode("new").length ? "new" : "known");
      currentIndex = 0;
      currentWordId = null;
      revealed = false;
      renderLearn();
    };

    document.getElementById("nav-learn").onclick = () => showScreen("learn");
    document.getElementById("nav-search").onclick = () => showScreen("search");
    document.getElementById("nav-backup").onclick = () => showScreen("backup");

    document.getElementById("searchInput").addEventListener("input", renderSearch);
    document.getElementById("btnClearSearch").onclick = () => {
      document.getElementById("searchInput").value = "";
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

    renderLearn();
    renderSearch();
    registerOfflineSW();
  }

  init();
})();
