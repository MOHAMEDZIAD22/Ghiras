// Ghiras: based on worker.js of Golden Quran's tasmee-engine (Unlicense). Added: it notices when the
// reciter is no longer at the expected place ("where"), and can move the session there ("jump").
import { Tasmee } from "./tasmee.js";

let tasmee = null, locator = null;
const checkers = new Map();
const judged = (w) => w.status !== "pending" && w.status !== "current";
const KEEP = 12 * 16000, FIRST = 2 * 16000, AGAIN = 1.6 * 16000, LETTERS = 9;

function view(k) { return k.before.concat(k.c.ayahs); }
function state(id, k, changed) {
  const { level, speech } = k.c.level;
  postMessage({
    type: "state", id, changed, ayahs: changed ? view(k) : undefined, currentAyah: k.before.length + k.c.currentAyah,
    done: k.c.done, error: k.c.error, level, speech,
  });
}
function open(sura, first, last, before = []) {
  return { c: tasmee.checker(sura, first, last), sura, last, before, best: 0, buf: [], size: 0, stuck: 0, next: FIRST };
}
const join = (buf) => { const o = new Float32Array(buf.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of buf) { o.set(x, i); i += x.length; } return o; };
const letters = (t) => t.replace(/[\u064B-\u065F\u0670]/g, "").length;

function watch(id, k, samples) {
  k.buf.push(samples); k.size += samples.length;
  while (k.size > KEEP && k.buf.length > 1) k.size -= k.buf.shift().length;
  const n = k.c.ayahs.reduce((s, a) => s + a.words.filter(judged).length, 0);
  if (n > k.best) {
    if (k.off) postMessage({ type: "where", id, ok: true });
    k.best = n; k.stuck = 0; k.next = FIRST; k.off = false;
    while (k.size > 4800 && k.buf.length > 1) k.size -= k.buf.shift().length;
    return;
  }
  const { level, speech } = k.c.level;
  if (speech || level > 0.05) k.stuck += samples.length;
  if (k.stuck < k.next || k.c.done) return;
  k.next = k.stuck + AGAIN;
  const heard = tasmee.transcribe(join(k.buf)).join(""), text = tasmee.readable(heard);
  if (letters(text) < LETTERS) return;
  locator ??= tasmee.locator();
  const r = locator.locate(heard);
  k.off = true;
  postMessage({ type: "where", id, ok: false, none: n === 0 && k.before.length === 0, heard: text, sura: r.kind === "found" ? r.sura : 0, ayah: r.kind === "found" ? r.ayah : 0 });
}

async function handle(m) {
  const k = checkers.get(m.id);
  switch (m.type) {
    case "load":
      tasmee = await Tasmee.load(m.options);
      postMessage({ type: "loaded", version: tasmee.version, kernels: tasmee.kernels });
      break;
    case "open": {
      const s = open(m.sura, m.first, m.last);
      checkers.set(m.id, s);
      state(m.id, s, true);
      break;
    }
    case "feed":
      if (k) { state(m.id, k, k.c.feed(m.samples)); watch(m.id, k, m.samples); }
      break;
    case "jump": {                      // go on from another ayah of the passage; what was passed over is marked as not heard
      if (!k) break;
      const before = view(k).filter((a) => a.number < m.ayah)
        .map((a) => ({ ...a, complete: true, words: a.words.map((w) => (judged(w) ? w : { ...w, status: "wrong", reason: null, heard: "" })) }));
      const audio = join(k.buf);
      k.c.free();
      const s = open(k.sura, m.ayah, k.last, before);
      checkers.set(m.id, s);
      s.c.feed(audio);                  // what was already said of it
      s.best = s.c.ayahs.reduce((n, a) => n + a.words.filter(judged).length, 0);
      state(m.id, s, true);
      break;
    }
    case "reopen": {                    // another passage, on the same microphone
      const audio = k ? join(k.buf) : null;
      k?.c.free();
      const s = open(m.sura, m.first, m.last);
      checkers.set(m.id, s);
      state(m.id, s, true);
      if (audio) state(m.id, s, s.c.feed(audio));
      s.best = s.c.ayahs.reduce((n, a) => n + a.words.filter(judged).length, 0);
      break;
    }
    case "end":
      if (k) state(m.id, k, k.c.end());
      postMessage({ type: "ended", id: m.id });
      break;
    case "hear":
      if (k) state(m.id, k, k.c.hear(m.phonemes, m.final));
      break;
    case "close":
      k?.c.free();
      checkers.delete(m.id);
      break;
  }
}

let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(() => handle(data)).catch((e) => {
    postMessage({ type: "failed", id: data.id, during: data.type, message: String(e?.message ?? e) });
  });
};
