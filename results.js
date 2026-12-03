/* §47 iddaa sonuç isteğiyle geçici skor (DOM'suz; tests/js/results_test.html).
   Başlamasının üzerinden 2 saat geçmiş, skoru olmayan (resmi sonuç yok, API-Football geçici sonucu yok) maçlar için tarayıcı
   iddaa'nın sonuç listesini ister: statisticsv2.iddaa.com/live-results?sportId=1|2&date=YYYYMMDD (İstanbul günü).
   Yanıt: data.events[] = {eventId, ci, eventDate (unix sn), homeTeam, awayTeam, mapId?}, data.sc[eventId] = {s, ht, at}.
   Futbolda skor normal süre (ht.r / at.r), sadece durum kodu 6 (bitti). Basketbolda sadece NBA (ci 138), kod 6, en az 4 çeyrek ve
   skor berabere değil (2026-12-03'te bitmemiş maçta s = 6 ve 55–55 görüldü). Tanınmayan kodda skor yok.
   Sunucu iddaa'ya istek atmaz; bulunan skor sadece bu cihazda (`macanaliz.iddaa.sonuc.v1`), maçtan 36 sa sonra silinir. */
const Results = (() => {
  const H = 3600 * 1000;
  const AFTER_MS = { football: 2 * H, basketball: 3 * H }; // başlamadan bu kadar sonra sorulur (NBA: 4. çeyrekte sorulmasın)
  const RECHECK_MS = 5 * H;        // NBA: kayıtlı skor bu süreye kadar yeniden sorulur (s = 6 bitmemiş maçta da görüldü)
  const KEEP_MS = 36 * H;          // bu kadar eski maç sorulmaz, kayıt silinir
  const TOL_MS = 15 * 60 * 1000;   // ad eşlemesinde saat farkı
  const NBA_CI = 138;
  const SPORT_ID = { football: 1, basketball: 2 };
  const TR_OFFSET = 3 * H;

  function url(sport, ymd) {
    return `https://statisticsv2.iddaa.com/live-results?sportId=${SPORT_ID[sport]}&date=${ymd}`;
  }
  function trDate(ms) {
    const d = new Date(ms + TR_OFFSET);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}`;
  }

  /* Sorulacak maçlar spor × İstanbul günü gruplarında. store: bu cihazdaki iddaa sonuçları; provIds: zaten geçici sonucu olanlar. */
  function pending(data, store, provIds, nowMs) {
    const groups = new Map();
    for (const sport of ["football", "basketball"]) {
      for (const day of (data && data[sport]) || []) {
        for (const m of day.matches || []) {
          if (!m || m.score != null || m.no_odds) continue;
          const ko = new Date(m.kickoff).getTime();
          if (!Number.isFinite(ko) || nowMs - ko < AFTER_MS[sport] || nowMs - ko > KEEP_MS) continue;
          const stored = store && store[m.id];
          if ((stored && !(sport === "basketball" && nowMs - ko < RECHECK_MS)) || (provIds && provIds.has(m.id))) continue;
          const key = `${sport}|${trDate(ko)}`;
          if (!groups.has(key)) groups.set(key, { sport, date: trDate(ko), ids: [] });
          if (!groups.get(key).ids.includes(m.id)) groups.get(key).ids.push(m.id);
        }
      }
    }
    return [...groups.values()];
  }

  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

  function scoreOf(sc, sport, ci) {
    if (!sc || sc.s !== 6 || !sc.ht || !sc.at) return null;
    if (sport === "football") {
      const h = num(sc.ht.r), a = num(sc.at.r);
      return h == null || a == null ? null : `${h}-${a}`;
    }
    if (ci !== NBA_CI) return null;
    const h = num(sc.ht.c), a = num(sc.at.c);
    const q = Math.min((sc.ht.qs || []).length, (sc.at.qs || []).length);
    if (h == null || a == null || h === a || q < 4) return null;
    return `${h}-${a}`;
  }

  /* Yanıtı ayrıştırır: {ok, items: [{eventId, mapId, kickoff (ms), home, away, score|null, final}]}. Basketbolda NBA dışı atlanır. */
  function parse(json, sport) {
    const d = json && json.isSuccess !== false && json.data;
    if (!d || !Array.isArray(d.events)) return { ok: false, items: [] };
    const sc = d.sc || {};
    const items = [];
    for (const e of d.events) {
      if (!e || e.eventId == null) continue;
      if (sport === "basketball" && e.ci !== NBA_CI) continue;
      const score = scoreOf(sc[e.eventId], sport, e.ci);
      items.push({ eventId: e.eventId, mapId: e.mapId ?? null, kickoff: num(e.eventDate) != null ? e.eventDate * 1000 : null,
        home: e.homeTeam || "", away: e.awayTeam || "", score, final: score != null });
    }
    return { ok: true, items };
  }

  /* Bizim maçlarla eşleme: bilinen iddaa id'si (bülten/canlı eşlemesinden; eventId ya da mapId) önce; yoksa saat farkı ≤ 15 dk,
     iki ad da `Bulletin.nameFits` ve tek aday (iki yönde de). Sadece bitmiş skorlu maçlar döner: {bizim id: {score, eventId}}. */
  function match(items, ours, known) {
    const out = {};
    const done = items.filter((x) => x.final);
    const byOurs = new Map();
    for (const m of ours || []) {
      const k = known && known[m.id];
      if (k != null) {
        const hit = done.filter((x) => x.eventId === k || (x.mapId != null && x.mapId === k));
        if (hit.length === 1) { out[m.id] = { score: hit[0].score, eventId: hit[0].eventId }; continue; }
      }
      const ko = new Date(m.kickoff).getTime();
      const fits = (x) => x.kickoff != null && Math.abs(x.kickoff - ko) <= TOL_MS
        && Bulletin.nameFits(x.home, m.home) && Bulletin.nameFits(x.away, m.away);
      const cands = items.filter(fits);
      if (cands.length === 1 && cands[0].final) byOurs.set(m.id, cands[0]);
    }
    const used = new Map();
    for (const [id, x] of byOurs) used.set(x.eventId, (used.get(x.eventId) || 0) + 1);
    for (const [id, x] of byOurs) {
      if (used.get(x.eventId) === 1 && !(id in out)) out[id] = { score: x.score, eventId: x.eventId };
    }
    return out;
  }

  /* Bulunan skorları kayda ekler (değişiklik yoksa aynı nesne döner). kickoffs: Map(bizim id → ms). */
  function remember(store, found, kickoffs, nowMs) {
    let next = store;
    for (const [id, r] of Object.entries(found || {})) {
      const old = store[id];
      if (old && old.score === r.score) continue;
      if (next === store) next = { ...store };
      next[id] = { score: r.score, status: "finished", eventId: r.eventId, kickoff: kickoffs.get(id) ?? nowMs, at: nowMs };
    }
    return next;
  }
  function prune(store, nowMs) {
    const out = {};
    for (const [id, r] of Object.entries(store || {})) {
      if (r && Number.isFinite(r.kickoff) && nowMs - r.kickoff <= KEEP_MS) out[id] = r;
    }
    return out;
  }
  /* data.json provisional_results biçiminde (src "iddaa"). */
  function asProvisional(store) {
    return Object.entries(store || {}).map(([id, r]) => ({ id, score: r.score, status: r.status || "finished", src: "iddaa",
      at: new Date(r.at).toISOString() }));
  }

  return { AFTER_MS, KEEP_MS, url, trDate, pending, parse, match, remember, prune, asProvisional };
})();

if (typeof module !== "undefined") module.exports = Results;
