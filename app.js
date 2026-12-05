/* Maç Analiz — arkadaş sitesi. Veri: data.json (yerel uygulamadan yayınlanır).
   Tüm metinler textContent ile yazılır; kupon ve kupon geçmişi (tutarlar dahil) sadece bu cihazın tarayıcısında
   saklanır, hiçbir yere gönderilmez. Geçmiş hesapları history.js'te (History), elle girilen iddaa oranları ve
   beklenen değer iddaa.js'te (Iddaa, §29). */
"use strict";

const TZ = "Europe/Istanbul";
const STORE = "macanaliz.kupon.v1";
const HSTORE = "macanaliz.gecmis.v1"; // §27 oynanan kuponlar + aylık bütçe
const ISTORE = "macanaliz.iddaa.v1"; // §29 elle girilen iddaa oranları (maç detayı, Kuponum, Oynadım ortak); §34 otomatik de
const OTO_STORE = "macanaliz.iddaa.oto.v1"; // §34 "0" = otomatik çekme kapalı (varsayılan açık)
const DURUM_STORE = "macanaliz.iddaa.durum.v1"; // §34 son çekim durumu (spor başına)
const TAKIM_STORE = "macanaliz.iddaa.takim.v1"; // §34 yedek eşlemeyle öğrenilen iddaa takım id → bizim ad (bu cihaz)
function learnedTeams() {
  try { const x = JSON.parse(localStorage.getItem(TAKIM_STORE) || "{}"); return x && typeof x === "object" ? x : {}; } catch { return {}; }
}
/* data.json haritası + bu cihazda öğrenilenler (data.json'daki önce gelir; aynı ad iki id'ye bağlanmaz). */
function iddaaMap() {
  const base = DATA.iddaa_map, teams = { ...base.teams }, used = new Set(Object.values(teams));
  for (const [id, name] of Object.entries(learnedTeams())) if (!(id in teams) && !used.has(name)) { teams[id] = name; used.add(name); }
  return { ...base, teams };
}
function rememberTeams(learned) {
  if (!learned || !Object.keys(learned).length) return;
  try { localStorage.setItem(TAKIM_STORE, JSON.stringify({ ...learnedTeams(), ...learned })); } catch { /* yok sayılır */ }
}
const KINDS = [ // §40: Market fişi sitede önerilmez (sunucu yine üretir; geçmişteki fişler adıyla görünür)
  ["safe", History.TYPE_NAMES.safe, "yüksek olasılık, düşük oran"],
  ["risky", "Riskli", "düşük olasılık, yüksek oran"],
];
const GROUPS = {
  h2h: "Maç sonucu", double_chance: "Çifte şans", totals: "Alt / üst", btts: "Karşılıklı gol", spreads: "Handikap",
};

let DATA = null;
const state = { sport: "football", day: 0, kupon: loadKupon(), stake: 10, playing: false, histMsg: null,
  historyError: null };
state.history = loadHistory();
state.iddaa = loadIddaa();
state.hunt = loadHunt(); // §44
const byId = new Map(); // maç id → {match, sport}
const provById = new Map(); // maç id → data.json provisional_results kaydı (akşam işinin API-Football skoru, resmi değil)
const provOf = (id) => provById.get(id) || null;

/* ---------- yardımcılar ---------- */
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    const aria = k.startsWith("aria-");
    if (v === null || v === undefined || (v === false && !aria)) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true && !aria ? "" : String(v)); // aria-* değerleri "true"/"false" olmalı
  }
  for (const kid of kids.flat()) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}
const fmtTime = (iso) => new Intl.DateTimeFormat("tr-TR", { timeZone: TZ, hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
const fmtDateTime = (iso) => new Intl.DateTimeFormat("tr-TR", { timeZone: TZ, day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
const fmtDate = (iso) => new Intl.DateTimeFormat("tr-TR", { timeZone: "UTC", day: "2-digit", month: "2-digit", year: "2-digit" }).format(new Date(iso));
const pct = (p) => (p == null ? "–" : p >= 0.01 || p <= 0 ? `%${Math.round(p * 100)}` : `%${(p * 100).toFixed(1).replace(".", ",")}`);
const odds = (x) => (x == null ? "–" : Number(x).toFixed(2).replace(".", ","));
const tl = (x) => new Intl.NumberFormat("tr-TR", { style: "currency", currency: "TRY" }).format(x);
const started = (m) => new Date(m.kickoff) <= new Date();
const parseNum = (v) => parseFloat(String(v).trim().replace(",", ".")); // "1,75" → 1.75
const days = () => (DATA && DATA[state.sport]) || [];
const isMinor = (m) => m.sport === "minor"; // oranı çekilmeyen lig: sadece kendi model, fiyat yok
const matchLabel = (m) => `${m.home} – ${m.away}`;
/* Açılış günü: başlamamış maçı olan ilk gün, yoksa maçı olan ilk gün, o da yoksa bugün. */
function firstDay() {
  const ds = days();
  let i = ds.findIndex((d) => d.matches.some((m) => !started(m)));
  if (i < 0) i = ds.findIndex((d) => d.matches.length);
  return Math.max(0, i);
}

/* Model ile piyasa farkı (olasılık puanı). EDGE puan ve üstü işaretlenir (TASARIM.md §6: 5 puan). Listede sadece 1X2; alt/üst'te
   hiç işaretlenmez (2026-11-29 ölçümü: model gol seviyesini geç güncelliyor, alt/üst farkı piyasaya bilgi katmıyor). */
const EDGE = 0.05;
const diffOf = (o) => (o.model_prob == null || o.market_prob == null ? null : o.model_prob - o.market_prob);
const pts = (d) => `${d > 0 ? "+" : "−"}${Math.round(Math.abs(d) * 100)}`;
/* Takım arması (futbol, diğer ligler, NBA): listede 20px, detayda 64px daire; yoksa ya da yüklenemezse boş daire. */
function crest(m, side, size) {
  const cls = size === "lg" ? "logo lg" : "logo";
  const blank = () => h("span", { class: cls, "aria-hidden": "true" });
  const src = m.logos && m.logos[side];
  if (!src) return blank();
  const img = h("img", { class: cls, src, alt: "", loading: "lazy", decoding: "async", onerror: () => img.replaceWith(blank()) });
  return img;
}

/* MS olasılık çubuğu: ev / beraberlik / deplasman (NBA: ev / deplasman, beraberlik yok). */
const OUT3 = ["home", "draw", "away"];
const outsOf = (m) => (m.sport === "basketball" ? ["home", "away"] : OUT3);
function probs3(m, field) {
  const get = (k) => { const o = m.options.find((x) => x.market === "h2h" && x.outcome === k); return o ? o[field] : null; };
  const v = outsOf(m).map(get);
  return v.every((x) => x != null) ? v : null;
}
/* kind: "" (liste, 6px) | "lg" (detay, 8px) | "model" (detayda altta, 4px, soluk) */
function pbar(vals, kind) {
  const outs = vals.length === 2 ? ["home", "away"] : OUT3;
  return h("div", { class: kind ? `pbar ${kind}` : "pbar", "aria-hidden": "true" }, vals.map((p, i) =>
    h("span", { class: `s-${outs[i]}`, style: `flex-grow:${Math.max(p, 0.001)}` })));
}
/* Sitede gösterilen MS olasılığı harman mı (futbol §26-5, NBA §28 ayrı karar). */
const nbaBlend = () => (DATA.performance_nba && DATA.performance_nba.blend) || null;
const blendOn = (m) => (m.sport === "basketball" ? !Decide.noModel(m) && !!(nbaBlend() && nbaBlend().use_on_site) // §51 Euroleague: harman yok
  : Decide.blendShown(m, DATA.blend && DATA.blend.use_on_site)); // §48 modelsiz yeni yarışmada harman yok

const STALE_MS = 12 * 3600 * 1000;
const PROGRAM_STALE_MS = 36 * 3600 * 1000; // diğer liglerin maç programı günde bir yenilenir
/* Seçili sporun oran (diğer liglerde maç programı) zamanı; 12 saatten (program: 36) eskiyse uyarı rengi + yazı. */
function oddsStamp(sport) {
  const sp = sport || state.sport;
  if (!DATA) return null;
  let t, stale, text;
  if (sp === "minor") {
    t = DATA.minor_info && DATA.minor_info.fixtures_updated;
    stale = t && Date.now() - new Date(t).getTime() > PROGRAM_STALE_MS;
    text = t ? `Program ${fmtStamp(t)}` : "Program yok";
  } else {
    t = DATA.odds_updated && DATA.odds_updated[sp];
    stale = t && Date.now() - new Date(t).getTime() > STALE_MS;
    text = t ? `Oranlar ${fmtStamp(t)}` : "Oran yok";
  }
  return h("span", { class: stale ? "updated stale" : "updated",
    title: t ? `${sp === "minor" ? "Maç programı" : "Oranlar"}: ${fmtDateTime(t)}` : null },
    text, stale ? " · eski olabilir" : "");
}
/* Bugünse sadece saat, değilse "21 Kas 20:25". */
function fmtStamp(iso) {
  const d = new Date(iso);
  const day = (x) => new Intl.DateTimeFormat("tr-TR", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(x);
  if (day(d) === day(new Date())) return fmtTime(iso);
  return new Intl.DateTimeFormat("tr-TR", { timeZone: TZ, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(d);
}
function updateHeader() { /* eski başlık çubuğu yok: oran zamanı ekranların içinde (oddsStamp) */ }

/* ---------- tema (Sistem / Koyu / Açık; TASARIM.md §2) ---------- */
const TSTORE = "macanaliz.tema.v1";
function loadTheme() {
  try { const t = localStorage.getItem(TSTORE); return t === "dark" || t === "light" ? t : "system"; } catch { return "system"; }
}
function applyTheme(pref) {
  const root = document.documentElement;
  if (pref === "dark" || pref === "light") root.setAttribute("data-theme", pref);
  else root.removeAttribute("data-theme");
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute("content", getComputedStyle(root).getPropertyValue("--bg").trim() || "#0D1014");
}
function setTheme(pref) {
  try {
    if (pref === "system") localStorage.removeItem(TSTORE); else localStorage.setItem(TSTORE, pref);
  } catch { toast("Tema bu cihaza kaydedilemedi (tarayıcı kayıt alanı kapalı)"); }
  applyTheme(pref);
}
if (window.matchMedia) {
  const mq = matchMedia("(prefers-color-scheme: light)");
  const onChange = () => { if (loadTheme() === "system") applyTheme("system"); };
  if (mq.addEventListener) mq.addEventListener("change", onChange); else if (mq.addListener) mq.addListener(onChange);
}

/* ---------- ortak bileşenler ---------- */
const SVG_NS = "http://www.w3.org/2000/svg";
function svg(tag, attrs, ...kids) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, String(v));
  for (const kid of kids.flat(Infinity)) if (kid != null) el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  return el;
}
/* İnce çizgili ikonlar (24×24, currentColor). */
const ICONS = {
  back: ["M15 5l-7 7 7 7"], chev: ["M9 5l7 7-7 7"], share: ["M12 3v13M7 8l5-5 5 5M5 13v7h14v-7"],
  plus: ["M12 5v14M5 12h14"], down: ["M6 9l6 6 6-6"], check: ["M5 12.5l4.5 4.5L19 7.5"], trend: ["M3 17l5-5 4 3 8-9"],
  gear: ["M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z", "M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"],
};
function icon(name, size, sw) {
  const s = svg("svg", { width: size || 22, height: size || 22, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    "stroke-width": sw || 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" },
    ICONS[name].map((d) => svg("path", { d })));
  return s;
}
function removeIcon() {
  return svg("svg", { width: 20, height: 20, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "aria-hidden": "true" },
    svg("circle", { cx: 12, cy: 12, r: 9 }), svg("path", { d: "M8 12h8" }));
}
/* Grup: küçük gri bölüm başlığı + kart. title null → başlıksız. */
function sec(title, ...kids) {
  return h("section", { class: "sec" }, title ? h("h2", { class: "sec-h" }, title) : null, ...kids);
}
const card = (...kids) => h("div", { class: "card" }, ...kids);
const ocard = (...kids) => h("div", { class: "card ocard" }, ...kids); // §41 tek satırlık seçenek kartı (container)
/* Masaüstünde iki sütun (≥ 1024 px, yeterli genişlikte); mobilde display: contents — DOM sırası ve görünüm aynı kalır. */
const twoCol = (left, right) => h("div", { class: "pgrid" },
  h("div", { class: "pcol" }, left.filter(Boolean)), h("div", { class: "pcol" }, right.filter(Boolean)));
const padCard = (...kids) => h("div", { class: "card pad" }, ...kids);
const badge = (text, kind, extra) => h("span", { class: `badge${kind ? ` ${kind}` : ""}${extra ? ` ${extra}` : ""}` }, text);
/* Segmentli seçici (role=tablist). items: [[değer, etiket]]. */
function segmented(label, items, current, onSelect, extra) {
  return h("div", { class: `seg${extra ? ` ${extra}` : ""}`, role: "tablist", "aria-label": label }, items.map(([v, lab]) =>
    h("button", { type: "button", role: "tab", "aria-selected": v === current, onclick: () => { if (v !== current) onSelect(v); } }, lab)));
}
/* Ekran başlığı: büyük başlık (+ isteğe bağlı sağ yazı) ve altındakiler. */
function screenHead(title, ...rest) {
  return h("header", { class: "hd" }, h("h1", { class: "title" }, title), ...rest);
}
/* Piyasa / model karşılaştırma çubukları (olasılıklar 0..1). */
function cmpBars(rows) {
  return h("div", { class: "cmp" }, rows.flatMap(([lbl, p, kind, strong]) => [
    h("span", { class: "lbl" }, lbl),
    h("div", { class: "track", "aria-hidden": "true" }, h("span", { class: kind, style: `width:${Math.max(0, Math.min(1, p || 0)) * 100}%` })),
    h("span", { class: "val", style: strong ? "font-weight:600" : "color:var(--muted)" }, pct(p))]));
}
function backLink(href, label) {
  return h("a", { class: "back", href }, icon("back", 22, 2.2), label);
}

function toast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 1800);
}

/* ---------- kupon (localStorage) ---------- */
function loadKupon() {
  try {
    const v = JSON.parse(localStorage.getItem(STORE));
    if (!Array.isArray(v)) return [];
    return v.filter((l) => l && typeof l.key === "string" && l.pick && l.kickoff && !isNaN(new Date(l.kickoff))
      && Number(l.price) > 1);
  } catch { return []; }
}
function saveKupon() {
  try { localStorage.setItem(STORE, JSON.stringify(state.kupon)); } catch { /* gizli sekme vb. */ }
  const n = state.kupon.length;
  const b = document.getElementById("kupon-count");
  b.textContent = n;
  b.setAttribute("aria-label", `${n} seçim`);
  b.hidden = n === 0;
  refreshSide();
}
/* Masaüstü kenar çubuğu (kupon özeti, Değerli sayısı) kupon / iddaa değişince yenilenir; mobilde bir şey yapmaz. */
function refreshSide() {
  if (WIDE.matches) Desktop.renderSide(document.getElementById("side"));
}
/* pre verilirse kaynağa da bakar: diğer liglerde aynı anahtar hem model hem iddaa'dan kaba seçenek (2026-12-04); kuponda tek
   seçim olur, hangisinden eklendiyse o kartta işaretli görünür. */
const inKupon = (key, pre) => state.kupon.some((l) => l.key === key && (pre === undefined || !!l.preview === pre));
function legFrom(m, o, src) {
  const fair = o.price == null; // oranı çekilmeyen lig: adil oranla girer, kullanıcı iddaa oranını yazar
  return { key: o.key, matchId: m.id, pick: o.pick, match: matchLabel(m), competition: m.competition,
    kickoff: m.kickoff, price: fair ? o.fair : o.price, prob: o.prob, fair, src, model: isMinor(m) || !!o.unverified, // src: safe|risky|slip|own
    ...(o.preview ? { preview: true } : {}) }; // ön görünüm: olasılık iddaa'dan (kaba), ölçüme girmez
}
function toggleOption(m, o) {
  if (inKupon(o.key) && !inKupon(o.key, !!o.preview)) { // diğer lig: aynı seçim öbür kaynaktan kuponda → kaynak değişir
    state.kupon = state.kupon.map((l) => (l.key === o.key ? legFrom(m, o, l.src || "own") : l));
    toast(o.preview ? "Kupondaki seçim iddaa'dan kaba olasılığa geçti" : "Kupondaki seçim model olasılığına geçti");
  } else if (inKupon(o.key)) {
    state.kupon = state.kupon.filter((l) => l.key !== o.key);
    toast("Kupondan çıkarıldı");
  } else {
    state.kupon.push(legFrom(m, o, "own"));
    const ist = IDDAA_STATUS_TEXT[legIddaa(m.id, o.key, m.kickoff)];
    toast(started(m) ? "Kupona eklendi — uyarı: maç başladı"
      : ist ? `Kupona eklendi — uyarı: ${ist}`
      : iddaaOf(m.id, o.key) != null ? "Kupona iddaa oranıyla eklendi"
      : o.price == null ? "Adil oranla eklendi — iddaa oranını yaz" : "Kupona eklendi");
  }
  saveKupon();
}
function addCoupon(c, kind) {
  let added = 0, late = 0;
  for (const leg of c.legs) {
    const ref = byId.get(leg.match);
    const o = ref && legOption(ref.match, leg.key, leg.preview);
    if (o && !inKupon(o.key)) {
      state.kupon.push(legFrom(ref.match, o, kind)); added++;
      if (started(ref.match)) late++;
    }
  }
  saveKupon();
  const warn = late ? ` — uyarı: ${late} maç başladı` : "";
  toast(added ? `${added} seçim kupona eklendi${warn}` : "Bu seçimler zaten kuponda");
}

/* ---------- iddaa oranları (localStorage, §29) ----------
   Tek kayıt: maç detayında, Kuponum'da ve Oynadım formunda girilen oran aynı yere yazılır. Kupondaki seçimin oranı:
   iddaa kaydı varsa o, yoksa seçimin eklendiği andaki oran (yurtdışı ya da adil). Maç başladıktan 24 saat sonra silinir. */
function loadIddaa() {
  let s = Iddaa.emptyStore();
  try {
    const raw = localStorage.getItem(ISTORE);
    if (raw != null) s = Iddaa.parseStore(raw);
  } catch { /* gizli sekme, kayıt alanı kapalı: oranlar bu oturumda bellekte kalır */ }
  if (Iddaa.prune(s, new Date())) persistIddaa(s);
  return s;
}
function persistIddaa(s) {
  try { localStorage.setItem(ISTORE, Iddaa.serialize(s)); return true; } catch { return false; }
}
/* ---------- §48 Bugün lig süzgeci (Tümü / Büyük ligler / Diğer; macanaliz.ligsuzgec.v1, sadece futbolda) ---------- */
const SCOPE_STORE = "macanaliz.ligsuzgec.v1";
function loadScope() {
  try { return Decide.parseScope(localStorage.getItem(SCOPE_STORE)); } catch { return "all"; }
}
function saveScope(v) {
  try { localStorage.setItem(SCOPE_STORE, v); } catch { /* kayıt alanı kapalı: bu oturumda bellekte */ }
}
state.scope = loadScope(); // SCOPE_STORE'dan sonra (const TDZ)
/* Süzgeç bu sporda geçerli mi: futbol ve veride yeni yarışma maçı var (yoksa çip görünmez, liste aynı). */
const scopeOn = () => state.sport === "football" && !!DATA && Decide.hasExtra(DATA.football);
const curScope = () => (scopeOn() ? state.scope : "all");
const scoped = (d) => (d ? Decide.scopeMatches(d.matches, curScope()) : []);
/* ---------- §44 iddaa fiyat avı (futbol Değerli; hunt.js) ----------
   Liste: iddaa oranı × piyasanın güç yöntemiyle marjsız olasılığı − 1 ≥ eşik (model yok). Takip bu cihazda
   (macanaliz.fiyatavi.v1): sadece iddaa'dan otomatik çekilen oranla listeye girenler, ilk görüldüğü andaki değerlerle;
   elle yazılan oran listede görünür ama takibe girmez (deneme amaçlı yazılan oran ölçümü bozmasın). */
function loadHunt() {
  try { const raw = localStorage.getItem(Hunt.STORE); return raw == null ? Hunt.emptyStore() : Hunt.parseStore(raw); } catch { return Hunt.emptyStore(); }
}
function saveHunt() {
  try { localStorage.setItem(Hunt.STORE, Hunt.serialize(state.hunt)); } catch { /* kayıt alanı kapalı: bu oturumda bellekte */ }
}
/* sport: "football" (varsayılan) | "basketball" (§46 NBA fiyat avı: MS, handikap, alt/üst; çizgi iddaa'dakiyle aynı). */
function huntScan(sport) {
  if (!DATA) return { rows: [], near: [], any: false };
  const sp = sport === "basketball" ? "basketball" : "football";
  const ms = (DATA[sp] || []).flatMap((d) => d.matches);
  return Hunt.scan(ms, (id, key) => Iddaa.get(state.iddaa, id, key), (id, key) => Iddaa.source(state.iddaa, id, key), new Date(),
    DATA.value && DATA.value.hunt, sp);
}
function huntSync() {
  if (!DATA) return;
  const now = new Date(), at = now.toISOString();
  let n = Hunt.prune(state.hunt, now) + Hunt.settle(state.hunt, DATA.results || [], at);
  for (const sp of ["football", "basketball"]) n += Hunt.record(state.hunt, huntScan(sp).rows.filter((r) => r.src === "iddaa"), at);
  if (n) saveHunt();
}
/* price null → o seçeneğin iddaa oranı silinir. */
function setIddaa(matchId, kickoff, key, price) {
  Iddaa.prune(state.iddaa, new Date());
  if (!Iddaa.set(state.iddaa, matchId, kickoff, key, price)) return false;
  if (!persistIddaa(state.iddaa)) toast("iddaa oranı bu cihaza kaydedilemedi (tarayıcı kayıt alanı kapalı ya da dolu)");
  refreshSide(); // masaüstü kenar çubuğundaki toplam oran iddaa oranıyla değişir
  return true;
}
const iddaaOf = (matchId, key) => Iddaa.get(state.iddaa, matchId, key);
const legPrice = (l) => iddaaOf(l.matchId, l.key) ?? Number(l.price);
const legVerified = (l) => iddaaOf(l.matchId, l.key) != null;
const legModel = (l) => !l.preview && (!!l.model || String(l.matchId).startsWith("lfa-")); // diğer ligler: olasılık model tahmini (ön görünüm: iddaa'dan)
/* Ön görünümden eklenen seçim: piyasa seçeneği gelince olasılığı piyasanınkine geçer (işaret kalkar); hâlâ ön görünümse
   güncel iddaa oranlarından yeniden hesaplanır. Başlamış maça dokunulmaz. Değişiklik varsa kupon kaydedilir. */
function syncPreviewLegs() {
  let n = 0;
  for (const l of state.kupon) {
    if (!l.preview) continue;
    const ref = byId.get(l.matchId);
    if (!ref || started(ref.match)) continue;
    // diğer lig: aynı anahtarlı model seçeneğine geçmez (piyasa hiç gelmez); kaba olasılık güncel iddaa oranından
    const o = isMinor(ref.match) ? previewOpts(ref.match).find((x) => x.key === l.key) : optionByKey(ref.match, l.key);
    if (!o) continue;
    if (!o.preview) { l.prob = o.prob; delete l.preview; l.model = isMinor(ref.match) || !!o.unverified; n++; }
    else if (o.prob !== l.prob) { l.prob = o.prob; n++; }
  }
  if (n) saveKupon();
}
/* §35 iddaa durumu (Coupons.build / legStatus için): son başarılı çekim taze mi, bültenin en geç maçı, maç bültende mi
   (son çekimde eşleşip oranı yazılan maç). */
function iddaaCtx(sport) {
  const st = loadIddaaStatus()[sport] || {};
  const fresh = !!st.lastOk && Date.now() - Date.parse(st.lastOk) <= Coupons.FRESH_MS;
  const ref = (m) => byId.get(m);
  return {
    fetched: iddaaAutoOn() && fresh,
    coverTo: st.coverTo ? Date.parse(st.coverTo) : NaN,
    price: (m, key) => iddaaOf(m, key),
    source: (m, key) => Iddaa.source(state.iddaa, m, key),
    inBulletin: (m) => Iddaa.autoKeys(state.iddaa, m).length > 0,
    kickoff: (m) => (ref(m) ? new Date(ref(m).match.kickoff).getTime() : NaN),
    started: (m) => !!ref(m) && started(ref(m).match),
    excluded: (m) => !!ref(m) && Decide.isExtra(ref(m).match), // §48 yeni yarışmalar önerilen kuponlara girmez
    option: (m, key) => {
      const o = ref(m) && optionByKey(ref(m).match, key);
      return o && !o.preview ? { prob: o.prob, price: o.price } : null; // ön görünüm önerilen kuponlara girmez
    },
  };
}
/* Günün başı: futbol İstanbul 00:00, NBA gecesi 08:00 (İstanbul yıl boyu UTC+3). */
const dayStartMs = (day, sport) => Date.parse(`${day.date}T${sport === "basketball" ? "08" : "00"}:00:00+03:00`);
/* Kupondaki seçimin iddaa durumu: "closed" | "absent" | "ok" | "unknown" (diğer ligler, başlamış maç, veri yokken unknown). */
function legIddaa(matchId, key, kickoff) {
  const ref = byId.get(matchId);
  if (!ref || isMinor(ref.match) || started(ref.match)) return "unknown";
  const sport = ref.match.sport === "basketball" ? "basketball" : "football";
  return Coupons.legStatus(iddaaCtx(sport), matchId, key, new Date(kickoff).getTime());
}
const IDDAA_STATUS_TEXT = { closed: "iddaa'da kapalı", absent: "iddaa bülteninde yok" };
/* §29 öncesi Kuponum'da elle yazılan oranlar (adil oranla eklenen seçimlerde fair=false olurdu) iddaa kaydına taşınır. */
function migrateKuponOdds() {
  let n = 0;
  for (const l of state.kupon) {
    if (l.fair === false && legModel(l) && !legVerified(l) && setIddaa(l.matchId, l.kickoff, l.key, Number(l.price))) {
      l.fair = true; n++;
    }
  }
  if (n) saveKupon();
}
const bandPct = () => Math.round(Iddaa.EV_BANDS.value * 100);
/* ---------- §34 iddaa oranlarını tarayıcıda çekme ----------
   Açılışta ve sekmeye dönüşte, spor başına en fazla 2 saatte bir (Bulletin.due). Ham yanıt saklanmaz; eşleşen seçeneklerin
   oranı iddaa kaydına "auto" olarak yazılır (elle girilen her zaman önce). Hata sessiz: sadece Ayarlar'daki durumda görünür. */
const IDDAA_TIMEOUT_MS = 10000;
function iddaaAutoOn() {
  try { return localStorage.getItem(OTO_STORE) !== "0"; } catch { return true; }
}
function setIddaaAutoOn(on) {
  try { if (on) localStorage.removeItem(OTO_STORE); else localStorage.setItem(OTO_STORE, "0"); } catch { /* kayıt alanı kapalı */ }
  if (!on) { // kapatınca çekilmiş oranlar da kalkar; elle girilenler kalır
    for (const id of Object.keys(state.iddaa.matches)) Iddaa.setAuto(state.iddaa, id, state.iddaa.matches[id].kickoff, {}, "");
    persistIddaa(state.iddaa);
    refreshSide();
  }
}
function loadIddaaStatus() {
  try { const v = JSON.parse(localStorage.getItem(DURUM_STORE)); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}
function saveIddaaStatus(st) {
  try { localStorage.setItem(DURUM_STORE, JSON.stringify(st)); } catch { /* yok sayılır */ }
}
const feedError = (e) => (e && e.name === "AbortError" ? "Zaman aşımı" : e instanceof TypeError ? "Ağ ya da erişim (CORS) hatası"
  : e instanceof SyntaxError ? "Biçim değişti" : String((e && e.message) || e));
let feedBusy = false;
async function fetchSport(sport, st) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), IDDAA_TIMEOUT_MS);
  let res;
  try { res = await fetch(Bulletin.url(sport), { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: ctrl.signal }); } finally { clearTimeout(timer); }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const r = Bulletin.parse(await res.json(), Date.now());
  if (!r.ok) throw new Error("Biçim değişti");
  const ours = (DATA[sport] || []).flatMap((d) => d.matches).filter((m) => !started(m));
  const mt = Bulletin.match(r.events, ours, iddaaMap(), sport);
  rememberTeams(mt.learned);
  const c = Bulletin.collect(mt.pairs, sport);
  if (!c.ok) throw new Error("Biçim değişti"); // eski otomatik oranlara dokunulmaz
  if (!iddaaAutoOn()) return false; // çekme sürerken kapatıldı: oranları geri yazma
  const at = new Date().toISOString();
  const { nOdds, unknown } = c;
  for (const { match, odds } of c.perMatch) Iddaa.setAuto(state.iddaa, match.id, match.kickoff, odds, at);
  // bültende artık olmayan (askıya alınan, kaldırılan) maçların eski otomatik oranı kalkar; elle girilenler kalır
  const paired = new Set(c.perMatch.map((x) => x.match.id));
  for (const m of ours) if (!paired.has(m.id) && Iddaa.autoKeys(state.iddaa, m.id).length) Iddaa.setAuto(state.iddaa, m.id, m.kickoff, {}, at);
  // diğer ligler (2026-12-04): aynı bülten yanıtından, ayrı lig tablosu ve gevşek ad eşlemesiyle (takım öğrenilmez)
  if (sport === "football" && DATA.minor) {
    const oursMinor = DATA.minor.flatMap((d) => d.matches).filter((m) => !started(m));
    const mm = Bulletin.matchMinor(r.events, oursMinor);
    const cm = Bulletin.collect(mm.pairs, sport);
    if (cm.ok) {
      for (const { match, odds } of cm.perMatch) Iddaa.setAuto(state.iddaa, match.id, match.kickoff, odds, at);
      const pm = new Set(cm.perMatch.map((x) => x.match.id));
      for (const m of oursMinor) if (!pm.has(m.id) && Iddaa.autoKeys(state.iddaa, m.id).length) Iddaa.setAuto(state.iddaa, m.id, m.kickoff, {}, at);
      st.minorMatched = mm.pairs.length;
      st.minorTotal = oursMinor.length;
      if (mm.log.length) console.info("iddaa eşleşmeyenler (diğer ligler)", mm.log);
    }
  }
  if (mt.log.teams.length || mt.log.matches.length) console.info(`iddaa eşleşmeyenler (${sport})`, mt.log);
  if (r.skipped.length) console.info(`iddaa: ayrıştırılamayan ${r.skipped.length} maç atlandı (${sport})`, r.skipped);
  // §35 bültenin en geç maçı: sonraki günlerin kuponları "iddaa henüz açmadı" diye yurtdışı oranla kalır
  const last = r.events.reduce((a, e) => Math.max(a, e.kickoff), -Infinity);
  Object.assign(st, { lastOk: at, coverTo: Number.isFinite(last) ? new Date(last).toISOString() : null,
    error: null, errorAt: null, matched: mt.pairs.length, guessed: mt.pairs.filter((p) => p.guessed).length, odds: nOdds, unknown, skipped: r.skipped.length,
    nTeams: mt.log.teams.length, teams: mt.log.teams.slice(0, 20).map((t) => t.name),
    nMatches: mt.log.matches.length, matches: mt.log.matches.slice(0, 20).map((x) => `${x.home} – ${x.away}`) });
  return true; // kayıt değişmiş olabilir (yeni oranlar ya da bültenden düşenler)
}
async function refreshIddaaFeed(force = false) {
  if (feedBusy || !DATA || !DATA.iddaa_map || !iddaaAutoOn()) return;
  feedBusy = true;
  let changed = false;
  try {
    const status = loadIddaaStatus();
    for (const sport of ["football", "basketball"]) {
      // §35 yeni yayın (data.json) son denemeden sonraysa eşleme yeni maçlarla yeniden yapılır (eşleşmeyen maç kupondan düşer)
      const tried = status[sport] && Date.parse(status[sport].lastTry);
      const newData = tried && DATA.generated_at && tried < Date.parse(DATA.generated_at);
      if (!force && !newData && !Bulletin.due(status, sport, Date.now())) continue;
      const st = (status[sport] = { ...(status[sport] || {}), lastTry: new Date().toISOString() });
      saveIddaaStatus(status); // deneme zamanı önce: hata olsa da 2 saat beklenir
      try { changed = (await fetchSport(sport, st)) || changed; } catch (e) { st.error = feedError(e); st.errorAt = new Date().toISOString(); }
      saveIddaaStatus(status);
    }
  } finally { feedBusy = false; }
  if (changed && iddaaAutoOn()) { persistIddaa(state.iddaa); huntSync(); refreshSide(); }
  const typing = document.activeElement && document.activeElement.tagName === "INPUT";
  if ((changed || location.hash.startsWith("#/gecmis")) && !typing) { // yazarken yeniden çizip kutuyu bozma
    if (changed) { listKey = null; document.getElementById("detail").dataset.id = ""; } // masaüstü: liste ve detay yeni oranlarla çizilsin
    route();
  }
}
/* Geçmiş > Ayarlar: otomatik çekme anahtarı, son başarılı çekim, hata, eşleşmeyenler. */
function iddaaFeedSection(render, tech) {
  const on = iddaaAutoOn(), st = loadIddaaStatus();
  const sportLine = (sport, name) => {
    const x = st[sport] || {};
    return h("div", { class: "feed-st row" }, h("b", {}, name),
      h("span", {}, x.lastOk ? `Son başarılı çekim: ${fmtDateTime(x.lastOk)} · ${x.matched || 0} maç, ${x.odds || 0} oran` : "Henüz başarılı çekim yok"),
      x.minorTotal ? h("span", { class: "muted" }, `Diğer ligler: ${x.minorMatched || 0}/${x.minorTotal} maç eşleşti (kaba tahmin)`) : null,
      x.skipped ? h("span", { class: "muted" }, `Bültende ayrıştırılamayan ${x.skipped} maç atlandı`) : null,
      x.error ? h("span", { class: "bad" }, `Son hata: ${x.error}${x.errorAt ? ` (${fmtDateTime(x.errorAt)})` : ""}`) : null,
      (x.nTeams || x.nMatches) ? h("details", { class: "more" },
        h("summary", {}, `Eşleşmeyen: ${x.nTeams || 0} takım, ${x.nMatches || 0} maç`),
        x.teams && x.teams.length ? h("p", { class: "opt-sub" }, "Takım: ", x.teams.join(", ")) : null,
        x.matches && x.matches.length ? h("p", { class: "opt-sub" }, "Maç: ", x.matches.join(", ")) : null) : null);
  };
  if (tech) return sec("iddaa oranları", card(on ? [sportLine("football", "Futbol"), sportLine("basketball", "NBA")]
    : h("p", { class: "feed-st row muted" }, "Otomatik çekme kapalı.")),
  h("p", { class: "sec-note" }, "Oranlar iddaa'dan bu cihaza çekilir; Maç Analiz sunucusuna ya da siteye gönderilmez. Elle girdiğin oran her zaman önce gelir."));
  return sec("iddaa oranları",
    card(
      h("div", { class: "set-row row" }, h("span", {}, "iddaa oranlarını otomatik çek"),
        segmented("iddaa oranlarını otomatik çek", [["on", "Açık"], ["off", "Kapalı"]], on ? "on" : "off",
          (v) => { setIddaaAutoOn(v === "on"); if (v === "on") refreshIddaaFeed(true).then(render); render(); }, "sm")),
      on ? [sportLine("football", "Futbol"), sportLine("basketball", "NBA"),
        h("button", { type: "button", class: "link-btn row", disabled: feedBusy, onclick: async (ev) => {
          ev.currentTarget.disabled = true;
          await refreshIddaaFeed(true);
          render();
        } }, "Şimdi çek")] : null),
    h("p", { class: "sec-note" }, "Oranlar iddaa'dan bu cihaza çekilir; Maç Analiz sunucusuna ya da siteye gönderilmez. ",
      "Elle girdiğin oran her zaman önce gelir. Açıkken uygulama açılışta en fazla 2 saatte bir çeker; çekilemezse elle girişe dönülür."));
}

/* ---------- §37 canlı skor (iddaa, tarayıcıda) ----------
   Sadece sayfa görünürken ve o sporda canlı olabilecek maç varken; spor başına 45 sn (bitişe yakın maç varsa 15 sn). Fark zinciri
   (Live.merge); ham yanıt saklanmaz. Biten maçın skoru oynanmış kuponlara geçici sonuç (History.applyProvisional) olarak yazılır;
   resmi sonuç (data.json results) gelince o geçer. */
const LIVE_STORE = "macanaliz.canli.oto.v1"; // "0" = kapalı (varsayılan açık)
const LIVE_DURUM = "macanaliz.canli.durum.v1"; // son çekim, hata, görülen durum kodları (spor başına)
const LIVE_SPORTS = ["football", "basketball"];
const LIVE_WINDOW_MS = { football: 3 * 3600 * 1000, basketball: 3.5 * 3600 * 1000 };
state.live = { football: Live.emptyTable(), basketball: Live.emptyTable() };
state.liveIds = new Map(); // bizim maç id → {sport, iddaaId}
/* Son görülen canlı skor (maç başına skor + zaman): yenileme / uygulama kapanıp açılınca da "son görülen 1-1" yazılsın.
   Sadece metin; kupon sonuçlandırmaz. Başlamasından 36 sa sonra silinir (Live.pruneSeen). */
const LIVE_SEEN = "macanaliz.canli.skor.v1";
state.liveSeen = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(LIVE_SEEN)), st = Live.pruneSeen(raw, Date.now());
    if (st !== raw) localStorage.setItem(LIVE_SEEN, JSON.stringify(st));
    return st;
  } catch { return {}; }
})();
function saveLiveSeen() {
  try { localStorage.setItem(LIVE_SEEN, JSON.stringify(state.liveSeen)); } catch { /* yok sayılır */ }
}
/* Başlama + 2 sa 15 dk (futbol) / 3 sa (NBA) geçmiş, canlı akışta olmayan maç: "bitti · sonuç sabah gelir[ · son görülen x]". */
function liveAfter(m) {
  if (m.score != null) return null;
  return Live.afterText(Date.parse(m.kickoff), Date.now(), m.sport, liveOf(m.id), state.liveSeen[m.id], provOf(m.id));
}
const liveLast = { football: 0, basketball: 0 }; // son deneme (ms)
let liveBusy = false, liveTimer = null;
function liveOn() {
  try { return localStorage.getItem(LIVE_STORE) !== "0"; } catch { return true; }
}
function setLiveOn(on) {
  try { if (on) localStorage.removeItem(LIVE_STORE); else localStorage.setItem(LIVE_STORE, "0"); } catch { /* kayıt alanı kapalı */ }
  if (on) pollLive(); else { clearTimeout(liveTimer); liveTimer = null; }
}
function loadLiveStatus() {
  try { const v = JSON.parse(localStorage.getItem(LIVE_DURUM)); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}
function saveLiveStatus(st) {
  try { localStorage.setItem(LIVE_DURUM, JSON.stringify(st)); } catch { /* yok sayılır */ }
}
/* Canlı olabilecek maçlar: resmi skoru yok, başlama − 10 dk … + 3 sa (futbol) / + 3,5 sa (basketbol). */
function liveCandidates(sport, nowMs) {
  return (DATA[sport] || []).flatMap((d) => d.matches).filter((m) => {
    const k = Date.parse(m.kickoff);
    return m.score == null && nowMs >= k - 10 * 60 * 1000 && nowMs <= k + LIVE_WINDOW_MS[sport];
  });
}
/* Maçın canlı görünümü (Live.view) ya da null (eşleşmedi, tabloda yok, resmi skoru var). */
function liveOf(matchId) {
  const x = state.liveIds.get(matchId), ref = byId.get(matchId);
  if (!x || (ref && ref.match.score != null) || !liveOn()) return null;
  return Live.view(state.live[x.sport], x.iddaaId, x.sport);
}
function liveDelay(sport) {
  const ids = [...state.liveIds.values()].filter((x) => x.sport === sport).map((x) => x.iddaaId);
  return Live.delay(state.live[sport], ids, sport);
}
async function fetchLive(sport, cands, st) {
  const t0 = state.live[sport], now = Date.now();
  const ids = [...state.liveIds.values()].filter((x) => x.sport === sport).map((x) => x.iddaaId);
  const version = Live.needsFull(t0, now, ids, sport) ? 0 : t0.version;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), IDDAA_TIMEOUT_MS);
  let res;
  try { res = await fetch(Live.url(sport, version), { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: ctrl.signal }); } finally { clearTimeout(timer); }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const p = Live.parse(await res.json());
  if (!p.ok) { state.live[sport] = { ...t0, version: 0 }; throw new Error("Biçim değişti"); } // sonraki tur tam istek
  const t = (state.live[sport] = Live.merge(t0, p, Date.now()));
  // eşleme (§34 ile aynı): olayı tablodaki maçlar; bir kez eşlenen maç tabloda olayı silinse de eşli kalır
  const mt = Bulletin.match(Object.values(t.events), cands, iddaaMap(), sport, { live: true }); // canlı akışın id'leri bültenden farklı olabilir
  rememberTeams(mt.learned);
  for (const { ev, match } of mt.pairs) state.liveIds.set(match.id, { sport, iddaaId: ev.id });
  // görülen durum kodları (ilk NBA gecesi kontrolü, §37)
  const codes = (st.codes = st.codes || {});
  for (const s of Object.values(p.scores)) {
    const k = String(s.code);
    if (!(k in codes) && !Live.KNOWN[sport].includes(s.code)) console.info(`iddaa canlı: tanınmayan durum kodu ${k} (${sport})`);
    codes[k] = (codes[k] || 0) + 1;
  }
  Object.assign(st, { lastOk: new Date().toISOString(), error: null, errorAt: null, matched: mt.pairs.length });
  // biten maçlar → oynanmış kuponlara geçici sonuç
  const items = [], back = [], seen = [], at = new Date().toISOString();
  for (const [id, x] of state.liveIds) {
    if (x.sport !== sport) continue;
    const v = Live.view(t, x.iddaaId, sport);
    const ref = byId.get(id);
    if (v) seen.push({ id, score: v.score, kickoff: ref ? Date.parse(ref.match.kickoff) : null });
    const ht = v && v.half ? { ht: v.half } : {}; // §50 devre arasında görülen skor: İY seçimi o an kesinleşir
    if (v && v.state === "ended" && v.settleScore) items.push({ id, score: v.settleScore, certain: v.certain, corners: v.settleCorners, ...ht });
    else {
      if (v && (v.state === "live" || v.state === "ht")) back.push(id); // muhtemel bitti sayılmıştı ama yeniden canlı
      if (ht.ht) items.push({ id, score: null, certain: true, ...ht });
    }
  }
  const w = back.length ? History.withdrawProvisional(state.history, back, at) : 0;
  const a = items.length ? History.applyProvisional(state.history, items, at) : 0;
  if (w || a) saveHistory();
  const s2 = Live.pruneSeen(Live.rememberSeen(state.liveSeen, seen, Date.now()), Date.now());
  if (s2 !== state.liveSeen) { state.liveSeen = s2; saveLiveSeen(); }
}
async function pollLive() {
  clearTimeout(liveTimer);
  liveTimer = null;
  if (liveBusy || !DATA || !DATA.iddaa_map || !liveOn() || document.visibilityState !== "visible") return;
  liveBusy = true;
  let fetched = false;
  try {
    const status = loadLiveStatus();
    for (const sport of LIVE_SPORTS) {
      const now = Date.now(), cands = liveCandidates(sport, now);
      if (!cands.length || now - liveLast[sport] < liveDelay(sport) - 1000) continue;
      liveLast[sport] = now;
      const st = (status[sport] = status[sport] || {});
      try { await fetchLive(sport, cands, st); fetched = true; } catch (e) { st.error = feedError(e); st.errorAt = new Date().toISOString(); }
    }
    saveLiveStatus(status);
  } finally { liveBusy = false; }
  if (fetched) liveRerender();
  scheduleLive();
}
/* Sonraki tur: aday maçı olan sporların kalan süresinin en kısası; aday yoksa zamanlayıcı kurulmaz. */
function scheduleLive() {
  clearTimeout(liveTimer);
  liveTimer = null;
  if (!liveOn() || document.visibilityState !== "visible") return;
  const now = Date.now();
  const waits = LIVE_SPORTS.filter((sp) => liveCandidates(sp, now).length).map((sp) => Math.max(1000, liveLast[sp] + liveDelay(sp) - now));
  if (!waits.length) { // aday yok: sayfa açık kalırsa ilk maçın penceresi açılınca uyan
    const wake = Live.wakeAt(LIVE_SPORTS.flatMap((sp) => (DATA[sp] || []).flatMap((d) => d.matches)
      .filter((m) => m.score == null).map((m) => Date.parse(m.kickoff))), now);
    if (wake != null) waits.push(Math.min(wake - now + 1000, 2 ** 31 - 1));
  }
  if (waits.length) liveTimer = setTimeout(pollLive, Math.min(...waits));
}
/* Canlı veri değişti: açık ekranı yeniden çiz, kaydırma yerini koru; yazı yazılırken çizme. */
function liveRerender() {
  // yazı yazılırken ya da seçim kutusu açıkken çizme (odak kaybolmasın); sonraki turda çizilir
  if (document.activeElement && ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
  const r = resolveRoute(location.hash);
  if (!["today", "match", "kupon", "history", "historyDetail"].includes(r.view)) { refreshSide(); return; }
  const view = document.getElementById("view"), detail = document.getElementById("detail");
  const y = window.scrollY, vy = view.scrollTop, dy = detail.scrollTop;
  listKey = null;
  detail.dataset.id = "";
  route();
  window.scrollTo(0, y);
  view.scrollTop = vy;
  detail.scrollTop = dy;
}
/* Geçmiş > Ayarlar: canlı skor anahtarı, son çekim, hata, görülen durum kodları. */
function liveSection(render, tech) {
  const on = liveOn(), st = loadLiveStatus();
  const sportLine = (sport, name) => {
    const x = st[sport] || {};
    const codes = Object.entries(x.codes || {}).sort((a, b) => Number(a[0]) - Number(b[0]));
    return h("div", { class: "feed-st row" }, h("b", {}, name),
      h("span", {}, x.lastOk ? `Son çekim: ${fmtDateTime(x.lastOk)} · ${x.matched || 0} maç eşleşti` : "Henüz çekim yok"),
      x.error ? h("span", { class: "bad" }, `Son hata: ${x.error}${x.errorAt ? ` (${fmtDateTime(x.errorAt)})` : ""}`) : null,
      codes.length ? h("span", { class: "muted" }, "Görülen durum kodları: ", codes.map(([k, c]) =>
        `${k}×${c}${Live.KNOWN[sport].includes(Number(k)) ? "" : " (tanınmıyor)"}`).join(", ")) : null);
  };
  if (tech) return sec("Canlı skor", card(on ? [sportLine("football", "Futbol"), sportLine("basketball", "NBA"), resultsLines()]
    : h("p", { class: "feed-st row muted" }, "Canlı skor kapalı.")));
  return sec("Canlı skor",
    card(
      h("div", { class: "set-row row" }, h("span", {}, "Canlı skoru göster"),
        segmented("Canlı skoru göster", [["on", "Açık"], ["off", "Kapalı"]], on ? "on" : "off",
          (v) => { setLiveOn(v === "on"); render(); }, "sm")),
      on ? [sportLine("football", "Futbol"), sportLine("basketball", "NBA"), resultsLines()] : null),
    h("p", { class: "sec-note" }, "Canlı skor iddaa'dan bu cihaza, sayfa açıkken ve canlı maç varken en fazla 45 saniyede bir çekilir ",
      "(maç bitmek üzereyse 15 saniyede bir). Biten maçın skoru kuponu geçici sonuçlandırır; resmi sonuç sabah gelir. ",
      "Tanınmayan durum kodu görülen maçta skor görünür ama kupon sonuçlandırılmaz. ",
      "Başlamasının üzerinden 2 saat geçip skoru gelmeyen maçın sonucu iddaa'nın sonuç listesinden bu cihaza alınır (geçici)."));
}

/* ---------- §47 iddaa sonuç isteği (tarayıcıda, results.js) ----------
   Başlamasının üzerinden 2 sa geçmiş, skoru ve geçici sonucu olmayan maçlar için iddaa'nın sonuç listesi (spor × İstanbul günü,
   10 dakikada bir en fazla) istenir; bulunan skor bu cihazda saklanır ve geçici sonuç olarak gösterilir, kuponu geçici sonuçlandırır.
   Canlı skor anahtarına bağlı (kapalıysa istek yok). Sunucu iddaa'ya istek atmaz. */
const RESULTS_STORE = "macanaliz.iddaa.sonuc.v1";
const RESULTS_DURUM = "macanaliz.iddaa.sonuc.durum.v1";
const RESULTS_EVERY_MS = 10 * 60 * 1000;
const resultsLast = new Map(); // "spor|gün" → son deneme (ms)
let resultsBusy = false;
state.iddaaResults = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem(RESULTS_STORE)) || {}, st = Results.prune(raw, Date.now());
    localStorage.setItem(RESULTS_STORE, JSON.stringify(st));
    return st;
  } catch { return {}; }
})();
function loadResultsStatus() {
  try { const v = JSON.parse(localStorage.getItem(RESULTS_DURUM)); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}
/* Bu cihazdaki iddaa skorlarını geçici sonuçlara ekler (akşam işinin API-Football skoru varsa o kalır). */
function mergeIddaaResults() {
  const items = Results.asProvisional(state.iddaaResults).filter((r) => !provById.has(r.id) || provById.get(r.id).src === "iddaa");
  for (const r of items) provById.set(r.id, r);
  return items;
}
async function refreshResults() {
  if (resultsBusy || !DATA || !liveOn() || document.visibilityState !== "visible") return;
  const now = Date.now();
  const groups = Results.pending(DATA, state.iddaaResults, new Set(provById.keys()), now)
    .filter((g) => now - (resultsLast.get(`${g.sport}|${g.date}`) || 0) >= RESULTS_EVERY_MS);
  if (!groups.length) return;
  resultsBusy = true;
  const st = loadResultsStatus();
  let changed = false;
  try {
    for (const g of groups) {
      resultsLast.set(`${g.sport}|${g.date}`, now);
      const x = (st[g.sport] = st[g.sport] || {});
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), IDDAA_TIMEOUT_MS);
        let res;
        try { res = await fetch(Results.url(g.sport, g.date), { cache: "no-store", credentials: "omit", referrerPolicy: "no-referrer", signal: ctrl.signal }); } finally { clearTimeout(timer); }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const p = Results.parse(await res.json(), g.sport);
        if (!p.ok) throw new Error("beklenmeyen yanıt biçimi");
        const ours = g.ids.map((id) => byId.get(id)).filter(Boolean).map((r) => r.match);
        const known = {};
        for (const id of g.ids) { const l = state.liveIds.get(id); if (l) known[id] = l.iddaaId; }
        const found = Results.match(p.items, ours, known);
        const next = Results.remember(state.iddaaResults, found, new Map(ours.map((m) => [m.id, Date.parse(m.kickoff)])), Date.now());
        if (next !== state.iddaaResults) { state.iddaaResults = next; changed = true; }
        Object.assign(x, { lastOk: new Date().toISOString(), asked: ours.length, found: Object.keys(found).length, error: null, errorAt: null });
      } catch (e) { x.error = feedError(e); x.errorAt = new Date().toISOString(); }
    }
  } finally {
    resultsBusy = false;
    try { localStorage.setItem(RESULTS_DURUM, JSON.stringify(st)); } catch { /* yok sayılır */ }
  }
  if (!changed) return;
  try { localStorage.setItem(RESULTS_STORE, JSON.stringify(state.iddaaResults)); } catch { /* yok sayılır */ }
  const items = mergeIddaaResults();
  if (History.applyProvisional(state.history, History.provisionalItems(items), new Date().toISOString())) saveHistory();
  liveRerender();
}
/* Ayarlar > Teknik bilgi: iddaa sonuç isteğinin son durumu. */
function resultsLines() {
  const st = loadResultsStatus();
  const line = (sport, name) => {
    const x = st[sport];
    if (!x) return null;
    return h("div", { class: "feed-st row" }, h("b", {}, `${name} sonuçları`),
      h("span", {}, x.lastOk ? `Son istek: ${fmtDateTime(x.lastOk)} · ${x.asked || 0} maç soruldu, ${x.found || 0} skor bulundu` : "Henüz istek yok"),
      x.error ? h("span", { class: "bad" }, `Son hata: ${x.error}${x.errorAt ? ` (${fmtDateTime(x.errorAt)})` : ""}`) : null);
  };
  return [line("football", "Futbol"), line("basketball", "NBA")];
}

/* ---------- kupon geçmişi (localStorage, §27) ---------- */
function loadHistory() {
  let raw = null;
  try { raw = localStorage.getItem(HSTORE); } catch { state.historyError = "Tarayıcı kayıt alanına erişilemiyor; geçmiş kaydedilemez."; }
  if (raw == null) return History.emptyStore();
  const r = History.parseStore(raw);
  if (r.ok) return r.store;
  // Bozuk kayıt silinmez: ayrı anahtara kopyalanır, kullanıcı yedekten yükleyebilir.
  try { localStorage.setItem(`${HSTORE}.bozuk`, raw); } catch { /* yer yok vb. */ }
  state.historyError = `Kayıtlı geçmiş okunamadı (${r.error}). Eski veri "${HSTORE}.bozuk" anahtarında saklandı; yedeğin varsa yükle.`;
  return History.emptyStore();
}
function saveHistory() {
  try { localStorage.setItem(HSTORE, History.serialize(state.history)); return true; } catch {
    toast("Geçmiş kaydedilemedi (tarayıcı kayıt alanı dolu ya da kapalı)");
    return false;
  }
}
function applyResults() {
  try {
    if (!DATA) return;
    const a = History.applyResults(state.history, DATA.results || []);
    // akşam işinin API-Football skoru + bu cihazın iddaa sonuçları (§47): resmi sonucu olmayan seçime geçici sonuç
    const p = History.applyProvisional(state.history, History.provisionalItems([...provById.values()]), new Date().toISOString());
    if (a || p) saveHistory();
  } catch { /* sonuç uygulanamazsa geçmiş olduğu gibi kalır */ }
}
/* ---------- ortak parçalar ---------- */
/* Odds API aylık kota satırı (futbol/NBA sayfalarında). */
function quotaLine() {
  const q = DATA && DATA.odds_quota;
  if (!q || state.sport === "minor") return null;
  return h("p", { class: "foot" }, `Bu ay kalan: ${q.remaining} kredi, günlük güvenli harcama: ${q.daily_safe}`,
    ` · ${fmtDateTime(q.resets_at)}'te yenilenir`);
}
/* Son oran çekme başarısızsa (kota sınırı vb.) seçili spor için uyarı bandı. */
const ODDS_REASON = {
  budget: "bugünkü güvenli kredi harcaması doldu; yarın yeniden denenecek",
  low_quota: "oran servisinin aylık kotası azaldığı için çekme durduruldu",
  quota: "oran servisinin kotası doldu",
  error: "oran servisine ulaşılamadı",
};
function oddsWarning() {
  if (!DATA || state.sport === "minor") return null;
  const st = DATA.odds_status && DATA.odds_status[state.sport];
  if (!st || st.ok) return null;
  const t = DATA.odds_updated && DATA.odds_updated[state.sport];
  return h("p", { class: "alert warn", role: "status" }, h("b", {}, "Oranlar güncellenemedi"),
    ` (${ODDS_REASON[st.reason] || "bilinmeyen hata"}). `,
    t ? `Gösterilen oranlar ${fmtDateTime(t)} tarihli; iddaa'daki güncel oranla karşılaştır.` : "Oran yok.");
}
function minorNote() {
  return h("p", { class: "sec-note" }, "Bu liglerin bahis oranı çekilmiyor: olasılıklar sadece kendi ",
    "modelimizden (geçmiş maçlar, gol ve xG). Adil oran = 1 / olasılık; iddaa oranı bundan yüksekse model o seçeneği ",
    "daha olası görüyor. Geçmiş testte model kapanış oranlarının biraz gerisinde kaldı — fikir verir, garanti değildir.");
}
function note(minor) {
  return h("p", { class: "foot" }, minor
    ? "Bu liglerde olasılıklar sadece kendi modelden; hiçbir tahmin garanti değildir."
    : "Oranlar uluslararası bahis şirketlerinden; iddaa oranları farklı olabilir. Olasılıklar oranlardan hesaplanır, hiçbir kupon garanti değildir.",
    DATA ? ` Site yayını: ${fmtDateTime(DATA.generated_at)}.` : "");
}

/* ---------- görünüm: Bugün (maç listesi) ---------- */
const SHORT = { home: "1", draw: "X", away: "2" };
const fmtDec = (x, d) => (x == null ? "–" : Number(x).toFixed(d == null ? 1 : d).replace(".", ","));
const fmtLine = (l) => String(l).replace(".", ","); // 2.75 → "2,75" (yuvarlanmaz)
const signedC = (x) => (x > 0 ? "+" : x < 0 ? "−" : "±") + fmtDec(Math.abs(x));
const ymd = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
/* Veri gününün bugünden farkı (İstanbul). NBA gecesi İstanbul 08:00'de biter: gece 02:00'de hâlâ "bu gece". */
function dayOffset(d, sport) {
  const now = new Date(Date.now() - (sport === "basketball" ? 8 * 3600 * 1000 : 0));
  return Math.round((Date.parse(d.date) - Date.parse(ymd(now))) / 86400000);
}
const weekday = (date, style) => new Intl.DateTimeFormat("tr-TR", { timeZone: "UTC", weekday: style || "long" }).format(new Date(date));
function dayName(d, sport, short) {
  const off = dayOffset(d, sport), night = sport === "basketball";
  if (off === 0) return night ? "Bu gece" : "Bugün";
  if (off === 1) return night ? "Yarın gece" : "Yarın";
  if (off === -1) return night ? "Dün gece" : "Dün";
  return short ? `${weekday(d.date, "short")} ${Number(d.date.slice(8, 10))}` : weekday(d.date);
}
/* Listedeki model farkı rozeti (decide.js listEdge): sadece NBA MS; futbolda yok (2026-11-29). */
const edgeOf = (m) => Decide.listEdge(m, EDGE);
function sportChips(onChange) {
  const chip = (sp, lab) => h("button", { type: "button", class: "chip", "aria-pressed": state.sport === sp,
    onclick: () => { if (state.sport !== sp) { state.sport = sp; state.day = firstDay(); onChange(); } } }, lab);
  return [chip("football", "Futbol"), chip("basketball", "Basketbol"), DATA.minor ? chip("minor", "Diğer ligler") : null];
}
function dayChipList(onChange, count) {
  const cnt = count || ((d) => d.matches.length); // Bugün: §48 süzülmüş sayı
  return days().map((d, i) => h("button", { type: "button", class: "chip", "aria-pressed": state.day === i,
    "aria-label": `${dayName(d, state.sport)}, ${d.label}, ${cnt(d)} maç`,
    onclick: () => { state.day = i; onChange(); } }, dayName(d, state.sport, true), h("span", { class: "n" }, cnt(d))));
}
/* §40 "önce karar": KARAR / nokta / en iyi seçenekler için iddaa bağlamı (decide.js). */
const decideCtx = { price: (id, key) => iddaaOf(id, key), options: (m) => optsOf(m), started: (m) => started(m), minor: (m) => isMinor(m) };
/* Bugün başlığının alt satırı: "Cuma 27 Kasım · 7 maç · iddaa 15:39"; oranlar 12 saatten eskiyse uyarı. */
function todaySub(day, n) {
  const parts = [`${cap1(weekday(day.date))} ${day.label} · ${n} maç`];
  const sp = state.sport;
  if (sp !== "minor") {
    const st = loadIddaaStatus()[sp] || {};
    if (iddaaAutoOn() && st.lastOk) parts.push(`iddaa ${fmtStamp(st.lastOk)}`);
  }
  const t = sp === "minor" ? DATA.minor_info && DATA.minor_info.fixtures_updated : DATA.odds_updated && DATA.odds_updated[sp];
  const stale = t && Date.now() - new Date(t).getTime() > (sp === "minor" ? PROGRAM_STALE_MS : STALE_MS);
  return h("p", { class: "sub" }, parts.join(" · "), stale ? h("span", { class: "warn-t" }, ` · ${sp === "minor" ? "program" : "oranlar"} eski olabilir`) : null);
}
/* Günün özeti: iddaa'da artı değerli seçenek sayısı; yoksa en yakın seçenek ve gereken oran. */
function summaryRow(r) {
  return h("span", { class: "sum-pick" }, h("b", {}, `${r.home}–${r.away} · ${r.pick}`),
    ` iddaa ${odds(r.price)}, ${state.sport === "football" ? "piyasa" : "bizim"} ${pct(r.prob)} → ${Iddaa.formatPct(r.ev)}`);
}
function daySummaryCard(day) {
  if (state.sport === "minor") return null;
  const upcoming = day.matches.filter((m) => !isDone(m) && !started(m));
  if (!upcoming.length) return null;
  const ids = new Set(upcoming.map((m) => m.id));
  // futbol (2026-11-29): fiyat avıyla aynı satırlar (marjsız piyasa); model farkı cümlesi sadece NBA'de
  const football = state.sport === "football";
  const hs = football ? huntScan() : null;
  const s = football ? Decide.huntDaySummary({ rows: hs.rows.filter((r) => ids.has(r.match)), near: hs.near.filter((r) => ids.has(r.match)) })
    : Decide.daySummary(optionRows().filter((r) => ids.has(r.match)));
  const edges = football ? 0 : upcoming.filter((m) => edgeOf(m)).length;
  const edgeLine = edges ? ` Model ${edges} maçta piyasadan ayrılıyor.` : "";
  let title, body;
  if (s.state === "value") {
    title = `iddaa'da ${s.count} artı değerli seçenek var.`;
    body = [h("span", {}, s.count > 2 ? "En iyi ikisi:" : s.count === 2 ? "İkisi:" : "Seçenek:"), ...s.top.map(summaryRow)];
  } else if (s.state === "none") {
    const r = s.nearest;
    title = "iddaa'da artı değerli seçenek yok.";
    body = [h("span", {}, "En yakın: ", summaryRow(r), `. Oran ${odds(r.breakEven)} ve üstüne çıkarsa artıya geçer.${edgeLine}`)];
  } else {
    title = "iddaa oranı bulunamadı.";
    body = [h("span", {}, iddaaAutoOn() ? "iddaa bülteni bu günü henüz açmamış olabilir ya da çekme başarısız oldu." : "Otomatik iddaa çekme kapalı.",
      edgeLine, " ", h("a", { class: "lnk", href: "#/ayarlar" }, "Ayarlar ›"))];
  }
  return h("section", { class: "card pad summary", "aria-label": "Günün özeti" },
    h("p", { class: "eyebrow" }, "Günün özeti"),
    h("p", { class: "sum-title" }, title),
    h("p", { class: "sum-body" }, body),
    s.state !== "nodata" ? h("a", { class: "lnk strong", href: "#/degerli" }, "Değerli'ye git ›") : null);
}
function viewToday(root) {
  const render = () => (WIDE.matches ? reselectFirst() : viewToday(root));
  if (state.sport === "minor" && !DATA.minor) { state.sport = "football"; state.day = firstDay(); }
  const day0 = days()[state.day];
  // §48 lig süzgeci: canlı, En olası, günün özeti ve liste süzülmüş maçlarla
  const day = day0 ? { ...day0, matches: scoped(day0) } : day0;
  const nLive = day ? Decide.liveCount(day.matches, liveOf) : 0;
  if (!nLive) state.liveOnly = false;
  const list = day ? (state.liveOnly ? day.matches.filter((m) => Decide.isLive(liveOf(m.id))) : day.matches) : [];
  const n = day ? day.matches.length : 0;
  const scopeChips = scopeOn() ? h("div", { class: "chips scope", role: "group", "aria-label": "Lig süzgeci" }, Decide.SCOPES.map((v) =>
    h("button", { type: "button", class: "chip", "aria-pressed": state.scope === v,
      onclick: () => { if (state.scope !== v) { state.scope = v; saveScope(v); render(); } } }, Decide.SCOPE_TEXT[v]))) : null;
  const liveChip = nLive ? h("button", { type: "button", class: "chip chip-live", "aria-pressed": !!state.liveOnly,
    "aria-label": `Sadece canlı maçlar (${nLive})`, onclick: () => { state.liveOnly = !state.liveOnly; render(); } },
  h("span", { class: "ldot", "aria-hidden": "true" }), `Canlı · ${nLive}`) : null;
  // "En olası" (2026-12-01): günün başlamamış maçlarından en olası 10 seçenek (iddaa ≥ 1,40); diğer liglerde iddaa'dan kaba
  // olasılıkla (2026-12-04)
  if (state.liveOnly) state.likelyOnly = false;
  const likelyChip = state.liveOnly ? null : h("button", { type: "button", class: "chip chip-likely", "aria-pressed": !!state.likelyOnly,
    "aria-label": "Günün en olası 10 seçeneği", onclick: () => { state.likelyOnly = !state.likelyOnly; render(); } }, "En olası");
  const kids = [h("header", { class: "hd" },
    h("div", { class: "title-row" },
      h("div", { class: "title-col" }, h("h1", { class: "title" }, day ? dayName(day, state.sport) : "Bugün"), day ? todaySub(day, n) : null),
      h("a", { class: "gear", href: "#/ayarlar", "aria-label": "Ayarlar" }, icon("gear", 22, 1.8))),
    h("div", { class: "chips", role: "group", "aria-label": "Spor ve gün" }, liveChip, likelyChip, sportChips(render),
      !state.liveOnly && days().length > 1 ? [h("span", { class: "chip-sep", "aria-hidden": "true" }), ...dayChipList(render, (d) => scoped(d).length)] : null),
    scopeChips)];
  const warn = oddsWarning();
  if (warn) kids.push(warn);
  if (day && state.likelyOnly) kids.push(likelyDayCard(day));
  else if (day && !state.liveOnly) kids.push(daySummaryCard(day));
  if (!n) kids.push(h("p", { class: "empty" }, day0 && day0.matches.length ? `Bu gün "${Decide.SCOPE_TEXT[curScope()]}" süzgecinde maç yok.` : "Bu gün için maç yok."));
  else if (!state.likelyOnly) {
    const groups = [];
    for (const m of list) {
      const ct = Decide.compTitle(m); // §48 kupada "Türkiye Kupası · Son 16"
      if (!groups.length || groups[groups.length - 1].comp !== ct) groups.push({ comp: ct, list: [], tr: Decide.isExtra(m) });
      groups[groups.length - 1].list.push(m);
    }
    const two = state.sport === "basketball";
    for (const g of groups) {
      const allDone = g.list.every(isDone); // §32 Dün: sütun başlığı yerine "SKOR"
      const lg = seasonLeague(g.list[0].comp); // §33 simülasyonu olan lig: başlık lig sayfasına bağlantı
      kids.push(h("section", { class: "league", "aria-label": g.comp },
        h("div", { class: "cols", style: allDone ? "grid-template-columns:minmax(0,1fr) auto" : two ? "grid-template-columns:minmax(0,1fr) 40px 40px" : null },
          lg ? h("a", { class: "lg-link", href: `#/lig/${lg.comp}`, "aria-label": `${lg.name}: puan tablosu ve sezon simülasyonu` },
              h("span", { class: "lg-name", lang: "en" }, g.comp), h("span", { class: "lg-go", "aria-hidden": "true" }, "Tablo ›"))
            : g.tr ? h("span", { class: "lg-name", lang: "tr", "aria-hidden": "true" }, /* §48 Türkçe ad, yabancı kelimeler en */
              Decide.nameParts(g.comp).map((x) => (x.en ? h("span", { lang: "en" }, x.t) : x.t)))
              : h("span", { class: "lg-name", lang: "en", "aria-hidden": "true" }, g.comp), /* veri adları İngilizce: SPAIN, SPAİN değil */
          (allDone ? ["SKOR"] : two ? ["1", "2"] : ["1", "X", "2"]).map((c) => h("span", { "aria-hidden": "true" }, c))),
        card(g.list.map(matchRow))));
    }
  }
  if (!state.likelyOnly) kids.push(h("p", { class: "foot" }, state.sport === "minor" ? "Sayılar yüzde, sadece kendi modelden (doğrulanmamış)."
    : `Sayılar bizim tahminimiz (%)${state.sport === "basketball" ? ", uzatmalar dahil" : ""}. En olası sonuç kalın.`),
  state.sport === "minor" ? null : h("p", { class: "foot legend" }, "iddaa kararı: ",
    ["play", "close", "skip", "none"].map((b) => h("span", { class: "lg-item" }, h("span", { class: `vdot ${b}`, "aria-hidden": "true" }),
      ` ${Decide.BAND_TEXT[b]}`))));
  root.replaceChildren(...kids.filter(Boolean));
}
/* §32 biten maç: skor + "model ✓/✗" rozeti (modelin en yüksek olasılık verdiği sonuç gerçekleşti mi). */
const isDone = (m) => m.score != null;
function hitBadge(rep, xs) {
  if (!rep || rep.model_hit == null) return null;
  return badge(rep.model_hit ? "model ✓" : "model ✗", rep.model_hit ? "good" : "bad", xs ? "xs" : null);
}
function doneRow(m) {
  const rep = m.report;
  const label = `${fmtTime(m.kickoff)}, bitti. ${m.home} – ${m.away}, skor ${m.score}`
    + (rep && rep.model_hit != null ? `, model ${rep.model_hit ? "bildi" : "bilemedi"}` : "");
  return h("a", { class: "mrow row", href: `#/mac/${encodeURIComponent(m.id)}`, "aria-label": label },
    h("div", { class: "mrow-top fin", "aria-hidden": "true" },
      h("span", { class: "time done" }, fmtTime(m.kickoff), h("small", {}, "bitti")),
      h("div", { class: "teams" }, ["home", "away"].map((s) => h("span", { class: "team" }, crest(m, s), h("span", { class: "nm" }, m[s]))),
        rep && rep.model_hit != null ? h("span", { class: "mnote" }, hitBadge(rep, true)) : null),
      h("span", { class: "fscore" }, m.score.replace("-", "–"))));
}
/* Listedeki model farkı yazısı: "Model 2'de +6 puan" (1'de, X'te, 2'de). */
const LOC = { home: "1'de", draw: "X'te", away: "2'de" };
const edgeLong = (e) => `Model ${LOC[e.outcome]} ${pts(e.d)} puan`;
/* §40 iddaa karar noktası (decide.js matchBand): renk + aria-label + "oyna" yazısı; renk tek başına anlam taşımaz. */
function bandDot(band) {
  if (!band) return null;
  return h("span", { class: `vband ${band}`, title: `iddaa: ${Decide.BAND_TEXT[band]}` },
    h("span", { class: `vdot ${band}` }), band === "play" ? h("span", { class: "vtxt" }, "oyna") : null);
}
/* Listede ön görünüm: maç sonucu grubunun kaba olasılıkları (outs sırasıyla) ya da null. */
function previewProbs(m, outs) {
  const by = Object.fromEntries(previewOpts(m).filter((o) => o.market === "h2h").map((o) => [o.outcome, o.prob]));
  return outs.every((k) => by[k] != null) ? outs.map((k) => by[k]) : null;
}
function matchRow(m) {
  if (isDone(m)) return doneRow(m);
  const outs = outsOf(m);
  const vals = probs3(m, "prob"); // sitede gösterilen (diğer ligler: model)
  const top = vals ? Math.max(...vals) : null;
  const e = edgeOf(m), live = started(m), no = Decide.noOddsText(m); // §47 3. gün: oranı henüz yok
  const pv = vals ? null : previewProbs(m, outs); // ön görünüm: iddaa'dan kaba 1X2 (soluk, italik)
  // MS grubu eksik (iddaa ağır favorinin MS oranını 1,00 ile kapatıyor: Olympiacos–ASVEL, 2026-12-04) ama başka kaba
  // pazar var: "oranlar … gelir" yerine bunu söyle (maç detayında handikap / alt-üst kaba olasılıkları görünür)
  const pvPart = !vals && !pv && previewOnly(m) ? `iddaa'dan kaba · MS iddaa'da kapalı${no ? ` · ${no}` : ""}` : null;
  const lv = liveOf(m.id), lvOn = lv && lv.state !== "gone"; // §37 canlı skor
  const band = no ? null : Decide.matchBand(m, decideCtx);
  // biten maçı kaçıran telefon (2026-11-28): listede kısa "bitti" + son görülen skor soluk; tam metin aria-label'da
  const pr = live && !lvOn ? provOf(m.id) : null; // akşam işinin API-Football skoru (geçici): soluk değil
  const aft = live && !lvOn ? liveAfter(m) : null, seen = pr ? { score: pr.score } : aft && state.liveSeen[m.id];
  const sc = lvOn ? lv.score.split("-") : seen ? seen.score.split("-") : null;
  const startTxt = aft || (lv ? "sonuç bekleniyor" : "başladı");
  const label = `${lvOn ? `${liveWord(lv)}, ${dash(lv.score)}` : `${fmtTime(m.kickoff)}${live ? `, ${startTxt}` : ""}`}. ${m.home} – ${m.away}. `
    + (vals ? outs.map((k, i) => `${SHORT[k]} %${Math.round(vals[i] * 100)}`).join(", ")
      : pv ? `iddaa'dan kaba tahmin: ${outs.map((k, i) => `${SHORT[k]} %${Math.round(pv[i] * 100)}`).join(", ")}${no ? `; ${no}` : ""}` : pvPart || no || "Olasılık yok")
    + (e ? `. ${edgeLong(e)}` : "") + (band ? `. iddaa: ${Decide.BAND_TEXT[band]}` : "");
  return h("a", { class: "mrow row", href: `#/mac/${encodeURIComponent(m.id)}`, "aria-label": label },
    h("div", { class: outs.length === 2 ? "mrow-top two" : "mrow-top", "aria-hidden": "true" },
      lvOn ? h("span", { class: "time" }, h("span", { class: "minute" }, lv.label))
        : h("span", { class: live ? "time live" : "time" }, fmtTime(m.kickoff), live ? h("small", {}, aft ? "bitti" : startTxt) : bandDot(band)),
      h("div", { class: "teams" }, ["home", "away"].map((s, i) => h("span", { class: "team" }, crest(m, s), h("span", { class: "nm" }, m[s]),
        sc ? h("b", { class: lvOn || pr ? "lscore" : "lscore seen" }, sc[i]) : null)),
      e ? h("span", { class: "mnote" }, edgeLong(e)) : pv ? h("span", { class: "mnote soon" }, `iddaa'dan kaba${no ? ` · ${no}` : ""}`)
        : pvPart ? h("span", { class: "mnote soon" }, pvPart) : no ? h("span", { class: "mnote soon" }, no) : null),
      vals ? vals.map((p) => h("span", { class: p === top ? "p3 top" : "p3" }, Math.round(p * 100)))
        : pv ? pv.map((p) => h("span", { class: "p3 pre" }, Math.round(p * 100)))
        : outs.map(() => h("span", { class: "p3" }, "–"))));
}

/* ---------- görünüm: lig sayfası (§33 sezon simülasyonu) ----------
   Puan tablosu + simülasyon sütunları (şampiyonluk / Avrupa / düşme %), haftalık değişim okları, tek cümlelik özet. */
const seasonLeague = (code) => ((DATA.season && DATA.season.leagues) || []).find((l) => l.comp === code) || null;
/* Türkçe tamlayan eki: Galatasaray'ın, Bayern Munich'in, Como'nun. Son ünlüye göre. Büyük harfli kısaltmalar harf
   harf okunur (PSG = pe-se-ge → PSG'nin, AEK → AEK'nın): son harfin okunuşu. */
const LETTER_SOUND = { A: "a", E: "e", I: "ı", İ: "i", O: "o", Ö: "ö", U: "u", Ü: "ü", K: "ka", H: "he", Q: "kü", W: "ve", X: "iks", Y: "ye" };
function genitive(name) {
  const vowels = "aeıioöuüAEIİOÖUÜ";
  const letters = name.replace(/[^A-Za-zÇĞİÖŞÜçğıöşü]/g, "");
  const abbr = letters.length >= 2 && letters.length <= 5 && letters === letters.toLocaleUpperCase("tr-TR")
    && name.trim().split(/\s+/).pop().replace(/[^A-Za-zÇĞİÖŞÜçğıöşü]/g, "") === letters;
  const sound = abbr ? (LETTER_SOUND[letters.slice(-1)] || `${letters.slice(-1).toLocaleLowerCase("tr-TR")}e`) : letters;
  const last = [...sound].reverse().find((c) => vowels.includes(c)) || "e";
  const v = { a: "ı", ı: "ı", e: "i", i: "i", o: "u", u: "u", ö: "ü", ü: "ü" }[last.toLocaleLowerCase("tr-TR")] || "i";
  const endsVowel = vowels.includes(sound.slice(-1));
  return `${name}'${endsVowel ? "n" : ""}${v}n`;
}
function seasonLead(lg) {
  const t = lg.teams.reduce((a, b) => (b.champion > a.champion ? b : a));
  const d = t.delta && t.delta.champion;
  const ch = d != null && Math.abs(d) >= 0.005 ? `, geçen haftaya göre ${d > 0 ? "+" : "−"}${Math.round(Math.abs(d) * 100)}` : "";
  return `${genitive(t.name)} şampiyonluk ihtimali ${pct(t.champion)}${ch}.`;
}
/* Değişim oku: ≥1 puan. good: artış iyi mi (düşmede artış kötü). Yön yazıyla da var (▲/▼ + sayı). */
function deltaArrow(d, goodUp, what) {
  if (d == null || Math.abs(d) < 0.01) return null;
  const up = d > 0, n = Math.round(Math.abs(d) * 100);
  return h("small", { class: `dl ${up === goodUp ? "g" : "b"}`, "aria-label": `${what} geçen haftaya göre ${n} puan ${up ? "arttı" : "azaldı"}` },
    `${up ? "▲" : "▼"}${n}`);
}
const zoneText = (z) => (z[0] === z[1] ? `${z[0]}.` : `${z[0]}–${z[1]}.`);
function viewLeague(root, code) {
  const lg = seasonLeague(code);
  if (!lg) { location.replace("#/"); return; }
  const z = lg.zones, T = lg.teams.length;
  const edge = (pos) => [z.ucl[1], z.europe[1], z.relegation[0] - 1, z.playoff ? z.playoff[0] - 1 : -1].includes(pos) && pos < T;
  const cell = (t, k, goodUp, what) => h("td", { class: "pc" }, pct(t[k]), t.delta ? deltaArrow(t.delta[k], goodUp, what) : null);
  const rows = lg.teams.map((t) => h("tr", { class: edge(t.pos) ? "zedge" : null },
    h("td", { class: "ps" }, t.pos),
    h("th", { scope: "row", class: "tm" },
      h("span", { class: "tn" }, crest({ logos: { home: t.logo } }, "home"), h("span", { class: "nm" }, t.name)),
      h("small", {}, `${t.played} maç · ŞL ${pct(t.ucl)} · bekl. ${Math.round(t.xpts)}${t.playoff != null && t.playoff >= 0.005 ? ` · play-off ${pct(t.playoff)}` : ""}`)),
    h("td", { class: "wcol" }, t.played), // masaüstünde ayrı sütunlar; mobilde bunlar ad altındaki küçük satırda
    h("td", {}, t.gd > 0 ? `+${t.gd}` : t.gd), h("td", { class: "pt" }, t.pts), h("td", { class: "wcol" }, Math.round(t.xpts)),
    cell(t, "champion", true, "Şampiyonluk"), h("td", { class: "pc wcol" }, pct(t.ucl)), cell(t, "europe", true, "Avrupa"),
    z.playoff ? h("td", { class: "pc wcol" }, t.playoff == null ? "–" : pct(t.playoff)) : null,
    cell(t, "relegation", false, "Düşme"))); // Düşme son sütun kalır (td:last-child dolgusu mobilde değişmesin)
  const notes = [`${fmtInt(DATA.season.n_sims)} sezon simüle edildi. Modelin takım güçleri kesin değil: her simüle sezonda güçlere, `
    + "geçmiş 4 sezonda ölçülen model hatası kadar rastgele sapma eklenir ve güçler sezon içinde haftadan haftaya biraz değişebilir. "
    + "Sakatlık ve kadro değişiklikleri ayrıca hesaba katılmaz."];
  if (code === "T1") notes.push("Türkiye Kupası şampiyonu ilk 4'teyse 5. sıra da Avrupa'ya gidebilir.");
  else notes.push("5. Şampiyonlar Ligi kontenjanı (Avrupa Performans Yeri) sezon sonunda belli olur; burada sayılmaz.");
  root.replaceChildren(
    h("div", { class: "topnav" }, backLink("#/", "Bugün")),
    screenHead(lg.name, h("p", { class: "lead" }, seasonLead(lg))),
    sec("Puan tablosu ve simülasyon", h("div", { class: "card lt-wrap" },
      h("table", { class: "ltable" },
        h("caption", { class: "sr" }, `${lg.name} puan tablosu, şampiyonluk, Avrupa ve düşme olasılıkları`),
        h("thead", {}, h("tr", {}, [["#"], ["Takım", "tm"], ["O", "wcol", "Oynanan maç"], ["Av"], ["P"],
          ["Bekl.", "wcol", "Beklenen sezon sonu puanı"], ["Şamp."], ["ŞL", "wcol", "Şampiyonlar Ligi"], ["Avrupa"],
          ...(z.playoff ? [["Play-off", "wcol", "Düşme play-off'u"]] : []), ["Düşme"]].map(([x, cls, title]) =>
          h("th", { scope: "col", class: cls || null, title: title || null }, x)))),
        h("tbody", {}, rows))),
      h("p", { class: "sec-note" }, `Çizgiler bölge sınırları: Şampiyonlar Ligi ${zoneText(z.ucl)}, Avrupa kupaları ${zoneText(z.europe)}`
        + (z.playoff ? `, düşme play-off'u ${zoneText(z.playoff)}` : "") + `, düşme ${zoneText(z.relegation)} sıra. `
        + "Oklar geçen haftaki simülasyona göre değişim (yüzde puanı). Yüzdeler bu sıralarda bitirme olasılığı. "
        + "Takım adının altında: oynanan maç, Şampiyonlar Ligi olasılığı ve beklenen sezon sonu puanı.")),
    h("div", { class: "sec" }, notes.map((t) => h("p", { class: "foot" }, t))));
}

/* ---------- görünüm: maç detayı ---------- */
const MTABS = { football: [["result", "Sonuç"], ["goals", "Gol"], ["teams", "Takımlar"]],
  basketball: [["result", "Sonuç"], ["points", "Sayı"], ["teams", "Takımlar"]] };
const fmtWhen = (iso) => new Intl.DateTimeFormat("tr-TR", { timeZone: TZ, weekday: "long", day: "numeric", month: "long",
  hour: "2-digit", minute: "2-digit" }).format(new Date(iso));
function shareBtn(m) {
  const vals = probs3(m, "prob");
  const text = `${matchLabel(m)} (${m.competition}, ${fmtDateTime(m.kickoff)})`
    + (vals ? `\n${outsOf(m).map((k, i) => `${SHORT[k]} ${pct(vals[i])}`).join("  ")}` : "") + `\n${location.href}`;
  return h("a", { class: "icon-btn", href: `https://wa.me/?text=${encodeURIComponent(text)}`, target: "_blank", rel: "noopener",
    "aria-label": "Maçı WhatsApp'ta paylaş" }, icon("share", 22, 2));
}
/* §40 maç detayı: varsayılan "özet" (TAHMİN → KARAR → en iyi 3 → açılır bölümler); #/mac/<id>/tum eski sekmeli görünüm. */
const matchHref = (id, all) => `#/mac/${encodeURIComponent(id)}${all ? "/tum" : ""}`;
function viewMatch(root, id, from, opts) {
  if (opts && opts.all) viewMatchAll(root, id, from, opts);
  else viewMatchSummary(root, id, from, opts);
}
function matchBack(from, wide) {
  return wide ? h("span") : from === "value" ? backLink("#/degerli", "Değerli")
    : from === "options" ? backLink("#/degerli/tum", "Tüm seçenekler") : backLink("#/", "Bugün");
}
/* Üst kartın takım bloğu: ad, son 5 form, "14. · 12 puan". */
const teamRank = (m, side) => Decide.rankText(m.info, side);
function formOf(m, side) {
  if (m.sport === "basketball") return m.nba_info && m.nba_info.form ? m.nba_info.form[side] : null;
  return m.info ? m.info[`${side}_form`] : null;
}
function qTeam(m, side) {
  const rows = formOf(m, side), rk = teamRank(m, side);
  return h("div", { class: `qteam ${side}` }, h("b", { class: "qname" }, m[side]),
    rows && rows.length ? h("div", { class: "qform", role: "img", "aria-label": `Son ${rows.length} maç: ${rows.map((r) => RES_NAMES[r.result] || r.result).join(", ")}` },
      rows.map((r) => h("span", { class: `fb ${r.result}`, "aria-hidden": "true" }, r.result))) : null,
    rk ? h("small", {}, rk) : null);
}
/* 1-X-2 barı: parçaların içinde yüzde (dar parçada yazı yok, altta isimlerle yine yazılır). */
function qBar(m, vals) {
  const outs = outsOf(m), cls = { home: "h", draw: "d", away: "a" };
  const names = outs.map((k) => (k === "draw" ? "Beraberlik" : m[k]));
  const labs = Decide.barLabels(vals, names);
  return h("div", { class: "qbar-wrap" },
    h("div", { class: "qbar", role: "img", "aria-label": outs.map((k, i) => `${names[i]} %${Math.round(vals[i] * 100)}`).join(", ") },
      outs.map((k, i) => h("span", { class: `qseg ${cls[k]}`, style: `flex-grow:${Math.max(vals[i], 0.001)}`, "aria-hidden": "true" }, labs[i].inside))),
    h("div", { class: "qbar-names", "aria-hidden": "true" }, labs.map((l) => h("span", {}, l.below))));
}
function qTile(label, big, small) {
  return h("div", { class: "qtile" }, h("small", {}, label), h("b", {}, big), small ? h("span", {}, small) : null);
}
const qTiles = (m) => Decide.tiles(m).map((t) => qTile(t.label, t.big, t.small));
function sourceTag(m) {
  const src = isMinor(m) ? "Sadece model (doğrulanmamış)" : blendOn(m) ? "Piyasa + model (harman)" : "Piyasa";
  return h("p", { class: "qsrc" }, `${src} · analiz ${fmtStamp(DATA.generated_at)}`);
}
/* Oransız maçın alt satırı: ön görünüm varsa aşağıdaki kaba tahmin kartına yönlendirir. §51 Euroleague (intraday) oranı maç
   günü gelir: "maçtan önceki akşam" demez. */
function noOddsSub(m, noOdds) {
  if (!noOdds) return previewOnly(m) ? "Piyasa oranı henüz yok; aşağıda iddaa oranlarından kaba tahmin." : "Bu maç için olasılık yok.";
  const head = `${noOdds[0].toUpperCase()}${noOdds.slice(1)}`;
  if (previewOnly(m)) return `${head}. Şimdilik aşağıda iddaa oranlarından kaba tahmin.`;
  return m.no_odds === "intraday" ? `${head}.` : `${head}: olasılıklar maçtan önceki akşam eklenir.`;
}
/* ---------- ön görünüm kartı (2026-12-04): piyasa oranı gelmemiş maçta iddaa'dan kaba olasılık ----------
   Piyasa olasılığından ayrı görünür (kesikli çerçeve, "iddaa'dan" rozeti, olasılık italik). Değer sütunu yok: olasılık aynı
   oranlardan çıktığı için değer hep marj kadar eksi olurdu. ＋ ile Kuponum'a eklenir. */
const PREVIEW_GROUPS = [["h2h", "Maç sonucu"], ["double_chance", "Çifte şans"], ["totals", "Alt/Üst"], ["btts", "Karşılıklı gol"],
  ["spreads", "Handikap"], ["handicap3", "Handikaplı MS"], ["team_totals_home", "Ev sahibi golü"], ["team_totals_away", "Deplasman golü"],
  ["goal_range", "Toplam gol"], ["ht_h2h", "İlk yarı sonucu"], ["ht_totals", "İlk yarı alt/üst"], ["htft", "İlk yarı / maç sonucu"],
  ["corners_totals", "Korner"]];
const PREVIEW_OPEN = new Set(["h2h", "double_chance", "totals", "btts", "spreads"]);
function previewCard(m, render) {
  const opts = previewOpts(m);
  if (!opts.length) return null;
  const nba = m.sport === "basketball";
  const row = (o) => {
    const inK = inKupon(o.key, true), ip = iddaaOf(m.id, o.key);
    return h("div", { class: "brow pvrow row" },
      h("span", { class: "bpick" }, o.pick),
      h("span", { class: "bnum ppre", title: "iddaa'dan kaba olasılık" }, pct(o.prob)),
      h("span", { class: "bnum" }, ip != null ? odds(ip) : "–"),
      h("button", { type: "button", class: "badd", "aria-pressed": inK, "aria-label": `${o.pick}: ${inK ? "kupondan çıkar" : "kupona ekle"}`,
        onclick: () => { toggleOption(m, o); render(); } }, icon(inK ? "check" : "plus", 18, 2.4)));
  };
  const lineNum = (o) => (o.line == null ? 0 : Number(o.line));
  const groups = PREVIEW_GROUPS.map(([k, name]) => [k, name, opts.filter((o) => o.market === k)
    .sort((a, b) => lineNum(a) - lineNum(b))]).filter(([, , list]) => list.length);
  const block = ([k, name, list]) => [h("p", { class: "pgroup" }, nba && k === "totals" ? "Toplam sayı" : name), ...list.map(row)];
  const open = groups.filter(([k]) => PREVIEW_OPEN.has(k)), rest = groups.filter(([k]) => !PREVIEW_OPEN.has(k));
  return h("section", { class: "card best preview", "aria-label": "iddaa'dan kaba tahmin" },
    h("div", { class: "bhead" }, h("p", { class: "eyebrow" }, "Kaba tahmin"), badge("iddaa'dan", "pre", "xs")),
    h("p", { class: "pnote" }, Bulletin.previewNote(m)),
    h("div", { class: "brow pvrow bcols", "aria-hidden": "true" }, h("span", {}, "Seçenek"), h("span", {}, "Kaba"), h("span", {}, "iddaa"), h("span")),
    ...open.flatMap(block),
    rest.length ? h("details", { class: "more pmore" }, h("summary", {}, `Diğer pazarlar (${rest.map(([, n]) => n).join(", ")})`), ...rest.flatMap(block)) : null,
    h("p", { class: "pnote" }, "Olasılıklar iddaa'nın kendi oranlarından (güç yöntemiyle marj çıkarılmış); değer hesaplanmaz. KARAR, öneriler, fiyat avı ve ölçümlere girmez."));
}
/* Üst kart: takımlar + form + sıra; ortada canlı/bitti skoru; TAHMİN başlığı; 1-X-2 barı; 3 kutu; kaynak. */
function qHead(m) {
  const vals = probs3(m, "prob"), noOdds = Decide.noOddsText(m); // §47 3. gün
  const lv = isDone(m) ? null : liveOf(m.id);
  const score = isDone(m) ? m.score : lv && lv.state !== "gone" ? lv.score : null;
  const mid = score ? h("div", { class: "qscore", "aria-label": `Skor ${m.home} ${score.split("-")[0]}, ${m.away} ${score.split("-")[1]}` },
    h("b", {}, dash(score)), h("small", {}, isDone(m) ? "bitti" : liveWord(lv))) : null;
  const hl = vals ? Decide.headline({ sport: m.sport, home: m.home, away: m.away, probs: vals, expected: m.expected }) : null;
  return h("section", { class: "card qhead", "aria-label": "Tahmin" },
    h("div", { class: "qteams" }, qTeam(m, "home"), mid, qTeam(m, "away")),
    hl ? h("div", { class: "qtitle" }, h("p", { class: "eyebrow" }, isDone(m) ? "Maç öncesi tahmin" : "Tahmin"), h("h2", {}, hl.title), h("p", { class: "qsub" }, hl.sub))
      : h("p", { class: "qsub" }, noOddsSub(m, noOdds)),
    vals ? qBar(m, vals) : null,
    isDone(m) || noOdds ? null : ((t) => h("div", { class: t.length === 2 ? "qtiles two" : "qtiles" }, t))(qTiles(m)),
    noOdds ? null : sourceTag(m));
}
function verdictCard(m) {
  const v = Decide.verdict(m, decideCtx), w = Decide.verdictView(v, iddaaAutoOn());
  const all = h("a", { class: "lnk", href: matchHref(m.id, true) }, "Tüm seçenekler ›");
  return h("section", { class: "card pad verdict", "aria-label": "Karar" },
    h("div", { class: "vhead" }, h("p", { class: "eyebrow" }, "Karar"), badge(w.badge, w.kind)),
    h("p", { class: "vtext" }, w.text),
    w.boxes ? h("div", { class: "vboxes" }, w.boxes.map((b, i) => h("div", {}, h("small", {}, b.label),
      h("b", { class: i === 2 ? (b.good ? "good-t" : "bad-t") : null }, b.value)))) : null,
    w.note ? h("p", { class: "vnote" }, w.note, v.band === "none" || v.band === "minor" ? [" ", all] : null) : null);
}
const BEST_SORTS = [["value", "Getiriye göre"], ["prob", "Olasılığa göre"], ["odds", "Orana göre"]];
function bestCard(m, render) {
  const sort = state.bestSort || "value";
  const rows = Decide.bestOptions(m, decideCtx, sort, 3);
  const sel = h("select", { class: "bsort", "aria-label": "Sıralama", onchange: (ev) => { state.bestSort = ev.target.value; render(); } },
    BEST_SORTS.map(([k, t]) => h("option", { value: k, selected: k === sort }, t)));
  const minor = isMinor(m);
  const row = (r) => {
    const o = r.option, can = o.addable || minor, inK = inKupon(o.key, !!o.preview);
    const evEl = r.ev == null ? h("span", { class: "muted" }, "–")
      : h("span", { class: r.ev >= Decide.PLAY - 1e-9 ? "good-t" : "bad-t" }, Iddaa.formatPct(r.ev));
    return h("div", { class: "brow row" },
      h("span", { class: "bpick" }, o.pick, isDerived(o) ? badge("türetilmiş", "warn", "xs") : null),
      h("span", { class: "bnum" }, pct(r.prob)),
      h("span", { class: r.price != null ? "bnum" : "bnum muted" }, r.price != null ? odds(r.price) : "yok"),
      h("span", { class: "bnum" }, evEl),
      can ? h("button", { type: "button", class: "badd", "aria-pressed": inK, "aria-label": `${o.pick}: ${inK ? "kupondan çıkar" : "kupona ekle"}`,
        onclick: () => { toggleOption(m, o); render(); } }, icon(inK ? "check" : "plus", 18, 2.4)) : h("span"));
  };
  return h("section", { class: "card best", "aria-label": "En iyi 3 seçenek" },
    h("div", { class: "bhead" }, h("p", { class: "eyebrow" }, "En iyi 3 seçenek"), sel),
    h("div", { class: "brow bcols", "aria-hidden": "true" }, h("span", {}, "Seçenek"), h("span", {}, "Olasılık"), h("span", {}, "iddaa"), h("span", {}, "Değer"), h("span")),
    rows.length ? rows.map(row) : h("p", { class: "empty-sm", style: "padding:12px 16px" }, "Bu maç için seçenek yok."),
    h("a", { class: "lnk ball", href: matchHref(m.id, true) }, `Tüm seçenekler (${m.sport === "basketball" ? "Sonuç · Sayı" : `Sonuç · Gol${m.corners ? " · Korner" : ""}${halfOpts(m).length ? " · İlk yarı" : ""}`} · Takımlar) ›`));
}
/* "En olası" (2026-12-01, decide.js mostLikely): iddaa oranı ≥ 1,40, olasılığı en yüksek seçenekler, maç başına aynı pazardan
   bir seçim. Olasılık = değerin olasılığı (futbolda marjsız piyasa); korner dahil bütün pazarlar. Değer eksiyse kırmızı. */
const likelyCtx = { ...decideCtx, options: (m) => optsOf(m).concat(cornerOpts(m)) };
/* Diğer ligler (2026-12-04): iddaa'dan kaba seçenekler (kendi model girmez). */
const previewLikelyCtx = { ...decideCtx, options: (m) => previewOpts(m) };
function likelyRows(rows, withMatch) {
  const pre = rows.some((r) => r.preview); // kaba olasılık: değer hesaplanmaz, olasılık italik
  const cols = h("div", { class: "brow lrow bcols", "aria-hidden": "true" },
    h("span", {}, "Seçenek"), h("span", {}, pre ? "Kaba" : "Olasılık"), h("span", {}, "iddaa"), h("span", {}, "Gereken"), h("span", {}, "Değer"));
  const row = (r) => {
    const tone = Decide.evTone(r.ev);
    const label = `${withMatch ? `${r.match.home} – ${r.match.away}, ` : ""}${r.option.pick}: ${r.preview ? "iddaa'dan kaba olasılık" : "olasılık"} ${pct(r.prob)}, iddaa ${odds(r.price)}, `
      + `gereken ${pct(r.required)}, değer ${r.ev == null ? "hesaplanmaz" : Iddaa.formatPct(r.ev)}`;
    const kids = [h("span", { class: "bpick lpick" }, withMatch ? h("small", { class: "lmatch" }, `${fmtTime(r.match.kickoff)} · ${r.match.home} – ${r.match.away}`) : null,
      h("span", {}, r.option.pick)),
    h("span", { class: r.preview ? "bnum ppre" : "bnum" }, pct(r.prob)), h("span", { class: "bnum" }, odds(r.price)), h("span", { class: "bnum" }, pct(r.required)),
    r.ev == null ? h("span", { class: "bnum muted" }, "–") : h("span", { class: `bnum${tone ? ` ${tone}-t` : ""}` }, Iddaa.formatPct(r.ev))];
    return withMatch ? h("a", { class: "brow lrow row", href: matchHref(r.match.id), "aria-label": label }, kids)
      : h("div", { class: "brow lrow row", "aria-label": label }, kids);
  };
  return [cols, ...rows.map(row)];
}
const LIKELY_NOTE = () => `iddaa oranı ${odds(Decide.LIKELY_MIN_PRICE)} ve üstü; aynı maçta aynı pazardan bir seçim. Gereken = 1 ÷ oran.`;
const preHead = (title) => h("div", { class: "bhead" }, h("p", { class: "eyebrow" }, title), badge("iddaa'dan", "pre", "xs"));
function likelyCard(m) {
  const pre = isMinor(m); // diğer ligler: iddaa'dan kaba olasılıkla (kendi model girmez)
  const rows = pre ? Decide.previewLikely([m], previewLikelyCtx, 3) : Decide.mostLikely([m], likelyCtx, 3);
  return h("section", { class: pre ? "card best likely preview" : "card best likely", "aria-label": pre ? "En olası 3 seçenek, iddaa'dan kaba tahmin" : "En olası 3 seçenek" },
    pre ? preHead("En olası 3") : h("div", { class: "bhead" }, h("p", { class: "eyebrow" }, "En olası 3")),
    pre ? h("p", { class: "pnote" }, Bulletin.MINOR_NOTE) : null,
    rows.length ? likelyRows(rows, false)
      : h("p", { class: "empty-sm", style: "padding:4px 16px 8px" }, `iddaa oranı ${odds(Decide.LIKELY_MIN_PRICE)} ve üstü seçenek yok.`),
    h("p", { class: "lnote" }, LIKELY_NOTE()));
}
function likelyDayCard(day) {
  const pre = state.sport === "minor";
  const upcoming = day.matches.filter((m) => !isDone(m) && !started(m));
  const rows = pre ? Decide.previewLikely(upcoming, previewLikelyCtx, 10, { perMatch: true })
    : Decide.mostLikely(upcoming, likelyCtx, 10, { perMatch: true });
  return h("section", { class: pre ? "card best likely preview" : "card best likely", "aria-label": `Günün en olası 10 seçeneği${pre ? ", iddaa'dan kaba tahmin" : ""}` },
    pre ? preHead(`En olası ${rows.length || 10}`) : h("div", { class: "bhead" }, h("p", { class: "eyebrow" }, `En olası ${rows.length || 10}`)),
    pre ? h("p", { class: "pnote" }, Bulletin.MINOR_NOTE) : null,
    rows.length ? likelyRows(rows, true)
      : h("p", { class: "empty-sm", style: "padding:4px 16px 8px" }, upcoming.length
        ? `Başlamamış maçlarda iddaa oranı ${odds(Decide.LIKELY_MIN_PRICE)} ve üstü seçenek yok${iddaaAutoOn() ? "" : " (otomatik iddaa çekme kapalı)"}.`
        : "Bu günün başlamamış maçı yok."),
    h("p", { class: "lnote" }, `iddaa oranı ${odds(Decide.LIKELY_MIN_PRICE)} ve üstü; her maçın en olası seçeneği. Gereken = 1 ÷ oran.${state.sport === "football" ? " Olasılık marjsız piyasa." : ""}`));
}
/* Açılır bölüm: başlık + tek satır özet; içerik ilk açılışta kurulur. */
function acc(title, sub, build, open, onToggle) {
  let built = false;
  const body = h("div", { class: "acc-body" });
  const fill = () => { if (!built) { built = true; body.replaceChildren(...build().filter(Boolean)); } };
  const d = h("details", { class: "acc", ontoggle: (ev) => { if (ev.currentTarget.open) fill(); if (onToggle) onToggle(ev.currentTarget.open); } },
    h("summary", {}, h("span", { class: "acc-t" }, h("b", {}, title), sub ? h("small", {}, sub) : null), icon("chev", 18, 2)), body);
  if (open) { fill(); d.open = true; }
  return d;
}
const r3 = (v) => (v ? v.map((x) => Math.round(x * 100)).join("·") : null);
function compareBody(m) {
  const minor = isMinor(m), shown = probs3(m, "prob"), mk = minor ? null : probs3(m, "market_prob"), md = minor ? null : probs3(m, "model_prob");
  const bl = blendOn(m);
  const line = (lab, v, kind) => (v ? h("div", { class: "cmp-row" }, h("span", { class: "lbl" }, lab), pbar(v, kind), h("span", { class: "nums" }, r3(v).replaceAll("·", " · "))) : null);
  return [padCard(
    minor ? line("Model", shown) : [line(bl ? "Harman" : "Piyasa", shown), bl ? line("Piyasa", mk) : null, line("Model", md, "model")],
    !minor && !md ? h("p", { class: "bars-cap" }, Decide.noModel(m) ? "Bu yarışmada kendi model yok; olasılıklar piyasadan." : "Kendi model bu maçta yok.") : null,
    h("p", { class: "bars-cap" }, m.sport === "basketball" ? "Sıra: ev · deplasman." : "Sıra: 1 · X · 2.")), explain(m)];
}
const secTitle = (el) => { const t = el && el.querySelector && el.querySelector(":scope > .sec-h"); return t ? t.textContent : null; };
function summaryAccs(m, wide) {
  const minor = isMinor(m), nba = m.sport === "basketball";
  const shown = probs3(m, "prob"), mk = probs3(m, "market_prob"), md = probs3(m, "model_prob");
  const out = [];
  const bare = Decide.noModel(m); // §48 modelsiz yeni yarışma: sadece piyasa
  const cmpSub = minor ? `Model ${r3(shown)}` : bare ? `${mk ? `${r3(mk)} · ` : ""}kendi model yok`
    : [md ? `Model ${r3(md)}` : "Model yok", mk ? `piyasa ${r3(mk)}` : null].filter(Boolean).join(" · ");
  out.push(acc(bare ? "Piyasa olasılığı" : nba ? "Model ve piyasa" : minor ? "Model" : "Model, piyasa, harman", cmpSub, () => compareBody(m), wide));
  if (!nba && !minor) {
    const t = m.odds_trend, pts = t && t.points;
    out.push(acc("Oran hareketi", pts && pts.length > 1 ? `${fmtDayMonth(pts[0][0])}'dan beri` : "Oran henüz değişmedi",
      () => [oddsChart(m).lastChild], wide));
    if (m.corners && !isDone(m)) { // §41 sadece piyasa
      const mc = mainCornerLine(m);
      out.push(acc("Korner", `Beklenen ${fmtDec(m.corners.expected)}${mc ? ` · ${fmtLine(mc.line)} Üst ${pct(mc.over)}` : ""}`, () => cornerSummary(m), wide));
    }
  }
  const teams = teamsTab(m);
  const pick = (names) => teams.filter((el) => names.includes(secTitle(el)) || (el.classList && el.classList.contains("foot") && names.includes("xG")));
  if (nba && bare) return out; // §51 Euroleague: form/rating/sakatlık verisi yok
  if (nba) {
    const i = m.nba_info;
    const inj = i && i.injuries;
    const names = inj ? ["home", "away"].flatMap((s) => (inj[s] || []).map((x) => x.name)) : [];
    out.push(acc("Form, rating ve dinlenme", i && i.ratings && i.ratings.home ? `Net ${signedC(i.ratings.home.net)} – ${signedC(i.ratings.away.net)}` : null,
      () => teams.filter((el) => secTitle(el) !== "Eksik oyuncular"), wide));
    out.push(acc("Sakatlık raporu", !inj || inj.status === "no_report" ? "Rapor yok" : names.length ? names.slice(0, 3).join(", ") : "Eksik yok",
      () => teams.filter((el) => secTitle(el) === "Eksik oyuncular" || el.classList.contains("empty")), wide));
    return out;
  }
  const s = m.stats, xh = s && s.home && s.home.xg_form, xa = s && s.away && s.away.xg_form;
  if (bare) { // §48 yeni yarışmada takım verisi (LFA) yok: boş açılır bölüm yerine, içerik varsa göster
    const x = pick(["xG · son 5 maç ortalaması", "İstatistik", "xG", "Eksik oyuncular", "Form", "Puan durumu", "Aralarındaki son maçlar"]);
    if (x.length) out.push(acc("Takım bilgisi", null, () => x, wide));
    return out;
  }
  out.push(acc("İstatistik ve xG", xh || xa ? `xG ${xh ? fmtDec(xh.xg_for, 2) : "–"} – ${xa ? fmtDec(xa.xg_for, 2) : "–"} · korner, kart` : "korner, kart, gol yüzdeleri",
    () => { const x = pick(["xG · son 5 maç ortalaması", "İstatistik", "xG"]); return x.length ? x : [h("p", { class: "empty-sm" }, "Bu maç için istatistik yok.")]; }, wide));
  const j = m.injuries;
  const missing = j ? ["home", "away"].flatMap((sd) => (j[sd] ? j[sd].missing : [])) : [];
  const sub = [missing.length ? missing.slice(0, 3).join(", ") + (missing.length > 3 ? "…" : "") : j ? "Bildirilen eksik yok" : null,
    m.info && m.info.table ? "puan durumu" : null].filter(Boolean).join(" · ");
  out.push(acc("Eksikler, form ve puan durumu", sub || null, () => {
    const x = pick(["Eksik oyuncular", "Form", "Puan durumu", "Aralarındaki son maçlar"]);
    return x.length ? x : [h("p", { class: "empty-sm" }, "Bu maç için takım bilgisi yok.")];
  }, wide));
  return out;
}
const fmtDayMonth = (iso) => new Intl.DateTimeFormat("tr-TR", { timeZone: TZ, day: "numeric", month: "long" }).format(new Date(iso));
function viewMatchSummary(root, id, from, opts) {
  const wide = !!(opts && opts.wide);
  const ref = byId.get(id);
  const top = h("div", { class: "topnav" }, matchBack(from, wide), ref ? shareBtn(ref.match) : null);
  if (!ref) { root.replaceChildren(top, h("p", { class: "empty" }, "Maç bulunamadı; veriler güncellenmiş olabilir.")); return; }
  const m = ref.match;
  const render = () => { const y = window.scrollY, dy = root.scrollTop; viewMatchSummary(root, id, from, opts); window.scrollTo(0, y); root.scrollTop = dy; };
  const aft = !isDone(m) && started(m) ? liveAfter(m) : null; // biten maçı kaçıran telefon (2026-11-28)
  const meta = h("p", { class: "qmeta" }, `${Decide.compTitle(m)} · ${fmtWhen(m.kickoff)}${aft ? ` · ${aft}` : ""}`);
  const warn = isMinor(m) ? null : oddsWarning();
  if (Decide.noOddsText(m) || previewOnly(m)) { // §47 3. gün: oranı henüz yok, sadece başlık ve tek satır (+ iddaa'dan kaba tahmin)
    root.replaceChildren(...[top, h("h1", { class: "sr" }, matchLabel(m)), meta, qHead(m), previewCard(m, render)].filter(Boolean));
    return;
  }
  const main = [qHead(m)];
  if (m.report) main.push(karneCard(m));
  // başlamış maçta iddaa'nın canlı oranı sitede yok: KARAR "Maç başladı" der, en iyi 3 / ＋ gösterilmez (2026-11-27)
  // §51 Euroleague: KARAR ve En iyi 3 yok (modelsiz, piyasa); "En olası" piyasa olasılığıyla kalır
  const el = Decide.isEuroleague(m);
  const decides = !el && !isDone(m) && (m.sport === "basketball" || isMinor(m) || !!m.expected);
  // diğer ligler (2026-12-04): iddaa eşleştiyse "En olası 3" ve "Kaba tahmin" kartları iddaa'dan kaba olasılıkla, model kartlarından ayrı
  const minorPre = isMinor(m) && previewOpts(m).length > 0;
  if (decides) main.push(verdictCard(m), started(m) ? null : bestCard(m, render),
    started(m) || (isMinor(m) && !minorPre) ? null : likelyCard(m), minorPre ? previewCard(m, render) : null);
  if (el && !isDone(m) && !started(m)) main.push(likelyCard(m));
  if (!decides || started(m)) main.push(h("a", { class: "lnk ball", href: matchHref(m.id, true) }, "Tüm ayrıntılar ›"));
  const accs = summaryAccs(m, wide);
  const body = wide ? [h("div", { class: "dgrid qgrid" }, h("div", { class: "dcol" }, main), h("div", { class: "dcol" }, accs))]
    : [...main, h("div", { class: "accs" }, accs)];
  root.replaceChildren(...[top, h("h1", { class: "sr" }, matchLabel(m)), meta, warn, ...body, note(isMinor(m))].filter(Boolean));
}
function viewMatchAll(root, id, from, opts) {
  const wide = !!(opts && opts.wide); // masaüstü sağ sütun: geri bağlantısı yok, liste solda duruyor
  const back = backLink(matchHref(id), "Maç özeti");
  const ref = byId.get(id);
  const top = h("div", { class: "topnav" }, back, ref ? shareBtn(ref.match) : null);
  if (!ref) { root.replaceChildren(top, h("p", { class: "empty" }, "Maç bulunamadı; veriler güncellenmiş olabilir.")); return; }
  const m = ref.match, nba = m.sport === "basketball";
  if (!state.mtab || state.mtab.id !== id) state.mtab = { id, tab: "result" };
  const render = () => { const y = window.scrollY; viewMatch(root, id, from, opts); window.scrollTo(0, y); };
  const e = m.expected, done = isDone(m), past = !nba && !e, noOdds = Decide.noOddsText(m) || (previewOnly(m) ? "piyasa oranı yok" : null); // §47
  const lv = done ? null : liveOf(m.id); // §37
  const pr = done ? null : provOf(m.id); // akşam işinin API-Football skoru (geçici)
  const th = Decide.thinHead(m, lv, fmtWhen(m.kickoff), pr);
  const aft = !done && !lv && !pr && started(m) ? liveAfter(m) || "başladı" : null;
  const tabs0 = past || done ? MTABS.football.filter(([k]) => k !== "goals") : MTABS[nba ? "basketball" : "football"];
  const tabs1 = !nba && !past && !done && m.corners ? [...tabs0.slice(0, 2), ["corners", "Korner"], ...tabs0.slice(2)] : tabs0; // §41
  const tabs = !nba && !past && !done && halfOpts(m).length ? [...tabs1.slice(0, -1), ["half", "İlk yarı"], ...tabs1.slice(-1)] : tabs1; // §50
  const tab = tabs.some(([k]) => k === state.mtab.tab) ? state.mtab.tab : "result";
  // İnce başlık: takımlar, saat, varsa skor (bitti / canlı iddaa skoru) — büyük "Beklenen gol" bloğu maç özetinde
  const head = h("header", { class: "mhead thin" },
    h("h1", { class: "thead" },
      crest(m, "home"), h("span", { class: "tname" }, m.home),
      th.score ? h("span", { class: th.live ? "tscore on" : "tscore", "aria-label": `, skor ${th.score},` }, th.score) : h("span", { class: "tsep" }, " – "),
      h("span", { class: "tname" }, m.away), crest(m, "away")),
    h("p", { class: "meta" }, [Decide.compTitle(m), th.when, th.status, aft, lv && (lv.state === "ended" || (lv.state === "gone" && !pr)) ? "iddaa skoru; resmi sonuç sabah"
      : pr && !(lv && lv.state === "ended") ? "resmi sonuç sabah" : null]
      .filter(Boolean).join(" · ")),
    m.report ? karneCard(m) : null,
    wide || noOdds ? null : h("div", { class: "chips mchips", role: "group", "aria-label": "Pazar" }, tabs.map(([v, lab]) => // §41 sekmeler yerine pazar çipleri
      h("button", { type: "button", class: "chip", "aria-pressed": v === tab, onclick: () => { if (v !== tab) { state.mtab.tab = v; render(); } } }, lab))));
  if (noOdds) { // §47 3. gün: oran yok, tek satır (+ iddaa'dan kaba tahmin)
    const pc = previewCard(m, render);
    root.replaceChildren(...[top, head, pc ? null : h("p", { class: "empty" }, noOddsSub(m, Decide.noOddsText(m))), pc].filter(Boolean));
    return;
  }
  const minorPc = isMinor(m) ? previewCard(m, render) : null; // diğer ligler: iddaa'dan kaba tahmin, model kartlarından ayrı
  if (wide) { root.replaceChildren(...[top, head, ...detailGrid(m, tabs.map(([k]) => k), render), minorPc, note(isMinor(m))].filter(Boolean)); return; }
  const body = tab === "goals" ? goalsTab(m, render) : tab === "points" ? pointsTab(m, render) : tab === "corners" ? cornersTab(m, render)
    : tab === "half" ? halfTab(m, render) : tab === "teams" ? teamsTab(m) : resultTab(m, render);
  root.replaceChildren(...[top, head, ...body.filter(Boolean), tab === "result" ? minorPc : null, note(isMinor(m))].filter(Boolean));
}

/* Masaüstü maç detayı: sekmeler yerine kartlar iki sütunda. Sol: olasılıklar ve iddaa (sonuç, çifte şans, gol / sayı
   pazarları); sağ: oran hareketi ve takım bilgisi (form, xG, istatistik, eksikler, puan durumu). Uyarılar üstte, notlar altta
   tam genişlik. 1280 px altında iki yığın alt alta (önce sol). */
function detailGrid(m, tabKeys, render) {
  const build = { result: () => resultTab(m, render), goals: () => goalsTab(m, render), points: () => pointsTab(m, render),
    corners: () => cornersTab(m, render), half: () => halfTab(m, render), teams: () => teamsTab(m) };
  const top = [], left = [], lines = [], right = [], bottom = [];
  for (const k of tabKeys) {
    for (const el of build[k]().filter(Boolean)) {
      const title = el.tagName === "SECTION" && el.querySelector(":scope > .sec-h");
      if (!title) (el.classList.contains("alert") ? top : bottom).push(el);
      else if (k === "teams" || title.textContent === "Oran hareketi") right.push(el);
      else (k === "result" ? left : lines).push(el);
    }
  }
  // Takım bilgisi yoksa (ör. NBA verisi kurulamadı) gol / sayı pazarları sağ sütuna: tek sütun yarım kalmasın
  if (!right.length) right.push(...lines); else left.push(...lines);
  // Biten maçta sol tek kart (Maç sonucu) kalır: oran grafiği sola geçer, sütunlar dengelenir
  const chart = right.find((el) => el.querySelector(":scope > .sec-h").textContent === "Oran hareketi");
  if (chart && left.length < 2 && right.length > 2) { right.splice(right.indexOf(chart), 1); left.push(chart); }
  const col = (xs) => (xs.length ? h("div", { class: "dcol" }, xs) : null);
  return [...top, h("div", { class: "dgrid" }, col(left), col(right)), ...bottom];
}
/* §32 Karne: gerçek skor, xG, maç öncesi son olasılıklar (piyasa / model), gerçekleşen sonuca verilen olasılık,
   modelin en olası skoru ve tek cümlelik "kim haklıydı". */
function outcomeName(m, o, dative) {
  if (o === "draw") return dative ? "beraberliğe" : "beraberlik";
  return `${o === "home" ? m.home : m.away} ${dative ? "galibiyetine" : "galibiyeti"}`;
}
function verdictText(m, rep) {
  if (!rep.verdict || !rep.model || !rep.market) return null;
  const mk = pct(rep.market.p_actual), md = pct(rep.model.p_actual), name = outcomeName(m, rep.outcome, true);
  if (rep.verdict === "equal") return `Berabere: ikisi de ${name} aynı olasılığı verdi (${md}).`;
  return rep.verdict === "model" ? `Model haklıydı: ${name} ${md} verdi, piyasa ${mk}.`
    : `Piyasa haklıydı: ${name} ${mk} verdi, model ${md}.`;
}
function karneCard(m) {
  const rep = m.report, i = OUT3.indexOf(rep.outcome);
  const line = (lab, p) => h("div", { class: "krow" }, h("span", { class: "lbl" }, lab),
    OUT3.map((o, k) => h("span", { class: k === i ? "kp act" : "kp" }, `${SHORT[o]} ${pct(p[k])}`, k === i ? h("small", {}, " ✓") : null)));
  const sc = [];
  if (rep.model_top) sc.push(`Modelin en olası skoru ${rep.model_top.score.replace("-", "–")} (${pct(rep.model_top.p)})`);
  if (rep.actual_score_p != null) sc.push(`gerçek skor ${rep.score.replace("-", "–")}: ${pct(rep.actual_score_p)}`);
  const v = verdictText(m, rep);
  return sec("Karne", padCard(
    h("div", { class: "khead" }, h("span", { class: "kscore" }, rep.score.replace("-", "–")),
      h("span", { class: "kxg" }, rep.xg ? `xG ${fmtDec(rep.xg.home, 2)} – ${fmtDec(rep.xg.away, 2)}` : "xG yok"),
      hitBadge(rep)),
    rep.market ? line("Piyasa", rep.market.p) : null,
    rep.model ? line("Model", rep.model.p) : h("p", { class: "bars-cap" }, "Bu maçta kendi model yoktu."),
    h("p", { class: "kline" }, `Gerçekleşen sonuca (${outcomeName(m, rep.outcome)}): `,
      rep.market ? `piyasa ${pct(rep.market.p_actual)}` : "", rep.model ? `, model ${pct(rep.model.p_actual)}` : "", "."),
    sc.length ? h("p", { class: "kline" }, sc.join(" · "), ".") : null,
    v ? h("p", { class: "kverdict" }, v) : null,
    h("p", { class: "bars-cap" }, "Olasılıklar maç başlamadan önceki son tahmin. ✓ gerçekleşen sonuç.")));
}

/* Seçenek satırı: seçim, adil / yurtdışı oran, beklenen değer yazısı, kupona ekle, iddaa oranı kutusu.
   big: MS için büyük "1 / X / 2" etiketi. onLive: yazarken (kar payı satırı için). */
const cap1 = (s) => s.charAt(0).toLocaleUpperCase("tr-TR") + s.slice(1);
function evText(ev, model) {
  const lab = Iddaa.evLabel(ev, model);
  if (!lab) return null;
  return { band: lab.band, text: model ? `${cap1(Iddaa.MODEL_LABEL)} · ${Iddaa.formatPct(ev)}` : `${cap1(Iddaa.BAND_NAMES[lab.band])} · ${Iddaa.formatPct(ev)}` };
}
/* iddaa oranı kutusu + beklenen değer yazısı (maç detayı ve Değerli ortak). minor: doğrulanmamış model → renk yok.
   Kutudaki oran: elle girilen, yoksa otomatik çekilen (§34). Altında "gereken %X · tahmin %Y · elle|iddaa". */
/* §39 KG'de gerçek KG oranı yoksa piyasa 1X2 + alt/üst'ten türetilmiştir: gösterilir, değer hesabına girmez. */
const isDerived = (o) => o.market === "btts" && o.market_src === "derived";
function iddaaField(m, o, minor, onLive) {
  const effective = () => iddaaOf(m.id, o.key);
  const evEl = h("span", { class: "opt-ev", "aria-live": "polite" });
  const reqEl = h("span", { class: "opt-req" });
  const wrap = h("span", { class: "opt-evs" }, evEl, reqEl);
  let input = null;
  const show = (text) => { // → oran | null (boş) | undefined (geçersiz)
    const t = String(text).trim();
    input.removeAttribute("aria-invalid");
    input.classList.remove("good");
    evEl.className = "opt-ev";
    reqEl.replaceChildren();
    if (!t) { evEl.replaceChildren(); return null; }
    const v = Iddaa.parseOdds(t);
    if (v == null) {
      input.setAttribute("aria-invalid", "true");
      evEl.className = "opt-ev bad";
      evEl.replaceChildren("Geçersiz: 1'den büyük oran yaz");
      return undefined;
    }
    const rp = Decide.rowProb(m, o); // satırın olasılığı: futbolda marjsız piyasa
    const lab = isDerived(o) || rp == null ? null : evText(Iddaa.expectedValue(rp, v), minor);
    if (lab) {
      evEl.className = `opt-ev${lab.band === "value" ? " good" : lab.band === "low" ? " bad" : ""}`;
      if (lab.band === "value") input.classList.add("good");
      evEl.replaceChildren(lab.text);
    } else evEl.replaceChildren();
    const man = Iddaa.manual(state.iddaa, m.id, o.key), auto = Iddaa.autoOdds(state.iddaa, m.id, o.key);
    const tag = man == null && auto != null && v === auto ? "iddaa" : "elle";
    reqEl.replaceChildren(`gereken ${pct(Iddaa.required(v))} · ${m.sport === "football" ? "piyasa" : "tahmin"} ${rp == null ? "yok" : pct(rp)}${minor ? " (doğrulanmamış)" : isDerived(o) ? " (türetilmiş, değer hesaplanmaz)" : ""} · `,
      h("span", { class: `src ${tag === "iddaa" ? "auto" : "man"}` }, tag));
    return v;
  };
  const saved = effective();
  input = h("input", { type: "text", inputmode: "decimal", autocomplete: "off", enterkeyhint: "done", class: "inp", placeholder: "iddaa",
    value: saved == null ? "" : odds(saved),
    oninput: (ev) => { show(ev.target.value); if (onLive) onLive(); },
    onchange: (ev) => {
      const v = show(ev.target.value);
      if (v === undefined) { toast("Oran 1'den büyük bir sayı olmalı (1,85 ya da 1.85)"); return; }
      setIddaa(m.id, m.kickoff, o.key, v); // boş → elle oran silinir; otomatik oran varsa geri gelir
      const now = effective();
      ev.target.value = now == null ? "" : odds(now);
      show(ev.target.value);
      if (onLive) onLive();
    } });
  show(input.value);
  return { input, evEl: wrap };
}
/* §41 Tüm seçenekler tek satırı (En iyi 3 satırıyla aynı düzen): seçim · bizim % · gereken % · oran (kaynak) · değer · ＋.
   Seçime dokununca altında detay açılır: iddaa oranı girişi, gereken/tahmin, piyasa · model · harman · adil · yurtdışı.
   Dönüş {input, o, el}: kar payı satırı (marginLine) input.value'yu okur; girdi detay kapalıyken de vardır. */
function optRow(m, o, render, opts) {
  const { big, onLive } = opts || {};
  const minor = isMinor(m) || !!o.unverified; // §34 NBA'de Odds API'de olmayan iddaa çizgisi: sadece model, piyasa yok
  const derived = isDerived(o);
  const rp = Decide.rowProb(m, o); // satırın olasılığı = değerin olasılığı (futbolda marjsız piyasa, harman değil)
  const football = m.sport === "football";
  const fair = football ? (rp ? 1 / rp : null) : o.fair;
  const flags = { minor: isMinor(m), unverified: !!o.unverified, derived, prob: rp };
  const cells = { req: h("span", { class: "bnum oreq" }), price: h("span", { class: "bnum" }), ev: h("span", { class: "bnum" }) };
  const paint = () => { // satırdaki sayılar: girişteki (ya da kayıtlı) iddaa oranıyla
    const v = Iddaa.parseOdds(input.value);
    const r = Decide.rowView(o, v, flags);
    cells.req.replaceChildren(r.required != null ? pct(r.required) : h("span", { class: "muted" }, "–"));
    const [pv, src, title] = v != null ? [v, "i", "iddaa oranı"] : o.price ? [o.price, "y", "yurtdışı oran"] : [fair, "a", "adil oran"];
    cells.price.replaceChildren(...(pv == null ? [h("span", { class: "muted" }, "–")]
      : [odds(pv), h("small", { class: "osrc", title, "aria-label": title }, src)]));
    cells.ev.replaceChildren(r.ev == null ? h("span", { class: "muted" }, "–")
      : h("span", { class: r.ev >= Decide.PLAY - 1e-9 ? "good-t" : "bad-t" }, Iddaa.formatPct(r.ev)));
  };
  const { input, evEl } = iddaaField(m, o, minor, () => { paint(); syncAdd(); if (onLive) onLive(); });
  paint();
  const d = diffOf(o);
  // Alt/üst'te model farkı rozetlenmez (2026-11-29: modelin alt/üst farkı piyasaya bilgi katmıyor; Değerli'ye de girmez)
  const flag = !minor && !big && !derived && !Value.RETIRED.has(o.market) && d != null && Math.abs(d) >= EDGE;
  const srcLab = Decide.optionSource(o, false);
  const sub = o.unverified ? `Model ${pct(o.prob)} · piyasa yok · Adil ${odds(o.fair)}`
    : minor ? `Model ${pct(o.prob)} · Adil ${odds(o.fair)}`
    : football ? [rp != null ? `Piyasa ${pct(rp)} (marjsız)` : "piyasa olasılığı yok", o.model_prob != null ? `model ${pct(o.model_prob)}` : null,
      fair ? `Adil ${odds(fair)}` : null, derived ? "piyasa türetilmiş" : `Yurtdışı ${o.price ? odds(o.price) : "–"}`].filter(Boolean).join(" · ")
    : [srcLab === "Harman" ? `Harman ${pct(o.prob)} · piyasa ${pct(o.market_prob)}` : `${srcLab} ${pct(o.prob)}`,
      o.model_prob != null ? `model ${pct(o.model_prob)}` : null, `Adil ${odds(o.fair)}`,
      derived ? "piyasa türetilmiş" : `Yurtdışı ${o.price ? odds(o.price) : "–"}`].filter(Boolean).join(" · ");
  const inK = inKupon(o.key, !!o.preview);
  const corner = o.market.startsWith("corners_");
  // Kupona eklenemeyen seçenek (çeyrek çizgi): düğme yok, iddaa oranı ve beklenen değer yine çalışır. Çifte şans eklenir
  // (§36: skordan sonuçlanır; yurtdışı oranı yok, adil oranla girer, iddaa oranı varsa o geçer). §41 korner: düğme var ama iddaa
  // oranı yoksa pasif (yurtdışı oranla eklenmez); kupondaysa çıkarmak için hep etkin
  const add = Decide.canAdd(o, iddaaOf(m.id, o.key), minor) || corner ? h("button", { type: "button", class: "badd", "aria-pressed": inK,
    "aria-label": `${o.pick}: ${inK ? "kupondan çıkar" : "kupona ekle"}`,
    onclick: () => { if (inK || Decide.canAdd(o, iddaaOf(m.id, o.key), minor)) { toggleOption(m, o); render(); } } },
    icon(inK ? "check" : "plus", 18, 2.4)) : h("span");
  const syncAdd = () => { // korner: girişteki oran geçerliyse etkin
    if (!corner || inK) return;
    const ok = Decide.canAdd(o, Iddaa.parseOdds(input.value), minor);
    add.disabled = !ok;
    add.title = ok ? "" : "Kupona eklemek için iddaa oranını yaz";
    add.setAttribute("aria-label", ok ? `${o.pick}: kupona ekle` : `${o.pick}: kupona eklemek için iddaa oranını yaz`);
  };
  syncAdd();
  const open = (state.mtab && state.mtab.open) || new Set();
  if (state.mtab) state.mtab.open = open;
  const id = `od-${(m.id + o.key).replace(/[^A-Za-z0-9]/g, "")}`;
  const det = h("div", { class: "orow-d", id, hidden: !open.has(o.key) },
    h("label", { class: "opt-in" }, h("span", { class: "sr" }, `${o.pick} iddaa oranı`), input),
    h("div", { class: "opt-main" }, h("span", { class: "opt-sub" }, sub, flag ? [" ", badge(`Model ${pts(d)}`, "accent", "xs")] : null), evEl));
  const pickBtn = h("button", { type: "button", class: "bpick opick", "aria-expanded": open.has(o.key), "aria-controls": id, title: o.pick,
    onclick: () => {
      const on = det.hidden;
      det.hidden = !on;
      pickBtn.setAttribute("aria-expanded", String(on));
      if (on) { open.add(o.key); input.focus({ preventScroll: true }); } else open.delete(o.key);
    } },
    big ? h("span", { class: "k", "aria-hidden": "true" }, big) : null, h("span", { class: "otext" }, o.pick),
    derived ? badge("türetilmiş", "warn", "xs") : null);
  return { input, o, el: h("div", { class: "orow-w" },
    h("div", { class: "brow orow row" }, pickBtn, h("span", { class: "bnum" }, rp != null ? pct(rp) : h("span", { class: "muted" }, "–")),
      cells.req, cells.price, cells.ev, add), det) };
}
/* Tek satırlık seçenek kartının başlık satırı. Olasılığın kaynağını (piyasa / model / harman) satır detayı söyler. */
const optHead = () => h("div", { class: "brow orow bcols", "aria-hidden": "true" },
  h("span", {}, "Seçenek"), h("span", {}, "Olasılık"), h("span", { class: "oreq" }, "Gereken"), h("span", {}, "Oran"), h("span", {}, "Değer"), h("span"));
const pctPlain = (x) => Iddaa.formatPct(x).replace(/^\+/, "");
/* MS kar payı: maçın tüm MS sonuçlarının iddaa oranı girilince (futbol 1-X-2, NBA 1-2). */
function marginLine(m, rows) {
  const val = h("b", {});
  const el = h("div", { class: "kv", "aria-live": "polite" }, h("span", {}, "iddaa kar payı (MS)"), val);
  const update = () => {
    const vals = rows.map((r) => Iddaa.parseOdds(r.input.value));
    const mg = Iddaa.margin(vals);
    if (mg == null || vals.length !== outsOf(m).length) {
      val.style.color = "var(--muted)";
      val.style.fontWeight = "400";
      val.textContent = m.sport === "basketball" ? "iki oranı gir" : "1, X ve 2'yi gir";
      return;
    }
    val.style.color = "";
    val.style.fontWeight = "";
    val.textContent = pctPlain(mg);
  };
  update();
  return { el, update };
}
/* Maçın seçenekleri + iddaa kaydında oranı olan ek seçenekler (§34: futbol 3 yollu handikap, NBA'de Odds API dışı çizgi). */
function optsOf(m) {
  if (!m.lines) return m.options;
  const rec = state.iddaa.matches[m.id];
  const keys = rec ? [...new Set([...Object.keys(rec.odds), ...Iddaa.autoKeys(state.iddaa, m.id)])] : [];
  return keys.length ? m.options.concat(Bulletin.extraOptions(m, keys)) : m.options;
}
/* §41 korner seçenekleri (sadece piyasa, data.json corners.options): optsOf'a girmez → KARAR, En iyi 3, günün özeti ve
   Değerli kornersiz kalır. Kupon, Kuponum ve iddaa kaydı anahtarla optionByKey üzerinden bulur. */
const cornerOpts = (m) => (m && m.corners && m.corners.options) || [];
/* §49 takım golü, toplam gol aralığı, handikaplı MS (sadece doğrudan oran, data.json side.options): optsOf'a girmez → KARAR,
   En iyi 3, En olası, günün özeti ve önerilen kuponlar bunları görmez; maç detayı, Tüm seçenekler, fiyat avı ve oluşturucu görür. */
const sideOpts = (m) => Bulletin.sideOptions(m);
const HALF_MARKETS = ["ht_h2h", "ht_totals", "htft"]; // §50 ilk yarı (side.options)
const halfOpts = (m) => sideOpts(m).filter((o) => HALF_MARKETS.includes(o.market));
const optionByKey = (m, key) => optsOf(m).find((x) => x.key === key) || cornerOpts(m).find((x) => x.key === key)
  || sideOpts(m).find((x) => x.key === key) || previewOpts(m).find((x) => x.key === key);
/* Ön görünüm (2026-12-04): data.json'da seçeneği olmayan (piyasa oranı henüz gelmemiş) maçta otomatik çekilen iddaa
   oranlarından güç yöntemiyle kaba olasılık (Bulletin.previewOptions). optsOf/side/corner'a girmez → KARAR, En iyi 3, En olası,
   günün özeti, fiyat avı, önerilen kuponlar ve ölçümler görmez; sadece maç detayındaki kart, Kuponum ve oluşturucu. Piyasa
   seçeneği gelince maç seçeneksiz olmaktan çıkar ve hiç kurulmaz. */
function previewOpts(m) {
  if (!m || !iddaaAutoOn() || isDone(m) || started(m) || !Bulletin.previewable(m)) return [];
  const rec = state.iddaa.matches[m.id];
  return rec && rec.auto ? Bulletin.previewOptions(m, rec.auto) : [];
}
/* Sadece kaba tahmini olan maç (piyasa oranı gelmemiş; diğer ligler değil: onlarda model kartı da var). */
const previewOnly = (m) => !isMinor(m) && previewOpts(m).length > 0;
/* Kupon seçiminin seçeneği: iddaa'dan eklenmişse kaba seçenek (diğer ligde aynı anahtarlı model seçeneği de var). */
const legOption = (m, key, pre) => (pre && previewOpts(m).find((x) => x.key === key)) || optionByKey(m, key);
/* Gösterilecek ana toplam korner çizgisi: iddaa kaydında korner çizgisi varsa o, yoksa Üst olasılığı %50'ye en yakın. */
function mainCornerLine(m) {
  const opts = cornerOpts(m).filter((o) => o.outcome === "over");
  if (!opts.length) return null;
  const rec = state.iddaa.matches[m.id];
  const keys = [...(rec ? Object.keys(rec.odds) : []), ...Iddaa.autoKeys(state.iddaa, m.id)];
  const il = keys.map(History.parseKey).find((k) => k && k.market === "corners_totals");
  const hit = il && opts.find((o) => o.line === il.line);
  const o = hit || opts.reduce((a, b) => (Math.abs(b.prob - 0.5) < Math.abs(a.prob - 0.5) ? b : a));
  return { line: o.line, over: o.prob };
}
const cornerTile = (name, big, cap) => h("div", { class: "tile" }, h("span", { class: "nm" }, name), h("span", { class: "big" }, big), h("span", { class: "cap" }, cap));
function cornerInfoLines(title, rows) {
  if (!rows || !rows.length) return null;
  return sec(title, h("ul", { class: "list-plain card" }, rows.map((r) => h("li", {},
    h("span", {}, `Üst ${fmtLine(r.line)} · Alt ${fmtLine(r.line)}`),
    h("span", {}, h("b", {}, `${pct(r.over)} · ${pct(1 - r.over)}`), h("span", { class: "muted" }, `  ${r.books} şirket`))))));
}
/* Tüm seçenekler > Korner: beklenen korner, toplam korner Alt/Üst (iddaa girişi, gereken, değer, ＋), takım ve 1. yarı çizgileri
   (bilgi), kim daha çok korner. Hepsi yurtdışı şirketlerin marjsız piyasası; model yok. */
function cornersTab(m, render) {
  const c = m.corners;
  if (!c) return [h("p", { class: "empty" }, "Bu maç için korner oranı yok.")];
  const out = [];
  const main = mainCornerLine(m);
  out.push(sec("Beklenen korner", padCard(h("div", { class: "tiles" },
    cornerTile("Toplam", c.expected == null ? "–" : fmtDec(c.expected), "piyasa"),
    cornerTile("Şirket", String(c.books), "toplam korner oranı")))));
  out.push(lineGroup(m, "Toplam korner", cornerOpts(m), render, (o) => o.line, (l) => `${fmtLine(l)} korner`, main ? main.line : 9.5));
  out.push(cornerInfoLines(`${m.home} korneri`, c.home), cornerInfoLines(`${m.away} korneri`, c.away),
    cornerInfoLines("1. yarı toplam korner", c.first_half));
  if (c.more) out.push(sec("Kim daha çok korner", padCard(h("div", { class: "tiles" },
    cornerTile(m.home, pct(c.more.home), "ev"), cornerTile("Eşit", pct(c.more.draw), "beraberlik"), cornerTile(m.away, pct(c.more.away), "deplasman")))));
  out.push(h("p", { class: "foot" }, "Korner olasılıkları yurtdışı şirketlerin oranlarından (marjsız piyasa); kendi model yok. ",
    "Değerli'ye girmez; kupona sadece iddaa oranıyla. Sonuç ertesi sabah, canlıda iddaa skoruyla geçici."));
  return out;
}
/* §50 Tüm seçenekler > İlk yarı: İY 1X2, İY alt/üst, İY/MS (data.json side.options, sadece doğrudan oran). */
function halfTab(m, render) {
  const hs = halfOpts(m);
  if (!hs.length) return [h("p", { class: "empty" }, "Bu maç için ilk yarı oranı yok.")];
  const of = (mk) => hs.filter((o) => o.market === mk);
  const out = [];
  if (of("ht_h2h").length) out.push(sec("İlk yarı sonucu", optionsCard(m, of("ht_h2h"), render).el));
  out.push(lineGroup(m, "İlk yarı alt / üst", of("ht_totals"), render, (o) => o.line, (l) => `${fmtLine(l)} gol`, 0.5));
  if (of("htft").length) out.push(sec("İlk yarı / maç sonucu", optionsCard(m, of("htft"), render).el));
  out.push(h("p", { class: "foot" }, "İlk yarı olasılıkları yurtdışı şirketlerin oranlarından (marjsız, en az 3 şirket); kendi model yok. ",
    "Önerilen kuponlara ve En olası'ya girmez. Sonuç devre skoruyla; devre skoru gelmezse seçim bekler."));
  return out;
}
/* Maç özeti > Korner açılır bölümü. */
function cornerSummary(m) {
  const c = m.corners;
  const tot = cornerOpts(m).filter((o) => o.outcome === "over");
  const iddaaTxt = (line) => {
    const parts = ["over", "under"].map((oc) => {
      const o = cornerOpts(m).find((x) => x.line === line && x.outcome === oc), v = o && iddaaOf(m.id, o.key);
      if (v == null) return null;
      const r = Decide.rowView(o, v, { prob: Decide.rowProb(m, o) });
      return `${oc === "over" ? "Üst" : "Alt"} ${odds(v)} (${Iddaa.formatPct(r.ev)})`;
    }).filter(Boolean);
    return parts.length ? `iddaa ${parts.join(" · ")}` : null;
  };
  const tm = (rows) => (rows && rows.length ? rows.reduce((a, b) => (Math.abs(b.over - 0.5) < Math.abs(a.over - 0.5) ? b : a)) : null);
  const th = tm(c.home), ta = tm(c.away);
  return [
    h("p", { class: "sec-note", style: "margin:0 0 8px" }, `Piyasanın beklenen toplam korneri ${fmtDec(c.expected)} (${c.books} şirket, marjsız). Model yok.`),
    h("ul", { class: "list-plain card" }, tot.map((o) => h("li", {},
      h("span", {}, `${fmtLine(o.line)} korner`, iddaaTxt(o.line) ? h("small", { class: "muted" }, `  ${iddaaTxt(o.line)}`) : null),
      h("span", {}, h("b", {}, `Üst ${pct(Decide.rowProb(m, o) ?? o.prob)}`), h("span", { class: "muted" }, ` · Alt ${pct(1 - (Decide.rowProb(m, o) ?? o.prob))}`))))),
    th || ta ? h("p", { class: "sec-note" }, [th ? `${m.home} Üst ${fmtLine(th.line)} ${pct(th.over)}` : null,
      ta ? `${m.away} Üst ${fmtLine(ta.line)} ${pct(ta.over)}` : null].filter(Boolean).join(" · ")) : null,
    h("a", { class: "lnk", href: matchHref(m.id, true), onclick: () => { state.mtab = { id: m.id, tab: "corners" }; } }, "Tüm seçenekler › Korner"),
  ];
}
function optionsCard(m, opts, render, big) {
  const rows = opts.map((o) => optRow(m, o, render, { big: big ? SHORT[o.outcome] : null }));
  return { rows, el: ocard(optHead(), rows.map((r) => r.el)) };
}
/* Tüm seçenekler > Sonuç: 1, X, 2 ve çifte şans tek satırlık seçenek tablosunda (olasılık barları, harman/model notu ve oran
   hareketi maç özetinin açılır bölümlerinde). Biten / geçmiş maçta donmuş maç öncesi olasılıklar, iddaa girişi ve ＋ yok. */
function resultTab(m, render) {
  const minor = isMinor(m), nba = m.sport === "basketball";
  const out = [];
  const warn = !minor && oddsWarning();
  if (warn) out.push(warn);
  const h2h = m.options.filter((o) => o.market === "h2h"), dc = m.options.filter((o) => o.market === "double_chance");
  if (!nba && !minor && !m.expected) { // §32 geçmiş maç: donmuş 1X2; iddaa/kupon yok
    if (h2h.length) out.push(sec("Maç sonucu", ocard(optHead(), h2h.map((o) => h("div", { class: "orow-w" },
      h("div", { class: "brow orow row" }, h("span", { class: "bpick opick" }, h("span", { class: "k", "aria-hidden": "true" }, SHORT[o.outcome]),
        h("span", { class: "otext" }, o.pick)), h("span", { class: "bnum" }, pct(o.prob)), h("span", { class: "bnum oreq muted" }, "–"),
        h("span", { class: "bnum" }, odds(o.price || o.fair), h("small", { class: "osrc", title: o.price ? "yurtdışı oran" : "adil oran" }, o.price ? "y" : "a")),
        h("span", { class: "bnum muted" }, "–"), h("span"))))),
      h("p", { class: "sec-note" }, "Maç başlamadan önceki son olasılıklar.")));
    return out;
  }
  if (h2h.length || dc.length) {
    let margin = null;
    const rows = h2h.map((o) => optRow(m, o, render, { big: SHORT[o.outcome], onLive: () => margin && margin.update() }));
    margin = h2h.length ? marginLine(m, rows) : null;
    const dcRows = dc.map((o) => optRow(m, o, render));
    out.push(sec("Maç sonucu", ocard(optHead(), rows.map((r) => r.el), dcRows.map((r) => r.el), margin ? margin.el : null),
      h("p", { class: "sec-note" }, "Seçeneğe dokun, açılan kutuya iddaa'da gördüğün oranı yaz: değer = olasılık × oran − 1. Oranın yanındaki harf kaynağı: i iddaa, y yurtdışı, a adil. ",
        minor ? "Bu ligde model doğrulanmamış; renk verilmez." : `+%${bandPct()} üstü değerli, −%${bandPct()} altı düşük, arası adil.`,
        " Oran bu cihazda kalır, Kuponum'a da geçer. Otomatik çekilen oranın altında “iddaa”, senin yazdığında “elle” yazar.")));
  }
  // §49 doğrudan oranlı çizgiler (side) + §34 iddaa'da çizgisi olup doğrudan oranı olmayanlar (olasılık "–")
  const hc = sideOpts(m).concat(optsOf(m)).filter((o) => o.market === "handicap3");
  if (hc.length) {
    out.push(lineGroup(m, "Handikaplı MS", hc, render, (o) => o.line, hcapLabel, -1));
    out.push(h("p", { class: "sec-note" }, "Handikaplı MS: piyasa olasılığı yurtdışı şirketlerin 3 yollu handikap oranından (en az 3 şirket). ",
      "Oranı olmayan çizgide olasılık “–”."));
  }
  return out;
}
/* §31 MS piyasa olasılığının zaman içindeki değişimi: düz çizgiler piyasa (1/X/2 renkleri), kesikli yatay çizgiler model.
   Renk tek başına anlam taşımasın diye sağ uçta "1 %48" etiketleri. Veri: m.odds_trend.points [[iso, p1, px, p2], ...]. */
const TREND_COLORS = ["var(--home)", "var(--draw)", "var(--away)"];
function oddsChart(m) {
  const t = m.odds_trend;
  if (!t || !t.points || t.points.length < 2) return sec("Oran hareketi", padCard(h("p", { class: "empty-sm" }, "Oran henüz değişmedi.")));
  const pts = t.points, md = probs3(m, "model_prob");
  const all = pts.flatMap((p) => p.slice(1)).concat(md || []);
  const lo = Math.max(0, Math.floor((Math.min(...all) - 0.04) * 20) / 20), hi = Math.min(1, Math.ceil((Math.max(...all) + 0.04) * 20) / 20);
  const t0 = Date.parse(pts[0][0]), t1 = Date.parse(pts[pts.length - 1][0]);
  const L = 34, R = 268, T = 10, B = 120;
  const X = (iso) => L + ((Date.parse(iso) - t0) / Math.max(1, t1 - t0)) * (R - L);
  const Y = (v) => B - ((v - lo) / Math.max(0.01, hi - lo)) * (B - T);
  const ticks = [lo, (lo + hi) / 2, hi];
  const last = pts[pts.length - 1];
  const labs = [0, 1, 2].map((i) => ({ i, y: Y(last[i + 1]) })).sort((a, b) => a.y - b.y);
  for (let k = 1; k < labs.length; k++) labs[k].y = Math.max(labs[k].y, labs[k - 1].y + 13);
  const first = pts[0];
  // §38 kaynak değişimi: çizgi orada ayrılır, iki parça noktalı ince çizgiyle birleşir, eksende ▾ işareti
  const brk = new Set((t.breaks || []).filter((iso) => pts.some((p) => p[0] === iso)));
  const segs = [];
  pts.forEach((p, k) => { if (k === 0 || brk.has(p[0])) segs.push([]); segs[segs.length - 1].push(p); });
  const label = "Piyasa olasılığı, " + OUT3.map((o, i) => `${SHORT[o]} %${Math.round(first[i + 1] * 100)} → %${Math.round(last[i + 1] * 100)}`).join(", ")
    + (md ? `. Model: ${OUT3.map((o, i) => `${SHORT[o]} %${Math.round(md[i] * 100)}`).join(", ")}` : "")
    + (brk.size ? `, oran kaynağı ${brk.size} kez değişti` : "");
  return sec("Oran hareketi", padCard(
    svg("svg", { viewBox: "0 0 320 146", class: "trend", role: "img", "aria-label": label },
      ticks.map((v) => [svg("line", { x1: L, x2: R, y1: Y(v), y2: Y(v), class: "grid" }),
        svg("text", { x: L - 6, y: Y(v) + 4, class: "tick", "text-anchor": "end" }, Math.round(v * 100))]),
      md ? md.map((v, i) => svg("line", { x1: L, x2: R, y1: Y(v), y2: Y(v), class: "model", style: `stroke:${TREND_COLORS[i]}` })) : null,
      [0, 1, 2].map((i) => segs.map((sg, s) => [
        s > 0 ? svg("line", { class: "gap", style: `stroke:${TREND_COLORS[i]}`, x1: X(segs[s - 1].at(-1)[0]).toFixed(1),
          y1: Y(segs[s - 1].at(-1)[i + 1]).toFixed(1), x2: X(sg[0][0]).toFixed(1), y2: Y(sg[0][i + 1]).toFixed(1) }) : null,
        sg.length > 1 ? svg("polyline", { class: "line", style: `stroke:${TREND_COLORS[i]}`,
          points: sg.map((p) => `${X(p[0]).toFixed(1)},${Y(p[i + 1]).toFixed(1)}`).join(" ") }) : null])),
      [...brk].map((iso) => svg("path", { class: "brk", d: `M${(X(iso) - 4).toFixed(1)},${B + 2} h8 l-4,6 z` },
        svg("title", {}, "Oran kaynağı değişti"))),
      labs.map(({ i, y }) => svg("text", { x: R + 6, y: y + 4, class: "lab" }, `${SHORT[OUT3[i]]} %${Math.round(last[i + 1] * 100)}`)),
      svg("text", { x: L, y: 140, class: "tick" }, fmtDateTime(first[0])),
      svg("text", { x: R, y: 140, class: "tick", "text-anchor": "end" }, fmtDateTime(last[0]))),
    h("p", { class: "bars-cap" }, md ? "Düz çizgi piyasa, kesikli model." : "Piyasa olasılığı; kendi model bu maçta yok.",
      brk.size ? " ▾ oran kaynağı değişti; oradaki sıçrama hareket değil." : null)));
}
/* Çizgi seçici (alt/üst, handikap): çipler + seçilen çizginin seçenekleri. */
function lineGroup(m, title, opts, render, keyOf, labelOf, preferred) {
  if (!opts.length) return null;
  const lines = [...new Set(opts.map(keyOf))].sort((a, b) => a - b);
  const store = state.mtab.lines || (state.mtab.lines = {});
  let cur = store[title];
  if (!lines.includes(cur)) cur = lines.reduce((a, b) => (Math.abs(b - preferred) < Math.abs(a - preferred) ? b : a), lines[0]);
  const shown = opts.filter((o) => keyOf(o) === cur);
  return sec(title,
    lines.length > 1 ? h("div", { class: "chips", role: "group", "aria-label": `${title} çizgisi` }, lines.map((l) =>
      h("button", { type: "button", class: "chip", "aria-pressed": l === cur, onclick: () => { store[title] = l; render(); } }, labelOf(l)))) : null,
    optionsCard(m, shown, render).el);
}
const hcapLabel = (l) => (l > 0 ? `${l}:0` : `0:${-l}`);
function goalsTab(m, render) {
  const minor = isMinor(m);
  const out = [];
  const tot = m.options.filter((o) => o.market === "totals");
  out.push(lineGroup(m, "Alt / üst", tot, render, (o) => o.line, (l) => `${fmtLine(l)} gol`, 2.5));
  const btts = m.options.filter((o) => o.market === "btts");
  if (btts.length) {
    const kgNote = minor ? null : btts.some(isDerived)
      ? "Bu maçta KG oranı yok: piyasa 1X2 ve alt/üst oranlarından türetildi. Kupona eklenmez, değer hesaplanmaz."
      : "Piyasa: bahis şirketlerinin KG oranı (marjsız).";
    out.push(sec("Karşılıklı gol", optionsCard(m, btts, render).el, kgNote ? h("p", { class: "sec-note" }, kgNote) : null));
  }
  const ts = m.stats && m.stats.top_scores;
  if (ts && ts.length) {
    out.push(sec("En olası skorlar", padCard(h("div", { class: "scores" }, ts.map((t) => h("div", { class: "sc" }, h("b", {}, t.score), h("span", {}, pct(t.p)))))),
      h("p", { class: "sec-note" }, minor ? "Kendi modelden." : Decide.noModel(m) ? "Piyasa olasılıklarından." : "Sitede gösterilen olasılıklarla.")));
  }
  // §49 sadece piyasa: toplam gol aralığı ve takım golü
  const side = sideOpts(m);
  const rng = side.filter((o) => o.market === "goal_range");
  if (rng.length) out.push(sec("Toplam gol", optionsCard(m, rng, render).el,
    h("p", { class: "sec-note" }, "Piyasa: alt/üst 1.5, 3.5 ve 5.5 çizgilerinin marjsız olasılıklarından. Çizgisi eksik aralık gösterilmez.")));
  const th = side.filter((o) => o.market === "team_totals_home"), ta = side.filter((o) => o.market === "team_totals_away");
  out.push(lineGroup(m, `${m.home} gol`, th, render, (o) => o.line, (l) => `${fmtLine(l)} gol`, 1.5));
  out.push(lineGroup(m, `${m.away} gol`, ta, render, (o) => o.line, (l) => `${fmtLine(l)} gol`, 1.5));
  if (th.length || ta.length) out.push(h("p", { class: "sec-note" }, "Takım golü: yurtdışı şirketlerin takım alt/üst oranından (marjsız, en az 3 şirket)."));
  if (!minor && !Decide.noModel(m) && tot.length) out.push(h("p", { class: "foot" }, "Model gol sayısını genelde piyasadan az bekliyor; alt/üst farklarına bu gözle bak."));
  if (out.filter(Boolean).length === 0) out.push(h("p", { class: "empty" }, "Bu maç için gol pazarı yok."));
  return out;
}
function pointsTab(m, render) {
  const e = m.expected, me = m.model_expected;
  const out = [];
  const tile = (name, mk, md) => h("div", { class: "tile" }, h("span", { class: "nm" }, name),
    h("span", { class: "big" }, mk, md != null ? h("small", {}, ` / ${md}`) : null), h("span", { class: "cap" }, md != null ? "piyasa / model" : "piyasa"));
  out.push(sec("Beklenen", h("div", { class: "card pad" }, h("div", { class: "tiles" },
    tile("Ev sahibi farkı", e.margin == null ? "–" : signedC(e.margin), me ? signedC(me.margin) : null),
    tile("Toplam sayı", e.total == null ? "–" : fmtDec(e.total), me ? fmtDec(me.total) : null)))));
  const sp = optsOf(m).filter((o) => o.market === "spreads");
  out.push(lineGroup(m, "Handikap", sp, render, (o) => Math.abs(o.line), fmtLine, Math.abs(e.margin || 0)));
  const tot = optsOf(m).filter((o) => o.market === "totals");
  out.push(lineGroup(m, "Alt / üst", tot, render, (o) => o.line, fmtLine, e.total || 0));
  out.push(h("p", { class: "foot" }, "Handikap ve alt/üst olasılıkları piyasadan; uzatmalar dahil. ",
    "iddaa'nın farklı çizgileri kendi modelden (piyasa yok, doğrulanmamış)."));
  return out;
}
/* Takımlar sekmesi. */
const RES_NAMES = { G: "galibiyet", B: "beraberlik", M: "mağlubiyet" };
function formBoxes(rows, opp) {
  return h("div", { class: "form-boxes", role: "img", "aria-label": `Son ${rows.length} maç: ${rows.map((r) => RES_NAMES[r.result] || r.result).join(", ")}` },
    rows.map((r) => h("span", { class: `fb ${r.result}`, title: `${r[opp]} ${r.score}`, "aria-hidden": "true" }, r.result)));
}
function formSection(m, homeRows, awayRows, opp, venueOf) {
  const line = (name, rows) => h("div", { class: "form-line" }, h("span", { class: "nm" }, name),
    rows && rows.length ? formBoxes(rows, opp) : h("span", { class: "muted" }, "veri yok"));
  const list = (name, rows) => (rows && rows.length ? [h("p", { class: "sec-h", style: "margin:8px 0 4px" }, name),
    h("ul", { class: "list-plain card" }, rows.map((r) => h("li", {}, h("span", {}, `${r.result} · ${r[opp]} `, h("span", { class: "muted" }, venueOf(r))),
      h("span", {}, h("b", {}, r.score), h("span", { class: "muted" }, `  ${fmtDate(r.date)}`)))))] : []);
  return sec("Form", padCard(line(m.home, homeRows), line(m.away, awayRows), h("span", { class: "sec-note", style: "margin:0" }, `Son 5 maç, en yenisi solda. ${m.sport === "basketball" ? "G galibiyet, M mağlubiyet." : "G galibiyet, B beraberlik, M mağlubiyet."}`)),
    h("details", { class: "more" }, h("summary", {}, "Maçları göster"), ...list(m.home, homeRows), ...list(m.away, awayRows)));
}
function teamsTab(m) {
  return m.sport === "basketball" ? nbaTeams(m) : footballTeams(m);
}
const XG_GAP = 0.4; // son 5 maçta maç başı gol − xG farkı bu kadarsa not düş
function footballTeams(m) {
  const out = [], i = m.info, s = m.stats;
  if (i) out.push(formSection(m, i.home_form, i.away_form, "opponent", (r) => r.venue));
  const H = s && s.home, A = s && s.away;
  if ((H && H.xg_form) || (A && A.xg_form)) {
    const t = (name, x) => h("div", { class: "tile" }, h("span", { class: "nm" }, name),
      x ? h("span", { class: "big" }, fmtDec(x.xg_for, 2), h("small", {}, ` / ${fmtDec(x.xg_against, 2)}`)) : h("span", { class: "big" }, "–"),
      h("span", { class: "cap" }, x ? `üretilen / yenen · gol ${fmtDec(x.goals_for)} / ${fmtDec(x.goals_against)}` : "veri yok"));
    out.push(sec("xG · son 5 maç ortalaması", padCard(h("div", { class: "tiles" }, t(m.home, H && H.xg_form), t(m.away, A && A.xg_form)))));
    const notes = [[m.home, H], [m.away, A]].flatMap(([name, tm]) => {
      const x = tm && tm.xg_form;
      if (!x) return [];
      const att = x.goals_for - x.xg_for, def = x.goals_against - x.xg_against;
      const n = [];
      if (att >= XG_GAP) n.push(`${name} son maçlarda xG'sinin üstünde gol atıyor (şanslı gidiyor olabilir).`);
      if (att <= -XG_GAP) n.push(`${name} son maçlarda xG'sinin altında gol atıyor (fırsatları değerlendiremiyor).`);
      if (def >= XG_GAP) n.push(`${name} rakiplerin xG'sinden fazla gol yiyor.`);
      if (def <= -XG_GAP) n.push(`${name} rakiplerin xG'sinden az gol yiyor (kalecisi/şansı iyi gidiyor).`);
      return n;
    });
    if (notes.length) out.push(...notes.map((t) => h("p", { class: "foot" }, t)));
  }
  if (H || A) {
    const two = (x, k1, k2, dp) => (x && x[k1] != null ? `${fmtDec(x[k1], dp)} – ${fmtDec(x[k2], dp)}` : "–");
    const rows = [
      ["Üst 2,5", (t) => pct(t && t.venue.over25)], ["KG var", (t) => pct(t && t.venue.btts)],
      ["Gol yemedi", (t) => pct(t && t.venue.clean_sheet)], ["Gol atamadı", (t) => pct(t && t.venue.failed_to_score)],
      ["Korner", (t) => two(t && t.corners, "for", "against", 1)], ["Sarı kart", (t) => two(t && t.yellow, "for", "against", 1)],
    ];
    const th = (name, t, where) => h("th", {}, h("span", {}, name), t ? `${where}, ${t.venue.n} maç` : "veri yok");
    out.push(sec("İstatistik", card(h("table", { class: "ttable" },
      h("thead", {}, h("tr", {}, h("th", {}, ""), th(m.home, H, "iç saha"), th(m.away, A, "dış saha"))),
      h("tbody", {}, rows.map(([label, f]) => h("tr", {}, h("td", {}, label), h("td", {}, f(H)), h("td", {}, f(A))))))),
      h("p", { class: "sec-note" }, "Yüzdeler bu sezon: ev sahibinin iç saha, deplasmanın dış saha maçları. Korner ve kart maç başı, lehine – aleyhine.")));
  }
  const j = m.injuries;
  if (j) {
    const sign = (x) => (x > 0 ? "+" : x < 0 ? "−" : "±") + fmtDec(Math.abs(x)) + "%";
    const side = (name, t) => h("li", { style: "flex-direction:column;gap:4px" }, h("b", { style: "font-weight:600" }, name),
      h("span", { class: t && t.missing.length ? "" : "muted" }, t && t.missing.length ? t.missing.join(", ") : "Bildirilen eksik yok."),
      t && (t.attack_pct || t.defence_pct) ? h("span", { class: "muted" }, `Tahmini etki: attığı gol ${sign(t.attack_pct)}, yediği gol ${sign(t.defence_pct)}`) : null);
    out.push(sec("Eksik oyuncular", h("ul", { class: "list-plain card" }, side(m.home, j.home), side(m.away, j.away)),
      h("p", { class: "sec-note" }, "Sakat ve cezalılar. Etki, oyuncunun son 10 maçtaki süresi ve gol+asist payından hesaplanır; ",
        "bu düzeltme şimdilik sadece ölçülüyor, olasılıklara dahil değil.")));
  }
  if (i && i.table && i.table.length) {
    const cols = ["Sıra", "Takım", "O", "G", "B", "M", "Av", "P"];
    out.push(sec("Puan durumu", card(h("div", { class: "scroll-x" }, h("table", { class: "ttable" },
      h("thead", {}, h("tr", {}, cols.map((c) => h("th", { style: c === "Takım" ? "text-align:left" : null }, c === "Sıra" ? "#" : c)))),
      h("tbody", {}, i.table.map((r) => h("tr", { class: r["Takım"] === i.home_src || r["Takım"] === i.away_src ? "hl" : null },
        cols.map((c) => h("td", { style: c === "Takım" ? "text-align:left;color:var(--text)" : null }, r[c]))))))))));
  }
  if (i && i.h2h && i.h2h.length) {
    out.push(sec("Aralarındaki son maçlar", h("ul", { class: "list-plain card" }, i.h2h.map((x) =>
      h("li", {}, h("span", {}, `${x.home} `, h("b", {}, x.score), ` ${x.away}`), h("span", { class: "muted" }, fmtDate(x.date)))))));
  }
  if (!out.length) out.push(h("p", { class: "empty" }, "Bu maç için takım bilgisi yok."));
  return out;
}
function nbaTeams(m) {
  const i = m.nba_info;
  if (!i) return [h("p", { class: "empty" }, "Kendi model bu maç için kurulamadı (takım verisi yok); olasılıklar piyasadan.")];
  const out = [formSection(m, i.form.home, i.form.away, "opp", (r) => (r.home ? "iç saha" : "dış saha"))];
  const R = i.ratings || {}, H = R.home, A = R.away;
  if (H || A) {
    const v = (t, k, rk) => (t ? h("span", {}, fmtDec(t[k]), rk ? h("small", {}, ` ${t[rk]}.`) : null) : "–");
    const rows = [["Hücum", (t) => v(t, "ortg")], ["Savunma", (t) => v(t, "drtg")],
      ["Net", (t) => (t ? h("span", {}, signedC(t.net), h("small", {}, ` ${t.rank_net}.`)) : "–")], ["Tempo (pace)", (t) => v(t, "pace", "rank_pace")]];
    out.push(sec("Rating ve tempo", card(h("table", { class: "ttable" },
      h("thead", {}, h("tr", {}, h("th", {}, ""), h("th", {}, h("span", {}, m.home)), h("th", {}, h("span", {}, m.away)))),
      h("tbody", {}, rows.map(([label, f]) => h("tr", {}, h("td", {}, label), h("td", {}, f(H)), h("td", {}, f(A))))))),
      h("p", { class: "sec-note" }, "Rating: 100 hücumda atılan (hücum) ve yenen (savunma) sayı, rakip gücüne göre düzeltilmiş, son maçlar daha ağırlıklı. ",
        "Net = hücum − savunma; küçük sayı lig sırası. Pace: 48 dakikadaki hücum sayısı.")));
  }
  const rest = (t) => (!t || t.days == null ? "Sezonun ilk maçı" : t.b2b ? "Art arda ikinci gece (dün oynadı)" : `${t.days - 1} gün dinlendi`);
  out.push(sec("Dinlenme", card(
    h("div", { class: "kv row" }, h("span", {}, m.home), h("b", { class: i.rest.home && i.rest.home.b2b ? "warn-t" : null }, rest(i.rest.home))),
    h("div", { class: "kv row" }, h("span", {}, m.away), h("b", { class: i.rest.away && i.rest.away.b2b ? "warn-t" : null }, rest(i.rest.away))))));
  const j = i.injuries;
  const STAT = { Out: "Oynamayacak", Doubtful: "Şüpheli (zayıf ihtimal)" };
  const side = (name, list) => h("li", { style: "flex-direction:column;gap:4px" }, h("b", { style: "font-weight:600" }, name),
    list && list.length ? list.map((x) => h("span", {}, `${x.name} – `, h("span", { class: "muted" }, STAT[x.status] || x.status)))
      : h("span", { class: "muted" }, j.status === "no_report" ? "Rapor alınamadı." : "Bildirilen eksik yok."));
  out.push(sec("Eksik oyuncular", h("ul", { class: "list-plain card" }, side(m.home, j.home), side(m.away, j.away)),
    h("p", { class: "sec-note" }, j.status === "no_report"
      ? "NBA resmi sakatlık raporu bu maç için henüz yok ya da okunamadı; model eksik düzeltmesi yapmadı."
      : `Oynamayacak ve şüpheli oyuncular, son 15 maçtaki süre ve +/- katkısına göre takım rating'inden düşüldü. Ev sahibi farkına etkisi: ${signedC(j.effect)} sayı.`)));
  return out;
}
/* "Bu sayılar ne?" açıklaması (eski uzun notlar, katlanmış). */
function explain(m) {
  const minor = isMinor(m), nba = m.sport === "basketball";
  const ps = minor ? [minorNote().textContent]
    : Decide.noModel(m) && nba ? ["Piyasa: oranlardan bahis şirketi payı ayıklanmış olasılık (en az 3 şirket, çizgi başına). Euroleague'de kendi model yok; beklenen fark ve toplam sayı piyasanın ana çizgileri. Maç sonucu uzatmalar dahildir.",
      "Fiyat avı piyasanın marjsız olasılığını kullanır; iddaa'daki çizgi bizimkiyle aynı olmalı. KARAR ve En iyi 3 yok; Euroleague önerilen kuponlara girmez, kendi kuponunda seçilebilir."]
    : Decide.noModel(m) ? ["Piyasa: oranlardan bahis şirketi payı ayıklanmış olasılık. Bu yarışmada kendi model yok; sayıların hepsi (en olası skor ve beklenen gol dahil) piyasadan.",
      "KARAR, günün özeti ve fiyat avı futbolda zaten piyasanın marjsız olasılığını kullanır. Bu yarışma önerilen kuponlara girmez; kendi kuponunda seçilebilir."]
    : nba ? ["Piyasa: oranlardan bahis şirketi payı ayıklanmış olasılık. Model: oranlara bakmadan son 3 sezonun NBA maçlarından kurduğumuz model (hücum/savunma rating'i, pace, ev avantajı, dinlenme ve resmi sakatlık raporundaki eksikler).",
      `Model piyasadan ${Math.round(EDGE * 100)}+ puan ayrılınca rozetle işaretlenir. NBA'de geçmiş oran olmadığı için model ile piyasa canlıda karşılaştırılıyor; 300 maç dolunca harman denenecek (Performans). Maç sonucu uzatmalar dahildir.`]
    : ["Piyasa: oranlardan bahis şirketi payı ayıklanmış olasılık. Model: oranlara bakmadan geçmiş maçlardan (gol ve xG) kurduğumuz model; Süper Lig, 5 büyük lig ve Avrupa kupalarında, diğerlerinde yok.",
      `Model piyasadan ${Math.round(EDGE * 100)}+ puan ayrılınca Tüm seçenekler'de işaretlenir (+: model daha yüksek görüyor); bilgi içindir. Geçmiş testte piyasa daha isabetli çıktı: KARAR, günün özeti ve Değerli futbolda modeli değil piyasanın marjsız olasılığını kullanır.`,
      blendOn(m) || (DATA.blend && probs3(m, "blend_prob")) ? blendNote() : null];
  return h("details", { class: "more" }, h("summary", {}, "Bu sayılar ne?"), ps.filter(Boolean).map((t) => h("p", {}, t)));
}

/* ---------- görünüm: Değerli (§30) ----------
   Liste yayında kurulur (data.json value.picks: ham model − piyasa ≥ eşik); burada iddaa oranları eklenir. */
const signedPct = (x) => (x == null ? "–" : `${x > 0 ? "+" : x < 0 ? "−" : ""}%${Math.abs(x * 100).toFixed(1).replace(".", ",")}`);
const fmtShortWhen = (iso) => {
  const d = new Date(iso);
  return `${new Intl.DateTimeFormat("tr-TR", { timeZone: TZ, weekday: "short" }).format(d)} ${fmtTime(iso)}`;
};
/* §40 Değerli kartı: seçim, saat, maç; etiketler (Model +X, iddaa oranı, değer) — tüm kart maç detayına gider. */
const TAG_CLS = { accent: "accent", plain: "plain", good: "good", bad: "bad", warn: "warn" };
function valueCard(r) {
  const tags = Decide.valueTags(r);
  return h("a", { class: "vcard row", href: matchHref(r.match),
    "aria-label": `${r.pick}. ${r.home} – ${r.away}, ${fmtShortWhen(r.kickoff)}. ${tags.map((t) => t.text.replace(" ⚠", "")).join(", ")}` },
  h("div", { class: "vtop", "aria-hidden": "true" }, h("span", { class: "vpick" }, r.pick), h("span", { class: "when" }, fmtShortWhen(r.kickoff))),
  h("span", { class: "vteams", "aria-hidden": "true" }, `${r.home} – ${r.away}`),
  h("div", { class: "tags", "aria-hidden": "true" }, tags.map((t) => badge(t.text, TAG_CLS[t.kind], "xs"))));
}
/* İlk 3 kart, sonra "N seçenek daha göster" (açık/kapalı bellekte, bölüm başına). */
function valueList(rows, key, render, mk) {
  const more = state.vmore || (state.vmore = {});
  const open = !!more[key], shown = open ? rows : rows.slice(0, 3);
  const btn = rows.length > 3 ? h("button", { type: "button", class: "vmore row", "aria-expanded": open,
    onclick: () => { more[key] = !open; render(); } }, open ? "Daha az göster" : `${rows.length - 3} seçenek daha göster`) : null;
  return card(shown.map(mk || valueCard), btn);
}
/* §44 fiyat avı kartı: seçim, saat, maç; etiketler (fark, iddaa oranı, piyasa olasılığı + adil oran, pazar). */
function huntCard(r) {
  const ok = r.edge >= ((DATA.value && DATA.value.hunt && DATA.value.hunt.edge) ?? Hunt.EDGE) - 1e-9;
  const tags = [{ text: `${Iddaa.formatPct(r.edge)} fiyat`, kind: ok ? "good" : "bad" },
    { text: `iddaa ${odds(r.iddaa)}${r.src === "elle" ? " · elle" : ""}`, kind: "plain" },
    { text: `piyasa ${pct(r.prob)} · adil ${odds(r.fair)}`, kind: "plain" }, { text: r.group, kind: "plain" }];
  return h("a", { class: "vcard row", href: matchHref(r.match),
    "aria-label": `${r.pick}. ${r.home} – ${r.away}, ${fmtShortWhen(r.kickoff)}. ${tags.map((t) => t.text).join(", ")}` },
  h("div", { class: "vtop", "aria-hidden": "true" }, h("span", { class: "vpick" }, r.pick), h("span", { class: "when" }, fmtShortWhen(r.kickoff))),
  h("span", { class: "vteams", "aria-hidden": "true" }, `${r.home} – ${r.away}`),
  h("div", { class: "tags", "aria-hidden": "true" }, tags.map((t) => badge(t.text, TAG_CLS[t.kind], "xs"))));
}
const huntEdgePct = () => Math.round(((DATA.value && DATA.value.hunt && DATA.value.hunt.edge) ?? Hunt.EDGE) * 100);
const HUNT_MARKET_TEXT = { football: "MS, çifte şans, alt/üst, KG, korner, takım golü, toplam gol, handikaplı MS, ilk yarı", basketball: "NBA ve Euroleague MS, handikap, alt/üst; çizgi iddaa'dakiyle aynıysa" };
function huntSections(hs, cur, render, empty, sport) {
  const e = huntEdgePct(), sp = sport === "basketball" ? "basketball" : "football";
  const pre = cur === "all" ? (sp === "basketball" ? "Basketbol · " : "Futbol · ") : "";
  // §51 Euroleague ayrı satır grubu: Euroleague satırı varsa basketbol listesi NBA ve Euroleague diye ikiye ayrılır
  const isEl = (r) => r.comp === "EL", elRows = sp === "basketball" ? hs.rows.filter(isEl) : [];
  const split = elRows.length > 0, mainRows = split ? hs.rows.filter((r) => !isEl(r)) : hs.rows;
  const mainTitle = split ? `NBA · iddaa fiyat avı · ${mainRows.length}` : `${pre}iddaa fiyat avı · ${hs.rows.length}`;
  const out = [sec(mainTitle, mainRows.length ? valueList(mainRows, `${cur}:${sp}:hunt`, render, huntCard)
    : split ? empty("NBA'de şu an listeye giren seçim yok.", "Euroleague seçimleri aşağıda.")
    : hs.any ? empty(`Şu an iddaa oranı piyasanın adil oranından %${e} yüksek seçim yok.`, "Oranlar değişince burası dolar.")
      : empty("iddaa oranı bulunamadı.", iddaaAutoOn() ? "Bülten bu maçları henüz açmamış olabilir ya da çekme başarısız oldu."
        : "Otomatik iddaa çekme kapalı.", h("a", { class: "lnk", href: "#/ayarlar" }, "Ayarlar ›")),
  h("p", { class: "sec-note" }, `Model kullanılmaz. Olasılık yurtdışı şirketlerin oranından, marjı güç yöntemiyle ayıklanmış piyasa; iddaa oranı `,
    `bu olasılığın adil oranından en az %${e} yüksekse listeye girer (${HUNT_MARKET_TEXT[sp]}; maç başına pazar başına en iyisi).`))];
  if (split) out.push(sec(`Euroleague · iddaa fiyat avı · ${elRows.length}`, valueList(elRows, `${cur}:${sp}:hunt-el`, render, huntCard)));
  if (!hs.rows.length && hs.near.length) {
    out.push(sec(`${pre}En yakınlar`, valueList(hs.near.slice(0, 6), `${cur}:${sp}:near`, render, huntCard)));
  }
  return out;
}
/* §44 fiyat avı takibi (bu cihaz, iddaa oranıyla). */
function huntTrackCard(sport) {
  const sp = sport === "basketball" ? "basketball" : "football";
  const s = Hunt.summary(state.hunt, sp), goal = (DATA.value && DATA.value.min_reliable) || 30;
  const title = `${sp === "basketball" ? "Basketbol" : "Futbol"} fiyat avı takibi · bu cihaz`;
  if (!s || !s.settled) {
    return sec(title, padCard(h("p", { class: "muted" }, s ? `${s.n} seçim kaydedildi, sonuç bekleniyor. `
      : "Henüz kayıt yok. ", "iddaa oranları otomatik çekildiğinde listeye giren seçimler ilk görüldükleri oranla bu cihaza kaydedilir; ",
    "sonuç ertesi sabah gelir. Elle yazılan oran takibe girmez.")));
  }
  const num = (big, lab, cls) => h("div", { class: "tnum" }, h("b", { class: cls || null }, big), h("small", {}, lab));
  const gap = s.gap ? `isabet − piyasa ${s.gap[0] >= 0 ? "+" : "−"}${fmtDec(Math.abs(s.gap[0]) * 100, 1)} ± ${fmtDec(s.gap[1] * 100, 1)} puan` : null;
  return h("section", { class: "card pad vtrack", "aria-label": title },
    h("div", { class: "vhead" }, h("p", { class: "eyebrow" }, title), s.settled >= goal ? badge("Güvenilir", "good") : badge("Henüz güvenilir değil", "muted")),
    h("div", { class: "tnums" }, num(fmtInt(s.settled), "sonuçlandı"), num(rate(s.hit_rate), "tuttu"),
      num(signedPct(s.roi), "birim kazanç · iddaa oranıyla", s.roi == null ? null : s.roi > 0 ? "good-t" : "bad-t")),
    h("p", { class: "vnote" }, `Piyasa ${rate(s.market_expected)} bekliyordu${gap ? ` · ${gap}` : ""}. ${s.pending} seçim bekliyor.`),
    huntScopeTable(s),
    h("details", { class: "more tdet" }, h("summary", {}, "Pazarlara göre döküm ›"),
      h("div", { class: "scroll-x" }, h("table", { class: "ttable" },
        h("thead", {}, h("tr", {}, ["Pazar", "Giren", "Sonuç", "Tuttu", "Piyasa", "Kazanç"].map((c) => h("th", {}, c)))),
        h("tbody", {}, s.groups.map((g) => h("tr", {}, h("td", {}, g.group), h("td", {}, g.n), h("td", {}, g.settled),
          h("td", {}, rate(g.hit_rate)), h("td", {}, rate(g.market_expected)), h("td", {}, signedPct(g.roi))))))),
      h("p", { style: "margin-top:8px" }, "Bu cihazda, iddaa'dan otomatik çekilen oranla listeye ilk girdiği anda kaydedilir; birim kazanç ",
        "o iddaa oranıyla, seçim başına 1 birim. Sunucuya gitmez; Ayarlar > Yedekle ile başka cihaza taşınır.")));
}
/* §48 mevcut ligler / yeni yarışmalar ayrı satır + toplam (yeni yarışma kaydı yoksa tablo yok); §51 basketbolda NBA / Euroleague. */
function huntScopeTable(s) {
  if (!s.scopes || !s.scopes.length) return null;
  const row = (name, x, cls) => h("tr", cls ? { class: cls } : {}, h("td", {}, name), h("td", {}, x.settled),
    h("td", {}, rate(x.hit_rate)), h("td", { class: x.roi == null ? null : x.roi > 0 ? "good-t" : "bad-t" }, signedPct(x.roi)));
  return h("div", { class: "scroll-x" }, h("table", { class: "ttable tscope", "aria-label": "Yarışma türüne göre" },
    h("thead", {}, h("tr", {}, ["", "Sonuç", "Tuttu", "Kazanç"].map((c) => h("th", {}, c)))),
    h("tbody", {}, s.scopes.map((x) => row(x.name, x)), row("Toplam", s, "hl"))));
}
function iddaaStamp() {
  const st = loadIddaaStatus(), t = ["football", "basketball"].map((sp) => st[sp] && st[sp].lastOk).filter(Boolean).sort().pop();
  return iddaaAutoOn() && t ? `iddaa oranları ${fmtStamp(t)}` : iddaaAutoOn() ? "iddaa oranı henüz çekilmedi" : "otomatik iddaa çekme kapalı";
}
function viewValue(root) {
  const v = DATA.value;
  const render = () => { const y = window.scrollY; viewValue(root); window.scrollTo(0, y); };
  huntSync();
  // §44/§46 model listesi kalktı (futbol ve NBA gölgede ölçülüyor); iki sporda da modelsiz iddaa fiyat avı
  const hs = huntScan(), hn = huntScan("basketball");
  if (!state.vsport) state.vsport = !hs.rows.length && hn.rows.length ? "basketball" : "football";
  const cur = state.vsport;
  const lede = `${iddaaStamp()} · iddaa oranı piyasanın adil oranından ≥%${huntEdgePct()} yüksek`;
  const seg = segmented("Spor", [["football", `Futbol · ${hs.rows.length}`], ["basketball", `Basketbol · ${hn.rows.length}`], ["all", "Tümü"]], cur,
    (x) => { state.vsport = x; render(); });
  const head = h("header", { class: "hd tight" }, h("h1", { class: "title" }, "Değerli"), h("p", { class: "lede" }, lede), seg);
  const empty = (title, text, link) => h("div", { class: "card pad vempty" }, h("p", { class: "sum-title" }, title),
    h("p", { class: "vnote" }, text, link ? [" ", link] : null));
  const left = [...(cur !== "basketball" ? huntSections(hs, cur, render, empty, "football") : []),
    ...(cur !== "football" ? huntSections(hn, cur, render, empty, "basketball") : [])];
  left.push(h("p", { class: "foot" }, "Model listesi kalktı: modelin piyasadan ayrıldığı seçimler geçmiş testte piyasayı geçmedi "
    + "(futbolda 29 Kasım, NBA'de 3 Aralık; MS, KG ve NBA handikap Performans'ta gölgede ölçülüyor). Model olasılıkları maç sayfasında ve Tüm seçenekler'de duruyor."));
  left.push(h("a", { class: "lnk strong", href: "#/degerli/tum", style: "margin:0 6px" }, "Tüm seçenekler ›"));
  const right = [cur !== "basketball" ? huntTrackCard("football") : null, cur !== "football" ? huntTrackCard("basketball") : null,
    v ? valueTrackCard(v) : null];
  root.replaceChildren(head, twoCol(left, right), h("p", { class: "foot" }, HUNT_NOTE));
}
const HUNT_NOTE = "Fiyat avı, iddaa'nın yurtdışı piyasaya göre cömert fiyat verdiği seçimleri gösterir; kazanç garantisi değildir. " +
  "Piyasa olasılığı doğruysa uzun vadede artıdır; kısa vadede sonuçlar çoğunlukla şanstır.";
/* Takip özeti: tek satır üç sayı + Güvenilir rozeti; döküm (eski tablo) açılır. */
function valueTrackCard(v) {
  const s = Decide.trackSummary(v.tracking);
  if (!s) return sec("Eski model listesi takibi", padCard(h("p", { class: "muted" }, "Henüz sonuçlanmış seçenek yok.")));
  const num = (big, lab, cls) => h("div", { class: "tnum" }, h("b", { class: cls || null }, big), h("small", {}, lab));
  return h("section", { class: "card pad vtrack", "aria-label": "Eski model listesi takibi" },
    h("div", { class: "vhead" }, h("p", { class: "eyebrow" }, "Eski model listesi takibi"), s.reliable ? badge("Güvenilir", "good") : badge("Henüz güvenilir değil", "muted")),
    h("div", { class: "tnums" }, num(fmtInt(s.settled), "sonuçlandı"), num(s.hit, "tuttu"),
      num(s.roi, "birim kazanç · yurtdışı oranla", s.roiGood == null ? null : s.roiGood ? "good-t" : "bad-t")),
    h("p", { class: "vnote" }, "Model listesi 3 Aralık'ta kapandı (son çıkanlar NBA MS ve handikap); bu sayılar listeye girmiş eski kayıtlar."),
    h("details", { class: "more tdet" }, h("summary", {}, "Türlere göre döküm ›"), valueTracking(v).lastChild));
}
const groupName = (g) => (g.retired ? `${g.group} · listeden çıktı` : g.group);
function valueTracking(v) {
  const t = v.tracking;
  if (!t || !t.n) {
    return sec("Takip", padCard(h("p", { class: "muted" }, "Henüz listeye giren seçenek kaydı yok. Her yayında listeye girenler o anki olasılık ve oranlarla kaydedilir.")));
  }
  const goal = v.min_reliable;
  const mv = t.moves;
  const cell = (x, cls) => h("span", { class: cls || null }, x);
  return sec("Takip", padCard(
    h("div", { class: "progress-head" },
      h("span", { class: "bignum" }, t.settled, h("small", {}, ` / ${goal} sonuçlandı`)),
      t.reliable ? badge("Güvenilir", "good") : badge("Henüz güvenilir değil", "muted")),
    h("div", { class: "track", role: "img", "aria-label": `${t.settled} / ${goal} seçenek sonuçlandı` },
      h("span", { class: "fill-model", style: `width:${Math.max(2, Math.min(100, (t.settled / goal) * 100))}%` })),
    h("p", { class: "opt-sub" }, `${t.n} seçenek listeye girdi, ${t.pending} bekliyor${t.won ? `, ${t.won} tuttu` : ""}.`),
    h("div", { class: "vtable" },
      cell(""), cell("Tuttu"), cell("Piyasa"), cell("Model"),
      t.groups.flatMap((g) => [cell(groupName(g), "r"), cell(rate(g.hit_rate), g.hit_rate != null ? "r" : null),
        cell(rate(g.market_expected)), cell(rate(g.model_expected))]),
      cell("Birim kazanç", "r"), cell(""), cell(""), cell(signedPct(t.roi), t.roi != null ? (t.roi > 0 ? "good-t" : "bad-t") : null)),
    h("p", { class: "opt-sub" }, mv && mv.n
      ? `Başlamış ${mv.n} seçenekte oran ilk görülmeden son görülmeye: %${Math.round(mv.dropped * 100)}'i düştü, ortalama değişim ${signedPct(mv.mean_change)}. `
      : "Oran hareketi: henüz en az iki kez oranı görülmüş, başlamış seçenek yok. ",
      "Oranı sonradan düşen seçenekler, modelin bilgiyi erken yakaladığını gösterir.",
      t.groups.some((g) => g.retired) ? " \"listeden çıktı\" satırları artık listeye girmeyen pazarların eski kayıtları; toplamlara dahil." : ""),
    h("details", { class: "more", style: "margin:0" }, h("summary", {}, "Pazar ayrıntısı"),
      h("div", { class: "scroll-x" }, h("table", { class: "ttable" },
        h("thead", {}, h("tr", {}, ["Pazar", "Giren", "Sonuç", "Tuttu", "Oran düştü", "Kazanç"].map((c) => h("th", {}, c)))),
        h("tbody", {}, t.groups.map((g) => h("tr", {}, h("td", {}, groupName(g)), h("td", {}, g.n), h("td", {}, g.settled),
          h("td", {}, rate(g.hit_rate)), h("td", {}, g.moves.n ? `%${Math.round(g.moves.dropped * 100)} (${g.moves.n})` : "–"),
          h("td", {}, signedPct(g.roi))))))),
      h("p", { style: "margin-top:8px" }, "Tuttu / Piyasa / Model: sonuçlanan seçeneklerde gerçek tutma oranı ile piyasanın ve modelin ",
        "ortalama olasılığı (iadeler hariç). Model piyasadan iyiyse Tuttu, Piyasa'dan yüksek çıkar. Birim kazanç: listeye ",
        "girdiği andaki yurtdışı oranla, seçenek başına 1 birim.")),
    !t.reliable ? h("p", { class: "opt-sub" }, `En az ${goal} sonuçlanmış seçenek gerekli; bu kadar az seçenekte tutma oranı çoğunlukla şanstır.`) : null));
}

/* ---------- görünüm: Değerli > Tüm seçenekler (§36) ----------
   Modelin olasılık verdiği her seçenek (options.js), iddaa oranıyla (yoksa yurtdışı). Filtreler bu cihazda hatırlanır
   (macanaliz.filtre.v1). Masaüstünde sıralanabilir tablo. */
const OPT_PAGE = 50;
const MARKET_NAMES = [["all", "Pazar: tümü"], ["result", "Sonuç"], ["double", "Çifte şans"], ["totals", "Gol (alt/üst)"],
  ["btts", "KG"], ["handicap", "Handikap"], ["team", "Takım golü"], ["range", "Toplam gol"], ["half", "İlk yarı"]]; // §50
const SORT_NAMES = { value: "değer", odds: "oran", time: "saat", gap: "fark", match: "maç", pick: "seçim", required: "gereken", prob: "tahmin" };
const SRC_CLS = { iddaa: "auto", elle: "man", "yurtdışı": "ext" };
const BAND_CLS = { value: "good", low: "bad", fair: "plain", model: "muted" };
function loadFilters() {
  try { return Options.parseFilters(localStorage.getItem(Options.STORE)); } catch { return Options.defaults(); }
}
function saveFilters(f) {
  try { localStorage.setItem(Options.STORE, Options.serializeFilters(f)); } catch { /* gizli sekme: bu oturumda bellekte */ }
}
/* Gösterilen 3 günün (bugün, yarın, sonraki gün) maçlarından satırlar. Diğer ligler futbol altında. */
function optionRows() {
  const dayOf = new Map(), all = [];
  for (const sp of ["football", "basketball", "minor"]) {
    for (const d of DATA[sp] || []) {
      const off = dayOffset(d, sp === "basketball" ? "basketball" : "football");
      if (off < 0 || off > 2) continue;
      for (const m of d.matches) { dayOf.set(m.id, off); all.push(m); }
    }
  }
  return Options.collect(all, {
    now: new Date(),
    dayOf: (m) => (dayOf.has(m.id) ? dayOf.get(m.id) : null),
    extra: (m) => optsOf(m).filter((o) => o.extra).concat(sideOpts(m)), // §49 side
    price: (m, o) => iddaaOf(m.id, o.key),
    prob: (m, o) => Decide.rowProb(m, o), // futbolda marjsız piyasa (değerle aynı olasılık)
    source: (m, o) => Iddaa.source(state.iddaa, m.id, o.key),
    status: (m, o) => legIddaa(m.id, o.key, m.kickoff),
  });
}
/* Yerel <select> çip: items [[değer, metin]]; on: varsayılandan farklı (limon kenar). */
function fselect(label, value, items, onPick, on) {
  const sel = h("select", { class: "fsel", "aria-label": label, onchange: (e) => onPick(items[e.target.selectedIndex][0]) },
    items.map(([v, t]) => h("option", { value: String(v), selected: v === value }, t)));
  return h("span", { class: `chip fchip${on ? " on" : ""}` }, sel, icon("down", 14, 2.2));
}
const ftoggle = (text, pressed, onClick) => h("button", { type: "button", class: `chip${pressed ? " on" : ""}`, "aria-pressed": pressed,
  onclick: onClick }, text);
const dayNames = (sport) => {
  const third = weekday(ymd(new Date(Date.now() + 2 * 86400000 - (sport === "basketball" ? 8 * 3600 * 1000 : 0))));
  return sport === "basketball" ? ["Bu gece", "Yarın gece", `${cap1(third)} gecesi`] : ["Bugün", "Yarın", cap1(third)];
};
/* Filtre çubuğu (mobilde yatay kayar, masaüstünde tek satır) + sonuç sayısı ve temizle. */
function filterBar(f, rows, n, change, clear) {
  const d = Options.defaults();
  const presets = Options.MIN_ODDS_PRESETS;
  const custom = state.oCustom || (f.minOdds != null && !presets.includes(f.minOdds));
  const oddsItems = [[null, "Oran: sınırsız"], ...presets.map((p) => [p, `Oran ≥ ${odds(p)}`]),   // elle modda çip uygulanan değeri gösterir (geçersiz yazı uygulanmaz, önceki geçerli değer kalır)
    ["custom", f.minOdds == null ? "Oran: elle · sınırsız" : `Oran ≥ ${odds(f.minOdds)} · elle`]];
  const kids = [
    fselect("En düşük oran", custom ? "custom" : f.minOdds, oddsItems, (v) => {
      if (v === "custom") { state.oCustom = true; change({}); return; }
      state.oCustom = false; change({ minOdds: v });
    }, f.minOdds != null || custom),
  ];
  if (custom) {
    const err = h("span", { class: "finp-err", id: "finp-err", role: "alert", hidden: true }, "Geçersiz oran");
    const wrap = h("span", { class: "chip fchip on finp-wrap" });
    const invalid = (on) => {
      wrap.classList.toggle("bad", on);
      err.hidden = !on;
      if (on) inp.setAttribute("aria-invalid", "true"); else inp.removeAttribute("aria-invalid");
    };
    const inp = h("input", { type: "text", inputmode: "decimal", autocomplete: "off", enterkeyhint: "done", class: "inp finp",
      "aria-label": "En düşük oran (elle)", "aria-describedby": "finp-err", placeholder: "1,65",
      value: f.minOdds == null ? "" : odds(f.minOdds),
      oninput: () => invalid(false),
      onchange: (e) => {
        const t = e.target.value.trim();
        if (!t) { change({ minOdds: null }); return; }
        const v = Iddaa.parseOdds(t);
        if (v == null) { invalid(true); return; } // uygulanmaz; çip önceki geçerli değeri gösterir
        change({ minOdds: v });
      } });
    wrap.append(inp, err);
    kids.push(wrap);
  }
  const dn = dayNames(f.sport);
  kids.push(
    ftoggle("Sadece değerliler", f.onlyValue, () => change({ onlyValue: !f.onlyValue })),
    fselect("Pazar", f.market, MARKET_NAMES, (v) => change({ market: v }), f.market !== d.market),
    fselect("Spor", f.sport, [["all", "Spor: tümü"], ["football", "Futbol"], ["basketball", "Basketbol"]], (v) => change({ sport: v }),
      f.sport !== d.sport),
    fselect("Lig", f.league, [["all", "Tüm ligler"], ...Options.leagues(rows, f).map((l) => [l, l])], (v) => change({ league: v }),
      f.league !== d.league),
    fselect("Gün", f.day, [["all", "Gün: tümü"], [0, dn[0]], [1, dn[1]], [2, dn[2]]], (v) => change({ day: v }), f.day !== d.day),
    fselect("Sıralama", f.sort.by, ["value", "odds", "time", "gap"].concat(["value", "odds", "time", "gap"].includes(f.sort.by) ? [] : [f.sort.by])
      .map((k) => [k, `Sırala: ${SORT_NAMES[k]}`]), (v) => change({ sort: { by: v, dir: Options.SORTS[v] } }), false),
    ftoggle("Kapalıları göster", f.showClosed, () => change({ showClosed: !f.showClosed })));
  const k = Options.activeCount(f);
  return h("div", { class: "fwrap" },
    h("div", { class: "chips fbar", role: "group", "aria-label": "Filtreler" }, kids),
    h("div", { class: "fcount", "aria-live": "polite" },
      h("span", {}, `${n} seçenek${k ? ` · ${k} filtre` : ""}`),
      k ? h("button", { type: "button", class: "linkbtn", onclick: clear }, "Filtreleri temizle") : null));
}
function addBtnFor(r, render) {
  const ref = byId.get(r.match);
  if (!r.addable || !ref) return h("span", { class: "opt-req" }, "kupona eklenmez");
  const inK = inKupon(r.key, false);
  return h("button", { type: "button", class: "add-btn", "aria-pressed": inK, "aria-label": `${r.pick}: ${inK ? "kupondan çıkar" : "kupona ekle"}`,
    onclick: () => { toggleOption(ref.match, r.option); render(); } }, icon(inK ? "check" : "plus", 16, 2.4), inK ? "Kuponda" : "Kupona ekle");
}
const valueBadge = (r) => {
  const lab = r.ev == null ? null : evText(r.ev, r.unverified);
  return lab ? badge(lab.text, BAND_CLS[r.band], "xs") : null;
};
const srcTag = (r) => h("span", { class: `src ${SRC_CLS[r.src] || ""}` }, r.src);
const matchLink = (r) => h("a", { class: "vmatch", href: `#/mac/${encodeURIComponent(r.match)}` }, `${r.home} – ${r.away}`, " ›");
const reqText = (r) => `gereken ${pct(r.required)} · ${r.sport === "football" && !r.minor ? "piyasa" : "tahmin"} ${pct(r.prob)}${r.unverified ? " (doğrulanmamış)" : r.derived ? " (türetilmiş, değer hesaplanmaz)" : ""}`;
function optionItem(r, render) {
  return h("div", { class: "orow row" },
    h("div", { class: "orow-main" },
      h("div", { class: "orow-top" }, h("span", { class: "vpick" }, r.pick), valueBadge(r)),
      matchLink(r),
      h("span", { class: "opt-sub" }, `${fmtShortWhen(r.kickoff)} · ${r.competition}`),
      h("span", { class: "opt-req" }, reqText(r))),
    h("div", { class: "orow-side" },
      h("span", { class: "oodds" }, h("b", { class: "num" }, odds(r.price)), srcTag(r)),
      addBtnFor(r, render)));
}
/* Masaüstü tablosu: başlığa tıklayınca sıralama (aynı başlık → yön ters). */
function optionTable(rows, f, change, render) {
  const cols = [["match", "Maç"], ["pick", "Seçim"], ["odds", "Oran", "r"], ["required", "Gereken", "r"], ["prob", "Tahmin", "r"],
    ["value", "Değer"]];
  const th = ([by, label, cls]) => {
    const on = f.sort.by === by;
    return h("th", { class: cls || null, "aria-sort": on ? (f.sort.dir === "asc" ? "ascending" : "descending") : null, scope: "col" },
      h("button", { type: "button", class: "thbtn", onclick: () => change({ sort: Options.toggleSort(f.sort, by) }) },
        label, h("span", { class: "arr", "aria-hidden": "true" }, on ? (f.sort.dir === "asc" ? "▲" : "▼") : "")));
  };
  return h("div", { class: "card otable-wrap" }, h("table", { class: "otable" },
    h("thead", {}, h("tr", {}, cols.map(th), h("th", { scope: "col" }, h("span", { class: "sr" }, "Kupon")))),
    h("tbody", {}, rows.map((r) => h("tr", {},
      h("td", {}, matchLink(r), h("small", {}, `${fmtShortWhen(r.kickoff)} · ${r.competition}`)),
      h("td", { class: "pk" }, r.pick),
      h("td", { class: "r" }, h("b", { class: "num" }, odds(r.price)), srcTag(r)),
      h("td", { class: "r" }, pct(r.required)),
      h("td", { class: "r" }, pct(r.prob), r.unverified ? h("small", {}, "doğrulanmamış") : r.derived ? h("small", {}, "türetilmiş") : null),
      h("td", {}, valueBadge(r) || h("span", { class: "muted" }, "–")),
      h("td", { class: "r" }, addBtnFor(r, render)))))));
}
const valueListSeg = (cur) => segmented("Liste", [["value", "Değerli"], ["all", "Tüm seçenekler"]], cur,
  (x) => { location.hash = x === "all" ? "#/degerli/tum" : "#/degerli"; });
function viewOptions(root) {
  const render = () => {
    const bar = root.querySelector(".fbar"), sl = bar ? bar.scrollLeft : 0, y = WIDE.matches ? root.scrollTop : window.scrollY;
    viewOptions(root);
    const nb = root.querySelector(".fbar");
    if (nb) nb.scrollLeft = sl;
    if (WIDE.matches) root.scrollTop = y; else window.scrollTo(0, y);
  };
  if (!state.ofilter) state.ofilter = loadFilters();
  const all = optionRows();
  const f = Options.effective(state.ofilter, all); // kayıtlı lig artık yoksa: Tüm ligler (kayıt değişmez)
  const list = Options.apply(all, f);
  const change = (patch) => {
    Object.assign(state.ofilter, patch);
    state.optLimit = OPT_PAGE;
    saveFilters(state.ofilter);
    render();
  };
  const clear = () => { state.ofilter = Options.defaults(); state.oCustom = false; state.optLimit = OPT_PAGE; saveFilters(state.ofilter); render(); };
  const limit = state.optLimit || OPT_PAGE;
  const shown = list.slice(0, limit);
  const kids = [h("header", { class: "hd" }, h("h1", { class: "title" }, "Değerli"), valueListSeg("all"),
    h("p", { class: "lede" }, "Modelin olasılık hesapladığı bütün seçenekler, iddaa oranıyla (yoksa yurtdışı). Kazanç garantisi değildir."))];
  const sports = [...new Set(all.filter((r) => !r.minor && (f.sport === "all" || r.sport === f.sport)).map((r) => r.sport))];
  if (sports.some((sp) => !iddaaCtx(sp).fetched)) {
    kids.push(h("p", { class: "alert warn", role: "status" }, h("b", {}, "iddaa oranları yok; "), "yurtdışı oranlar gösteriliyor."));
  }
  kids.push(filterBar(f, all, list.length, change, clear));
  if (!all.length) kids.push(padCard(h("p", { class: "muted" }, "Şu an gösterilecek seçenek yok.")));
  else if (!list.length) {
    // çifte şansın ve KG'nin yurtdışı oranı yok: iddaa oranı çekilmemişse satır çıkamaz
    const noIddaaName = { double: "Çifte şans", btts: "KG" }[f.market];
    const noIddaa = noIddaaName && f.sport !== "basketball" && !iddaaCtx("football").fetched;
    kids.push(padCard(h("p", { class: "muted" }, noIddaa ? `${noIddaaName} için iddaa oranı gerekiyor.` : "Bu filtrelere uyan seçenek yok."),
      Options.activeCount(f) ? h("button", { type: "button", class: "btn sm secondary", onclick: clear }, "Filtreleri temizle") : null));
  } else {
    kids.push(WIDE.matches ? optionTable(shown, f, change, render) : card(shown.map((r) => optionItem(r, render))));
    if (list.length > shown.length) {
      kids.push(h("button", { type: "button", class: "btn sm block more-btn",
        onclick: () => { state.optLimit = limit + OPT_PAGE; render(); } }, `Daha fazla göster (+${Math.min(OPT_PAGE, list.length - shown.length)})`));
    }
  }
  kids.push(h("p", { class: "foot" }, "iddaa'da kapalı ya da bültende olmayan seçenekler gizli (\"Kapalıları göster\"). Değer = tahmin × oran − 1; ",
    `+%${bandPct()} üstü değerli, −%${bandPct()} altı düşük. Diğer liglerde ve iddaa'nın ek NBA çizgilerinde model doğrulanmamış: renk yok. `,
    "Gereken = oranın başa baş olasılığı (1 ÷ oran)."), note());
  root.replaceChildren(...kids);
}

/* ---------- görünüm: Kupon (Kuponum / Önerilenler) ---------- */
function kuponHead(cur) {
  const n = state.kupon.length;
  return h("header", { class: "hd" }, h("h1", { class: "title" }, "Kupon"),
    segmented("Kupon türü", [["mine", n ? `Kuponum · ${n}` : "Kuponum"], ["suggest", "Önerilenler"]], cur,
      (v) => { location.hash = v === "mine" ? "#/kupon" : "#/kupon/oneri"; }));
}
const MONTHS_UP = (d) => new Intl.DateTimeFormat("tr-TR", { timeZone: TZ, month: "long" }).format(d);
/* Bütçe uyarısı (Kuponum, Oynadım formu, Geçmiş): %80 ve üstü. */
function budgetBanner(extra) {
  const b = History.budgetState(state.history, new Date(), extra);
  if (!b || b.level === "ok") return null;
  const used = `Bu ay ${tl(b.spent)} yatırdın, aylık bütçen ${tl(b.budget)} (%${Math.round(b.ratio * 100)}).`;
  return h("p", { class: b.level === "over" ? "alert bad" : "alert warn", role: "alert" },
    h("b", {}, b.level === "over" ? "Aylık bütçeni aştın. " : "Aylık bütçenin %80'ine geldin. "), used,
    b.level === "over" ? ` ${tl(-b.left)} fazla.` : ` Kalan ${tl(b.left)}.`);
}
/* Ay bütçesi grubu: harcanan (metin rengi) + bu kupon (uyarı rengi) çubuğu. */
function budgetSection(extra) {
  const now = new Date();
  const base = History.budgetState(state.history, now);
  const title = `${MONTHS_UP(now)} bütçesi`;
  if (!base) {
    return sec(title, padCard(h("p", { class: "opt-sub" }, "Aylık bütçe belirlenmedi. ",
      h("a", { href: "#/gecmis" }, "Geçmiş > Ayarlar"), "'dan girersen %80'e gelince ve aşınca uyarı çıkar.")));
  }
  const withK = History.budgetState(state.history, now, extra > 0 ? extra : 0);
  const p0 = Math.min(1, base.ratio), p1 = Math.min(1, withK.ratio);
  const level = withK.level;
  return sec(title, padCard(
    h("div", { class: "progress-head" },
      h("span", { class: "bignum", style: "font-size:22px" }, fmtMoney(base.spent), h("small", {}, ` / ${fmtMoney(base.budget)} TL`)),
      h("span", { class: "opt-sub" }, extra > 0 ? `Bu kuponla %${Math.round(withK.ratio * 100)}` : `%${Math.round(base.ratio * 100)}`)),
    h("div", { class: "budget-bar", role: "img", "aria-label": `Bütçenin %${Math.round(base.ratio * 100)}'i kullanıldı${extra > 0 ? `, bu kuponla %${Math.round(withK.ratio * 100)}` : ""}` },
      h("span", { class: "fill-text", style: `left:0;width:${p0 * 100}%` }),
      extra > 0 ? h("span", { class: level === "over" ? "fill-bad" : "fill-warn", style: `left:${p0 * 100}%;width:${Math.max(0, p1 - p0) * 100}%` }) : null),
    level !== "ok" ? h("span", { class: level === "over" ? "bad-t" : "warn-t", style: "font-size:12px;font-weight:600" },
      level === "over" ? `Bu kuponla bütçeyi ${tl(-withK.left)} aşıyorsun.` : `Bu kuponla bütçenin %${Math.round(withK.ratio * 100)}'ine geliyorsun.`)
      : h("span", { class: "opt-sub" }, `Kalan ${tl(withK.left)}.`)));
}
const fmtMoney = (x) => new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 2 }).format(x);
const DEP_TEXT = "Bu seçimler birbirine bağlı, birlikte oynamak riski çeşitlendirmez.";
function viewKupon(root) {
  const render = () => { const y = window.scrollY; viewKupon(root); window.scrollTo(0, y); };
  syncPreviewLegs();
  const legs = state.kupon;
  const kids = [kuponHead("mine")];
  const bb = budgetBanner();
  if (bb) kids.push(bb);
  if (!legs.length) {
    kids.push(padCard(h("p", { style: "font-weight:600" }, "Kuponun boş."),
      h("p", { class: "opt-sub" }, "Önerilen kuponlardan birini alabilir ya da Bugün'deki maçların detayından seçim ekleyebilirsin."),
      h("div", { class: "btn-row" }, h("a", { class: "btn secondary", href: "#/kupon/oneri" }, "Önerilenlere bak"),
        h("a", { class: "btn", href: "#/" }, "Bugün'e git"))));
    root.replaceChildren(...kids, note());
    return;
  }
  const total = legs.reduce((a, l) => a * (legPrice(l) || 1), 1);
  const probs = legs.map((l) => l.prob);
  const totalProb = probs.every((p) => p != null) ? probs.reduce((a, p) => a * p, 1) : null;
  // ön görünüm seçiminin olasılığı aynı iddaa oranından: değer hesabı anlamsız (hep marj kadar eksi)
  const totalEV = legs.some((l) => l.preview) ? null : Iddaa.couponEV(legs.map((l) => ({ prob: l.prob, price: legPrice(l) })));
  const unverified = legs.filter((l) => !legVerified(l)).length;
  const anyModel = legs.some(legModel);
  const dep = Iddaa.dependentLegs(legs); // §34 aynı maçtan seçimler: birbirine bağlı
  const late = [...new Set(legs.filter((l) => new Date(l.kickoff) <= new Date()).map((l) => l.match))];

  const kleft = [], kright = [];
  kleft.push(sec("Seçimler", card(legs.map((l) => {
    const ist = IDDAA_STATUS_TEXT[legIddaa(l.matchId, l.key, l.kickoff)]; // §35
    const lab = legVerified(l) && !l.preview ? evText(Iddaa.expectedValue(l.prob, legPrice(l)), legModel(l)) : null;
    return h("div", { class: "kleg row" },
      h("div", { class: "info" }, h("span", { class: "pick" }, l.pick),
        h("span", { class: "meta" }, `${l.match} · ${fmtShortWhen(l.kickoff)}`),
        liveLegLine(l),
        ist ? h("span", { class: "meta bad-t", style: "font-weight:600" }, `Uyarı: ${ist}`) : null,
        h("span", { class: "meta" }, `Olasılık ${pct(l.prob)}${legModel(l) ? " (model)" : ""}`,
          l.preview ? [" ", badge("iddaa'dan", "pre", "xs")] : null, " · ",
          l.preview && legVerified(l) ? h("span", { class: "muted" }, "kaba tahmin, değer hesaplanmaz")
          : lab ? h("span", { class: lab.band === "value" ? "good-t" : lab.band === "low" ? "bad-t" : null, style: "font-weight:600" }, lab.text)
            : h("span", { class: "warn-t", style: "font-weight:600" }, l.fair ? "Adil oran — iddaa oranını yaz" : "Yurtdışı oran — iddaa oranını yaz"))),
      h("label", {}, h("span", { class: "sr" }, `${l.pick} iddaa oranı`),
        h("input", { type: "text", inputmode: "decimal", autocomplete: "off", enterkeyhint: "done", class: lab && lab.band === "value" ? "inp good" : "inp",
          value: odds(legPrice(l)),
          onchange: (ev) => {
            const t = ev.target.value.trim();
            const v = Iddaa.parseOdds(t);
            if (!t) setIddaa(l.matchId, l.kickoff, l.key, null); // boş: iddaa oranı silinir, eklendiği oran geri gelir
            else if (v != null) setIddaa(l.matchId, l.kickoff, l.key, v);
            else toast("Oran 1'den büyük bir sayı olmalı (1,85 ya da 1.85)");
            render();
          } })),
      h("button", { type: "button", class: "rm", "aria-label": `${l.pick} seçimini kaldır`,
        onclick: () => { state.kupon = state.kupon.filter((x) => x.key !== l.key); saveKupon(); render(); } }, removeIcon()));
  })), h("p", { class: "sec-note" }, "Oranlar iddaa'da gördüğün değerler; maç detayıyla ortak. Kutuyu boşaltırsan otomatik çekilen iddaa oranına, o da yoksa seçimin eklendiği orana döner.")));
  if (dep.length) kleft.push(h("div", { class: "alert warn", role: "status" },
    h("p", {}, h("b", {}, DEP_TEXT)),
    h("ul", { class: "dep-list" }, dep.map((g) => h("li", {}, `${legs[g[0]].match}: ${g.map((i) => legs[i].pick).join(" + ")}`))),
    h("p", {}, "Bahis siteleri aynı maçtan birden fazla seçimi kabul etmeyebilir.")));
  if (late.length) kleft.push(h("p", { class: "alert warn" }, h("b", {}, "Başlamış maç: "), late.join(", ")));

  const evLab = totalEV == null ? null : evText(totalEV, anyModel);
  const evCls = !evLab || anyModel ? "" : evLab.band === "value" ? "good-t" : evLab.band === "low" ? "bad-t" : "";
  let stakeText = String(state.stake).replace(".", ",");
  const payout = h("b", {}, `${fmtMoney(Math.round(state.stake * total * 100) / 100)} TL`);
  kright.push(h("div", { class: "card pad" },
    h("div", { class: "sum3" },
      h("div", {}, h("small", {}, "Toplam oran"), h("span", { class: "num" }, odds(total))),
      h("div", {}, h("small", {}, "Tutma ihtimali"), h("span", { class: "num" }, totalProb == null ? "–" : `%${fmtDec(totalProb * 100)}`)),
      h("div", {}, h("small", {}, "Beklenen değer"), h("span", { class: `num ${evCls}` }, totalEV == null ? "–" : Iddaa.formatPct(totalEV)),
        dep.length ? h("small", {}, "seçimler bağımsız sayıldı")
          : evLab ? h("small", { class: evCls || null }, anyModel ? Iddaa.MODEL_LABEL : Iddaa.BAND_NAMES[evLab.band]) : null)),
    unverified ? h("p", { class: "opt-sub" }, `${unverified} seçimde iddaa oranı yok; toplam oran ve beklenen değer o seçimlerde yurtdışı ya da adil oranla hesaplandı.`) : null,
    h("p", { class: "opt-sub" }, "Tutma ihtimali ve beklenen değer (Π olasılık × Π oran − 1) maçların bağımsız olduğu varsayımıyla."),
    legs.some((l) => l.preview) ? h("p", { class: "opt-sub" }, badge("iddaa'dan", "pre", "xs"),
      " Bazı seçimlerde olasılık iddaa oranlarından kaba tahmin (marjı yüksek), beklenen değer hesaplanmaz. Piyasa oranı gelince kendiliğinden güncellenir (diğer liglerde piyasa oranı yok, kaba tahmin kalır).") : null,
    h("div", { class: "hr" }),
    h("label", { class: "stake-row" }, h("span", {}, "Tutar"),
      h("span", { class: "inwrap" }, h("input", { type: "text", inputmode: "decimal", autocomplete: "off", enterkeyhint: "done", class: "inp wide",
        value: stakeText, "aria-label": "Tutar (TL)",
        oninput: (ev) => { stakeText = ev.target.value; const v = parseNum(stakeText); if (v > 0) payout.textContent = `${fmtMoney(Math.round(v * total * 100) / 100)} TL`; },
        onchange: (ev) => {
          const v = parseNum(ev.target.value);
          if (v > 0) state.stake = v; else toast("Tutar sıfırdan büyük olmalı");
          render();
        } }), "TL")),
    h("div", { class: "line-kv" }, h("span", {}, "Olası kazanç"), payout),
    h("button", { type: "button", class: state.playing ? "btn block" : "btn primary block", "aria-expanded": state.playing,
      onclick: () => { state.playing = !state.playing; state.playDraft = null; render(); } }, state.playing ? "Vazgeç" : "Oynadım"),
    state.playing && dep.length ? h("p", { class: "alert warn" }, DEP_TEXT) : null,
    state.playing ? playForm(legs, render) : null,
    h("div", { class: "btn-row" },
      h("a", { class: "btn sm", href: shareLink(legs, total, totalProb), target: "_blank", rel: "noopener" }, "WhatsApp'ta paylaş"),
      h("button", { type: "button", class: "btn sm danger", onclick: () => { state.kupon = []; state.playing = false; saveKupon(); render(); } }, "Kuponu temizle"))));
  kright.push(budgetSection(state.stake));
  kids.push(twoCol(kleft, kright));
  root.replaceChildren(...kids, note());
}
/* "Oynadım": tutar + kupon tipi (otomatik dolar, değiştirilebilir) → geçmişe kayıt. */
function playForm(legs, render) {
  const draft = state.playDraft || (state.playDraft = { stake: String(state.stake).replace(".", ","), type: History.detectType(legs),
    missing: legs.filter((l) => !legVerified(l)).map((l) => l.key) }); // form açılırken iddaa oranı olmayanlar
  const stakeVal = () => parseNum(draft.stake);
  const preview = h("div", {});
  const showBudget = () => {
    const v = stakeVal();
    preview.replaceChildren(...[budgetBanner(v > 0 ? v : 0)].filter(Boolean));
  };
  const missingLegs = legs.filter((l) => draft.missing.includes(l.key));
  const left = legs.filter((l) => !legVerified(l)).length;
  const form = h("form", { class: "play", onsubmit: (ev) => {
    ev.preventDefault();
    const v = stakeVal();
    if (!(v > 0) || !Number.isFinite(v)) { toast("Tutar sıfırdan büyük olmalı"); return; }
    const resolved = legs.map((l) => {
      const ok = legVerified(l);
      return { ...l, price: legPrice(l), fair: !ok && !!l.fair, verified: ok };
    });
    const c = History.makeCoupon(resolved, v, draft.type);
    History.applyResults({ coupons: [c] }, (DATA && DATA.results) || []);
    state.history.coupons.unshift(c);
    if (!saveHistory()) { state.history.coupons.shift(); return; }
    state.kupon = []; state.playing = false; state.playDraft = null; saveKupon();
    toast(c.unverified ? "Kupon kaydedildi — oran doğrulanmadı" : "Kupon geçmişe kaydedildi");
    location.hash = `#/gecmis/${encodeURIComponent(c.id)}`;
  } },
    h("h3", {}, "Oynadığın kuponu kaydet"),
    h("label", { class: "stake-row" }, h("span", {}, "Yatırılan tutar"),
      h("span", { class: "inwrap" }, h("input", { type: "text", inputmode: "decimal", autocomplete: "off", class: "inp wide", value: draft.stake, required: true,
        "aria-label": "Yatırılan tutar (TL)", oninput: (ev) => { draft.stake = ev.target.value; showBudget(); } }), "TL")),
    h("label", { class: "stake-row" }, h("span", {}, "Kupon tipi"),
      h("select", { class: "inp", "aria-label": "Kupon tipi", onchange: (ev) => { draft.type = ev.target.value; } },
        History.TYPES.map((t) => h("option", { value: t, selected: t === draft.type }, History.TYPE_NAMES[t])))),
    missingLegs.length ? h("div", { class: "card", style: "background:var(--surface-2)" },
      h("p", { class: "sec-h", style: "margin:12px 14px 4px" }, "iddaa oranını gir"),
      missingLegs.map((l) => h("label", { class: "kleg row", style: "grid-template-columns:minmax(0,1fr) 72px" },
        h("span", { class: "info" }, h("span", { class: "pick" }, l.pick), h("span", { class: "meta" }, l.match),
          legVerified(l) ? h("span", { class: "meta good-t" }, "✓ iddaa oranı girildi")
            : h("span", { class: "meta" }, `${l.fair ? "Adil" : "Yurtdışı"} oran ${odds(l.price)}`)),
        h("input", { type: "text", inputmode: "decimal", autocomplete: "off", class: "inp", placeholder: odds(l.price),
          value: legVerified(l) ? odds(legPrice(l)) : "", "aria-label": `${l.pick} iddaa oranı`,
          onchange: (ev) => {
            const t = ev.target.value.trim();
            const val = Iddaa.parseOdds(t);
            if (!t) setIddaa(l.matchId, l.kickoff, l.key, null);
            else if (val != null) setIddaa(l.matchId, l.kickoff, l.key, val);
            else { toast("Oran 1'den büyük bir sayı olmalı (1,85 ya da 1.85)"); return; }
            render();
          } })))) : null,
    left ? h("p", { class: "alert warn" }, `${left} seçimin iddaa oranı girilmedi. Böyle kaydedersen kupon "oran doğrulanmadı" olarak `,
      "işaretlenir; kazanç yurtdışı ya da adil orana göre hesaplanır.") : null,
    preview,
    h("p", { class: "opt-sub" }, "Tutar sadece bu cihazda saklanır; siteye ya da başka bir yere gönderilmez."),
    h("button", { type: "submit", class: "btn primary block" }, "Kaydet"));
  showBudget();
  return form;
}
function shareLink(legs, total, totalProb) {
  const lines = ["Kuponum (Maç Analiz)", ...legs.map((l) => `• ${l.pick} — ${l.match} @${odds(legPrice(l))}`
    + `${legVerified(l) ? "" : l.fair ? " (adil)" : " (yurtdışı)"}`),
    `Toplam oran: ${odds(total)}  Tutma ihtimali: ${pct(totalProb)}`];
  return `https://wa.me/?text=${encodeURIComponent(lines.join("\n"))}`;
}
/* Önerilenler: günün Düşük risk / Riskli / Market fişi kuponları (eski "Kuponlar" sekmesi). */
function viewSuggest(root) {
  const render = () => { const y = window.scrollY; viewSuggest(root); window.scrollTo(0, y); };
  if (state.sport === "minor") { state.sport = "football"; state.day = firstDay(); } // oran yok → kupon yok
  const day = days()[state.day];
  const chip = (sp, lab) => h("button", { type: "button", class: "chip", "aria-pressed": state.sport === sp,
    onclick: () => { if (state.sport !== sp) { state.sport = sp; state.day = firstDay(); state.builderRes = null; render(); } } }, lab);
  const dayRender = () => { state.builderRes = null; render(); };
  const kids = [kuponHead("suggest"),
    h("p", { class: "lede", style: "margin:-8px 6px 0" }, [state.sport === "basketball" ? "Basketbol" : "Futbol", day ? dayName(day, state.sport) : null,
      iddaaStamp()].filter(Boolean).join(" · ")),
    h("div", { class: "chips", role: "group", "aria-label": "Spor ve gün" }, chip("football", "Futbol"), chip("basketball", "Basketbol"),
      days().length > 1 ? [h("span", { class: "chip-sep", "aria-hidden": "true" }), ...dayChipList(dayRender)] : null)];
  const warn = oddsWarning();
  if (warn) kids.push(warn);
  kids.push(h("div", { class: "cgrid" }, h("div", { class: "pcol" }, KINDS.map(([kind, title, desc]) => couponCard(day, kind, title, desc, render))),
    builderCard(day, render)));
  root.replaceChildren(...kids.filter(Boolean));
}
/* §35 Önerilen kupon iddaa'ya göre yeniden kurulur (Coupons.build); §40 "Başka öner": aynı kuralın sıradaki kombinasyonları
   (Coupons.suggestions, en fazla 4). iddaa verisi yoksa ya da bülten bu günü açmadıysa yurtdışı oranlarla. */
const NOTE_NONE = "iddaa oranları yok; yurtdışı oranlarla kuruldu, bazı seçenekler iddaa'da kapalı olabilir.";
const NOTE_NOTYET = "iddaa henüz bu günü açmadı; kupon yurtdışı oranlarla kuruldu.";
function couponNotes(r, kind, n) {
  if (r.mode === "none") return [NOTE_NONE];
  if (r.mode === "notyet") return [NOTE_NOTYET];
  const out = [];
  if (r.closed) out.push(`Önerideki ${r.closed} seçim iddaa'da kapalı ya da yok; ${r.replaced ? `yerine ${r.replaced} yedek aday girdi` : "yedek aday kalmadı"}.`);
  else if (r.replaced) out.push(`iddaa oranlarıyla ${r.replaced} seçim değişti.`);
  if (r.unmatched) out.push(`${r.unmatched} maç iddaa bülteninde eşleşmedi.`);
  if (r.short && n) out.push(`Kurala uyan yeterli seçim kalmadı; kupon ${n} maçla (kural en az ${DATA.coupon_limits[kind].min}).`);
  if (r.legs.some((l) => l.src === "yurtdışı")) out.push("Bazı maçları iddaa henüz açmadı; onlarda yurtdışı oran.");
  return out;
}
/* Kupon seçim satırları + Oran / Tutma / Değer. r: {legs: [{match, key, prob, price, src}], total_odds, total_prob}. */
function couponBody(r) {
  const legs = r.legs.map((leg) => {
    const ref = byId.get(leg.match);
    const o = ref && legOption(ref.match, leg.key, leg.preview);
    if (!o) return null;
    return h("div", { class: "cl" },
      h("div", { class: "info" }, h("span", { class: "pick" }, o.pick),
        h("span", { class: "meta" }, `${fmtTime(ref.match.kickoff)} · ${matchLabel(ref.match)} · ${pct(leg.prob)}`,
          o.preview ? [" ", badge("iddaa'dan", "pre", "xs")] : null),
        started(ref.match) ? h("span", { class: "meta warn-t", style: "font-weight:600" }, "Başladı") : null),
      h("div", { class: "r" }, h("b", {}, odds(leg.price)),
        h("small", { class: leg.src === "yurtdışı" ? "src warn-t" : "src" }, leg.src === "elle" ? "iddaa (elle)" : leg.src)));
  }).filter(Boolean);
  // ön görünüm seçimi: olasılık aynı iddaa oranından, değer hesaplanmaz
  const pre = r.legs.some((l) => { const ref = byId.get(l.match), o = ref && legOption(ref.match, l.key, l.preview); return !!(o && o.preview); });
  const ev = r.legs.length && !pre && r.legs.every((l) => l.src !== "yurtdışı") ? Iddaa.couponEV(r.legs) : null;
  const evLab = ev == null ? null : evText(ev, false);
  const evCls = !evLab ? "" : evLab.band === "value" ? "good-t" : "bad-t";
  return { n: legs.length, els: [h("div", { class: "legs" }, legs),
    h("div", { class: "sum3" },
      h("div", {}, h("small", {}, "Toplam oran"), h("span", { class: "num" }, odds(r.total_odds))),
      h("div", {}, h("small", {}, "Tutma"), h("span", { class: "num" }, pct(r.total_prob))),
      h("div", {}, h("small", {}, "Değer"), ev == null ? h("span", { class: "num muted", title: pre ? "iddaa'dan kaba tahminli seçim var" : "iddaa oranı olmayan seçim var" }, "–")
        : h("span", { class: `num ${evCls}` }, Iddaa.formatPct(ev))))] };
}
function couponButtons(onAdd, n, i, onNext) {
  return h("div", { class: "btn-row" },
    h("button", { type: "button", class: "btn primary", onclick: onAdd }, "Kuponuma ekle"),
    h("button", { type: "button", class: "btn ghost", disabled: n < 2, onclick: onNext,
      "aria-label": n < 2 ? "Başka öneri yok" : `Başka öner (sonraki: ${(i + 1) % n + 1}/${n})` }, n < 2 ? "Başka öneri yok" : "↻ Başka öner"));
}
function couponCard(day, kind, title, desc, render) {
  const c = day && day.coupons[kind];
  const lim = DATA.coupon_limits && DATA.coupon_limits[kind];
  const head = h("div", { class: "chead" }, h("h3", {}, title), h("span", { class: "cdesc" }, desc));
  const rule = lim ? `seçim başına en az %${Math.round(lim.min_prob * 100)} olasılık${lim.target ? `, toplam oran ${lim.target[0]}–${lim.target[1]}` : ""}` : "";
  const why = (text) => h("section", { class: "card pad coupon-card", "aria-label": title }, head, h("p", { class: "ctitle" }, "Kurala uyan seçim yok."),
    h("p", { class: "vnote" }, text, " Daha esnek bir kupon için aşağıdan kendin oluştur."));
  if (!c) return why(`Bu gün kurala (${rule}) uyan maç yok.`);
  const sug = Coupons.suggestions(kind, c, DATA.coupon_limits, { ...iddaaCtx(state.sport), dayStart: dayStartMs(day, state.sport) });
  const key = `${state.sport}|${day.date}|${kind}`;
  const idxs = state.sugIdx || (state.sugIdx = {});
  const i = (idxs[key] || 0) % sug.length, r = sug[i];
  const body = couponBody(r);
  if (!body.n) {
    const notes = couponNotes(r, kind, 0);
    return why(`${notes.length ? `${notes.join(" ")} ` : ""}iddaa'da kurala (${rule}) uyan seçim kalmadı.`);
  }
  // Sonraki öneriler aynı kuralın kombinasyonları; ilk öneri sunucunun kuralı olduğu için daha iyi çıkabilirler (Düşük risk: tutma
  // olasılığı, Riskli: olasılık × oran ile kıyas)
  // §40: öneriler değere göre sıralı (en iyisi önce); sunucunun kuponu listede "sunucu önerisi" etiketiyle. Değişim notları
  // (kapalı seçim, yedek aday) sadece sunucu önerisine ait.
  const notes = r.server ? couponNotes(r, kind, body.n) : couponNotes(r, kind, body.n).filter((x) => x.startsWith("Bazı maçları"));
  const meta = sug.length > 1 || r.server ? h("p", { class: "cmeta" }, `Öneri ${i + 1}/${sug.length}`,
    i > 0 ? ` · ${Coupons.rankNote(kind, r, sug[0])}` : sug.length > 1 ? " · en iyi değer" : "",
    r.server ? [" ", badge("sunucu önerisi", "plain", "xs")] : null) : null;
  return h("section", { class: "card pad coupon-card", "aria-label": title }, head, meta,
    notes.length ? h("div", { class: "alert warn", role: "status" }, notes.map((x) => h("p", {}, x))) : null,
    ...body.els,
    couponButtons(() => addCoupon(r, kind), sug.length, i, () => { idxs[key] = i + 1; render(); }));
}

/* ---------- §40 kendi kuponunu oluştur (ayarlar macanaliz.olustur.v1) ---------- */
const BUILDER_STORE = "macanaliz.olustur.v1";
function loadBuilder() { try { return Coupons.parseBuilder(localStorage.getItem(BUILDER_STORE)); } catch { return Coupons.builderDefaults(); } }
function saveBuilder(s) { try { localStorage.setItem(BUILDER_STORE, Coupons.serializeBuilder(s)); } catch { /* kayıt yoksa bu oturumda kalır */ } }
const BUILDER_MARKET_NAMES = { h2h: "Maç sonucu", double_chance: "Çifte şans", totals: "Alt/Üst", btts: "KG", team_goals: "Takım golü",
  goal_range: "Toplam gol", handicap: "Handikaplı MS", half: "İlk yarı", corners: "Korner", nba: "Basketbol" }; // §51 "nba" anahtarı Euroleague'i de kapsar
const SIDE_GROUP = { team_totals_home: "team_goals", team_totals_away: "team_goals", goal_range: "goal_range", handicap3: "handicap", // §49
  ht_h2h: "half", ht_totals: "half", htft: "half" }; // §50
/* Oluşturucu adayları: seçili günün futbol maçları + (NBA seçiliyse) aynı günün NBA gecesi. Başlamış, biten, diğer lig,
   kupona eklenemeyen, iddaa'da kapalı/bültende olmayan seçenek girmez. Oran iddaa, yoksa yurtdışı (çifte şansta sadece iddaa). */
function builderEntries(day, s) {
  const off = dayOffset(day, state.sport);
  const fd = (DATA.football || []).find((d) => dayOffset(d, "football") === off);
  const nd = (DATA.basketball || []).find((d) => dayOffset(d, "basketball") === off);
  const out = [];
  const add = (m, groupOf, list) => {
    if (isDone(m) || started(m) || (isMinor(m) && !(list && list.length && list[0].preview))) return; // diğer lig: sadece iddaa'dan kaba
    for (const o of list || optsOf(m)) {
      const g = groupOf(o);
      if (!g || !o.addable) continue;
      const st = legIddaa(m.id, o.key, m.kickoff);
      if (st === "closed" || st === "absent") continue;
      const ip = iddaaOf(m.id, o.key), price = ip ?? o.price;
      if (price == null) continue;
      out.push({ match: m.id, key: o.key, group: g, prob: o.prob, price, src: ip != null ? Iddaa.source(state.iddaa, m.id, o.key) || "iddaa" : "yurtdışı",
        derived: isDerived(o), kickoff: Date.parse(m.kickoff), idx: out.length, ...(o.preview ? { preview: true } : {}) });
    }
  };
  if (fd) for (const m of fd.matches) add(m, (o) => (["h2h", "double_chance", "totals", "btts"].includes(o.market) ? o.market : null));
  if (fd && s.markets.includes("corners")) for (const m of fd.matches) add(m, () => "corners", cornerOpts(m)); // §41 Coupons.custom sadece iddaa oranlıyı alır
  if (fd) for (const m of fd.matches) add(m, (o) => SIDE_GROUP[o.market] || null, sideOpts(m)); // §49 sadece doğrudan oranlılar
  if (nd && s.markets.includes("nba")) for (const m of nd.matches) add(m, (o) => (["h2h", "spreads", "totals"].includes(o.market) ? "nba" : null));
  // ön görünüm (piyasa oranı gelmemiş maç): iddaa'dan kaba olasılık, aynı pazar grupları; sonuçta "iddaa'dan" etiketi
  const preGroup = (o) => (["h2h", "double_chance", "totals", "btts"].includes(o.market) ? o.market : o.market === "corners_totals" ? "corners" : SIDE_GROUP[o.market] || null);
  if (fd) for (const m of fd.matches) { const pv = previewOpts(m); if (pv.length) add(m, preGroup, pv); }
  if (nd && s.markets.includes("nba")) for (const m of nd.matches) { const pv = previewOpts(m); if (pv.length) add(m, () => "nba", pv); }
  // diğer ligler (2026-12-04): aynı günün maçları, sadece iddaa'dan kaba olasılıkla (kendi model oluşturucuya girmez)
  const md = (DATA.minor || []).find((d) => dayOffset(d, "minor") === off);
  if (md) for (const m of md.matches) { const pv = previewOpts(m); if (pv.length) add(m, preGroup, pv); }
  return out;
}
function builderCard(day, render) {
  const s = loadBuilder();
  const set = (patch) => { Object.assign(s, patch); saveBuilder(s); state.builderRes = null; render(); };
  const numIn = (label, val, onSet, mode) => h("label", { class: "bin" }, h("span", {}, label),
    h("input", { type: "text", inputmode: mode || "decimal", autocomplete: "off", class: "inp", value: String(val).replace(".", ","),
      onchange: (ev) => { const v = parseNum(ev.target.value); if (Number.isFinite(v) && v > 0) onSet(v); else { toast("Geçerli bir sayı yaz"); render(); } } }));
  const pair = (title, a, b) => h("div", { class: "bfield" }, h("p", { class: "blabel" }, title), h("div", { class: "bpair" }, a, h("span", { class: "muted", "aria-hidden": "true" }, "–"), b));
  const stepper = h("div", { class: "bstep" },
    h("button", { type: "button", class: "btn sm ghost", "aria-label": "Olasılığı 5 puan azalt", disabled: s.minProb <= 0.1 + 1e-9,
      onclick: () => set({ minProb: Math.round((s.minProb - 0.05) * 100) / 100 }) }, "−"),
    h("b", { "aria-live": "polite" }, `%${Math.round(s.minProb * 100)}`),
    h("button", { type: "button", class: "btn sm ghost", "aria-label": "Olasılığı 5 puan artır", disabled: s.minProb >= Coupons.BUILDER_MAX_PROB - 1e-9,
      onclick: () => set({ minProb: Math.round((s.minProb + 0.05) * 100) / 100 }) }, "＋"));
  const markets = h("div", { class: "bchips", role: "group", "aria-label": "Pazarlar" }, Coupons.BUILDER_MARKETS.map((k) =>
    h("button", { type: "button", class: "chip", "aria-pressed": s.markets.includes(k),
      onclick: () => set({ markets: s.markets.includes(k) ? s.markets.filter((x) => x !== k) : [...s.markets, k] }) }, BUILDER_MARKET_NAMES[k])));
  const res = state.builderRes;
  let out = null;
  if (res) {
    if (!res.list.length) out = h("div", { class: "bres", role: "status" }, h("p", { class: "ctitle" }, "Kupon çıkmadı."), h("p", { class: "vnote" }, res.reason));
    else {
      const i = res.i % res.list.length, c = res.list[i];
      const r = { legs: c.legs, total_odds: c.total_odds, total_prob: c.total_prob };
      out = h("div", { class: "bres coupon-card", role: "status" },
        i > 0 ? h("p", { class: "vnote" }, `Öneri ${i + 1}/${res.list.length} · ${Coupons.rankNote("risky", c, res.list[0])}.`) : null,
        ...couponBody(r).els,
        c.legs.some((l) => l.src === "yurtdışı") ? h("p", { class: "vnote" }, "Bazı seçimlerde iddaa oranı yok; yurtdışı oranla hesaplandı.") : null,
        c.legs.some((l) => { const ref = byId.get(l.match), o = ref && legOption(ref.match, l.key, l.preview); return !!(o && o.preview); }) ? h("p", { class: "vnote" }, "“iddaa'dan” işaretli seçimlerde piyasa oranı yok (henüz gelmedi ya da diğer lig); olasılık iddaa oranlarından kaba tahmin (marjı yüksek).") : null,
        couponButtons(() => addCoupon(r, "own"), res.list.length, i, () => { res.i = i + 1; render(); }));
    }
  }
  return h("section", { class: "card pad builder", "aria-label": "Kendi kuponunu oluştur" },
    h("div", {}, h("h3", { class: "btitle" }, "Kendi kuponunu oluştur"), h("p", { class: "vnote" }, "Kuralları sen koy, site en iyi kombinasyonu bulsun.")),
    pair("Toplam oran", numIn("en az", s.minOdds.toFixed(2), (v) => set({ minOdds: v })), numIn("en çok", s.maxOdds.toFixed(2), (v) => set({ maxOdds: v }))),
    pair("Maç sayısı", numIn("en az", s.min, (v) => set({ min: Math.min(6, Math.max(1, Math.round(v))) }), "numeric"),
      numIn("en çok", s.max, (v) => set({ max: Math.min(6, Math.max(1, Math.round(v))) }), "numeric")),
    h("div", { class: "bfield bline" }, h("p", { class: "blabel" }, "Seçim başına en az olasılık"), stepper),
    h("div", { class: "bfield" }, h("p", { class: "blabel" }, "Pazarlar"), markets),
    h("label", { class: "bcheck" }, h("span", {}, "Sadece iddaa'da artı değerli seçimler"),
      h("input", { type: "checkbox", checked: s.onlyValue, onchange: (ev) => set({ onlyValue: ev.target.checked }) })),
    h("label", { class: "bcheck" }, h("span", {}, "iddaa oranı olmayanları da kullan", h("small", { class: "muted" }, " (yurtdışı oranla)")),
      h("input", { type: "checkbox", checked: s.allowForeign, onchange: (ev) => set({ allowForeign: ev.target.checked }) })),
    h("button", { type: "button", class: "btn primary block", disabled: !day, onclick: () => {
      const r = Coupons.custom(builderEntries(day, s), s);
      state.builderRes = { ...r, i: 0 };
      render();
    } }, "Kupon oluştur"),
    out,
    h("p", { class: "vnote" }, "Ayarlar bu telefonda kalır. En fazla 6 maç; maç başına tek seçim, türetilmiş KG ve iddaa'da kapalı seçenekler girmez; iddaa oranı olmayan seçim sadece anahtar açıkken girer."));
}

/* ---------- görünüm: Geçmiş (§27) ---------- */
const STATUS = { won: ["Tuttu", "good"], lost: ["Yattı", "bad"], void: ["İade", "plain"], pending: ["Bekliyor", "muted"] };
const RESULT_NAMES = { won: "Tuttu", lost: "Yattı", void: "İade" };
const statusBadge = (st) => badge(STATUS[st][0], STATUS[st][1]);
/* §37 canlı skor: seçim ve kupon durumu. Resmi/elle sonuç her zaman önce (History.settle). */
const dash = (sc) => String(sc).replace("-", "–");
const liveWord = (v) => (v.state === "ended" ? (v.certain ? "Bitti (geçici)" : "Muhtemelen bitti") : v.state === "ht" ? v.label : `Canlı ${v.label}`);
const LIVE_RES = { won: ["Tutuyor", "Tuttu", "good"], lost: ["Yatıyor", "Yattı", "bad"], void: ["İade", "İade", "plain"] };
function liveLegBadge(ls) {
  if (!ls) return null;
  const [now, done, cls] = LIVE_RES[ls.result];
  return badge(ls.decided ? `${done}${ls.provisional ? (ls.certain ? " (geçici)" : " (muhtemel)") : ""}` : now, cls, "xs");
}
/* Seçimin canlı satırı (Kuponum, Geçmiş): rozet + dakika/skor; maç canlı değilse null. */
function liveLegLine(l) {
  const v = liveOf(l.matchId);
  if (!v || l.manual || l.status) return null;
  return h("span", { class: "meta live-line" }, liveLegBadge(Live.legState(l.key, v)), " ", Live.legText(l.key, v));
}
/* Kupon rozeti: sonuçlanmış (geçici/muhtemel işaretli) ya da bekleyen kuponda canlı özet. */
function couponBadge(c, r) {
  if (r.status !== "pending") {
    const [txt, cls] = STATUS[r.status];
    return badge(r.provisional ? `${txt} (${r.probable ? "muhtemel" : "geçici"})` : txt, cls);
  }
  const states = c.legs.map((l) => (l.manual || l.status ? null : Live.legState(l.key, liveOf(l.matchId))));
  const now = Live.couponNow(states);
  if (now.now === "lost") return badge("Şu an yatıyor", "bad");
  if (now.now === "won") return badge("Şu an tutuyor", "good");
  if (now.now === "partial") return badge(`${now.ok}/${now.total} seçim tutuyor`, "plain");
  return statusBadge("pending");
}
const rate = (x) => (x == null ? "–" : `%${Math.round(x * 100)}`);
const signedTL = (x) => `${x > 0 ? "+" : x < 0 ? "−" : ""}${fmtMoney(Math.abs(Math.round(x * 100) / 100))} TL`;
const netCls = (x) => (x > 0 ? "good-t" : x < 0 ? "bad-t" : null);
const netText = (x) => h("b", { class: netCls(x) }, signedTL(x));
const manualNeeded = (c) => c.legs.some((l) => History.needsManual(l)
  || (History.legResult(l) === null && Date.now() - new Date(l.kickoff).getTime() > 7 * 86400 * 1000));
const fmtDay = (iso) => new Intl.DateTimeFormat("tr-TR", { timeZone: TZ, day: "numeric", month: "short" }).format(new Date(iso));
/* Son yedek zamanı (sadece bu cihazda, "Son yedek: …" yazısı için). */
const BSTORE = "macanaliz.yedek.v1";
function summaryCard(s, cal) {
  const decided = s.won + s.lost;
  return h("div", { class: "card pad lg" },
    h("div", {}, h("span", { class: "opt-sub" }, "Net sonuç"),
      h("div", { class: `net-big ${netCls(s.net) || ""}` }, signedTL(s.net))),
    h("div", { class: "sum3" },
      h("div", {}, h("small", {}, "Yatırılan"), h("span", { class: "plain" }, `${fmtMoney(s.staked)} TL`)),
      h("div", {}, h("small", {}, "Dönen"), h("span", { class: "plain" }, `${fmtMoney(s.returned)} TL`)),
      h("div", {}, h("small", {}, "Tutan"), h("span", { class: "plain" }, `${s.won} / ${decided}`))),
    cal.n ? h("div", { class: "rate-grid" },
      h("span", { class: "lbl" }, "Gerçekleşen"),
      h("div", { class: "track", "aria-hidden": "true" }, h("span", { class: "fill-text", style: `width:${cal.actualRate * 100}%` })),
      h("span", { class: "val" }, rate(cal.actualRate)),
      h("span", { class: "lbl" }, "Modelin beklediği"),
      h("div", { class: "track", "aria-hidden": "true" }, h("span", { class: "fill-market", style: `width:${cal.expectedRate * 100}%` })),
      h("span", { class: "val", style: "color:var(--muted);font-weight:400" }, rate(cal.expectedRate))) : null,
    h("p", { class: "opt-sub" }, `${s.won} tuttu, ${s.lost} yattı${s.void ? `, ${s.void} iade` : ""}`,
      s.pending ? ` · ${s.pending} kupon bekliyor (${tl(s.pendingStaked)}; net sonuca katılmaz)` : "",
      cal.n ? `. Tutma oranı ${cal.n} sonuçlanan kuponda, oynadığın andaki model ihtimaliyle karşılaştırılıyor.` : ""),
    cal.n ? h("details", { class: "more", style: "margin:0" }, h("summary", {}, "Tahmin ve gerçek ayrıntısı"),
      h("table", { class: "ttable" },
        h("thead", {}, h("tr", {}, ["Model ihtimali", "Kupon", "Tahmin", "Gerçek"].map((c) => h("th", {}, c)))),
        h("tbody", {}, cal.bins.map((b) => h("tr", {}, h("td", {}, `%${Math.round(b.lo * 100)}–${Math.round(b.hi * 100)}`),
          h("td", {}, b.n), h("td", {}, rate(b.pred)), h("td", {}, rate(b.obs)))))),
      h("p", { style: "margin-top:8px" }, cal.n < 30 ? `Sadece ${cal.n} kupon var; bu kadar az kuponda fark büyük ölçüde şanstır.`
        : "Elle girilen iddaa oranları değil, kuponu oynadığın andaki model ihtimali karşılaştırılır. İade seçimler sayılmaz.")) : null);
}
function typeRows(coupons) {
  const rows = History.byType(coupons).filter((r) => r.count);
  return card(rows.map((r) => h("div", { class: "trow row" }, h("span", { class: "nm" }, r.name),
    h("span", { class: "hit" }, `${r.won} / ${r.won + r.lost}`), h("span", { class: `net ${netCls(r.net) || ""}` }, signedTL(r.net)))));
}
function couponRow(c) {
  const r = History.settle(c);
  const manual = r.status === "pending" && manualNeeded(c);
  const net = r.status === "won" ? netText(r.payout - c.stake) : r.status === "lost" ? netText(-c.stake)
    : r.status === "void" ? h("b", {}, `${fmtMoney(r.payout)} TL iade`)
    : h("b", { class: "muted" }, `${fmtMoney(Math.round(c.stake * c.totalOdds * 100) / 100)} TL olası`);
  return h("a", { class: "hrow row", href: `#/gecmis/${encodeURIComponent(c.id)}` },
    h("div", { class: "info" },
      h("span", { class: "ttl" }, History.TYPE_NAMES[c.type] || c.type, c.unverified ? badge("Oran doğrulanmadı", "warn", "xs") : null),
      h("span", { class: "meta" }, `${fmtDay(c.playedAt)} · ${c.legs.length} seçim · oran ${odds(c.totalOdds)} · ${fmtMoney(c.stake)} TL`)),
    h("div", { class: "r" }, manual ? badge("Elle sonuçlandır", "warn") : couponBadge(c, r), net),
    h("span", { class: "chev" }, icon("chev", 16, 2.2)));
}
/* §40 yedekle / yedekten yükle (Ayarlar > Kayıtlar). */
function backupKit(render) {
  const file = h("input", { type: "file", accept: ".json,application/json", hidden: true, onchange: async (ev) => {
    const f = ev.target.files && ev.target.files[0];
    ev.target.value = "";
    if (!f) return;
    if (f.size > 5 * 1024 * 1024) { state.histMsg = { bad: true, text: "Dosya çok büyük; Maç Analiz yedeği değil." }; render(); return; }
    let text = "";
    try { text = await f.text(); } catch { state.histMsg = { bad: true, text: "Dosya okunamadı." }; render(); return; }
    const r = History.parseStore(text);
    if (!r.ok) { state.histMsg = { bad: true, text: `${r.error} Mevcut geçmişin değişmedi.` }; render(); return; }
    const before = state.history;
    const m = History.mergeStores(state.history, r.store);
    state.history = m.store;
    if (!saveHistory()) { state.history = before; state.histMsg = { bad: true, text: "Kaydedilemedi; mevcut geçmişin değişmedi." }; render(); return; }
    applyResults();
    state.historyError = null;
    // §44 fiyat avı takibi (yedekte varsa): aynı birleştirme, mevcut kayıt silinmez
    const hi = Hunt.fromBackup(text);
    let huntText = "";
    if (hi) {
      const hm = Hunt.merge(state.hunt, hi);
      state.hunt = hm.store;
      saveHunt();
      huntSync();
      huntText = ` Fiyat avı: ${hm.added} yeni kayıt${hm.updated ? `, ${hm.updated} güncellendi` : ""}.`;
    }
    state.histMsg = { bad: false, text: `Yedek yüklendi: ${m.added} yeni kupon${m.updated ? `, ${m.updated} güncellendi` : ""}. Mevcut kuponların silinmedi.${huntText}` };
    render();
  } });
  const download = () => {
    try {
      const text = JSON.stringify(Hunt.toBackup(JSON.parse(History.serialize(state.history)), state.hunt), null, 1);
      const blob = new Blob([text], { type: "application/json" });
      const a = h("a", { href: URL.createObjectURL(blob), download: `macanaliz-gecmis-${new Date().toISOString().slice(0, 10)}.json` });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      try { localStorage.setItem(BSTORE, new Date().toISOString()); } catch { /* yok sayılır */ }
      render();
    } catch { toast("Yedek dosyası oluşturulamadı"); }
  };
  return { file, download };
}
/* Yayın damgası: index.html'deki app.js?v=<damga> (yerelde "dev"). */
const APP_VERSION = (() => {
  const s = document.querySelector('script[src*="app.js"]');
  const m = s && /[?&]v=([^&]+)/.exec(s.getAttribute("src") || "");
  return m ? m[1] : "dev";
})();
function srow(title, sub, control, subCls) {
  return h("div", { class: "srow row" }, h("div", { class: "stxt" }, h("span", { class: "st" }, title),
    sub ? h("small", { class: subCls || null }, sub) : null), control);
}
const sswitch = (label, on, onChange) => h("input", { type: "checkbox", class: "switch", role: "switch", "aria-label": label,
  checked: on, onchange: (ev) => onChange(ev.target.checked) });
function viewSettings(root) {
  const render = () => { const y = window.scrollY; viewSettings(root); window.scrollTo(0, y); };
  const kit = backupKit(render);
  const auto = iddaaAutoOn(), st = loadIddaaStatus(), fx = st.football || {}, bx = st.basketball || {};
  const last = [fx.lastOk, bx.lastOk].filter(Boolean).sort().pop();
  const err = [fx.error, bx.error].find(Boolean);
  const feedSub = !auto ? "Kapalı; oranları maç detayında elle girebilirsin" : last
    ? `Son: ${fmtStamp(last)} · ${fx.matched || 0} futbol, ${bx.matched || 0} NBA maçı` : "Henüz çekim yok";
  const b = History.budgetState(state.history, new Date());
  const budgetIn = h("span", { class: "sbudget" },
    h("input", { type: "text", inputmode: "decimal", autocomplete: "off", enterkeyhint: "done", class: "inp", "aria-label": "Aylık bütçe (TL)",
      placeholder: "yok", value: state.history.budget ? String(state.history.budget).replace(".", ",") : "",
      onchange: (ev) => {
        const t = ev.target.value.trim(), v = parseNum(t);
        if (!t) { state.history.budget = null; saveHistory(); toast("Bütçe kaldırıldı"); render(); return; }
        if (!(v > 0) || !Number.isFinite(v)) { toast("Bütçe sıfırdan büyük olmalı"); render(); return; }
        state.history.budget = Math.round(v * 100) / 100;
        if (saveHistory()) toast("Bütçe kaydedildi");
        render();
      } }), h("span", { class: "muted" }, "TL"));
  const bk = Decide.backupState((() => { try { return localStorage.getItem(BSTORE); } catch { return null; } })(), Date.now());
  const upd = h("button", { type: "button", class: "slink row upd", "aria-live": "polite", onclick: async (ev) => {
    const btn = ev.currentTarget, out = btn.querySelector(".upd-st");
    btn.disabled = true;
    out.textContent = "Denetleniyor…";
    const r = await updateApp();
    out.textContent = UPDATE_TEXT[r];
    if (r !== "activating") btn.disabled = false;
  } }, h("span", {}, "Uygulamayı güncelle"), h("span", { class: "upd-st muted" }));
  const stamp = (sp) => (DATA.odds_updated && DATA.odds_updated[sp] ? fmtDateTime(DATA.odds_updated[sp]) : "yok");
  const tech = () => [
    sec("Kaynaklar", padCard(
      h("div", { class: "kv" }, h("span", {}, "Futbol oranları (son yazım)"), h("b", {}, stamp("football"))),
      h("div", { class: "kv" }, h("span", {}, "NBA oranları (son yazım)"), h("b", {}, stamp("basketball"))),
      DATA.minor_info ? h("div", { class: "kv" }, h("span", {}, "Diğer ligler programı"),
        h("b", {}, DATA.minor_info.fixtures_updated ? fmtDateTime(DATA.minor_info.fixtures_updated) : "yok")) : null,
      quotaLine())),
    iddaaFeedSection(render, true), liveSection(render, true), minorNote(), note()];
  root.replaceChildren(...[
    h("div", { class: "topnav" }, backLink(state.settingsFrom || "#/", "Geri")),
    h("header", { class: "hd tight" }, h("h1", { class: "title" }, "Ayarlar")),
    state.histMsg ? h("p", { class: state.histMsg.bad ? "alert bad" : "alert good", role: "status" }, state.histMsg.text) : null,
    sec("Veri", card(
      srow("iddaa oranlarını otomatik çek", feedSub, sswitch("iddaa oranlarını otomatik çek", auto,
        (on) => { setIddaaAutoOn(on); if (on) refreshIddaaFeed(true).then(render); render(); })),
      err && auto ? h("p", { class: "serr bad-t" }, `Son hata: ${err}`) : null,
      srow("Canlı skor", "Sayfa açıkken, en fazla 45 sn'de bir", sswitch("Canlı skor", liveOn(), (on) => { setLiveOn(on); render(); })),
      h("button", { type: "button", class: "slink row", disabled: !auto || feedBusy, onclick: async (ev) => {
        ev.currentTarget.disabled = true;
        await refreshIddaaFeed(true);
        render();
      } }, "Oranları şimdi çek"))),
    sec("Kupon", card(srow("Aylık bütçe", b ? `Bu ay ${fmtMoney(b.spent)} / ${fmtMoney(b.budget)} TL (%${Math.round(b.ratio * 100)})` : "Aşınca Geçmiş'te uyarı çıkar", budgetIn))),
    sec("Görünüm", card(srow("Tema", null, segmented("Tema", [["system", "Sistem"], ["dark", "Koyu"], ["light", "Açık"]], loadTheme(),
      (v) => { setTheme(v); render(); }, "sm")))),
    sec("Kayıtlar", card(
      h("button", { type: "button", class: "slink row two", disabled: !state.history.coupons.length, onclick: kit.download },
        h("span", { class: "st" }, "Yedekle"), h("small", { class: bk.warn ? "warn-t" : null }, `Son yedek: ${bk.text}`)),
      h("button", { type: "button", class: "slink row plain", onclick: () => kit.file.click() }, "Yedekten yükle"),
      upd), kit.file,
    h("p", { class: "sec-note" }, "Kuponların ve fiyat avı takibin sadece bu telefonda durur; tarayıcı verisi silinirse kaybolur. Yedek ikisini de içerir; yedekten yükleme mevcut kayıtları silmez, birleştirir.")),
    h("div", { class: "accs" }, acc("Teknik bilgi", "Kaynaklar, kotalar, eşleşme, canlı skor kodları", tech)),
    h("p", { class: "foot" }, `Sürüm ${Decide.versionText(APP_VERSION)} · Site yayını ${fmtStamp(DATA.generated_at)}`),
  ].filter(Boolean));
}
/* Geçmiş üst özeti: net, kupon, tuttu %, bütçe çubuğu. */
function monthCard(shown) {
  const s = History.summarize(shown), decided = s.won + s.lost;
  const b = History.budgetState(state.history, new Date());
  const cell = (lab, val, cls) => h("div", {}, h("small", {}, lab), h("b", { class: cls || null }, val));
  return h("section", { class: "card pad hsum", "aria-label": "Özet" },
    h("div", { class: "hsum3" }, cell("Net", signedTL(s.net), netCls(s.net)), cell("Kupon", String(shown.length)),
      cell("Tuttu", decided ? `%${Math.round((s.won / decided) * 100)}` : "–")),
    b ? h("div", { class: "hbudget" }, h("div", { class: "kv" }, h("span", {}, "Aylık bütçe"), h("b", {}, `${fmtMoney(b.spent)} / ${fmtMoney(b.budget)} TL`)),
      h("div", { class: "track", role: "img", "aria-label": `Bütçenin %${Math.round(b.ratio * 100)}'i harcandı` },
        h("span", { class: b.ratio >= 0.8 ? "fill-warn" : "fill-model", style: `width:${Math.min(100, b.ratio * 100)}%` })))
      : h("p", { class: "vnote" }, "Aylık bütçe yok · ", h("a", { class: "lnk", href: "#/ayarlar" }, "Ayarlar'dan koy")),
    s.pending ? h("p", { class: "vnote" }, `${s.pending} kupon sonuç bekliyor (${tl(s.pendingStaked)}; nete katılmaz).`) : null);
}
/* Oynanan kupon (canlı): seçim başına skor · dakika ya da durum. */
function liveCouponCard(c) {
  const r = History.settle(c);
  const leg = (l) => {
    const line = liveLegLine(l), st = Date.parse(l.kickoff) <= Date.now();
    return h("div", { class: "lleg" }, h("div", { class: "info" }, h("b", {}, l.pick), h("span", { class: "meta" }, l.match)),
      h("div", { class: "r" }, line || (st ? h("span", { class: "meta" }, l.status === "finished" && l.score ? `Bitti · ${dash(l.score)}` : "Başladı")
        : [h("b", {}, fmtTime(l.kickoff)), h("small", { class: "meta" }, "Başlamadı")])));
  };
  return h("section", { class: "card pad lcoupon", "aria-label": `${Decide.legsName(c.legs.length)} kupon` },
    h("a", { class: "lhead", href: `#/gecmis/${encodeURIComponent(c.id)}` },
      h("b", {}, `${Decide.legsName(c.legs.length)} kupon · ${fmtMoney(c.stake)} TL · oran ${odds(c.totalOdds)}`), couponBadge(c, r)),
    c.legs.map(leg));
}
function viewHistory(root) {
  const render = () => { const y = window.scrollY; viewHistory(root); window.scrollTo(0, y); };
  applyResults();
  const all = [...state.history.coupons];
  const mk = History.monthKey(new Date().toISOString());
  const monthName = cap1(MONTHS_UP(new Date()));
  const period = state.hperiod || "month";
  const shown = period === "all" ? all : all.filter((c) => History.monthKey(c.playedAt) === mk);
  const kids = [screenHead("Geçmiş", segmented("Dönem", [["month", monthName], ["all", "Tüm zamanlar"]], period,
    (v) => { state.hperiod = v; render(); }))];
  if (state.historyError) kids.push(h("p", { class: "alert bad", role: "alert" }, state.historyError));
  const bb = budgetBanner();
  if (bb) kids.push(bb);
  if (!all.length) {
    kids.push(padCard(h("p", { class: "ctitle" }, "Henüz oynadığın kupon yok."),
      h("p", { class: "vnote" }, "Kupon sekmesinde kuponu kurup \"Oynadım\"a bas; burada net sonuç, canlı durum ve sonuçlar çıkar.")));
    root.replaceChildren(...kids.filter(Boolean));
    return;
  }
  const sp = Decide.splitCoupons(all, History.settle, Date.now()); // canlı ve bekleyenler dönemden bağımsız
  const done = sp.done.filter((c) => shown.includes(c));
  const left = [shown.length ? monthCard(shown) : padCard(h("p", { class: "muted" }, `${monthName} ayında oynanan kupon yok.`))];
  if (sp.live.length) left.push(sec("Oynanıyor · canlı", sp.live.map(liveCouponCard)));
  if (sp.waiting.length) left.push(sec("Bekleyenler", card(sp.waiting.map(couponRow))));
  const right = [sec("Sonuçlananlar", done.length ? card(done.map(couponRow)) : padCard(h("p", { class: "muted" }, "Bu dönemde sonuçlanan kupon yok.")))];
  if (shown.length) {
    right.push(h("div", { class: "accs" }, acc("Kupon türüne göre döküm", "tür, tutma, net ve model beklentisi",
      () => [typeRows(shown), summaryCard(History.summarize(shown), History.calibration(shown))])));
  }
  const unv = shown.filter((c) => c.unverified).length;
  const notes = [];
  if (shown.some((c) => History.settle(c).provisional)) notes.push("Geçici sonuçlar (iddaa canlı skoru) dahil; resmi sonuç sabah gelince o geçerli olur.");
  if (unv) notes.push(`${unv} kupon iddaa oranı girilmeden kaydedildi ("Oran doğrulanmadı").`);
  notes.push("Resmi sonuçlar maçtan sonraki sabah gelir; ertelenen, uzatmaya giden ya da verisi olmayan maçlar elle sonuçlandırılır.");
  kids.push(twoCol(left, right), h("p", { class: "foot" }, notes.join(" ")));
  root.replaceChildren(...kids.filter(Boolean));
}
/* §50 ilk yarı seçimi: devre skoru (resmi ya da devre arasında görülen) + gerekiyorsa maç skoru; devre skoru yoksa bekler. */
function halfStatusText(l, b) {
  const res = b ? History.legFromScore(l.key, b.score, b.ht) : null;
  const sc = b && b.score && History.parseKey(l.key).market === "htft" ? ` · MS ${dash(b.score)}` : "";
  if (l.manual) return `Elle: ${RESULT_NAMES[l.manual]}${res && b.official ? ` (otomatik: ${RESULT_NAMES[res]}, İY ${b.ht})` : ""}`;
  if (b && b.ht) {
    const tail = res ? ` → ${RESULT_NAMES[res]}${b.official ? "" : " (geçici)"}` : " · maç sonucu bekleniyor";
    return `İY ${dash(b.ht)}${sc}${b.official ? "" : " (iddaa / geçici)"}${tail}${b.official || !res ? "" : " · resmi sonuç bekleniyor"}`;
  }
  if (l.status === "postponed") return "Ertelendi — iddaa kuralına göre elle sonuçlandır";
  if (l.status === "cancelled") return "İptal — iddaa kuralına göre elle sonuçlandır";
  if (l.status === "finished" || l.status === "aet") return `Skor ${l.score} · devre skoru bekleniyor (gelmezse elle sonuçlandır)`;
  return new Date(l.kickoff) <= new Date() ? "Sonuç bekleniyor" : "Oynanmadı";
}
function legStatusText(l) {
  if (History.isHalf(l.key)) return halfStatusText(l, History.legBasis(l));
  // §41 korner seçimi korner sayısıyla sonuçlanır (History.legBasis): metin de gol skorunu değil korneri yazar
  const b = History.legBasis(l), corner = !!b && b.kind === "corners", what = corner ? "korner" : "skor";
  const auto = b && b.official && b.score != null ? History.legFromScore(l.key, b.score) : null;
  if (l.manual) return `Elle: ${RESULT_NAMES[l.manual]}${auto ? ` (otomatik: ${RESULT_NAMES[auto]}, ${what} ${b.score})` : ""}`;
  if (l.status === "finished" && (!corner || b.official)) return `${corner ? "Korner" : "Skor"} ${b.score} → ${auto ? RESULT_NAMES[auto] : "sonuçlandırılamadı"}`;
  if (l.status === "postponed") return "Ertelendi — iddaa kuralına göre elle sonuçlandır";
  if (l.status === "cancelled") return "İptal — iddaa kuralına göre elle sonuçlandır";
  if (l.status === "aet") return `Uzatmaya gitti (${l.score}) — 90 dakika sonucuna göre elle sonuçlandır`;
  if (History.legProvisional(l)) { // §37 iddaa canlı skoru (korner seçiminde canlı korner)
    const res = RESULT_NAMES[History.legFromScore(l.key, b.score)];
    return `${l.prov.certain ? `Bitti · ${what} ${dash(b.score)}` : `Muhtemelen bitti · son ${what} ${dash(b.score)}`} (iddaa) → `
      + `${res} (${l.prov.certain ? "geçici" : "muhtemel"}) · resmi sonuç bekleniyor`;
  }
  if (corner && l.status === "finished") return `Skor ${l.score} · korner sonucu bekleniyor`;
  return new Date(l.kickoff) <= new Date() ? "Sonuç bekleniyor" : "Oynanmadı";
}
function viewHistoryDetail(root, id) {
  const render = () => { const y = window.scrollY; viewHistoryDetail(root, id); window.scrollTo(0, y); };
  applyResults();
  const c = state.history.coupons.find((x) => x.id === id);
  const top = h("div", { class: "topnav" }, backLink("#/gecmis", "Geçmiş"));
  if (!c) { root.replaceChildren(top, h("p", { class: "empty" }, "Kupon bulunamadı.")); return; }
  const r = History.settle(c);
  const touch = () => { c.updatedAt = new Date().toISOString(); saveHistory(); render(); };
  const choice = (l, val, label) => h("button", { type: "button", "aria-pressed": (l.manual || null) === val,
    onclick: () => { l.manual = val; touch(); } }, label);
  const net = r.payout == null ? null : r.payout - c.stake;
  root.replaceChildren(...[top,
    h("header", { class: "hd tight", style: "padding-top:4px" }, h("h1", { class: "title" }, "Oynanan kupon"),
      h("div", { class: "title-row" }, h("span", { class: "lede" }, fmtDateTime(c.playedAt)), couponBadge(c, r))),
    r.provisional ? h("p", { class: "alert warn" }, h("b", {}, r.probable ? "Muhtemel sonuç: " : "Geçici sonuç: "),
      r.probable ? "bir maç iddaa'da bitiş kodu görülmeden listeden düştü; son skora göre sonuçlandı. " : "iddaa'nın canlı skoruna göre. ",
      "Resmi sonuç sabah gelince o geçerli olur.") : null,
    c.unverified ? h("p", { class: "alert warn" }, h("b", {}, "Oran doğrulanmadı: "),
      "bazı seçimlerin iddaa oranı girilmeden kaydedildi; oran ve kazanç yurtdışı ya da adil orana göre.") : null,
    h("div", { class: "card pad" },
      h("div", { class: "sum3" },
        h("div", {}, h("small", {}, "Toplam oran"), h("span", { class: "num" }, odds(c.totalOdds))),
        h("div", {}, h("small", {}, "Tutma ihtimali"), h("span", { class: "num" }, pct(c.totalProb))),
        h("div", {}, h("small", {}, "Net"), h("span", { class: `num ${net == null ? "" : netCls(net) || ""}` }, net == null ? "–" : signedTL(net)))),
      h("div", { class: "hr" }),
      h("div", { class: "line-kv" }, h("span", {}, "Yatırılan"), h("b", {}, tl(c.stake))),
      h("div", { class: "line-kv" }, h("span", {}, "Dönen"), h("b", {}, r.payout == null ? "–" : tl(r.payout))),
      r.status === "won" && r.odds !== c.totalOdds ? h("p", { class: "opt-sub" }, `İade seçimler oran 1 sayıldı: geçerli oran ${odds(r.odds)}.`) : null,
      h("label", { class: "stake-row" }, h("span", {}, "Kupon tipi"),
        h("select", { class: "inp", onchange: (ev) => { c.type = ev.target.value; touch(); } },
          History.TYPES.map((t) => h("option", { value: t, selected: t === c.type }, History.TYPE_NAMES[t]))))),
    sec("Seçimler", card(c.legs.map((l) => h("div", { class: "hleg row" },
      h("div", { class: "info" }, h("span", { class: "pick" }, l.pick),
        h("span", { class: "meta" }, `${l.match} · ${fmtDateTime(l.kickoff)}`),
        h("span", { class: "meta" }, `Oran ${odds(l.price)}${l.fair ? " (adil)" : ""}${l.verified === false ? " (doğrulanmadı)" : ""} · olasılık ${pct(l.prob)}`),
        h("span", { class: History.needsManual(l) ? "meta warn-t" : "meta", style: History.needsManual(l) ? "font-weight:600" : null }, legStatusText(l)),
        History.legProvisional(l) ? null : liveLegLine(l)),
      h("div", { class: "seg sm", role: "group", "aria-label": `${l.pick} sonucu` },
        choice(l, null, "Otomatik"), choice(l, "won", "Tuttu"), choice(l, "lost", "Yattı"), choice(l, "void", "İade"))))),
      h("p", { class: "sec-note" }, "\"Otomatik\" maç skoruna göre sonuçlandırır; elle seçtiğin sonuç her zaman önce gelir. ",
        "Bir seçim yatınca kupon yatar; İade seçilen maçın oranı 1 sayılır.")),
    h("button", { type: "button", class: "btn danger block", onclick: () => {
      if (!confirm("Bu kupon geçmişten silinsin mi? Geri alınamaz (yedeğin yoksa).")) return;
      state.history.coupons = state.history.coupons.filter((x) => x.id !== c.id);
      if (saveHistory()) { toast("Kupon silindi"); location.hash = "#/gecmis"; }
    } }, "Kuponu sil")].filter(Boolean)); // null çocuk "null" metni olarak yazılmasın
}

/* ---------- görünüm: Performans ---------- */
const brier = (x) => (x == null ? "–" : Number(x).toFixed(3).replace(".", ","));
const brier4 = (x) => (x == null ? "–" : Number(x).toFixed(4).replace(".", ","));
const fmtInt = (x) => Number(x).toLocaleString("tr-TR");
/* Kalibrasyon grafiği (TASARIM.md: köşegen kesikli, model çizgisi vurgu, nokta boyutu maç sayısıyla). */
function calibrationChart(bins, label) {
  const X = (v) => 40 + v * 240, Y = (v) => 260 - v * 240;
  const used = bins.filter((b) => b.n > 0 && b.pred != null && b.obs != null);
  const maxN = Math.max(1, ...used.map((b) => b.n));
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const last = used[used.length - 1];
  return svg("svg", { viewBox: "0 0 330 290", class: "calib", role: "img", "aria-label": label },
    ticks.slice(1).map((t) => svg("line", { x1: 40, x2: 300, y1: Y(t), y2: Y(t), class: "grid" })),
    svg("line", { x1: 40, x2: 300, y1: 260, y2: 260, class: "axis" }),
    svg("line", { x1: X(0), y1: Y(0), x2: X(1), y2: Y(1), class: "diag" }),
    used.length > 1 ? svg("polyline", { points: used.map((b) => `${X(b.pred).toFixed(1)},${Y(b.obs).toFixed(1)}`).join(" "), class: "path" }) : null,
    used.map((b) => svg("circle", { cx: X(b.pred).toFixed(1), cy: Y(b.obs).toFixed(1), r: (3.5 + 3.5 * Math.sqrt(b.n / maxN)).toFixed(1), class: "dot" },
      svg("title", {}, `Tahmin ${pct(b.pred)}, gerçekleşen ${pct(b.obs)} (${fmtInt(b.n)} olay)`))),
    ticks.map((t) => [
      svg("text", { x: X(t), y: 278, class: "tick", "text-anchor": "middle" }, Math.round(t * 100)),
      svg("text", { x: 32, y: Y(t) + 4, class: "tick", "text-anchor": "end" }, Math.round(t * 100))]),
    last ? svg("text", { x: Math.min(X(last.pred) + 10, 290), y: Math.max(Y(last.obs) - 6, 34), class: "lab", "text-anchor": X(last.pred) + 10 > 260 ? "end" : "start" }, "model") : null,
    svg("text", { x: 236, y: 14, class: "lab m" }, "kusursuz"));
}
/* Kalibrasyon için tek cümle: en yüksek olasılık diliminde model ne dedi, ne oldu. */
function calibLead(bins) {
  const total = bins.reduce((a, b) => a + (b.n || 0), 0);
  const used = bins.filter((b) => b.n >= 30 && b.pred != null && b.obs != null);
  const top = used[used.length - 1];
  if (total < 300 || !top) return h("p", { class: "lead" }, `Henüz az veri (${fmtInt(total)} olay): noktalar büyük ölçüde şansa bağlı.`);
  const d = top.obs - top.pred;
  const head = d > 0.03 ? "Model favorileri hafife alıyor: " : d < -0.03 ? "Model favorileri abartıyor: " : "Yüksek olasılıklarda tahminler dürüst: ";
  return h("p", { class: "lead" }, head, h("b", {}, pct(top.pred)), " dediği seçenekler ", h("b", {}, pct(top.obs)), " tuttu.");
}
function liveRow(name, n, goal, unit, cap) {
  const p = goal ? Math.min(1, n / goal) : 0;
  return h("div", { class: "live row" },
    h("div", { class: "lt" }, h("span", {}, name), h("b", {}, fmtInt(n), h("small", {}, ` / ${fmtInt(goal)} ${unit}`))),
    h("div", { class: "track", role: "img", "aria-label": `${fmtInt(n)} / ${fmtInt(goal)} ${unit}` },
      h("span", { class: "fill-model", style: `width:${p * 100}%;min-width:6px` })),
    h("span", { class: "cap" }, cap));
}
/* §40 Performans: üç soru kartı ("Değerli kazandırıyor mu?", "Model piyasadan iyi mi?", "Favori ne sıklıkla kazandı?"), son maçlar;
   Brier tabloları, kalibrasyon, geçmiş test, NBA ve diğer ligler "Teknik ayrıntı"da. */
function qCard(question, title, big, bigCls, ...body) {
  return h("section", { class: "card pad pq", "aria-label": question }, h("p", { class: "pq-q" }, question),
    title || big != null ? h("div", { class: "pq-head" }, title ? h("h2", {}, title) : null, big != null ? h("b", { class: `pq-big ${bigCls || ""}` }, big) : null) : null,
    ...body);
}
function viewPerformance(root) {
  const render = () => { const y = window.scrollY; viewPerformance(root); window.scrollTo(0, y); };
  const p = DATA.performance, bl = DATA.blend, nb = DATA.performance_nba, v = DATA.value;
  const kids = [h("header", { class: "hd tight" }, h("h1", { class: "title" }, "Performans"), h("p", { class: "lede" }, "Site ne kadar işe yarıyor?"))];
  const vq = Decide.valueQuestion(v && v.tracking);
  const left = [vq ? qCard("Değerli seçenekler kazandırıyor mu?", vq.title, vq.big, vq.good ? "good-t" : "bad-t", h("p", { class: "vnote" }, vq.text),
    h("p", { class: "vnote" }, "Bu sayı kapanan model listesinin eski kayıtları (futbol 29 Kasım, NBA 3 Aralık'ta gölgeye alındı)."),
    huntLine("football"), huntLine("basketball"))
    : qCard("Değerli seçenekler kazandırıyor mu?", "Henüz belli değil", null, null, h("p", { class: "vnote" }, "Henüz sonuçlanmış Değerli seçeneği yok."),
      huntLine("football"), huntLine("basketball"))];
  const mq = Decide.modelQuestion(bl, nb && nb.blend);
  if (mq) {
    left.push(qCard("Model piyasadan iyi mi?", mq.title, null, null,
      mq.rows.map((r) => h("div", { class: "pq-row" },
        h("div", { class: "kv" }, h("b", {}, r.name), h("span", { class: "muted" }, `${fmtInt(r.n)} / ${fmtInt(r.goal)} maç${r.text ? ` · ${r.text}` : ""}`)),
        h("div", { class: "track", role: "img", "aria-label": `${r.name}: ${r.n} / ${r.goal} maç` },
          h("span", { class: "fill-model", style: `width:${Math.max(2, Math.min(100, (r.n / r.goal) * 100))}%` })))),
      h("p", { class: "vnote" }, mq.note)));
  }
  const fq = Decide.favoriteQuestion(p);
  if (fq) left.push(qCard("Favori ne sıklıkla kazandı?", null, null, null,
    h("div", { class: "pq-head" }, h("span", { class: "vnote" }, fq.text), h("b", { class: "pq-big" }, fq.big))));
  const recent = (p && p.recent) || [];
  const rrow = (r) => {
    const vt = r.verdict && Decide.VERDICT_TEXT[r.verdict];
    const pm = r.p_actual_model, pk = r.p_actual_market;
    return h("a", { class: "prow row", href: matchHref(r.id) },
      h("div", { class: "info" }, h("b", {}, `${r.home} – ${r.away}`),
        h("span", { class: "meta" }, `${dash(r.score)}${pm != null ? ` · model ${pct(pm)}` : ""}${pk != null ? `, piyasa ${pct(pk)}` : ""}`)),
      vt ? h("span", { class: `pv ${vt[1]}-t` }, vt[0]) : null);
  };
  const right = [];
  if (recent.length) {
    right.push(sec("Son maçlar", card(recent.slice(0, 4).map(rrow),
      recent.length > 4 ? h("details", { class: "more pmore" }, h("summary", {}, `${recent.length - 4} maç daha`), recent.slice(4).map(rrow)) : null),
    h("p", { class: "sec-note" }, "Yüzde: gerçekleşen sonuca maç öncesi verilen olasılık; kim daha yüksek verdiyse o haklı.")));
  }
  const tech = () => {
    const live = [];
    if (p) live.push(liveRow("Futbol tahminleri", p.n || 0, p.min_reliable || 30, "maç",
      p.n ? `Favori tuttu ${pct(p.favorite_hit)}.` : "Maçlar bittikçe son tahminler gerçek sonuçla karşılaştırılır."));
    if (v && v.tracking) live.push(liveRow("Değerli takibi", v.tracking.settled, v.min_reliable, "seçenek", `${v.min_reliable} sonuçlanmış seçenekten sonra güvenilir.`));
    for (const sp of ["football", "basketball"]) {
      const x = v && v.shadow && v.shadow[sp];
      if (x) live.push(liveRow(`Gölge ölçüm · ${SHADOW_NAME[sp]}`, x.settled, v.shadow.min_n, "seçim",
        x.ready ? "Karar zamanı: aşağıdaki tabloya bak." : `${v.shadow.min_n} sonuçlanmış seçimde listeye geri alma kararı.`));
    }
    return [live.length ? sec("Canlı ölçüm", card(live)) : null, shadowSection(v && v.shadow, "football"), shadowSection(v && v.shadow, "basketball"),
      ...(p && p.n ? liveFootball(p) : []), ...backtestFootball(),
      calibrationSection(render), ...(nb ? nbaPerf(nb) : []), ...minorPerf(), note()];
  };
  right.push(h("div", { class: "accs" }, acc("Teknik ayrıntı", "Brier tabloları, kalibrasyon, geçmiş test, sakatlık denemesi", tech, !!state.perfTech, (o) => { state.perfTech = o; })));
  kids.push(twoCol(left, right));
  root.replaceChildren(...kids.filter(Boolean));
}
/* §44 Performans kartında fiyat avı satırı (bu cihaz, iddaa oranıyla; sunucu toplamına katılmaz). */
function huntLine(sport) {
  const sp = sport === "basketball" ? "basketball" : "football", name = sp === "basketball" ? "basketbol" : "futbol";
  const s = Hunt.summary(state.hunt, sp);
  if (!s || !s.settled) return h("p", { class: "vnote" }, `iddaa fiyat avı (${name}, bu cihaz): henüz sonuçlanmış seçim yok.`);
  return h("p", { class: "vnote" }, `iddaa fiyat avı (${name}, bu cihaz, iddaa oranıyla; üstteki sayıya katılmaz): ${s.settled} seçim, `,
    `tuttu ${rate(s.hit_rate)} (piyasa ${rate(s.market_expected)} bekliyordu), birim kazanç `,
    h("b", { class: s.roi > 0 ? "good-t" : "bad-t" }, signedPct(s.roi)), ".",
    (s.scopes || []).filter((x) => x.settled).map((x) => ` ${x.name}: ${x.settled} seçim, ${signedPct(x.roi)}.`));
}
/* Gölge ölçüm (spor bazında): Değerli'den çıkan model kuralı (§44 futbol MS / KG, §46 NBA MS / handikap), listede
   gösterilmeden yayında kaydedilir. data.json value.shadow = {min_n, football: {...} | null, basketball: {...} | null}. */
const SHADOW_NAME = { football: "futbol MS, KG", basketball: "NBA MS, handikap" };
function shadowSection(all, sport) {
  const sh = all && all[sport];
  if (!sh) return null;
  const gap = (g) => (g ? `${g[0] >= 0 ? "+" : "−"}${fmtDec(Math.abs(g[0]) * 100, 1)} ± ${fmtDec(g[1] * 100, 1)}` : "–");
  const rows = [["Tümü", sh], ...(sh.europe ? [["Avrupa kupaları", sh.europe], ["Ligler", sh.leagues]] : []), ...(sh.groups || []).map((g) => [g.group, g])];
  return sec(`Gölge ölçüm · ${SHADOW_NAME[sport]} (${sh.settled} / ${all.min_n})`, padCard(
    h("div", { class: "scroll-x" }, h("table", { class: "ttable" },
      h("thead", {}, h("tr", {}, ["", "Sonuç", "Tuttu", "Piyasa", "Kazanç", "İsabet − piyasa"].map((c) => h("th", {}, c)))),
      h("tbody", {}, rows.map(([name, x]) => h("tr", {}, h("td", {}, name), h("td", {}, x.settled), h("td", {}, rate(x.hit_rate)),
        h("td", {}, rate(x.market_expected)), h("td", {}, signedPct(x.roi)), h("td", {}, gap(x.gap))))))),
    h("p", { class: "sec-note" }, `Model − piyasa ≥ 4 puan kuralı ${SHADOW_NAME[sport]} için artık listede gösterilmiyor (geçmiş testte piyasayı geçmedi); `,
      "her yayında aynı kuralla kaydedilip ölçülüyor. Kazanç listeye girdiği andaki yurtdışı en iyi oranla",
      sport === "basketball" ? "; aynı maçın MS ve handikabı tek küme sayılır (standart hata maç bazında). " : ". ",
      `${all.min_n} sonuçlanmış seçimde isabet − piyasa, standart hatasından büyük ve kazanç artıysa listeye geri almak düşünülür.`)));
}
/* Canlı futbol: pazar bazında Brier (sitede gösterilen / kendi model / kıyas), son maçlar. */
function liveFootball(p) {
  const out = [];
  const hasModel = p.markets.some((m) => m.model_n > 0);
  out.push(sec(`Futbol · canlı (${p.n} maç)`, card(h("div", { class: "vtable", style: "padding:12px 14px" },
    h("span", {}, "Brier"), h("span", {}, "Sitede"), h("span", {}, hasModel ? "Model" : ""), h("span", {}, "Kıyas"),
    p.markets.flatMap((m) => [h("span", { class: "r" }, m.name),
      h("span", { class: m.brier != null && m.brier < m.baseline ? "r good-t" : "r", style: "font-weight:600" }, brier(m.brier)),
      h("span", {}, hasModel ? brier(m.model_brier) : ""), h("span", {}, brier(m.baseline))]))),
  h("p", { class: "sec-note" }, `${fmtDate(p.from)} – ${fmtDate(p.to)}. Brier: tahmin ile sonuç arasındaki farkın karesi; düşük daha iyi. `,
    "Kıyas: hiçbir bilgi olmadan tahmin (1X2'de her sonuca %33, diğerlerinde %50); kıyastan düşük (yeşil) tahminler işe yarıyor.")));
  const inj = p.injury;
  if (inj && inj.n) {
    out.push(h("p", { class: "foot" }, `Sakatlık düzeltmesi (deneme): ${inj.n} maçta kendi model Brier ${brier(inj.model_brier)}, eksik oyuncularla `,
      `${brier(inj.injury_brier)}. `, inj.proven ? "Düzeltme işe yarıyor."
        : `Kanıt için en az ${inj.min_n} maçta farkın standart hatasından büyük olması gerekiyor; o zamana kadar olasılıklara katılmaz.`));
  }
  const lvl = Decide.levelNote(p.goal_level);
  if (lvl) out.push(h("p", { class: "foot" }, lvl));
  if (p.recent && p.recent.length) {
    const WHO = { model: "Model haklı", market: "Piyasa haklı", equal: "Eşit" };
    out.push(sec("Son maçlar", card(
      h("div", { class: "recent-row kr head row", "aria-hidden": "true" }, h("span", {}, "MAÇ"), h("span", { class: "c" }, "SKOR"),
        h("span", { class: "c" }, "MODEL"), h("span", { class: "c" }, "KİM")),
      p.recent.map((r) => h("div", { class: "recent-row kr row", role: "group", "aria-label": `${r.home} – ${r.away} ${r.score}. `
          + (r.model_hit == null ? "Model yok." : `Model ${r.model_hit ? "bildi" : "bilemedi"}.`)
          + (r.verdict ? ` ${WHO[r.verdict]}: gerçekleşen sonuca model ${pct(r.p_actual_model)}, piyasa ${pct(r.p_actual_market)}.` : "") },
        h("span", { class: "m", "aria-hidden": "true" }, h("span", {}, `${r.home} – ${r.away}`), h("small", {}, fmtDate(r.kickoff))),
        h("span", { class: "c sc", "aria-hidden": "true" }, r.score),
        h("span", { class: "c", "aria-hidden": "true" }, r.model_hit == null ? "–" : hitBadge(r, true)),
        h("span", { class: "c who", "aria-hidden": "true" }, r.verdict ? WHO[r.verdict] : "–",
          r.verdict ? h("small", {}, `${pct(r.p_actual_model)} / ${pct(r.p_actual_market)}`) : null)))),
    h("p", { class: "sec-note" }, "Model ✓: modelin en yüksek olasılık verdiği sonuç oldu. Kim: gerçekleşen sonuca daha yüksek olasılık veren (log loss); altında model / piyasa.")));
  }
  return out;
}
/* Brier çubukları: eksen 0'dan değil, yazılı bir değerden başlar (farklar görünür olsun). */
function brierBars(rows) {
  const vals = rows.map((r) => r[1]).filter((x) => x != null);
  const lo = Math.floor((Math.min(...vals) - 0.004) * 200) / 200;
  const hi = Math.max(...vals) + (Math.max(...vals) - lo) * 0.06;
  return { lo, el: h("div", { class: "brier" }, rows.flatMap(([name, x, cls, strong]) => [
    h("span", { class: strong ? "lbl strong" : "lbl" }, name),
    h("div", { class: "track xl", "aria-hidden": "true" }, h("span", { class: cls, style: `width:${x == null ? 0 : Math.max(2, ((x - lo) / (hi - lo)) * 100)}%` })),
    h("span", { class: strong ? "val strong" : "val" }, brier4(x))])) };
}
function backtestFootball() {
  const b = DATA.backtest, bl = DATA.blend;
  if (!b) return [];
  const onSite = bl && bl.use_on_site;
  const rows = [["Piyasa (kapanış)", b.market.brier, "fill-market", !onSite], ["Kendi model", b.model.brier, "fill-dim"]];
  const marketBetter = b.market.brier <= b.model.brier;
  const bars = brierBars(rows);
  const out = [sec("Geçmiş test · futbol", padCard(
    h("p", { class: "lead" }, `${fmtInt(b.n)} maçta kapanış oranları kendi modelden `, h("b", {}, marketBetter ? "daha isabetli" : "geride"),
      marketBetter ? "; bu yüzden sitede piyasa (ya da harman) gösterilir, model yanında bilgi olarak durur." : "."),
    bars.el,
    h("div", { class: "line-kv" }, h("span", {}, "Favori tuttu"), h("b", {}, `piyasa ${pct(b.market.accuracy)} · model ${pct(b.model.accuracy)}`)),
    h("span", { class: "opt-sub" }, `Brier skoru, kısa çubuk daha iyi. Çubuklar ${fmtDec(bars.lo, 3)}'ten başlıyor. Süper Lig ve 5 büyük lig, `,
      `${fmtDate(b.from)} – ${fmtDate(b.to)}; model her hafta sadece o haftadan önceki maçlarla yeniden kuruldu.`)))];
  if (bl && bl.blend_brier != null) {
    const hb = brierBars([["Piyasa", bl.market_brier, "fill-market"], ["Harman", bl.blend_brier, "fill-model", true]]);
    out.push(sec("Harman (piyasa + model)", padCard(
      h("p", { class: "lead" }, `Geçen sezonla öğrenildi, bu sezonun ${fmtInt(bl.n_test)} maçında test edildi: harman `,
        h("b", {}, bl.blend_brier < bl.market_brier ? "piyasayı az farkla geçti" : "piyasayı geçemedi"), "."),
      hb.el,
      h("span", { class: "opt-sub" }, `Çubuklar ${fmtDec(hb.lo, 3)}'ten başlıyor. Fark ${bl.diff > 0 ? "+" : "−"}${fmtDec(Math.abs(bl.diff), 4)}`,
        bl.se != null ? ` ± ${fmtDec(bl.se, 4)}` : "", `. Sitede ${bl.use_on_site ? "harman" : "piyasa"} gösteriliyor`,
        bl.use_on_site ? " (fark standart hatasından büyük, ama küçük)." : "."))));
  }
  return out;
}
/* Kalibrasyon: canlı, geçmiş test (piyasa) ve diğer ligler (model) arasında seçim. */
function calibrationSection(render) {
  const srcs = [];
  const p = DATA.performance, b = DATA.backtest, mi = DATA.minor_info && DATA.minor_info.backtest;
  const onSite = DATA.blend && DATA.blend.use_on_site;
  if (p && p.n && p.calibration) srcs.push(["live", "Canlı", p.calibration,
    "Canlı ölçümdeki 1, X, 2, Üst 2,5 ve KG Var tahminlerinin hepsi.", "Kalibrasyon grafiği, canlı ölçüm"]);
  if (b && b.calibration && b.calibration.length && !onSite) srcs.push(["backtest", "Geçmiş test", b.calibration,
    "Geçmiş testteki sitede gösterilen 1, X, 2 olasılıkları.", "Kalibrasyon grafiği, geçmiş test"]);
  if (mi && mi.calibration && mi.calibration.length) srcs.push(["minor", "Diğer ligler", mi.calibration,
    "Diğer liglerde kendi modelin geçmiş testi.", "Kalibrasyon grafiği, diğer ligler"]);
  if (!srcs.length) return null;
  const events = (bins) => bins.reduce((a, x) => a + (x.n || 0), 0);
  if (srcs[0][0] === "live" && events(srcs[0][2]) < 300 && srcs.length > 1) srcs.push(srcs.shift()); // az veride önce geçmiş test
  const cur = srcs.find((s) => s[0] === state.calsrc) || srcs[0];
  return sec("Kalibrasyon",
    srcs.length > 1 ? segmented("Kalibrasyon kaynağı", srcs.map((s) => [s[0], s[1]]), cur[0], (x) => { state.calsrc = x; render(); }, "sm") : null,
    padCard(calibLead(cur[2]), calibrationChart(cur[2], cur[4]),
      h("span", { class: "opt-sub" }, "Yatay: tahmin (%). Dikey: gerçekleşen (%). Nokta büyüklüğü olay sayısı. Noktalar kesikli çizgiye yakınsa ",
        `olasılıklar dürüst: %70 denilenler 10'da 7 tutuyor. ${cur[3]}`),
      h("details", { class: "more", style: "margin:0" }, h("summary", {}, "Dilim tablosu"),
        h("table", { class: "ttable" }, h("thead", {}, h("tr", {}, ["Dilim", "Tahmin", "Gerçek", "Olay"].map((c) => h("th", {}, c)))),
          h("tbody", {}, cur[2].filter((x) => x.n).map((x) => h("tr", {},
            h("td", {}, `%${Math.round(x.lo * 100)}–${Math.round(x.hi * 100)}`), h("td", {}, pct(x.pred)),
            h("td", {}, pct(x.obs)), h("td", {}, fmtInt(x.n)))))))));
}
/* §28 NBA: geçmiş test (iki kutu), canlı ölçüm tablosu, son maçlar. */
function nbaPerf(p) {
  const out = [];
  const num = (x, d) => (x == null ? "–" : fmtDec(x, d));
  const b = p.backtest;
  if (b) {
    out.push(sec("Geçmiş test · NBA",
      h("div", { class: "tiles" },
        h("div", { class: "tile surface" }, h("span", { class: "cap" }, "İsabet"), h("span", { class: "big" }, `%${fmtDec(b.plain.accuracy * 100)}`),
          h("span", { class: "cap" }, `${b.season} · ${fmtInt(b.plain.n)} maç`)),
        h("div", { class: "tile surface" }, h("span", { class: "cap" }, "Fark hatası"), h("span", { class: "big" }, num(b.plain.mae_margin)),
          h("span", { class: "cap" }, "sayı, ortalama"))),
      h("p", { class: "sec-note" }, `Brier ${brier4(b.plain.brier)}; hep ev sahibini seçmek ${brier4(b.baseline_brier)}. Piyasayla karşılaştırma canlıda.`),
      h("details", { class: "more" }, h("summary", {}, "Eksik düzeltmesiyle karşılaştır"),
        h("div", { class: "card" }, h("div", { class: "scroll-x" }, h("table", { class: "ttable" },
          h("thead", {}, h("tr", {}, ["Model", "Brier", "Favori", "Fark h.", "Toplam h."].map((c) => h("th", {}, c)))),
          h("tbody", {}, [["Düzeltmesiz", b.plain], ["Eksik düzeltmeli", b.absence]].map(([name, r]) => h("tr", {},
            h("td", {}, name), h("td", {}, brier4(r.brier)), h("td", {}, pct(r.accuracy)), h("td", {}, num(r.mae_margin)), h("td", {}, num(r.mae_total)))))))),
        h("p", { style: "margin-top:8px" }, "Her gün sadece o günden önceki maçlarla yeniden kurulan model; ayarlar bir önceki sezonda seçildi. ",
          "Eksik düzeltmeli satırda eksikler maç kaydından çıkarıldı (biraz iyimser); canlıda resmi rapor kullanılır ve ayrı ölçülür."))));
  }
  const NAMES = { market: "Piyasa", model: "Kendi model", model_injury: "Model + rapor", blend: "Harman" };
  const rows = p.markets.filter((r) => r.n);
  if (rows.length) {
    out.push(sec(`NBA · canlı (${p.n} maç)`, card(h("div", { class: "vtable", style: "padding:12px 14px" },
      h("span", {}, ""), h("span", {}, "Brier"), h("span", {}, "Favori"), h("span", {}, "Fark h."),
      rows.flatMap((r) => [h("span", { class: "r" }, NAMES[r.key] || r.key), h("span", { class: "r", style: "font-weight:600" }, brier(r.brier)),
        h("span", {}, pct(r.accuracy)), h("span", {}, num(r.mae_margin))]))),
    h("p", { class: "sec-note" }, `Brier kıyası (her maça %50): 0,250. Fark hatası: ev sahibi sayı farkı tahmininin ortalama mutlak hatası.`,
      p.n < p.min_reliable ? ` Henüz az veri (${p.n} maç): sonuçlar şansa çok bağlı.` : "",
      p.injury && p.injury.n ? ` Resmi sakatlık raporu düzeltmesi: ${p.injury.n} maçın ${p.injury.with_report}'inde rapor vardı; Brier farkı ${p.injury.diff > 0 ? "+" : ""}${num(p.injury.diff, 4)}${p.injury.se != null ? ` ± ${num(p.injury.se, 4)}` : ""} (eksi = işe yarıyor).` : "",
      Decide.nbaLevelNote(p.total_level) || "")));
    if (p.recent && p.recent.length) {
      out.push(sec("NBA son maçlar", card(
        h("div", { class: "recent-row two head row", "aria-hidden": "true" }, h("span", {}, "MAÇ"), h("span", { class: "c" }, "SKOR"),
          h("span", { class: "c" }, "PİYASA"), h("span", { class: "c" }, "MODEL")),
        p.recent.map((r) => {
          const hw = Number(r.score.split("-")[0]) > Number(r.score.split("-")[1]);
          const cell = (q) => h("span", { class: q != null && (q > 0.5) === hw ? "c hit" : "c" }, pct(q), q != null && (q > 0.5) === hw ? " ✓" : "");
          return h("div", { class: "recent-row two row" }, h("span", { class: "m" }, h("span", {}, `${r.home} – ${r.away}`), h("small", {}, fmtDate(r.kickoff))),
            h("span", { class: "c sc" }, r.score), cell(r.k_home), cell(r.i_home));
        })),
      h("p", { class: "sec-note" }, "Olasılıklar ev sahibinin kazanması için. ✓ favori dediği takım kazandı.")));
    }
  }
  return out;
}
function minorPerf() {
  const b = DATA.minor_info && DATA.minor_info.backtest;
  if (!b) return [];
  return [sec("Diğer ligler · sadece model",
    h("div", { class: "tiles" },
      h("div", { class: "tile surface" }, h("span", { class: "cap" }, "Favori tuttu"), h("span", { class: "big" }, pct(b.accuracy)),
        h("span", { class: "cap" }, `${fmtInt(b.n)} maç`)),
      h("div", { class: "tile surface" }, h("span", { class: "cap" }, "Brier"), h("span", { class: "big" }, brier(b.brier)),
        h("span", { class: "cap" }, "kıyas 0,667"))),
    h("p", { class: "sec-note" }, "Oranı çekilmeyen 8 ligde kendi modelin geçmiş testi: her hafta sadece o haftadan önceki maçlarla kuruldu."),
    b.leagues && b.leagues.length ? h("details", { class: "more" }, h("summary", {}, "Lig lig"),
      h("ul", { class: "list-plain card" }, b.leagues.map((l) => h("li", {}, h("span", {}, l.name),
        h("span", { class: "muted" }, `${fmtInt(l.n)} maç · favori ${pct(l.accuracy)}`))))) : null)];
}
function blendNote() {
  const b = DATA.blend;
  const head = "Harman: piyasa ve modelin geçmiş maçlarla öğrenilmiş birleşimi. ";
  if (!b) return head;
  return head + (b.use_on_site ? "Testte piyasadan isabetli çıktığı için gösterilen olasılık harmandır. "
    : "Testte piyasayı belirgin geçemediği için gösterilen olasılık piyasadır. ");
}

/* Yönlendirme. Yeni adresler: #/ Bugün, #/mac/<id>, #/degerli, #/kupon (Kuponum), #/kupon/oneri (Önerilenler),
   #/gecmis, #/gecmis/<id>, #/performans. Eski adresler yenilerine yönlenir (#/maclar → #/; eski "Kuponlar" zaten #/'ti →
   Bugün); tanınmayan her adres Bugün'e gider, kırık bağlantı kalmaz. */
const REDIRECTS = { "#/maclar": "#/", "#/kuponlar": "#/kupon/oneri", "#/oneri": "#/kupon/oneri", "#/kuponum": "#/kupon" };
function resolveRoute(hash) {
  const raw = hash || "#/";
  const path = raw.split("?")[0];
  if (REDIRECTS[path]) return { redirect: REDIRECTS[path] };
  const dec = (x) => { try { return decodeURIComponent(x); } catch { return ""; } }; // bozuk adres → bulunamadı
  if (path === "#/" || path === "#" || path === "") return { view: "today", tab: "bugun" };
  if (path.startsWith("#/mac/")) { // #/mac/<id> özet, #/mac/<id>/tum tüm seçenekler (id encodeURIComponent'li, "/" içermez)
    const p = Decide.parseMatchPath(path.slice(6));
    return { view: "match", tab: "bugun", id: dec(p.raw), all: p.all };
  }
  if (path === "#/degerli") return { view: "value", tab: "degerli" };
  if (path === "#/degerli/tum") return { view: "options", tab: "degerli" };
  if (path === "#/kupon") return { view: "kupon", tab: "kupon" };
  if (path === "#/kupon/oneri") return { view: "suggest", tab: "kupon" };
  if (path === "#/gecmis") return { view: "history", tab: "gecmis" };
  if (path.startsWith("#/gecmis/")) return { view: "historyDetail", tab: "gecmis", id: dec(path.slice(9)) };
  if (path === "#/performans") return { view: "performance", tab: "performans" };
  if (path === "#/ayarlar") return { view: "settings", tab: null };
  if (path.startsWith("#/lig/")) return { view: "league", tab: "bugun", id: dec(path.slice(6)) };
  if (path.startsWith("#/maclar/")) return { redirect: "#/" };
  return { redirect: "#/" };
}
const scrollMemo = {}; // liste ekranından detaya gidip geri dönünce kaldığı yer
let lastRoute = null;
let lastHash = null;
function route() {
  const root = document.getElementById("view");
  let r = resolveRoute(location.hash);
  if (r.redirect) {
    history.replaceState(null, "", r.redirect);
    r = resolveRoute(r.redirect);
  }
  // Maç detayına hangi listeden gelindi: geri bağlantısı ve menüde seçili sekme ona göre
  if (r.view === "match") {
    r.from = lastRoute && (lastRoute.view === "value" || lastRoute.view === "options") ? lastRoute.view
      : lastRoute && lastRoute.view === "match" ? lastRoute.from : "today";
    if (r.from === "value" || r.from === "options") r.tab = "degerli";
  }
  const LISTS = ["today", "value", "options"];
  if (lastRoute && LISTS.includes(lastRoute.view) && !WIDE.matches) scrollMemo[lastRoute.view] = window.scrollY;
  const back = lastRoute && lastRoute.view === "match" && LISTS.includes(r.view);
  if (r.view === "settings" && lastRoute && lastRoute.view !== "settings") state.settingsFrom = lastHash; // Ayarlar'ın "Geri"si
  lastRoute = r;
  lastHash = location.hash || "#/";
  document.querySelectorAll(".tabbar a").forEach((a) => {
    if (a.dataset.tab === r.tab) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  });
  if (!DATA) return;
  if (r.view === "match") {
    const ref = byId.get(r.id);
    if (ref) { // geri dönünce Bugün o maçın sporunu ve gününü göstersin
      state.sport = ref.sport;
      const i = days().findIndex((d) => d.matches.some((mm) => mm.id === r.id));
      if (i >= 0) state.day = i;
    }
  }
  // Masaüstü (≥ 1024 px): liste ortada, seçili maç sağda; diğer sekmeler orta + sağ alanda (desktop.js)
  const day = r.view === "today" || r.view === "match" ? days()[state.day] : null;
  const lay = Desktop.layoutFor(r, WIDE.matches, day && day.matches.length ? day.matches[0].id : null);
  setLayout(lay.layout);
  if (lay.layout === "split") { r.tab = lay.tab; if (r.view === "match") r.from = "today"; } // sonraki tıklamalar Değerli'yi miras almasın
  if (lay.layout !== "mobile") Desktop.renderSide(document.getElementById("side"), r.tab);
  if (lay.layout === "split") {
    if (lay.replaceHash) {
      history.replaceState(null, "", lay.replaceHash);
      r = lastRoute = { view: "match", tab: "bugun", id: lay.detailId, from: "today" };
    }
    routeSplit(root, lay.detailId, r.tab, !!r.all);
    return;
  }
  if (r.view === "match") viewMatch(root, r.id, r.from, { all: r.all });
  else if (r.view === "today") viewToday(root);
  else if (r.view === "league") viewLeague(root, r.id);
  else if (r.view === "kupon") viewKupon(root);
  else if (r.view === "suggest") viewSuggest(root);
  else if (r.view === "performance") viewPerformance(root);
  else if (r.view === "value") viewValue(root);
  else if (r.view === "options") viewOptions(root);
  else if (r.view === "historyDetail") viewHistoryDetail(root, r.id);
  else if (r.view === "history") viewHistory(root);
  else if (r.view === "settings") viewSettings(root);
  const nb = noticesBar();
  if (nb) { const hd = root.querySelector(":scope > header, :scope > .topnav"); if (hd) hd.after(nb); else root.prepend(nb); }
  if (WIDE.matches) root.scrollTop = 0;
  else window.scrollTo(0, back ? scrollMemo[r.view] || 0 : 0);
}
/* ---------- masaüstü düzeni (≥ 1024 px; mobilde hiçbiri çalışmaz) ---------- */
const WIDE = window.matchMedia("(min-width: 1024px)");
let listKey = null; // ortadaki listenin çizildiği spor|gün; aynıysa liste yeniden çizilmez (kaydırma yeri korunur)
function setLayout(layout) {
  if (document.body.dataset.layout === layout) return;
  document.body.dataset.layout = layout;
  document.getElementById("detail").dataset.id = ""; // başka sekmede kupon/iddaa değişmiş olabilir: detay yeniden çizilsin
  document.getElementById("detail").hidden = layout !== "split";
  document.getElementById("side").hidden = layout === "mobile";
  listKey = null;
}
function routeSplit(root, id, tab, all) {
  const key = `${state.sport}|${state.day}|${curScope()}`;
  if (listKey !== key) {
    viewToday(root);
    const nb = noticesBar();
    if (nb) { const hd = root.querySelector(":scope > header"); if (hd) hd.after(nb); }
    root.scrollTop = 0;
    listKey = key;
  }
  const href = id == null ? null : matchHref(id);
  let sel = null;
  root.querySelectorAll("a.mrow").forEach((a) => {
    const on = a.getAttribute("href") === href;
    if (on) { a.setAttribute("aria-current", "true"); sel = a; } else a.removeAttribute("aria-current");
  });
  if (sel) sel.scrollIntoView({ block: "nearest" });
  const detail = document.getElementById("detail");
  const dkey = `${id}|${all ? "tum" : ""}`;
  if (detail.dataset.id !== dkey) {
    if (id == null) detail.replaceChildren(h("p", { class: "empty" }, "Bu gün için maç yok."));
    else viewMatch(detail, id, "today", { wide: true, all });
    detail.dataset.id = dkey;
    detail.scrollTop = 0;
  }
}
/* Masaüstünde spor/gün çipi: liste yenilenir, ilk maç seçilir (adres yer değiştirir, geçmiş şişmez). */
function reselectFirst() {
  listKey = null;
  history.replaceState(null, "", "#/");
  route();
}
/* Kullanıcıya duyurular (ör. harman canlıda piyasadan kötü çıkınca piyasaya dönüldü); son 30 gün. */
function noticesBar() {
  const recent = (DATA.notices || []).filter((n) => Date.now() - new Date(n.at).getTime() < 30 * 86400 * 1000);
  if (!recent.length) return null;
  return h("div", { class: "sec notices", role: "status" }, recent.map((n) =>
    h("p", { class: "alert warn" }, h("b", {}, "Duyuru: "), n.text, h("small", {}, ` (${fmtDate(n.at)})`))));
}
async function init() {
  applyTheme(loadTheme());
  saveKupon();
  try {
    const res = await fetch(`data.json?t=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) throw new Error(res.status);
    DATA = await res.json();
    showNetBanner(res.headers.get("X-Macanaliz-Cache")); // service worker önbellekten verdiyse: "offline" | "slow"
  } catch {
    document.getElementById("view").replaceChildren(h("p", { class: "empty" }, "Veri yüklenemedi; sayfayı yenileyin."));
    return;
  }
  for (const sport of ["football", "basketball", "minor"]) {
    for (const d of DATA[sport] || []) for (const m of d.matches) byId.set(m.id, { match: m, sport });
  }
  for (const r of DATA.provisional_results || []) if (r && typeof r.id === "string") provById.set(r.id, r);
  mergeIddaaResults(); // §47 bu cihazın iddaa sonuçları
  state.day = firstDay();
  migrateKuponOdds(); // §29
  applyResults(); // §27 biten maçların skorları oynanan kuponlara
  huntSync(); // §44 fiyat avı takibi: sonuçlar + kayıtlı iddaa oranıyla yeni girenler
  updateHeader();
  window.addEventListener("hashchange", route);
  WIDE.addEventListener("change", route); // 1023 ↔ 1024 px: sayfa yenilenmeden düzen değişir
  route();
  refreshIddaaFeed(); // §34 beklemeden; en fazla 2 saatte bir
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refreshIddaaFeed(); });
  pollLive(); // §37 canlı maç yoksa istek atmaz
  refreshResults(); // §47 skoru gecikmiş maç yoksa istek atmaz
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refreshResults(); });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") pollLive(); else clearTimeout(liveTimer); });
}

/* ---------- PWA: bağlantı bandı ve service worker güncellemesi ---------- */
function showNetBanner(mode) {
  const banner = document.getElementById("net-banner");
  if (mode !== "offline" && mode !== "slow") { banner.hidden = true; document.body.classList.remove("net-on"); return; }
  document.body.classList.add("net-on");
  const when = DATA && DATA.generated_at ? fmtDateTime(DATA.generated_at) : "bilinmiyor";
  document.getElementById("net-text").textContent =
    `${mode === "slow" ? "Bağlantı yavaş" : "Çevrimdışı"} – son veri: ${when}`;
  banner.hidden = false;
}

/* Geçmiş > Ayarlar "Uygulamayı güncelle": bant görünmese de (ör. kapatıldı, çentiğe takıldı) bekleyen sürümü etkinleştirir.
   Sonuç: activating (controllerchange sayfayı yeniler) | current | offline | unsupported. */
let swReg = null;
async function updateApp() {
  if (!("serviceWorker" in navigator) || !swReg) return "unsupported";
  try { await swReg.update(); } catch { return "offline"; }
  const activate = (w) => { w.postMessage("SKIP_WAITING"); return "activating"; };
  if (swReg.waiting) return activate(swReg.waiting);
  const w = swReg.installing;
  if (!w) return "current";
  return new Promise((resolve) => {
    w.addEventListener("statechange", () => {
      if (w.state === "installed") resolve(swReg.waiting ? activate(swReg.waiting) : "current");
      else if (w.state === "redundant") resolve("current");
    });
  });
}
const UPDATE_TEXT = { activating: "Yükleniyor…", current: "Güncel", offline: "Bağlantı yok", unsupported: "Bu tarayıcıda desteklenmiyor" };
function setupServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  document.getElementById("net-reload").addEventListener("click", () => location.reload());
  const hadController = !!navigator.serviceWorker.controller; // ilk kurulumda sayfa yenilenmesin
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadController || reloading) return;
    reloading = true;
    location.reload();
  });
  const banner = document.getElementById("sw-banner");
  const offer = (worker) => {
    banner.hidden = false;
    document.getElementById("sw-reload").onclick = () => {
      banner.querySelector("button").disabled = true;
      worker.postMessage("SKIP_WAITING");
    };
  };
  navigator.serviceWorker.register("sw.js", { updateViaCache: "none" }).then((reg) => {
    swReg = reg;
    // Önceki oturumda bildirilip uygulanmamış sürüm: açılışta hemen geçilir, eski sürüm takılı kalmaz
    if (reg.waiting && hadController) { reg.waiting.postMessage("SKIP_WAITING"); return; }
    reg.addEventListener("updatefound", () => {
      const w = reg.installing;
      if (!w) return;
      w.addEventListener("statechange", () => {
        if (w.state === "installed" && navigator.serviceWorker.controller) offer(w);
      });
    });
    const check = () => reg.update().catch(() => { /* çevrimdışı */ });
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") check(); });
    setInterval(check, 30 * 60 * 1000);
  }).catch(() => { /* service worker desteklenmiyor / engelli: site normal çalışır */ });
}

setupServiceWorker();
init();
