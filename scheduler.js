/* Pure, testable Zero-Guilt Spaced-Repetition Scheduler for LÆRE NORSK (v1.2.7).
 * Works identically in browser (window.LaereScheduler) and Node.js tests (module.exports).
 *
 * Rules agreed by the 5-AI Family Council:
 *  - Fixed calm memory ladder for 'known': 3 -> 7 -> 14 -> 30 -> 60 days.
 *  - 'hard' resets interval to 1 day (due tomorrow) + triggers ONE in-session retry ~3-4 cards later.
 *  - Rating 'known' on a same-session hard retry does NOT advance the long-term ladder.
 *  - Rating 'known' advances the ladder ONLY on the first rating of the local calendar day when due/new.
 *  - Each mini-session caps at 10 cards with reserved slots (up to 4 due hard, 3 due known refreshers,
 *    3 new words), filling empty slots calmly so a 2-week break NEVER creates a stressful overdue wall!
 *  - Topic Interleaving (v1.2.7): Survival basics (nb_0001..nb_0010) arrive first for new learners;
 *    all other unseen words are mixed round-robin across topics (seeded) so no wall of one category
 *    appears, and the chosen 10-card sitting is ordered to avoid back-to-back same-topic cards
 *    whenever the selected mix permits (never dropping due cards or looping).
 */
(function (root) {
  const LADDER = [3, 7, 14, 30, 60];
  const DAY_MS = 24 * 60 * 60 * 1000;
  const SURVIVAL_ORDER = [
    "nb_0001", "nb_0002", "nb_0003", "nb_0004", "nb_0005",
    "nb_0006", "nb_0007", "nb_0008", "nb_0009", "nb_0010",
  ];
  const SURVIVAL_SET = new Set(SURVIVAL_ORDER);

  function isPack3Word(word) {
    if (!word) return false;
    if (word.level === "A2-B1") return true;
    if (typeof word.id === "string" && /^nb_\d{4}$/.test(word.id)) {
      return parseInt(word.id.slice(3), 10) >= 301;
    }
    return false;
  }

  /** Weave unseen Pack 3 (spoken/TV A2-B1) and A1 pools at a calm 2:1 ratio with graceful exhaustion fallback. */
  function mixFreshPools(freshP3, freshA1, hasAnyProgress) {
    const p3 = freshP3.slice();
    const a1 = freshA1.slice();
    const out = [];

    // Brand-new learner with zero progress starts gently with survival basics (nb_0001..nb_0010)
    if (!hasAnyProgress) {
      while (a1.length > 0 && SURVIVAL_SET.has(a1[0].word.id)) {
        out.push(a1.shift());
      }
    }

    // After survival opening (or immediately once learner has any progress), mix 2 Pack 3 + 1 A1
    while (p3.length > 0 || a1.length > 0) {
      if (p3.length > 0) out.push(p3.shift());
      if (p3.length > 0) out.push(p3.shift());
      if (a1.length > 0) out.push(a1.shift());
    }
    return out;
  }

  function localDayKey(nowMs) {
    const d = new Date(nowMs);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function safeTime(iso, fallbackMs, nowMs) {
    const t = Date.parse(iso || "");
    if (!Number.isFinite(t)) return fallbackMs;
    return Math.min(t, nowMs);
  }

  /** Deterministic PRNG (Mulberry32) so seeded topic mixing is reproducible & testable. */
  function makeRng(seed) {
    let a = (Number(seed) >>> 0) || 1337;
    return function () {
      a |= 0;
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function shuffleInPlace(arr, rng) {
    for (let i = arr.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = arr[i];
      arr[i] = arr[j];
      arr[j] = tmp;
    }
    return arr;
  }

  /** Round-robin mix unseen words across categories while keeping survival basics first. */
  function interleaveFreshByCategory(freshItems, seed) {
    const survival = [];
    const rest = [];
    for (const item of freshItems) {
      if (SURVIVAL_SET.has(item.word.id)) survival.push(item);
      else rest.push(item);
    }
    survival.sort((a, b) => SURVIVAL_ORDER.indexOf(a.word.id) - SURVIVAL_ORDER.indexOf(b.word.id));

    if (rest.length <= 1) return [...survival, ...rest];

    const rng = makeRng(seed);
    const byCat = new Map();
    for (const item of rest) {
      const cat = item.word.category || "Citi";
      if (!byCat.has(cat)) byCat.set(cat, []);
      byCat.get(cat).push(item);
    }

    const catNames = Array.from(byCat.keys());
    shuffleInPlace(catNames, rng);
    for (const cat of catNames) {
      shuffleInPlace(byCat.get(cat), rng);
    }

    const mixed = [];
    let progressMade = true;
    while (progressMade) {
      progressMade = false;
      for (const cat of catNames) {
        const bucket = byCat.get(cat);
        if (bucket.length > 0) {
          mixed.push(bucket.shift());
          progressMade = true;
        }
      }
    }
    return [...survival, ...mixed];
  }

  /** Order selected sitting items to minimize adjacent same-topic cards (0 repeats whenever possible). */
  function spaceTopicsInSitting(selectedItems) {
    if (selectedItems.length <= 1) return selectedItems.slice();

    const kindRank = { hard: 0, review: 1, new: 2 };
    const remaining = selectedItems.slice();
    const out = [];
    let prevCat = null;

    while (remaining.length > 0) {
      const counts = new Map();
      for (const it of remaining) {
        const c = it.word.category || "Citi";
        counts.set(c, (counts.get(c) || 0) + 1);
      }

      // Prefer cards whose category differs from previous; among those pick largest remaining category
      // (mathematically guarantees 0 adjacent repeats whenever max category count <= ceil(N/2)!).
      let bestIdx = -1;
      let bestScore = -1;
      for (let i = 0; i < remaining.length; i += 1) {
        const it = remaining[i];
        const cat = it.word.category || "Citi";
        const diffBonus = cat !== prevCat ? 1000 : 0;
        const countScore = (counts.get(cat) || 0) * 10;
        // Mild tie-break favoring survival basics first when starting, then hard/review/new variety
        const survBonus = SURVIVAL_SET.has(it.word.id) ? 4 : 0;
        const kindBonus = 3 - (kindRank[it.kind] ?? 2);
        const score = diffBonus + countScore + survBonus + kindBonus;
        if (score > bestScore) {
          bestScore = score;
          bestIdx = i;
        }
      }
      const chosen = remaining.splice(bestIdx, 1)[0];
      out.push(chosen);
      prevCat = chosen.word.category || "Citi";
    }
    return out;
  }

  /** Normalize any v1.0 / v1.1 / v1.2 progress record cleanly on read (preserving unknown fields). */
  function normalizeRecord(raw, nowMs) {
    if (!raw) return null;
    const status = typeof raw === "string" ? raw : raw.status;
    if (status !== "known" && status !== "hard") return null;

    const updatedMs = safeTime(raw.updated_at, nowMs, nowMs);
    let interval = Number(raw.interval_days);
    let dueMs = Date.parse(raw.due_at || "");

    if (!Number.isFinite(interval) || interval <= 0) {
      interval = status === "hard" ? 1 : 3;
    }
    if (!Number.isFinite(dueMs)) {
      dueMs = status === "hard" ? nowMs : (updatedMs + 3 * DAY_MS);
    }

    return {
      ...((typeof raw === "object" && raw) ? raw : {}),
      status,
      updated_at: new Date(updatedMs).toISOString(),
      interval_days: interval,
      due_at: new Date(dueMs).toISOString(),
      last_rated_day: raw.last_rated_day || "",
    };
  }

  /** Compute next record when learner taps 'known' or 'hard'. */
  function rateWord(existingRaw, rating, nowMs, { isSessionRetry = false } = {}) {
    const today = localDayKey(nowMs);
    const prev = normalizeRecord(existingRaw, nowMs);

    if (rating === "hard") {
      return {
        ...(prev || {}),
        status: "hard",
        interval_days: 1,
        due_at: new Date(nowMs + 1 * DAY_MS).toISOString(),
        updated_at: new Date(nowMs).toISOString(),
        last_rated_day: today,
      };
    }

    if (isSessionRetry) {
      return {
        ...(prev || {}),
        status: "hard",
        interval_days: 1,
        due_at: new Date(nowMs + 1 * DAY_MS).toISOString(),
        updated_at: new Date(nowMs).toISOString(),
        last_rated_day: today,
      };
    }

    const wasNew = !prev;
    const wasDue = prev ? (Date.parse(prev.due_at) <= nowMs) : true;
    const alreadyRatedToday = prev && prev.last_rated_day === today;

    let nextInterval;
    if (wasNew || prev.status === "hard") {
      nextInterval = LADDER[0]; // 3 days
    } else if (wasDue && !alreadyRatedToday) {
      const idx = LADDER.findIndex((d) => d > prev.interval_days);
      nextInterval = idx >= 0 ? LADDER[idx] : LADDER[LADDER.length - 1];
    } else {
      nextInterval = prev.interval_days;
    }

    return {
      ...(prev || {}),
      status: "known",
      interval_days: nextInterval,
      due_at: new Date(nowMs + nextInterval * DAY_MS).toISOString(),
      updated_at: new Date(nowMs).toISOString(),
      last_rated_day: today,
    };
  }

  /** Build a capped 10-card calm mixed session with reserved slots (4 hard, 3 due refreshers, 3 new)
   *  and topic interleaving so learners don't get a wall of the same category back-to-back.
   */
  function buildSessionQueue(
    words,
    progressMap,
    nowMs,
    { maxCards = 10, slots = { hard: 4, review: 3, newW: 3 }, excludeIds = new Set(), seed = 1337 } = {}
  ) {
    const dueHard = [];
    const dueKnown = [];
    const freshRaw = [];

    for (const w of words) {
      if (excludeIds.has(w.id)) continue;
      const rec = normalizeRecord(progressMap[w.id], nowMs);
      if (!rec) {
        freshRaw.push({ word: w, kind: "new", sortKey: 0 });
      } else if (rec.status === "hard") {
        if (Date.parse(rec.due_at) <= nowMs) {
          dueHard.push({ word: w, kind: "hard", sortKey: Date.parse(rec.due_at) });
        }
      } else if (rec.status === "known") {
        if (Date.parse(rec.due_at) <= nowMs) {
          dueKnown.push({ word: w, kind: "review", sortKey: Date.parse(rec.updated_at) });
        }
      }
    }

    dueHard.sort((a, b) => a.sortKey - b.sortKey);
    dueKnown.sort((a, b) => a.sortKey - b.sortKey);

    // Mix unseen words round-robin across topics, routing 2 of every 3 new slots to Pack 3 (spoken/TV A2-B1)
    // once the learner has any progress (never touching hard/due review slots or rewriting progress!).
    const hasAnyProgress = Object.keys(progressMap || {}).length > 0;
    const freshP3Raw = [];
    const freshA1Raw = [];
    for (const it of freshRaw) {
      if (isPack3Word(it.word)) freshP3Raw.push(it);
      else freshA1Raw.push(it);
    }
    const freshP3 = interleaveFreshByCategory(freshP3Raw, (seed ^ 0x9E3779B9) >>> 0);
    const freshA1 = interleaveFreshByCategory(freshA1Raw, seed);
    const fresh = mixFreshPools(freshP3, freshA1, hasAnyProgress);

    const pickHard = dueHard.splice(0, slots.hard);
    const pickRev = dueKnown.splice(0, slots.review);
    const pickNew = fresh.splice(0, slots.newW);

    let rem = maxCards - (pickHard.length + pickRev.length + pickNew.length);
    for (const pool of [dueHard, fresh, dueKnown]) {
      while (rem > 0 && pool.length > 0) {
        const item = pool.shift();
        if (item.kind === "hard") pickHard.push(item);
        else if (item.kind === "review") pickRev.push(item);
        else pickNew.push(item);
        rem -= 1;
      }
    }

    const selected = [...pickHard, ...pickRev, ...pickNew].slice(0, maxCards);
    // Keep survival-only opening in clean learning order; interleave topics everywhere else!
    const allSurvival = selected.length > 0 && selected.every((it) => SURVIVAL_SET.has(it.word.id) && it.kind === "new");
    const ordered = allSurvival ? selected : spaceTopicsInSitting(selected);

    return ordered.map((it) => ({ id: it.word.id, kind: it.kind, isSessionRetry: false }));
  }

  /** Insert ONE same-session retry ~3 cards later for a hard word (never duplicates an existing retry). */
  function insertSameSessionRetry(queue, currentIndex, wordId) {
    const alreadyQueued = queue.slice(currentIndex + 1).some((q) => q.id === wordId);
    if (alreadyQueued) return queue;
    const out = queue.slice();
    const pos = Math.min(out.length, currentIndex + 4);
    out.splice(pos, 0, { id: wordId, kind: "retry", isSessionRetry: true });
    return out;
  }

  const api = {
    LADDER,
    DAY_MS,
    SURVIVAL_ORDER,
    isPack3Word,
    localDayKey,
    normalizeRecord,
    rateWord,
    buildSessionQueue,
    insertSameSessionRetry,
  };

  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.LaereScheduler = api;
})(typeof window !== "undefined" ? window : globalThis);
