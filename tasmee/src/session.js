// Ghiras: a recitation session on top of Golden Quran's tasmee-engine (Unlicense).
// Added to the engine's checker: (1) a second hearing: a word it is about to mark is first heard again on
// its own stretch of audio, and is marked only if that hearing agrees; (2) it notices when the reciter is no
// longer at the expected place; (3) it can move to another place; (4) one passage runs on over suras.
const RATE = 16000, KEEP = 40 * RATE, FIRST = 2 * RATE, AGAIN = 1.6 * RATE, LETTERS = 9;
const WAIT = [1.6 * RATE, 4 * RATE], LONGEST = 11 * RATE;
const judged = (w) => w.status !== "pending" && w.status !== "current";
const bad = (w) => w.status === "wrong" || w.status === "harakat";
// A pause cuts the end of a word off for the model (مسجد for مسجدًا): stopping is not a mistake.
const cutShort = (w) => w.status === "harakat" && w.heard && w.expected !== w.heard && w.expected.startsWith(w.heard);
// The same word, with a madd or a ghunnah held for less time: that is tajweed or a fast pace, not memorizing.
const onlyLength = (w) => w.status === "harakat" && w.heard === w.expected;
const letters = (t) => t.replace(/[\u064B-\u065F\u0670]/g, "").length;
const key = (a, w) => a.number + ":" + w.index;

/** Ayat from s:a on, over the ends of suras, up to about `words` words. A sura's basmala is a row of its own (a: 0). */
export function rowsFrom(spans, s, a, words) {
  const rows = []; let n = 0;
  while (n < words && s <= 114) {
    const x = spans[s + ":" + a];
    if (!x) { s++; a = 1; if (s <= 114 && s !== 9) rows.push({ s, a: 0 }); continue; }
    rows.push({ s, a }); n += x.cuts.length; a++;
  }
  while (rows.length && !rows.at(-1).a) rows.pop();
  return rows;
}

/** The engine over a passage of any ayat: its own span table, where the passage is one sura of rows 1, 2, 3... */
export function passage(tasmee, spans, rows) {
  const fatiha = rows[0].s === 1 && rows[0].a === 1, sura = fatiha ? 1 : 200, o = {};
  if (!fatiha) o["1:1"] = spans["1:1"];
  rows.forEach((r, i) => { o[sura + ":" + (i + 1)] = spans[r.a ? r.s + ":" + r.a : "1:1"]; });
  const n = tasmee._native, json = new TextEncoder().encode(JSON.stringify(o)), p = n.alloc(json.length);
  n.u8.set(json, p);
  const table = n.x.tsm_table_parse(p, json.length);
  n.x.free(p);
  if (!table) throw new Error("tasmee: the passage's table is damaged");
  const t = Object.create(tasmee);
  t._table = table; t.rows = rows; t.sura = sura;
  t.drop = () => n.x.tsm_table_free(table);
  return t;
}

export class Session {
  /** t: a passage. finder: the engine itself, which knows the whole mushaf. */
  constructor(t, finder) {
    this.t = t; this.finder = finder; this.sura = t.sura; this.last = t.rows.length;
    this.c = t.checker(t.sura, 1, this.last);
    this.buf = []; this.size = 0; this.now = 0;      // audio kept, and samples heard in all
    this.best = 0; this.stuck = 0; this.next = FIRST; this.off = false; this.mark = 0; this.miss = 0;
    this.seen = new Map();                           // word -> { status, at }: when it got the status it has
    this.held = new Map(); this.tries = new Map(); this.job = null;                           // word -> when it was first about to be marked
    this.fine = new Set(); this.sure = new Map();    // the second hearing: said well / marked, by status
  }
  free() { this.c.free(); this.t.drop(); }
  get done() { return this.c.done && this.held.size === 0; }
  /** The row the reciter is on. */
  get row() { return this.t.rows[Math.min(this.c.currentAyah, this.last - 1)]; }

  audio(from, to = this.now) {
    const start = this.now - this.size;
    const all = new Float32Array(this.size); let i = 0;
    for (const x of this.buf) { all.set(x, i); i += x.length; }
    return all.subarray(Math.max(0, from - start), Math.max(0, to - start));
  }

  /** What to show: a word waiting for its second hearing is shown as not judged yet. A basmala is not graded. */
  view() {
    return this.c.ayahs.flatMap((a, i) => (!this.t.rows[i].a ? [] : [{ ...this.t.rows[i], words: a.words.map((w) => {
      const k = key(a, w), at = this.seen.get(k)?.at ?? 0;
      if (!bad(w)) return [w.status, null, "", at];
      if (this.fine.has(k)) return ["correct", null, "", at];
      return this.held.has(k) ? ["pending", null, "", at] : [w.status, w.reason, w.heard, at];
    }) }]));
  }

  /** hurry: the engine is behind the voice, so the second hearings wait. */
  feed(samples, hurry) {
    this.buf.push(samples); this.size += samples.length; this.now += samples.length;
    while (this.size > KEEP && this.buf.length > 1) this.size -= this.buf.shift().length;
    let changed = this.c.feed(samples);
    if (changed) this.track();
    if (!hurry && this.hearAgain(false)) changed = true;
    return changed;
  }
  end() {
    const changed = this.c.end();
    this.track(); this.hearAgain(true);
    return changed || true;
  }

  track() {
    for (const a of this.c.ayahs) for (const w of a.words) {
      const k = key(a, w), was = this.seen.get(k);
      if (was?.status === w.status) continue;
      this.seen.set(k, { status: w.status, at: this.now });
      if (cutShort(w) || onlyLength(w)) this.fine.add(k);
      // a long vowel left out (ملك for مالك) is heard well the first time; a fresh hearing leans to the mushaf and would hide it
      else if (w.status === "harakat" && w.reason === "madd") { this.fine.delete(k); this.held.delete(k); this.sure.set(k, "harakat"); continue; }
      if (!bad(w)) { this.held.delete(k); this.tries.delete(k); continue; }
      if (!this.fine.has(k) && this.sure.get(k) !== w.status && !this.held.has(k)) this.held.set(k, this.now);
    }
  }

  /** Where the voice was quiet for a moment, between two points: the best places to start listening from. */
  quiets(from, to) {
    const x = this.audio(from, to), n = 800, e = []; from = to - x.length;
    for (let i = 0; i + n <= x.length; i += n) { let s = 0; for (let k = i; k < i + n; k++) s += x[k] * x[k]; e.push(s / n); }
    const loud = [...e].sort((a, b) => a - b)[Math.floor(e.length * 0.8)] || 0, out = [];
    for (let i = 0, run = 0; i <= e.length; i++) { if (i < e.length && e[i] < loud / 60) run++; else { if (run >= 3) out.push(from + (i - 1) * n); run = 0; } }
    return out;
  }

  /** One short step at a time, so that the page keeps up with the voice; all of them when the audio is over. */
  hearAgain(all) {
    let settled = false;
    do {
      if (!this.job) this.job = this.plan(all);
      if (!this.job) return settled;
      const j = this.job, c = j.clips.shift(), left = j.keys.filter((k) => this.held.has(k) && !j.ok.has(k));
      if (c && left.length) {
        const clip = this.audio(Math.max(c.from, j.to - LONGEST), j.to);
        if (clip.length >= RATE / 2) {
          const again = new Map(this.t.check(clip, this.sura, c.a, j.lastA).flatMap((a) => a.words.map((w) => [key(a, w), w])));
          for (const k of left) { const w = again.get(k); if (w && !w.excluded && (w.status === "correct" || cutShort(w))) j.ok.add(k); }
          // a vowel marked right beside a word that was misheard came from the same bad hearing
          for (const k of j.ok) for (const d of [-1, 1]) { const [y, i] = k.split(":"), n = y + ":" + (+i + d); if (this.seen.get(n)?.status === "harakat" && again.get(n)?.status === "correct") this.fine.add(n); }
        }
      }
      if (j.clips.length && j.keys.some((k) => this.held.has(k) && !j.ok.has(k))) continue;
      this.job = null; settled = true;
      for (const k of j.keys) {
        if (!this.held.has(k)) continue;
        const n = (this.tries.get(k) || 0) + 1;
        if (j.ok.has(k)) { this.held.delete(k); this.fine.add(k); }
        else if (!all && n < WAIT.length) this.tries.set(k, n);          // once more, with what comes after it
        else { this.held.delete(k); this.sure.set(k, this.seen.get(k).status); }
      }
    } while (all);
    return settled;
  }

  plan(all) {
    const due = (k) => all || this.now - this.held.get(k) >= WAIT[this.tries.get(k) || 0];
    if (![...this.held.keys()].some(due)) return null;
    const flat = this.c.ayahs.flatMap((a) => a.words.map((w) => ({ a: a.number, w, k: key(a, w) })));
    const at = new Map(flat.map((x, i) => [x.k, i]));
    const idx = [...this.held.keys()].map((k) => at.get(k)).sort((x, y) => x - y);
    const groups = []; for (const i of idx) { const g = groups.at(-1); if (g && i - g.at(-1) <= 4) g.push(i); else groups.push([i]); }
    const g = groups.find((g) => g.some((i) => due(flat[i].k)));
    const good = (i) => flat[i].w.status === "correct" && this.seen.get(flat[i].k);
    const when = (n) => { let p = g[0]; while (n > 0 && p > 0) { p--; if (good(p)) n--; } return [good(p) ? this.seen.get(flat[p].k).at : 0, p]; };
    const [near] = when(1), [back, p] = when(3);
    const to = Math.min(this.now, this.held.get(flat[g.at(-1)].k) + 4.5 * RATE);
    const first = flat[Math.max(0, p)].a, own = flat[g[0]].a;
    // nothing said well before it: it may be the very first word, so listen from where the voice began
    const quiet = (near ? this.quiets(Math.max(0, near - 9 * RATE), near + RATE).slice(-2).reverse() : this.quiets(0, this.held.get(flat[g[0]].k)).slice(0, 3)).map((q) => q - 1600);
    // first the likeliest places to start from, then (the second time) the rest
    const second = all || (this.tries.get(flat[g[0]].k) || 0) > 0;
    const starts = second ? [...quiet, back - RATE, near - 0.6 * RATE, near - 3 * RATE] : [quiet[0] ?? near - 3 * RATE, back - RATE];
    const clips = starts.flatMap((from) => (first === own || !second ? [{ from, a: own }] : [{ from, a: first }, { from, a: own }]));
    return { keys: g.map((i) => flat[i].k), clips, ok: new Set(), to, lastA: Math.max(flat[g.at(-1)].a, this.c.ayahs[this.c.currentAyah]?.number ?? 0) };
  }

  /** After each feed: null, or what to tell the reciter about their place. */
  where() {
    const n = this.c.ayahs.reduce((s, a) => s + a.words.filter(judged).length, 0);
    if (n > this.best) {
      const was = this.off;
      this.best = n; this.stuck = 0; this.next = FIRST; this.off = false; this.miss = 0; this.mark = this.now - 0.3 * RATE;
      return was ? { ok: true } : null;
    }
    const { level, speech } = this.c.level;
    if (speech || level > 0.05) this.stuck += this.buf.at(-1).length;
    if (this.stuck < this.next || this.c.done) return null;
    this.next = this.stuck + AGAIN;
    // waiting for a basmala that was not said (or came after an "amin"): the sura itself has begun
    const at = this.c.currentAyah;
    if (this.t.rows[at] && !this.t.rows[at].a) {
      const from = at + 2, r = this.t.check(this.audio(Math.max(this.mark, this.now - 12 * RATE)), this.sura, from, Math.min(from + 1, this.last));
      const good = r.map((a) => a.words.filter((w) => w.status === "correct" && !w.excluded).length);
      if (good.some((n, i) => n >= Math.min(3, r[i].words.length))) return { begun: true, s: this.t.rows[at].s, a: 1 };
      return null;
    }
    const heard = this.t.transcribe(this.audio(Math.max(this.mark, this.now - 12 * RATE))).join(""), text = this.t.readable(heard);
    if (letters(text) < LETTERS) return null;
    // the engine can be slow to move on: if a fresh hearing follows the text from here, nobody is lost
    const cur = this.c.ayahs[this.c.currentAyah]?.number;
    if (cur) {
      const here = this.t.check(this.audio(Math.max(this.mark, this.now - 12 * RATE)), this.sura, cur, Math.min(cur + 1, this.last));
      const first = this.c.ayahs[this.c.currentAyah].words.findIndex((w) => !judged(w));
      const on = here.flatMap((a) => a.words.filter((w) => w.status === "correct" && !w.excluded && (a.number > cur || w.index >= first) && (a.number === cur ? w.index < first + 5 : w.index < 3)));
      if (on.length >= 2) { this.miss = 0; return null; }
    }
    const r = (this.finder.finder ??= this.finder.locator()).locate(heard), found = r.kind === "found";
    if (!found && ++this.miss < 2) return null;      // one hearing that fits nowhere may be the engine's own slip
    this.off = true;
    return { ok: false, none: n === 0, s: found ? r.sura : 0, a: found ? r.ayah : 0 };
  }

  /** The last seconds, for a session that starts from another place: what was heard since the last word judged. */
  carried() { return this.audio(Math.max(this.mark, this.now - 12 * RATE)).slice(); }

  /** Another session takes over from this one's audio. */
  take(audio) {
    for (let i = 0; i < audio.length; i += 1600) this.feed(audio.slice(i, i + 1600));
    this.best = this.c.ayahs.reduce((n, a) => n + a.words.filter(judged).length, 0);
    return this;
  }
}
