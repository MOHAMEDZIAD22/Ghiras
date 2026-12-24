// Ghiras: a recitation session on top of Golden Quran's tasmee-engine (Unlicense).
// Added to the engine's checker: (1) a second hearing: a word it is about to mark is first heard again on
// its own stretch of audio, and is marked only if that hearing agrees; (2) it notices when the reciter is no
// longer at the expected place; (3) it can move to another ayah or passage.
const RATE = 16000, KEEP = 40 * RATE, FIRST = 2 * RATE, AGAIN = 1.6 * RATE, LETTERS = 9;
const WAIT = 1.6 * RATE, LONGEST = 16 * RATE;
const judged = (w) => w.status !== "pending" && w.status !== "current";
const bad = (w) => w.status === "wrong" || w.status === "harakat";
// A fresh hearing of a short clip leans to the mushaf's own vowels, so it may not clear a vowel or madd the
// engine heard inside a word; only a word whose end was cut off (a pause, the edge of a take).
const doubtful = (w) => w.status === "wrong" || (w.heard && w.expected.startsWith(w.heard));
const letters = (t) => t.replace(/[\u064B-\u065F\u0670]/g, "").length;
const key = (a, w) => a.number + ":" + w.index;

export class Session {
  constructor(tasmee, sura, first, last, before = []) {
    this.t = tasmee; this.sura = sura; this.last = last; this.before = before;
    this.c = tasmee.checker(sura, first, last);
    this.buf = []; this.size = 0; this.now = 0;      // audio kept, and samples heard in all
    this.best = 0; this.stuck = 0; this.next = FIRST; this.off = false; this.mark = 0; this.miss = 0;
    this.seen = new Map();                           // word -> { status, at }: when it got the status it has
    this.held = new Map();                           // word -> when it was first about to be marked
    this.fine = new Set(); this.sure = new Map();    // the second hearing: said well / marked, by status
    this.dirty = false;
  }
  free() { this.c.free(); }
  get done() { return this.c.done && this.held.size === 0; }
  get currentAyah() { return this.before.length + this.c.currentAyah; }

  audio(from, to = this.now) {
    const start = this.now - this.size;
    const all = new Float32Array(this.size); let i = 0;
    for (const x of this.buf) { all.set(x, i); i += x.length; }
    return all.subarray(Math.max(0, from - start), Math.max(0, to - start));
  }

  /** What to show: a word waiting for its second hearing is shown as not judged yet. */
  view() {
    return this.before.concat(this.c.ayahs.map((a) => ({ ...a, words: a.words.map((w) => {
      if (!bad(w)) return w;
      const k = key(a, w);
      if (this.fine.has(k)) return { ...w, status: "correct", reason: null, heard: "" };
      return this.held.has(k) ? { ...w, status: "pending", reason: null, heard: "" } : w;
    }) })));
  }

  feed(samples) {
    this.buf.push(samples); this.size += samples.length; this.now += samples.length;
    while (this.size > KEEP && this.buf.length > 1) this.size -= this.buf.shift().length;
    let changed = this.c.feed(samples);
    if (changed) this.track();
    if (this.hearAgain(false)) changed = true;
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
      if (!bad(w) || !doubtful(w)) { this.held.delete(k); continue; }
      if (!this.fine.has(k) && this.sure.get(k) !== w.status && !this.held.has(k)) this.held.set(k, this.now);
    }
  }

  hearAgain(all) {
    if (!this.held.size) return false;
    const ready = [...this.held].filter(([, at]) => all || this.now - at >= WAIT);
    if (!ready.length) return false;
    const flat = this.c.ayahs.flatMap((a) => a.words.map((w) => ({ a: a.number, w, k: key(a, w) })));
    const at = new Map(flat.map((x, i) => [x.k, i]));
    const idx = [...this.held.keys()].map((k) => at.get(k)).sort((x, y) => x - y);
    // neighbours are heard together
    const groups = []; for (const i of idx) { const g = groups.at(-1); if (g && i - g.at(-1) <= 4) g.push(i); else groups.push([i]); }
    for (const g of groups) {
      if (!all && !g.some((i) => this.now - this.held.get(flat[i].k) >= WAIT)) continue;
      const good = (i) => i >= 0 && flat[i].w.status === "correct" && this.seen.get(flat[i].k);
      let p = g[0] - 1, n = 0; while (p > 0 && n < 2) { if (good(p)) n++; if (n < 2) p--; }
      const back = good(p) ? this.seen.get(flat[p].k).at : 0;
      let q = g[0] - 1; while (q >= 0 && !good(q)) q--;
      const near = q >= 0 ? this.seen.get(flat[q].k).at : 0;
      const from = [back - RATE, near - 0.6 * RATE, near - 3 * RATE], first = flat[Math.max(0, p)].a, to = Math.min(this.now, this.held.get(flat[g.at(-1)].k) + 2.5 * RATE);
      const lastA = Math.max(flat[g.at(-1)].a, this.c.ayahs[this.c.currentAyah]?.number ?? 0);
      const ok = new Set();
      from.forEach((f, turn) => {
        const left = g.filter((i) => !ok.has(i));
        if (!left.length) return;
        const clip = this.audio(Math.max(f, to - LONGEST), to);
        if (clip.length < RATE / 2) return;
        const again = new Map(this.t.check(clip, this.sura, turn === 1 ? flat[g[0]].a : first, lastA).flatMap((a) => a.words.map((w) => [key(a, w), w])));
        for (const i of left) { const w = again.get(flat[i].k); if (w && w.status === "correct" && !w.excluded) ok.add(i); }
      });
      for (const i of g) { const k = flat[i].k; this.held.delete(k); if (ok.has(i)) this.fine.add(k); else this.sure.set(k, flat[i].w.status); }
    }
    return true;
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
    const r = (this.t.finder ??= this.t.locator()).locate(heard), found = r.kind === "found";
    if (!found && ++this.miss < 2) return null;      // one hearing that fits nowhere may be the engine's own slip
    this.off = true;
    return { ok: false, none: n === 0 && !this.before.length, heard: text, sura: found ? r.sura : 0, ayah: found ? r.ayah : 0 };
  }

  /** The same audio, from another place. */
  moved(sura, first, last, keep) {
    const audio = this.audio(Math.max(this.mark, this.now - 12 * RATE)).slice();
    const before = !keep ? [] : this.view().filter((a) => a.number < first)
      .map((a) => ({ ...a, complete: true, words: a.words.map((w) => (judged(w) ? w : { ...w, status: "wrong", reason: null, heard: "" })) }));
    this.free();
    const s = new Session(this.t, sura, first, last, before);
    for (let i = 0; i < audio.length; i += 1600) s.feed(audio.slice(i, i + 1600));
    s.best = s.c.ayahs.reduce((n, a) => n + a.words.filter(judged).length, 0);
    return s;
  }
}
