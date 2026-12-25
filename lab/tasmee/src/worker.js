// The engine in a worker: a page's main thread never waits for the model. live.js is the other end.
// Based on worker.js of Golden Quran's tasmee-engine (Unlicense); the session is Ghiras's (session.js).
import { Tasmee } from "./tasmee.js";
import { Session } from "./session.js?v=4";

let tasmee = null;
const sessions = new Map();
function state(id, s, changed) {
  const { level, speech } = s.c.level;
  postMessage({ type: "state", id, changed, ayahs: changed ? s.view() : undefined, currentAyah: s.currentAyah, done: s.done, error: s.c.error, level, speech });
}
async function handle(m) {
  const s = sessions.get(m.id);
  const put = (n) => { sessions.set(m.id, n); state(m.id, n, true); };
  switch (m.type) {
    case "load":
      tasmee = await Tasmee.load(m.options);
      postMessage({ type: "loaded", version: tasmee.version, kernels: tasmee.kernels });
      break;
    case "open": s?.free(); put(new Session(tasmee, m.sura, m.first, m.last)); break;
    case "feed":
      if (s) { state(m.id, s, s.feed(m.samples)); const w = s.where(); if (w) postMessage({ type: "where", id: m.id, ...w }); }
      break;
    case "jump": if (s) put(s.moved(s.sura, m.ayah, s.last, true)); break;
    case "reopen": if (s) put(s.moved(m.sura, m.first, m.last, false)); break;
    case "end":
      if (s) state(m.id, s, s.end());
      postMessage({ type: "ended", id: m.id });
      break;
    case "close": s?.free(); sessions.delete(m.id); break;
  }
}
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  queue = queue.then(() => handle(data)).catch((e) => {
    postMessage({ type: "failed", id: data.id, during: data.type, message: String(e?.message ?? e) });
  });
};
