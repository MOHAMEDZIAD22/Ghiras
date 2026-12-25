// The engine in a worker, so that the page never waits for the model. page.js is the other end.
// Based on worker.js of Golden Quran's tasmee-engine (Unlicense); the session is Ghiras's (session.js).
import { Tasmee } from "./tasmee.js?v=2";
import { Session, passage, rowsFrom } from "./session.js?v=2";

const WORDS = 4000;                     // about a juz at a time
let tasmee = null, spans = null, s = null, sent = new Map(), turn = 0;
let heard = 0, off = 0;                 // all the samples there were, and where in them the session began

const url = (name) => new URL("../dist/" + name, import.meta.url);
async function bytes(name, tell) {
  const r = await fetch(url(name));
  if (!r.ok && r.status) throw new Error(name + ": HTTP " + r.status);
  const size = +r.headers.get("content-length") || 24594952;
  if (!tell || !r.body?.getReader) return new Uint8Array(await r.arrayBuffer());
  const parts = [], reader = r.body.getReader(); let n = 0;
  for (;;) { const { done, value } = await reader.read(); if (done) break; parts.push(value); n += value.length; tell(Math.min(1, n / size)); }
  const all = new Uint8Array(n); let i = 0;
  for (const p of parts) { all.set(p, i); i += p.length; }
  return all;
}

async function load() {
  const [wasm, table, model] = await Promise.all([bytes("tasmee.wasm"), bytes("word_spans.json"), bytes("model.tsm", (p) => postMessage({ type: "progress", p }))]);
  tasmee = await Tasmee.load({ wasm, wasmNoSimd: url("tasmee-nosimd.wasm").href, spans: table, model });
  spans = JSON.parse(new TextDecoder().decode(table));
}

/** Only the ayat that changed are sent. */
function state(changed) {
  const { level, speech } = s.c.level; const m = { type: "state", turn, level, speech, error: s.c.error, s: s.row.s, a: s.row.a };
  if (changed) {
    m.ayahs = s.view().filter((y) => {
      const k = y.s + ":" + y.a, v = y.words.map((w) => w[0] + w[2]).join();
      if (sent.get(k) === v) return false;
      const fresh = !sent.has(k) && y.words.every((w) => w[0] === "pending");
      sent.set(k, v);
      return !fresh;
    }).map((y) => ({ ...y, words: y.words.map((w) => [w[0], w[1], w[2], w[3] + off]) }));
  }
  postMessage(m);
}
function open(at, audio) {
  const rows = rowsFrom(spans, at.s, at.a, WORDS);
  s?.free(); s = null; sent = new Map();
  s = new Session(passage(tasmee, spans, rows), tasmee);
  if (audio) s.take(audio);
  off = heard - s.now;
  state(true);
}
/** The passage is over: the next one opens at the ayah after it, on the last of the audio. */
function onward() {
  const end = s.t.rows.at(-1), next = rowsFrom(spans, end.s, end.a, 600).slice(1).find((r) => r.a);
  if (next) open(next, s.audio(s.now - 1.6 * 16000).slice());
}

async function handle(m) {
  switch (m.type) {
    case "load": if (!tasmee) await load(); postMessage({ type: "loaded" }); break;
    case "open": turn = m.turn; open(m, m.carry && s ? s.carried() : null); break;
    case "feed": {
      heard += m.samples.length;
      if (!s || m.turn !== turn) break;
      const hurry = m.t && Date.now() - m.t > 1200, changed = s.feed(m.samples, hurry);
      state(changed);
      const w = hurry ? null : s.where();
      if (w?.begun) open({ s: w.s, a: 1 }, s.carried());       // no basmala was said
      else if (w) postMessage({ type: "where", turn, ...w });
      if (s.done) onward();
      break;
    }
    case "zero": heard = 0; off = 0; break;
    case "end": if (s) { s.end(); state(true); } postMessage({ type: "ended", turn }); break;
  }
}
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(() => handle(data)).catch((e) => postMessage({ type: "failed", during: data.type, message: String(e?.message ?? e) }));
};
