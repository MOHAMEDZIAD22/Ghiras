// Ghiras: recitation check on the mushaf page itself. The engine runs in a worker on the device
// (src/worker.js); this file is the microphone, the words on the page, the bar and the result.
import { openMicrophone } from "./src/mic.js?v=2";

const RATE = 16000, KEPT = 12 * 60 * RATE;               // twelve minutes of the reciter's own voice, for "hear yourself"
const $ = (id) => document.getElementById(id);
const RANK = { wrong: 3, harakat: 2, current: 1, correct: 0, pending: 0 };
const done = (w) => w && w.st !== "pending" && w.st !== "current";
// The engine joins or splits one word in five ayat: engine word -> [first, last] word of the mushaf.
const FIX = { "2:181": ["m", 2], "8:6": ["m", 3], "13:37": ["m", 7], "15:7": ["s", 0], "37:130": ["m", 2] };
const span = (k, i) => {
  const f = FIX[k];
  if (!f) return [i, i];
  if (f[0] === "m") return i < f[1] ? [i, i] : i === f[1] ? [i, i + 1] : [i + 1, i + 1];
  return i <= f[1] ? [i, i] : [i - 1, i - 1];
};
const CSS = `
body.ts-on #rcBW{display:none}
html body.ts-on .rc-hide .ln{background-image:none!important}
html body.ts-on .rc-on .w.rc-ok,html body.ts-on .rc-on .w.rc-ok.rc-last{color:#1f7a3c!important;text-decoration:none}
html body.ts-on .rc-on .w.rc-har{color:#a8740c!important;background:rgba(176,125,18,.13)!important;border-radius:6px}
html body.ts-on .rc-hide .w:not(.rc-ok):not(.rc-bad):not(.rc-har):not(.rc-skip):not(.rc-show){color:transparent!important;background:0 0!important;box-shadow:none!important;text-shadow:0 0 var(--tsb,8px) color-mix(in srgb,var(--ink,#1a1208) 80%,transparent)}
html body.ts-on .rc-hide .w .vm{text-shadow:none!important;color:var(--tqt,#9a7440)!important}
html body.ts-on .rc-on .w.rc-show{color:var(--ink,#1a1208)!important;box-shadow:none!important;text-shadow:none}
html body.ts-on .rc-on .w.rc-cur{border-bottom:2.5px solid var(--lap,#0f5b4f)}
html body.ts-on .rc-on .w.rc-here{background:#ffe2a6!important;border-radius:6px;outline:2px solid #e0a52c}
[data-skin=night] body.ts-on .rc-on .w.rc-ok{color:#6fd79a!important}
[data-skin=night] body.ts-on .rc-on .w.rc-har{color:#f0c05a!important}
[data-skin=night] body.ts-on .rc-on .w.rc-here{background:#5a4312!important}
.tswh{position:fixed;z-index:66;left:10px;right:10px;bottom:calc(72px + env(safe-area-inset-bottom));max-width:560px;margin:0 auto;background:var(--card,#fff);color:var(--ink,#222);border:1.5px solid #e0a52c;border-radius:18px;padding:12px 14px;box-shadow:0 8px 26px rgba(0,0,0,.2);font:15px/1.7 "Tajawal",sans-serif}
.tswh[hidden]{display:none}
.tswh div{display:flex;gap:8px;margin-top:8px}
.tswh button{flex:1;min-height:44px;border-radius:14px;border:1px solid var(--line,#ddd);background:none;color:inherit;font:700 14.5px "Tajawal",sans-serif;padding:6px 8px}
.tswh button.pri{background:var(--lap,#0f5b4f);border-color:var(--lap,#0f5b4f);color:#fff}
.tswh button[hidden]{display:none}
.rcbd.h{background:rgba(176,125,18,.15);color:#8a5d06}
.rchar{color:#8a5d06;background:rgba(176,125,18,.15);border-radius:6px;padding:0 3px}
[data-skin=night] .rcbd.h,[data-skin=night] .rchar{color:#f0c05a}
`;

export function setup(env) {
  const { L, toAr, hidden, open, close, legacy } = env;
  document.head.appendChild(Object.assign(document.createElement("style"), { textContent: CSS }));

  let D = null, base = [], pages = [];                   // the mushaf's words
  let worker = null, ready = false, idle = 0, waiting = [];
  let mic = null, on = false, turn = 0, ending = false, shut = 0;
  let W = new Map();                                     // word of the mushaf -> { st, why, heard, at }
  let cur = null, first = 0, page = 0, turning = 0, place = null, lost = 0, asked = -1, errors = "", list = [];
  let voice = [], voiceAt = 0, voiceNow = 0;             // the reciter's own voice: 16-bit samples
  let lock = null, early = null;                         // early: heard before the place was known

  // ---- the mushaf ------------------------------------------------------------------------------
  async function mushaf() {
    if (D) return;
    const d = await (await fetch("data/mushaf2.json")).json();
    let n = 0; base = d.s.map((s) => { const b = n; n += s[2]; return b; });
    pages = window.__qMPS?.() || [];
    D = d;
  }
  const at = (s, a) => D.a[base[s - 1] + a - 1];
  const until = (s, a) => D.a[base[s - 1] + a] ?? D.w.length;
  const pageOf = (g) => { let lo = 0, hi = pages.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (pages[m] <= g) lo = m; else hi = m - 1; } return lo + 1; };
  const ayahOf = (g) => {
    let lo = 0, hi = D.a.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (D.a[m] <= g) lo = m; else hi = m - 1; }
    let s = 113; while (base[s] > lo) s--;
    return { s: s + 1, a: lo - base[s] + 1 };
  };
  const sura = (s) => (window.__surName ? window.__surName(s) : D.s[s - 1][0]);
  const count = (n, one, two, few, many) => (n === 1 ? one : n === 2 ? two : toAr(n) + " " + (n % 100 >= 3 && n % 100 <= 10 ? few : many));

  // ---- the page --------------------------------------------------------------------------------
  const boxes = () => ["pgIn", "gTxt", "gScr"].map($).filter(Boolean);
  function paint() {
    if (!on || !D) return;
    const hide = hidden();
    for (const b of boxes()) { b.classList.add("rc-on"); b.classList.toggle("rc-hide", hide); }
    const words = window.__mk.words(), size = words.length && (words.find((x) => x[0].offsetHeight) || words[0])[0].getBoundingClientRect().height;
    if (size) document.body.style.setProperty("--tsb", Math.round(Math.max(5, Math.min(14, size * 0.2))) + "px");      // as strong on a large font
    for (const [el, g] of words) {
      const w = W.get(g), st = w?.st, c = el.classList;
      c.toggle("rc-ok", st === "correct"); c.toggle("rc-bad", st === "wrong"); c.toggle("rc-har", st === "harakat");
      c.toggle("rc-cur", st === "current"); c.toggle("rc-skip", g < first && !done(w));
      if (done(w)) c.remove("rc-hint", "rc-show", "rc-here");
    }
  }
  function clean() {
    for (const el of document.querySelectorAll(".w.rc-ok,.w.rc-bad,.w.rc-har,.w.rc-cur,.w.rc-skip,.w.rc-hint,.w.rc-show,.w.rc-here")) el.classList.remove("rc-ok", "rc-bad", "rc-har", "rc-cur", "rc-skip", "rc-hint", "rc-show", "rc-here", "rc-last");
    for (const b of boxes()) b.classList.remove("rc-on", "rc-hide");
  }
  function tally() { let ok = 0, bad = 0, har = 0; for (const w of W.values()) w.st === "correct" ? ok++ : w.st === "wrong" ? bad++ : w.st === "harakat" && har++; return { ok, bad, har }; }
  function bar(text) {
    const { ok, bad, har } = tally(), n = ok + bad + har;
    $("rcErr").textContent = n ? L(bad ? count(bad, "خطأ واحد", "خطآن", "أخطاء", "خطأً") : "بلا أخطاء", bad + (bad === 1 ? " mistake" : " mistakes")) : "";
    $("rcPct").textContent = text || (n ? L(toAr(Math.round((100 * (ok + har)) / n)) + "٪ صحيح", Math.round((100 * (ok + har)) / n) + "% correct") : ready ? L("ابدأ التلاوة", "Start reciting") : L("جارٍ التجهيز…", "Getting ready…"));
  }
  const next = () => { let g = cur ? at(cur.s, cur.a || 1) : first; const z = cur ? until(cur.s, cur.a || 1) : first + 1; while (g < z - 1 && done(W.get(g))) g++; return g; };
  const element = (g) => window.__mk.words().find((x) => x[1] === g)?.[0];
  /** The reciter went on to another page: turn it for them. */
  function follow(now) {
    const p = pageOf(next());
    if (p === page) return;
    page = p; clearTimeout(turning); turning = 0;
    const go = () => { turning = 0; if (on && page === p && window.__cp !== p) try { window.setPage(p, p > window.__cp ? "next" : "prev", true); } catch (e) { console.error(e); } };
    now || p !== window.__cp + 1 ? go() : (turning = setTimeout(go, 700));
  }
  /** The reader turned the page by hand: go on from the first ayah there that was not recited yet. */
  function turned() {
    const p = window.__cp, scroll = $("gScr");
    if (!cur || ending || turning || !p || p === page || (scroll && scroll.offsetParent)) return;
    page = p; const from = pages[p - 1], to = pages[p] ?? D.w.length; let g = from;
    while (g < to && done(W.get(g))) g++;
    const y = ayahOf(g < to ? g : from), b = at(y.s, y.a);
    if (![...W.values()].some(done)) first = b;
    goTo(y.s, y.a); bar();
  }
  function visible() {
    const e = document.querySelector(".w.rc-cur"); if (!e) return;
    const r = e.getBoundingClientRect();
    if (r.height && (r.top < 90 || r.bottom > innerHeight - 120)) e.scrollIntoView({ block: "center", behavior: "smooth" });
  }

  // ---- the engine ------------------------------------------------------------------------------
  function engine() {
    clearTimeout(idle);
    if (worker) return;
    ready = false;
    worker = new Worker(new URL("./src/worker.js?v=2", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }) => message(data);
    worker.onerror = (e) => { e.preventDefault?.(); broken(e.message); };
    worker.postMessage({ type: "load" });
  }
  function drop() { worker?.terminate(); worker = null; ready = false; }
  function broken(why) {
    console.error("tasmee:", why);
    const was = on; drop(); for (const w of waiting.splice(0)) w();
    if (!was) return;
    stop(true);
    if (navigator.onLine === false) return toast(L("المصحّح يحتاج الإنترنت أول مرة فقط لتنزيله (٢٥ ميغا)", "The checker needs internet only the first time, to download it (25 MB)"));
    if (legacy(1)) toast(L("تعذّر تشغيل المصحّح الجديد، انتقلنا إلى خدمة الجهاز", "The new checker could not start, so we switched to the phone’s service")); else toast(L("تعذّر تشغيل المصحّح. حاول مرة أخرى", "The checker could not start. Try again"));
  }
  function goTo(s, a, carry) {
    turn++; place = null; lost = 0; $("tsWh").hidden = true; asked = -1;
    for (const el of document.querySelectorAll(".w.rc-here,.w.rc-hint,.w.rc-show")) el.classList.remove("rc-here", "rc-hint", "rc-show");
    cur = { s, a };
    worker.postMessage({ type: "open", s, a, turn, carry: !!carry });
    if (early) { for (const x of early) worker.postMessage({ type: "feed", turn, samples: x }); early = null; }
  }
  function message(m) {
    if (m.type === "progress") { if (on && !ready && m.p < 1) bar(L("تجهيز المصحّح " + toAr(Math.round(m.p * 100)) + "٪", "Preparing " + Math.round(m.p * 100) + "%")); return; }
    if (m.type === "loaded") { ready = true; if (on) bar(); return; }
    if (m.type === "failed") return broken(m.message);
    if (m.turn !== turn) return;
    if (m.type === "ended") { for (const w of waiting.splice(0)) w(); return; }
    if (!on) return;
    if (m.type === "where") return where(m);
    const dot = document.querySelector("#rcBar .rcdot"); if (dot) dot.style.transform = "scale(" + (1 + Math.min(1, m.level * 2.5)).toFixed(2) + ")";
    cur = { s: m.s, a: m.a };
    if (m.ayahs?.length) {
      for (const y of m.ayahs) {
        const g = at(y.s, y.a), k = y.s + ":" + y.a, got = new Map();
        y.words.forEach(([st, why, heard, when], i) => {
          const [a, z] = span(k, i);
          for (let j = a; j <= z; j++) { const was = got.get(j); if (!was || RANK[st] > RANK[was.st]) got.set(j, { st, why, heard, at: when }); }
        });
        for (const [j, w] of got) w.st === "pending" ? W.delete(g + j) : W.set(g + j, w);
      }
      lost = 0; paint(); bar(); follow(); visible();
    }
    if (m.error && m.error !== errors) {
      errors = m.error;
      if (m.error === "mic-silent") { stop(true); toast(L("المايكروفون لا يلتقط صوتًا. تأكد أنه غير مستعمل في تطبيق آخر", "The microphone hears nothing. Check that no other app is using it")); } else broken(m.error);
    }
  }

  // ---- somewhere else in the mushaf ------------------------------------------------------------
  function where(m) {
    const box = $("tsWh"), here = { s: cur.s, a: cur.a || 1 };
    if (m.ok) { lost = 0; box.hidden = true; for (const e of document.querySelectorAll(".w.rc-here")) e.classList.remove("rc-here"); return; }
    if (m.s === here.s && m.a <= here.a && m.a > here.a - 4) return;             // this ayah, or going over the last ones again
    if (m.none && ![...W.values()].some(done)) {                                  // they simply started from another place
      if (!m.s) return;
      first = at(m.s, m.a); W.clear(); goTo(m.s, m.a, true); follow(true); paint();
      return toast(L("سورة " + sura(m.s) + "، آية " + toAr(m.a), sura(m.s) + ", ayah " + m.a));
    }
    const ahead = m.s === here.s && m.a > here.a;
    lost = lost || voiceNow;
    if ((!m.s || (ahead && m.a - here.a <= 3)) && voiceNow - lost < 7 * RATE) return;     // the engine may only be slow: it often catches up
    place = m;
    $("tsWt").textContent = ahead ? L(`انتقلت إلى آية ${toAr(m.a)}، وأنت عند آية ${toAr(here.a)}.`, `You moved to ayah ${m.a}; you were at ayah ${here.a}.`)
      : m.s ? L(`ما قرأته من سورة ${sura(m.s)}، آية ${toAr(m.a)}. وأنت عند الكلمة المعلّمة.`, `That is from ${sura(m.s)}, ayah ${m.a}. You were at the marked word.`)
      : L("ما سمعته لا يوافق هذا الموضع. أكمل من الكلمة المعلّمة.", "That does not match this place. Go on from the marked word.");
    $("tsGo").hidden = !m.s;
    $("tsGo").textContent = ahead ? L("أكمل من آية " + toAr(m.a), "Go on from ayah " + m.a) : L("انتقل إليها", "Go there");
    box.hidden = false;
    const g = next(); if (pageOf(g) === window.__cp) element(g)?.classList.add("rc-here");
  }
  function moveOn() {
    const m = place; if (!m) return;
    const here = next(), there = at(m.s, m.a);
    if (m.s === cur.s && there > here && there - here < 250) for (let g = here; g < there; g++) if (!done(W.get(g))) W.set(g, { st: "wrong", why: null, heard: "", at: voiceNow });     // left out
    goTo(m.s, m.a, true); paint(); bar(); follow(true);
  }
  function reveal() { const g = next(); element(g)?.classList.add("rc-show"); $("tsWh").hidden = true; }

  // ---- start and stop --------------------------------------------------------------------------
  function keep(x) {
    const y = new Int16Array(x.length);
    for (let i = 0; i < x.length; i++) y[i] = Math.max(-1, Math.min(1, x[i])) * 32767;
    voice.push(y); voiceNow += y.length;
    while (voiceNow - voiceAt > KEPT) voiceAt += voice.shift().length;
  }
  async function start(from) {
    if (on) return;
    on = true; ending = false; errors = ""; W = new Map(); cur = null; page = 0; place = null;
    voice = []; voiceAt = voiceNow = 0; early = [];
    if (!$("tsWh")) {
      document.body.insertAdjacentHTML("beforeend", `<div class="tswh" id="tsWh" role="alert" hidden><span id="tsWt"></span><div><button class="pri" id="tsGo"></button><button id="tsSh">${L("اكشف الكلمة", "Show the word")}</button></div></div>`);
      $("tsGo").onclick = moveOn; $("tsSh").onclick = reveal;
    }
    document.body.classList.add("ts-on"); open(); engine(); worker.postMessage({ type: "zero" }); bar();
    const mine = ++shut;
    if (!ready && !window.Capacitor?.isNativePlatform?.()) setTimeout(() => { if (on && !ready && mine === shut) toast(L("أول مرة فقط: يُنزَّل المصحّح (٢٥ ميغابايت)", "First time only: downloading the checker (25 MB)")); }, 1800);
    // the microphone first: a browser opens it only from a tap. What it hears waits for the engine.
    const micro = openMicrophone((x) => { if (!on || ending) return; keep(x); early ? early.push(x) : worker?.postMessage({ type: "feed", turn, samples: x, t: Date.now() }); }, { onEnded: () => on && !ending && stop() });
    micro.catch(() => {});
    try { await mushaf(); } catch { stop(true); return toast(L("تعذّر تحميل نص المصحف", "Could not load the mushaf text")); }
    if (!on || mine !== shut) return micro.then((m) => m.close(), () => {});
    const p = window.__cp || 1, here = from || ayahOf(pages[p - 1]);
    first = at(here.s, here.a); page = p; goTo(here.s, here.a); paint(); bar();
    try { mic = await micro; } catch (e) {
      stop(true);
      if (e?.name === "NotAllowedError" || e?.name === "SecurityError") return toast(L("اسمح للتطبيق باستخدام المايكروفون من إعدادات الجهاز", "Allow the microphone in your device settings"));
      if (!legacy(1)) toast(L("تعذّر فتح المايكروفون", "Could not open the microphone"));
      return;
    }
    if (!on || mine !== shut) { mic?.close(); mic = null; return; }
    try { lock = await navigator.wakeLock?.request("screen"); } catch {}
  }
  async function stop(quiet) {
    if (!on || ending) return;
    ending = true; shut++;
    mic?.close(); mic = null; $("tsWh") && ($("tsWh").hidden = true);
    lock?.release?.().catch(() => {}); lock = null;
    if (!quiet && worker && ready && voiceNow > RATE / 2) {
      bar(L("أراجع ما سمعته…", "Checking…"));
      worker.postMessage({ type: "end" });
      await Promise.race([new Promise((r) => waiting.push(r)), new Promise((r) => setTimeout(r, 9000))]);
    }
    on = false; ending = false;
    clean(); document.body.classList.remove("ts-on"); close();
    clearTimeout(idle); idle = setTimeout(drop, 120000);
    save();
    if (!quiet) result(); else try { window.__mk.paint(); } catch {}
  }

  // ---- the result ------------------------------------------------------------------------------
  /** The mistakes on this device: three correct recitations clear one. */
  function save() {
    if (!window.__mk || !D) return;
    const m = window.__mk.get(); let cleared = 0, n = 0;
    for (const [g, w] of W) {
      if (w.st === "wrong") { const y = ayahOf(g), was = m[g] || [0]; m[g] = [was[0] + 1, 0, Date.now(), w.heard ? "w" : "m", y.s, y.a, pageOf(g)]; n++; }
      else if (w.st === "correct" && m[g]) { m[g][1] = (m[g][1] || 0) + 1; n++; if (m[g][1] >= 3) { delete m[g]; cleared++; } }
    }
    if (n) window.__mk.set(m);
    if (cleared) toast(L("أتقنت " + count(cleared, "موضعًا", "موضعين", "مواضع", "موضعًا") + " بعد ٣ تسميعات صحيحة 🌱", `You mastered ${cleared} spot(s) after 3 correct recitations 🌱`));
  }
  const esc = (t) => String(t).replace(/[&<>"]/g, (c) => "&#" + c.charCodeAt(0) + ";");
  const icon = (p) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
  const WHY = { vowel: ["انتبه للحركة", "Check the vowel"], madd: ["انتبه للحركة أو المد", "Check the vowel or madd"], ghunnah: ["انتبه للغنّة", "Check the ghunnah"], qalqalah: ["انتبه للقلقلة", "Check the qalqalah"] };
  function result() {
    const { ok, bad, har } = tally(), n = ok + bad + har;
    if (!n) return toast(L("لم أسمع تلاوة. جرّب مرة أخرى", "No recitation was heard. Try again"));
    const by = new Map();
    for (const g of [...W.keys()].sort((x, y) => x - y)) { const w = W.get(g); if (w.st !== "wrong" && w.st !== "harakat") continue; const y = ayahOf(g), k = y.s + ":" + y.a; if (!by.has(k)) by.set(k, { ...y, g: [] }); by.get(k).g.push(g); }
    list = [...by.values()];
    const many = new Set(list.map((y) => y.s)).size > 1, pct = Math.round((100 * (ok + har)) / n), sheet = $("gSheet");
    const head = bad ? L(count(bad, "خطأ واحد", "خطآن", "أخطاء", "خطأً"), bad + (bad > 1 ? " mistakes" : " mistake")) + (har ? L(" و" + count(har, "تنبيه", "تنبيهان", "تنبيهات", "تنبيهًا"), ", " + har + " to check") : "") : har ? L(count(har, "تنبيه واحد", "تنبيهان", "تنبيهات", "تنبيهًا"), har + " to check") : L("ما شاء الله، بلا أخطاء ✓", "Masha’Allah, no mistakes ✓");
    sheet.innerHTML = `<button class="gx" data-close aria-label="${L("إغلاق", "Close")}">×</button><h3>${L("نتيجة التسميع", "Recitation result")}</h3><p class="rchead${bad || har ? "" : " good"}">${head} <small>· ${L(toAr(ok + har) + " من " + toAr(n) + " كلمة", ok + har + " of " + n + " words")}${bad ? " · " + L(toAr(pct) + "٪", pct + "%") : ""}</small></p>` +
      list.map((y, i) => {
        const ws = y.g.map((g) => W.get(g)), a = at(y.s, y.a), z = until(y.s, y.a), show = [];
        for (let g = a, gap = false; g < z; g++) {
          const w = W.get(g), near = z - a <= 16 || y.g.some((e) => Math.abs(e - g) <= 4);
          if (!near) { if (!gap) show.push("…"); gap = true; continue; }
          gap = false; show.push(w?.st === "wrong" ? `<span class="${w.heard ? "rcexp" : "rcmiss"}">${D.w[g]}</span>` : w?.st === "harakat" ? `<span class="rchar">${D.w[g]}</span>` : D.w[g]);
        }
        const heard = y.g.filter((g) => W.get(g).heard).map((g) => `<span class="rcgot">${esc(W.get(g).heard)}</span>`), why = [...new Set(ws.filter((w) => w.st === "harakat").map((w) => WHY[w.why] || WHY.vowel))];
        return `<div class="rccard" data-ti="${i}"><div class="rcch"><span class="rcay">${many ? esc(sura(y.s)) + " · " : ""}${L("الآية ", "Ayah ")}${toAr(y.a)}</span>` +
          (ws.some((w) => w.st === "wrong" && w.heard) ? `<span class="rcbd w">${L("كلمة خطأ", "Wrong word")}</span>` : "") + (ws.some((w) => w.st === "wrong" && !w.heard) ? `<span class="rcbd m">${L("كلمات لم تُسمع", "Words not heard")}</span>` : "") + why.map((t) => `<span class="rcbd h">${L(t[0], t[1])}</span>`).join("") +
          `</div><div class="rcq">${show.join(" ")}</div>` + (heard.length ? `<div class="rclb">${L("ما سُمع", "Heard")}</div><div class="rcq rch">${heard.join(" · ")}</div>` : "") +
          `<div class="rcbtn"><button data-tp="${i}">${icon('<path d="M8 5v14l11-7z" fill="currentColor"/>')}${L("اسمعها من الشيخ", "Hear the reciter")}</button>` + (mineOf(y) ? `<button data-tv="${i}">${icon('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>')}${L("اسمع نفسك", "Hear yourself")}</button>` : "") +
          `<button data-tr="${i}">${icon('<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>')}${L("سمّعها مرة ثانية", "Recite it again")}</button><button data-tx="${i}" class="rcx2">${icon('<path d="M5 12l5 5 9-10"/>')}${L("ليس خطأ", "Not a mistake")}</button></div></div>`;
      }).join("") +
      `<div class="rcact"><button data-rcpast class="pri">${L("أخطائي السابقة", "My past mistakes")}</button><button data-ts>${L("أرسل التسجيل", "Send the recording")}</button><button data-ta>${L("أعد التسميع", "Recite again")}</button><button data-close>${L("إغلاق", "Close")}</button></div><p class="note" style="margin:10px 2px 0;font-size:12.5px;line-height:1.8">${L("المصحّح يساعدك على المراجعة وقد يخطئ، وقد لا ينتبه لبعض أخطاء الحركات، ولا يغني عن القراءة على شيخ متقن. صوتك لا يخرج من جهازك إلا إذا ضغطت «أرسل التسجيل».", "The checker helps you revise. It can be wrong and may miss some vowel mistakes, and it does not replace reading to a qualified teacher. Your voice leaves your device only if you tap “Send the recording”.")}</p>`;
    sheet.scrollTop = 0; sheet.hidden = false; $("gDim").hidden = false;
    try { window.__mk.paint(); } catch {}
    if (!sheet._ts) { sheet._ts = 1; sheet.addEventListener("click", act); }
  }
  /** Where an ayah is in the kept voice: from a little before its first word to its last. */
  function mineOf(y) {
    let a = Infinity, z = 0;
    for (let g = at(y.s, y.a); g < until(y.s, y.a); g++) { const w = W.get(g); if (done(w) && w.at) { a = Math.min(a, w.at); z = Math.max(z, w.at); } }
    if (!z) return null;
    a = Math.max(voiceAt, a - 3 * RATE); z = Math.min(voiceNow, z + 0.4 * RATE);
    return z - a > RATE / 2 ? [a, z] : null;
  }
  /** The kept voice between two points, as a WAV file. */
  function wav(from0, to0) {
    const all = new Int16Array(to0 - from0); let p = voiceAt;
    for (const x of voice) { const from = Math.max(from0, p), to = Math.min(to0, p + x.length); if (to > from) all.set(x.subarray(from - p, to - p), from - from0); p += x.length; }
    const h = new DataView(new ArrayBuffer(44)), t = (o, s) => { for (let i = 0; i < 4; i++) h.setUint8(o + i, s.charCodeAt(i)); }, b = all.length * 2;
    t(0, "RIFF"); h.setUint32(4, 36 + b, true); t(8, "WAVE"); t(12, "fmt "); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true); h.setUint32(24, RATE, true); h.setUint32(28, RATE * 2, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true); t(36, "data"); h.setUint32(40, b, true);
    return new Blob([h, all], { type: "audio/wav" });
  }
  /** Only when the reciter asks: the system's own share sheet. */
  async function send() {
    const f = ayahOf(first), z = ayahOf(Math.max(...W.keys())), name = `ghiras-tasmee-${f.s}-${f.a}-to-${z.s}-${z.a}.wav`, file = new File([wav(voiceAt, voiceNow)], name, { type: "audio/wav" });
    const fs = window.capacitorFilesystemPluginCapacitor?.Filesystem, sh = window.capacitorShare?.Share;
    if (window.Capacitor?.isNativePlatform?.() && fs && sh) try {
      const data = await new Promise((ok, no) => { const f = new FileReader(); f.onload = () => ok(String(f.result).split(",")[1]); f.onerror = no; f.readAsDataURL(file); });
      const w = await fs.writeFile({ path: name, data, directory: "CACHE" });
      return void await sh.share({ title: name, files: [w.uri] }).catch(() => {});
    } catch (e) { console.error(e); }
    try { if (navigator.canShare?.({ files: [file] })) return await navigator.share({ files: [file], title: name }); } catch (e) { if (e?.name === "AbortError") return; }
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(file), download: name }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  let player = null;
  function playMine(y) {
    const r = mineOf(y); if (!r) return;
    try { if (player) { player.pause(); URL.revokeObjectURL(player.src); } } catch {}
    player = new Audio(URL.createObjectURL(wav(r[0], r[1]))); player.play().catch(() => {});
  }
  function act(e) {
    const b = e.target.closest("[data-tp],[data-tv],[data-tr],[data-tx],[data-ta],[data-ts]"); if (!b) return;
    if ("ts" in b.dataset) return void send();
    const shutSheet = () => { $("gSheet").hidden = true; $("gDim").hidden = true; }, y = list[+(b.dataset.tp ?? b.dataset.tv ?? b.dataset.tr ?? b.dataset.tx)];
    if ("ta" in b.dataset) { shutSheet(); const g = first, f = ayahOf(g); if (pageOf(g) !== window.__cp) window.setPage(pageOf(g), "prev", true); return start(f); }
    if (!y) return;
    if (b.dataset.tp !== undefined) return void window.__playAyah?.(y.s, y.a);
    if (b.dataset.tv !== undefined) return playMine(y);
    if (b.dataset.tr !== undefined) { shutSheet(); const p = pageOf(at(y.s, y.a)); if (p !== window.__cp) window.setPage(p, p > window.__cp ? "next" : "prev", true); return start({ s: y.s, a: y.a }); }
    window.__mk.del(y.g.filter((g) => window.__mk.get()[g])); try { window.__mk.paint(); } catch {}
    const c = b.closest(".rccard"); c.classList.add("done"); c.querySelector(".rcbtn").innerHTML = `<span class="rcok">✓ ${L("مُسح", "Cleared")}</span>`;
  }

  // ---- the bar's buttons -----------------------------------------------------------------------
  function again(s, a) {
    const g = at(s, a); for (const k of [...W.keys()]) if (k >= g) W.delete(k);
    if (g < first) first = g;
    goTo(s, a); paint(); bar(); page = 0; follow(true);
  }
  function button(id) {
    if (!cur || ending) return;
    if (id === "rcRe") { const y = ayahOf(Math.max(pages[(window.__cp || 1) - 1], first >= pages[window.__cp - 1] && first < (pages[window.__cp] ?? Infinity) ? first : 0)); return again(y.s, y.a); }
    if (id === "rcBA") {
      const s = cur.s, a = cur.a || 1, g = at(s, a); let some = false;
      for (let k = g; k < until(s, a); k++) if (done(W.get(k))) some = true;
      if (some || g === 0) return again(s, a);
      const y = ayahOf(g - 1); return again(y.s, y.a);
    }
    if (id === "rcHint") {
      const g = next(), el = element(g); if (!el) return;
      if (asked === g) { el.classList.remove("rc-hint"); return el.classList.add("rc-show"); }
      asked = g; const t = D.w[g].replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, "").trim();
      el.dataset.h = t[0] === "ٱ" ? "ا" : t[0] || ""; el.classList.add("rc-hint");
    }
  }
  document.addEventListener("visibilitychange", () => { if (document.hidden && on && mic) stop(); });

  return { get on() { return on; }, start, stop, button, paint() { if (on && D) { turned(); paint(); } } };
}
