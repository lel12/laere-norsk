/* LÆRE NORSK v1.2.0 — Offline-first Anki-style PWA (Bokmål -> Latviešu)
 * - Spoiler-free front of card: ONLY Norwegian word + normal/slow audio before 'Parādīt atbildi'.
 * - Gentle zero-guilt retention system (LaereScheduler): 3->7->14->30->60d ladder, capped 10-card mixed sessions,
 *   same-sitting hard retry, ZERO overdue walls or streaks.
 * - Separate IndexedDB stores for `progress` (keyed by permanent nb_/u_ IDs) and `custom_words` (u_ IDs),
 *   with safe localStorage fallback that NEVER overwrites newer IndexedDB schedules.
 */
(() => {
  const S = window.LaereScheduler;
  const DB_NAME = "NorveguMacibuDB";
  const DB_VERSION = 2;
  const STORE_PROG = "progress";
  const STORE_CUSTOM = "custom_words";
  const LS_PROG_KEY = "norvegu_vardi_progress_v1";
  const LS_CUSTOM_KEY = "laere_norsk_custom_v1";

  let pack = { pack_version: "1.2.0", words: [] };
  let customWords = []; // [{ id: "u_...", category: "Mani vārdi", nb, lv, example_nb, example_lv, isCustom: true }]
  let progress = {};    // { [id]: normalized record }
  let currentMode = "session"; // "session" | "hard" | "known"
  let sessionQueue = [];       // [{ id, kind: "new"|"hard"|"review"|"retry", isSessionRetry }]
  let sessionIdx = 0;
  let browseIdx = 0;
  let activeKey = null;        // tracks current card slot so revealed resets on every card change
  let revealed = false;
  let currentAudio = null;
  let expandedDictId = null;
  let filterMineOnly = false;

  // ========================================================= Helpers
  function allWords() {
    return [...pack.words, ...customWords];
  }

  function wordById(id) {
    return pack.words.find((w) => w.id === id) || customWords.find((w) => w.id === id) || null;
  }

  function escapeHtml(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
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
          const map = {};
          for (const row of req.result || []) {
            if (row && row.id) {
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
        req.onsuccess = () => resolve((req.result || []).filter((w) => w && w.id && w.nb && w.lv));
        req.onerror = () => reject(req.error);
      });
    } catch {
      // Fallback only when IndexedDB is unavailable
      try {
        const rawP = JSON.parse(localStorage.getItem(LS_PROG_KEY) || "{}") || {};
        loadedProg = {};
        for (const [id, v] of Object.entries(rawP)) {
          const norm = S.normalizeRecord(v, now);
          if (norm) loadedProg[id] = norm;
        }
      } catch { loadedProg = {}; }
      try {
        loadedCustom = JSON.parse(localStorage.getItem(LS_CUSTOM_KEY) || "[]") || [];
      } catch { loadedCustom = []; }
    }
    return { progress: loadedProg || {}, customWords: loadedCustom || [] };
  }

  async function saveProgressRecord(id, rec) {
    if (!rec) delete progress[id];
    else progress[id] = rec;
    try { localStorage.setItem(LS_PROG_KEY, JSON.stringify(progress)); } catch {}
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
    customWords = customWords.filter((w) => w.id !== id);
    delete progress[id];
    try {
      localStorage.setItem(LS_CUSTOM_KEY, JSON.stringify(customWords));
      localStorage.setItem(LS_PROG_KEY, JSON.stringify(progress));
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

  async function restoreBackupData(rawProg, rawCustom) {
    const now = Date.now();
    const cleanP = {};
    for (const [id, v] of Object.entries(rawProg || {})) {
      const norm = S.normalizeRecord(v, now);
      if (norm) cleanP[id] = norm;
    }
    const cleanC = Array.isArray(rawCustom)
      ? rawCustom.filter((w) => w && w.id && String(w.id).startsWith("u_") && w.nb && w.lv).map((w) => ({
          id: String(w.id),
          category: "Mani vārdi",
          nb: String(w.nb).trim(),
          lv: String(w.lv).trim(),
          example_nb: String(w.example_nb || "").trim(),
          example_lv: String(w.example_lv || "").trim(),
          isCustom: true,
        }))
      : null;

    progress = cleanP;
    if (cleanC !== null) customWords = cleanC;
    try {
      localStorage.setItem(LS_PROG_KEY, JSON.stringify(progress));
      if (cleanC !== null) localStorage.setItem(LS_CUSTOM_KEY, JSON.stringify(customWords));
    } catch {}
    try {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const stores = cleanC !== null ? [STORE_PROG, STORE_CUSTOM] : [STORE_PROG];
        const tx = db.transaction(stores, "readwrite");
        const sp = tx.objectStore(STORE_PROG);
        sp.clear();
        for (const [id, rec] of Object.entries(cleanP)) sp.put({ id, ...rec });
        if (cleanC !== null) {
          const sc = tx.objectStore(STORE_CUSTOM);
          sc.clear();
          for (const cw of cleanC) sc.put(cw);
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    } catch {}
    return { progCount: Object.keys(cleanP).length, customCount: cleanC !== null ? cleanC.length : 0 };
  }

  // ========================================================= Session & Browse Logic
  function startNewSession() {
    // Include audited words (and any custom words she manually added!)
    sessionQueue = S.buildSessionQueue(allWords(), progress, Date.now(), { maxCards: 10 });
    sessionIdx = 0;
    activeKey = null;
    revealed = false;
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
    document.getElementById("cnt-hard").textContent = nHard;
    document.getElementById("cnt-known").textContent = nKnown;
    document.getElementById("cnt-custom").textContent = customWords.length;
    document.getElementById("statKnown").textContent = nKnown;
    document.getElementById("statHard").textContent = nHard;
    document.getElementById("statTotal").textContent = words.length;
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

    let item = null; // { word, kind, isSessionRetry, posText }
    if (currentMode === "session") {
      if (sessionIdx < sessionQueue.length) {
        const entry = sessionQueue[sessionIdx];
        const w = wordById(entry.id);
        if (w) {
          item = { word: w, kind: entry.kind, isSessionRetry: !!entry.isSessionRetry, posText: `${sessionIdx + 1} / ${sessionQueue.length}` };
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
      mount.innerHTML = "";
      cardEl.style.display = "none";
      preEl.style.display = "none";
      postEl.style.display = "none";
      emptyEl.style.display = "block";

      const btnCont = document.getElementById("btnContinueSession");
      if (currentMode === "session") {
        const nextCheck = S.buildSessionQueue(allWords(), progress, Date.now(), { maxCards: 10 });
        if (nextCheck.length > 0) {
          document.getElementById("emptyTitle").textContent = "Lieliski! Šī nelielā daļa pabeigta.";
          document.getElementById("emptyDesc").textContent = "Mācies savā tempā — kad vēlies, vari turpināt ar nākamajiem vārdiem.";
          btnCont.textContent = "Turpināt mācīties";
          btnCont.onclick = () => { startNewSession(); renderLearn(); };
        } else {
          document.getElementById("emptyTitle").textContent = "Šodien viss mierīgi apskatīts!";
          document.getElementById("emptyDesc").textContent = "Visi vārdi atgriezīsies īstajā laikā. Vari arī apskatīt zināmos vārdus vai vārdnīcu.";
          btnCont.textContent = "Apskatīt zināmos vārdus";
          btnCont.onclick = () => { currentMode = "known"; browseIdx = 0; renderLearn(); };
        }
      } else if (currentMode === "hard") {
        document.getElementById("emptyTitle").textContent = "Šobrīd nav neviena grūta vārda!";
        document.getElementById("emptyDesc").textContent = "Mācies savā tempā — bez steigas.";
        btnCont.textContent = "Atpakaļ uz mācīšanos";
        btnCont.onclick = () => { currentMode = "session"; startNewSession(); renderLearn(); };
      } else {
        document.getElementById("emptyTitle").textContent = "Vēl nav atzīmētu zināmo vārdu.";
        document.getElementById("emptyDesc").textContent = "Atzīmē pirmo vārdu ar ✓ Zinu, un tas parādīsies šeit.";
        btnCont.textContent = "Sākt mācīties";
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

    cardEl.style.display = "block";
    emptyEl.style.display = "none";

    // Front of card: ONLY Norwegian word + normal/slow audio (ZERO spoilers!)
    document.getElementById("cardTopic").textContent = w.category;
    document.getElementById("cardPos").textContent = item.posText;
    document.getElementById("cardNb").textContent = w.nb;

    const kindPill = document.getElementById("cardKindPill");
    if (item.kind === "review") {
      kindPill.textContent = "Atkārtojums";
      kindPill.className = "kind-pill";
      kindPill.style.display = "inline-block";
    } else if (item.kind === "retry") {
      kindPill.textContent = "Atkārtosim vēlreiz";
      kindPill.className = "kind-pill hard";
      kindPill.style.display = "inline-block";
    } else if (item.kind === "hard" && currentMode === "session") {
      kindPill.textContent = "Grūtais vārds";
      kindPill.className = "kind-pill hard";
      kindPill.style.display = "inline-block";
    } else {
      kindPill.style.display = "none";
    }

    const audioRow = document.getElementById("wordAudioRow");
    if (w.isCustom) {
      audioRow.style.display = "none";
    } else {
      audioRow.style.display = "flex";
      document.getElementById("btnPlayWord").onclick = () => playAudio(`./audio/${w.id}_word.mp3`, 1.0);
      document.getElementById("btnPlaySlow").onclick = () => playAudio(`./audio/${w.id}_word.mp3`, 0.75);
    }

    // CRITICAL ACTIVE-RECALL GUARANTEE: Do NOT create example OR Latvian DOM nodes until revealed!
    mount.innerHTML = "";
    if (!revealed) {
      preEl.style.display = "flex";
      postEl.style.display = "none";
    } else {
      const st = progress[w.id] ? progress[w.id].status : null;
      const badgeHtml = st === "known"
        ? '<span class="status-badge known">✓ Atzīmēts: Zinu</span>'
        : (st === "hard" ? '<span class="status-badge hard">☆ Atzīmēts: Vēl grūti</span>' : "");

      const wrap = document.createElement("div");
      wrap.className = "answer-reveal";

      let exampleHtml = "";
      if (w.example_nb) {
        exampleHtml = `
          <div class="example-box">
            <div class="lv-label">Piemērs teikumā</div>
            <p class="example-nb">${escapeHtml(w.example_nb)}</p>
            ${w.example_lv ? `<p class="example-lv">${escapeHtml(w.example_lv)}</p>` : ""}
            ${!w.isCustom ? '<button id="btnPlaySent" class="btn btn-sent-audio" type="button">🔊 Klausīties teikumu</button>' : ""}
          </div>`;
      }

      wrap.innerHTML = `
        <div class="lv-box">
          <div class="lv-label">Atbilde latviski</div>
          <div class="lv-word">${escapeHtml(w.lv)}</div>
          ${badgeHtml}
        </div>
        ${exampleHtml}
      `;
      mount.appendChild(wrap);
      const sentBtn = wrap.querySelector("#btnPlaySent");
      if (sentBtn) sentBtn.onclick = () => playAudio(`./audio/${w.id}_sent.mp3`, 1.0);

      preEl.style.display = "none";
      postEl.style.display = "flex";
    }

    document.getElementById("btnReveal").onclick = () => {
      revealed = true;
      renderLearn();
    };

    const advance = () => {
      revealed = false;
      activeKey = null;
      if (currentMode === "session") sessionIdx += 1;
      else browseIdx = (browseIdx + 1) % Math.max(1, browseList(currentMode).length);
      renderLearn();
    };

    document.getElementById("btnSkipPre").onclick = advance;
    document.getElementById("btnNext").onclick = advance;

    document.getElementById("btnKnown").onclick = async () => {
      const nextRec = S.rateWord(progress[w.id], "known", Date.now(), { isSessionRetry: item.isSessionRetry });
      await saveProgressRecord(w.id, nextRec);
      if (currentMode === "session") sessionIdx += 1;
      revealed = false;
      activeKey = null;
      renderLearn();
      renderSearch();
    };

    document.getElementById("btnHard").onclick = async () => {
      const nextRec = S.rateWord(progress[w.id], "hard", Date.now(), { isSessionRetry: item.isSessionRetry });
      await saveProgressRecord(w.id, nextRec);
      if (currentMode === "session") {
        // Gently show this hard word once more ~3-4 cards later in the same sitting!
        sessionQueue = S.insertSameSessionRetry(sessionQueue, sessionIdx, w.id);
        sessionIdx += 1;
      } else {
        browseIdx = (browseIdx + 1) % Math.max(1, browseList(currentMode).length);
      }
      revealed = false;
      activeKey = null;
      renderLearn();
      renderSearch();
    };
  }

  // ========================================================= Dictionary / Search + Custom Words
  function renderSearch() {
    updateCounts();
    const qRaw = document.getElementById("searchInput").value.trim();
    const qFold = foldText(qRaw);

    document.getElementById("btnFilterMine").classList.toggle("active", filterMineOnly);
    const pool = filterMineOnly ? customWords : allWords();
    const matches = !qFold
      ? pool
      : pool.filter((w) => foldText(`${w.nb} ${w.lv} ${w.example_nb || ""} ${w.example_lv || ""} ${w.category}`).includes(qFold));

    // Show clean 1-tap full dictionary lookup bar whenever Leo/learner types a word!
    const extBox = document.getElementById("extLookupBox");
    if (qRaw.length >= 2) {
      document.getElementById("extQueryLabel").textContent = qRaw;
      const enc = encodeURIComponent(qRaw);
      document.getElementById("linkGlosbe").href = `https://glosbe.com/nb/lv/${enc}`;
      document.getElementById("linkGTrans").href = `https://translate.google.com/?sl=no&tl=lv&text=${enc}&op=translate`;
      extBox.style.display = "block";
    } else {
      extBox.style.display = "none";
    }

    document.getElementById("searchCount").textContent = filterMineOnly
      ? `Mani pievienotie vārdi: ${matches.length}`
      : `Atrasti vārdi: ${matches.length} no ${pool.length}`;

    const listEl = document.getElementById("dictList");
    listEl.innerHTML = "";

    for (const w of matches) {
      const st = progress[w.id] ? progress[w.id].status : null;
      const div = document.createElement("div");
      div.className = "dict-item";
      const tag = st === "known" ? " ✓" : st === "hard" ? " ☆" : "";
      const mineBadge = w.isCustom ? ' <span class="kind-pill" style="font-size:0.75rem">Mans vārds</span>' : "";

      const head = document.createElement("div");
      head.className = "dict-head";
      head.innerHTML = `<span class="dict-nb">${escapeHtml(w.nb)}${tag}${mineBadge}</span><span class="dict-lv">${escapeHtml(w.lv)}</span>`;
      head.onclick = () => {
        expandedDictId = expandedDictId === w.id ? null : w.id;
        renderSearch();
      };
      div.appendChild(head);

      if (expandedDictId === w.id) {
        const det = document.createElement("div");
        det.className = "dict-details";
        det.innerHTML = `
          ${w.example_nb ? `<p class="example-nb">${escapeHtml(w.example_nb)}</p>` : ""}
          ${w.example_lv ? `<p class="example-lv">${escapeHtml(w.example_lv)}</p>` : ""}
          ${!w.isCustom ? `
          <div class="audio-row">
            <button class="btn btn-audio" type="button" data-play="word">🔊 Vārds</button>
            <button class="btn btn-slow" type="button" data-play="sent">🔊 Teikums</button>
          </div>` : `<p class="calm-note" style="margin:0 0 0.65rem">Paša pievienots vārds (bez audio ieraksta).</p>`}
          <div class="action-grid">
            <button class="btn btn-known" type="button" data-mark="known">✓ Zinu</button>
            <button class="btn btn-hard" type="button" data-mark="hard">☆ Vēl grūti</button>
            ${w.isCustom ? '<button class="btn btn-danger-soft" type="button" data-del="1" style="flex:1 1 100%">Dzēst šo vārdu</button>' : ""}
          </div>
        `;
        const bw = det.querySelector('[data-play="word"]');
        const bs = det.querySelector('[data-play="sent"]');
        if (bw) bw.onclick = () => playAudio(`./audio/${w.id}_word.mp3`, 1.0);
        if (bs) bs.onclick = () => playAudio(`./audio/${w.id}_sent.mp3`, 1.0);
        det.querySelector('[data-mark="known"]').onclick = async () => {
          await saveProgressRecord(w.id, S.rateWord(progress[w.id], "known", Date.now()));
          renderLearn();
          renderSearch();
        };
        det.querySelector('[data-mark="hard"]').onclick = async () => {
          await saveProgressRecord(w.id, S.rateWord(progress[w.id], "hard", Date.now()));
          renderLearn();
          renderSearch();
        };
        const bd = det.querySelector('[data-del="1"]');
        if (bd) {
          bd.onclick = async () => {
            await deleteCustomWord(w.id);
            expandedDictId = null;
            startNewSession();
            renderLearn();
            renderSearch();
          };
        }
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
      pack_version: pack.pack_version,
      exported_at: new Date().toISOString(),
      progress,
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
    try {
      const data = JSON.parse(await file.text());
      if (!data || typeof data.progress !== "object" || data.progress === null) {
        showBackupMsg("Šis fails nav derīga progresa kopija.", false);
        return;
      }
      const res = await restoreBackupData(data.progress, data.custom_words);
      startNewSession();
      renderLearn();
      renderSearch();
      showBackupMsg(`Kopija atjaunota! (${res.progCount} vārdu progress${res.customCount ? `, ${res.customCount} savi vārdi` : ""})`, true);
    } catch {
      showBackupMsg("Neizdevās nolasīt kopijas failu.", false);
    }
  }

  // ========================================================= Navigation & Offline SW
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
      if (totalNeeded > 0 && mp3Count >= totalNeeded) pill.textContent = "Bezsaistē gatavs ✓";
      else if (totalNeeded > 0) pill.textContent = `Sagatavo bezsaisti (${mp3Count}/${totalNeeded})...`;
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
      if (d.type === "CACHE_PROGRESS") pill.textContent = `Sagatavo bezsaisti (${d.done}/${d.total})...`;
      else if (d.type === "CACHE_READY") pill.textContent = "Bezsaistē gatavs ✓";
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
      isRevealed: () => revealed,
      getProgress: () => ({ ...progress }),
      getCustomWords: () => [...customWords],
      getSession: () => [...sessionQueue],
      restoreBackupData,
      foldText,
    };

    const res = await fetch("./words.json");
    pack = await res.json();
    const loaded = await loadAllData();
    progress = loaded.progress;
    customWords = loaded.customWords;

    document.getElementById("packInfo").textContent =
      `LÆRE NORSK v1.2.0 • ${pack.words.length} pārbaudīti vārdi + ${customWords.length} savi vārdi • Balss: ${pack.voice}`;

    ["session", "hard", "known"].forEach((m) => {
      document.getElementById(`mode-${m}`).onclick = () => {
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

    document.getElementById("searchInput").addEventListener("input", renderSearch);
    document.getElementById("btnClearSearch").onclick = () => {
      document.getElementById("searchInput").value = "";
      renderSearch();
    };

    // Custom word form handlers
    const panel = document.getElementById("addWordPanel");
    const cMsg = document.getElementById("customMsg");
    document.getElementById("btnOpenAdd").onclick = () => {
      const opening = panel.style.display === "none";
      panel.style.display = opening ? "block" : "none";
      cMsg.className = "backup-msg";
      if (opening) {
        const curQ = document.getElementById("searchInput").value.trim();
        if (curQ && !document.getElementById("customNb").value.trim()) {
          document.getElementById("customNb").value = curQ;
        }
        document.getElementById("customNb").focus();
      }
    };
    document.getElementById("btnCancelCustom").onclick = () => {
      panel.style.display = "none";
    };
    document.getElementById("btnSaveCustom").onclick = async () => {
      const nb = document.getElementById("customNb").value.trim();
      const lv = document.getElementById("customLv").value.trim();
      const ex = document.getElementById("customEx").value.trim();
      if (!nb || !lv) {
        cMsg.textContent = "Lūdzu ieraksti gan norvēģu vārdu, gan nozīmi latviski.";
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
      panel.style.display = "none";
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

    startNewSession();
    renderLearn();
    renderSearch();
    registerOfflineSW();
  }

  init();
})();
