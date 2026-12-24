// Ghiras: a second hearing. The live stream sometimes mishears a word it meets across a pause or
// at the start of a new ayah. Before a word is shown as a mistake, the audio around it is heard
// again on its own, and the mark is dropped when that hearing has the words as they should be.
export const STEP = 1600, RATE = 16000;
const KEEP = 40 * RATE, WAIT = 0.8 * RATE, MAX = 14 * RATE;
const judged = (w) => w.status !== "pending" && w.status !== "current";
const bad = (w) => w.status === "wrong" || w.status === "harakat";

// The phoneme script with its doublings taken off and the tajweed marks as their plain letters.
export function plain(t) {
  return t.replace(/ں/g, "ن").replace(/[۾]/g, "ن").replace(/ۦ/g, "ي").replace(/ۥ/g, "و").replace(/[ۡڇ۪ۜـ\s]/g, "").replace(/(.)\1+/gu, "$1");
}
const open = (t) => t.replace(/[\u064B-\u0652]+$/, "");                 // a word's last short vowel may be stopped on

export class Second {
  constructor(tasmee, expectedOf) {
    this.t = tasmee; this.expectedOf = expectedOf;                       // (ayah) => [plain phonemes of each word]
    this.audio = []; this.start = 0; this.now = 0; this.quiet = [0]; this.peak = 0;
    this.at = new Map(); this.seen = new Map(); this.runs = 0;
  }
  feed(samples) {
    this.audio.push([this.now, samples]);
    let e = 0; for (const v of samples) e += v * v; e = Math.sqrt(e / samples.length);
    this.peak = Math.max(e, this.peak * 0.985);
    this.now += samples.length;
    if (e < this.peak * 0.12) this.quiet.push(this.now);
    while (this.audio.length && this.audio[0][0] < this.now - KEEP) this.audio.shift();
    if (this.quiet.length > 600) this.quiet.splice(0, 200);
  }
  cut(a, b) {
    const parts = this.audio.filter(([s, x]) => s + x.length > a && s < b).map(([, x]) => x);
    const o = new Float32Array(parts.reduce((n, x) => n + x.length, RATE / 2 + RATE)); let i = RATE / 2;
    for (const x of parts) { o.set(x, i); i += x.length; }
    return o;
  }
  /** Takes the session as the checker has it, gives it as it should be shown. */
  view(ayahs, flush = false) {
    const flat = ayahs.flatMap((a) => a.words.map((w) => ({ a, w, k: a.number + ":" + w.index })));
    for (const f of flat) if (judged(f.w)) { if (!this.at.has(f.k)) this.at.set(f.k, this.now); } else this.at.delete(f.k);
    for (let i = 0; i < flat.length; i++) {
      if (!bad(flat[i].w)) continue;
      let j = i; while (j + 1 < flat.length && bad(flat[j + 1].w) && flat[j + 1].a === flat[i].a) j++;
      const run = flat.slice(i, j + 1), id = run.map((f) => f.k + f.w.status + f.w.heard).join("|");
      if (!this.seen.has(id)) {
        const marked = Math.max(...run.map((f) => this.at.get(f.k)));
        if (!flush && this.now < marked + WAIT) this.seen.set(id + "?", 1);
        else this.seen.set(id, this.again(flat, i, j, marked));
      }
      const v = this.seen.get(id);
      run.forEach((f, n) => (f.set = v === undefined ? "checking" : v[n] ? "correct" : null));
      i = j;
    }
    const m = new Map(flat.filter((f) => f.set).map((f) => [f.k, f.set]));
    if (!m.size) return ayahs;
    return ayahs.map((a) => ({ ...a, words: a.words.map((w) => { const s = m.get(a.number + ":" + w.index); return s ? { ...w, status: s, reason: null, heard: s === "correct" ? "" : w.heard } : w; }) }));
  }
  get waiting() { return this._w; }
  again(flat, i, j, marked) {
    this.runs++;
    const before = i ? this.at.get(flat[i - 1].k) ?? 0 : 0;
    let a = Math.max(0, Math.min(before, marked) - 1.6 * RATE); const b = Math.min(this.now, marked + WAIT + STEP);
    if (b - a > MAX) a = b - MAX;
    const want = flat.slice(i, j + 1).map((f) => this.expectedOf(f.a.number)[f.w.index]);
    const ok = want.map(() => false);
    const starts = [a, ...[...this.quiet].filter((q) => q > a + 0.3 * RATE && q < b - RATE).filter((q, n, l) => l[n + 1] === undefined || l[n + 1] - q > STEP)].slice(0, 4);
    for (const s of starts) {
      const heard = plain(this.t.transcribe(this.cut(s, b)).join(""));
      if (globalThis.DBG) console.log("     [" + (s / RATE).toFixed(1) + "-" + (b / RATE).toFixed(1) + "] want", want.join(" "), "\n        heard", heard);
      if (heard.includes(open(want.join("")).replace(/(.)\1+/gu, "$1"))) return want.map(() => true);
      want.forEach((w, n) => { if (w.length >= 6 && heard.includes(open(w))) ok[n] = true; });
    }
    return ok;
  }
}
