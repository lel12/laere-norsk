/* Pure, testable Zero-Guilt Spaced-Repetition Scheduler for LÆRE NORSK (v1.2.0).
 * Works identically in browser (window.LaereScheduler) and Node.js tests (module.exports).
 *
 * Rules agreed by the 5-AI Family Council:
 *  - Fixed calm memory ladder for 'known': 3 -> 7 -> 14 -> 30 -> 60 days.
 *  - 'hard' resets interval to 1 day (due tomorrow) + triggers ONE in-session retry ~3-4 cards later.
 *  - Rating 'known' on a same-session hard retry does NOT advance the long-term ladder.
 *  - Rating 'known' advances the ladder ONLY on the first rating of the local calendar day when due/new.
 *  - Each mini-session caps at 10 cards with reserved slots (up to 4 due hard, 3 due known refreshers,
 *    3 new words), filling empty slots calmly so a 2-week break NEVER creates a stressful overdue wall!
 */
(function (root) {
  const LADDER = [3, 7, 14, 30, 60];
  const DAY_MS = 24 * 60 * 60 * 1000;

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
    // Clamp bogus future clocks cleanly to now
    return Math.min(t, nowMs);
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
      // Legacy v1.1 migration: hard = due now, known = updated_at + 3 days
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

    // rating === "known"
    // If this was a same-sitting hard retry, keep it calm (do NOT fling it weeks ahead!)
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
      // Advance one rung up the calm ladder: 3 -> 7 -> 14 -> 30 -> 60
      const idx = LADDER.findIndex((d) => d > prev.interval_days);
      nextInterval = idx >= 0 ? LADDER[idx] : LADDER[LADDER.length - 1];
    } else {
      // Reviewed early or twice in the same day -> keep current interval without inflating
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

  /** Build a capped 10-card calm mixed session with reserved slots (4 hard, 3 due refreshers, 3 new).
   *  Never shows an overdue wall and never pads with not-yet-due words.
   */
  function buildSessionQueue(words, progressMap, nowMs, { maxCards = 10, slots = { hard: 4, review: 3, newW: 3 }, excludeIds = new Set() } = {}) {
    const dueHard = [];
    const dueKnown = [];
    const fresh = [];

    for (const w of words) {
      if (excludeIds.has(w.id)) continue;
      const rec = normalizeRecord(progressMap[w.id], nowMs);
      if (!rec) {
        fresh.push({ word: w, kind: "new", sortKey: 0 });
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

    // Longest-unseen / oldest-due first within each bucket
    dueHard.sort((a, b) => a.sortKey - b.sortKey);
    dueKnown.sort((a, b) => a.sortKey - b.sortKey);

    const pickHard = dueHard.splice(0, slots.hard);
    const pickRev = dueKnown.splice(0, slots.review);
    const pickNew = fresh.splice(0, slots.newW);

    // Fill unused slots calmly from remaining eligible items (never from not-yet-due cards!)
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

    // Interleave smoothly (hard -> refresher -> new -> hard...) so it feels varied and calm
    const queue = [];
    const buckets = [pickHard, pickRev, pickNew];
    while (queue.length < maxCards && buckets.some((b) => b.length > 0)) {
      for (const b of buckets) {
        if (b.length > 0 && queue.length < maxCards) {
          const it = b.shift();
          queue.push({ id: it.word.id, kind: it.kind, isSessionRetry: false });
        }
      }
    }
    return queue;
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

  const api = { LADDER, DAY_MS, localDayKey, normalizeRecord, rateWord, buildSessionQueue, insertSameSessionRetry };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.LaereScheduler = api;
})(typeof window !== "undefined" ? window : globalThis);
