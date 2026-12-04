/* Maç Analiz — §44 "iddaa fiyat avı" (futbol Değerli; §46 NBA da). DOM'a dokunmaz; app.js ve testler (tests/js/hunt_test.html) kullanır.
   Model kullanılmaz: seçimin olasılığı piyasanın güç yöntemiyle marjsız olasılığı (data.json seçeneklerinde `power_prob`).
   iddaa oranı × olasılık − 1 ≥ eşik (data.json `value.hunt.edge`, %2) olan seçimler listelenir. iddaa oranları sadece bu
   cihazda (Iddaa kaydı) olduğu için liste ve takip de tarayıcıda: takip `macanaliz.fiyatavi.v1`, ilk görüldüğü andaki iddaa oranı
   ve olasılıkla bir kez yazılır, sonuç data.json `results`'tan gelir. data.json'a, GitHub'a hiçbir şey gitmez.
   §46 (2026-12-03): spor bazında (`sport`: football | basketball). NBA pazarları MS, handikap, alt/üst; çizgi iddaa'dakiyle aynı
   olmalı (seçenek anahtarı çizgiyi içerir). Kayıtta `sport` alanı (eski kayıtlarda yok = futbol); özet spor bazında.
   §48 (2026-12-03): yeni yarışmalar (data.json maçında `extra`) da takibe girer; `comp` = yarışma anahtarı (`soccer_apif_<id>`),
   sonuç data.json `results`'tan (sunucuda fixture_results). Özette mevcut ligler ve yeni yarışmalar ayrı satır (`scopes`). */
"use strict";

const Hunt = (() => {
  const STORE = "macanaliz.fiyatavi.v1";
  const VERSION = 1;
  const EDGE = 0.02;
  const MARKETS = ["h2h", "double_chance", "totals", "btts", "corners_totals", "team_totals_home", "team_totals_away", "goal_range", "handicap3",
    "ht_h2h", "ht_totals", "htft"];
  const NAMES = { h2h: "MS", double_chance: "Çifte şans", totals: "Alt/Üst", btts: "KG", corners_totals: "Korner",
    team_totals_home: "Takım golü (ev)", team_totals_away: "Takım golü (dep.)", goal_range: "Toplam gol", handicap3: "Handikaplı MS", // §49
    ht_h2h: "İY sonucu", ht_totals: "İY alt/üst", htft: "İY/MS" }; // §50
  const MARKETS_BY = { football: MARKETS, basketball: ["h2h", "spreads", "totals"] };
  const NAMES_BY = { football: NAMES, basketball: { h2h: "NBA MS", spreads: "NBA handikap", totals: "NBA alt/üst" } };
  // §51 Euroleague (modelsiz, piyasa): aynı pazarlar, ayrı satır grubu ve takipte ayrı satır
  const EL_KEY = "basketball_euroleague", EL_COMP = "EL";
  const EL_NAMES = { h2h: "Euroleague MS", spreads: "Euroleague handikap", totals: "Euroleague alt/üst" };
  const isElPick = (p) => !!p && p.comp === EL_COMP;
  const sportOf = (p) => (p && p.sport === "basketball" ? "basketball" : "football");
  const DROP_MS = 8 * 86400000; // sonuçlanmamış kayıt başlamadan bu kadar sonra silinir (results son 7 günü taşır)
  const EPS = 1e-9;
  const validP = (p) => typeof p === "number" && Number.isFinite(p) && p > 0 && p < 1;
  const round = (x, d) => Math.round(x * 10 ** d) / 10 ** d;
  /* data.json `value.hunt`: {edge, markets: {football: [...], basketball: [...]}}; eski biçimde markets dizi = futbol. */
  const cfgOf = (cfg, sport) => {
    const mk = cfg && cfg.markets, def = MARKETS_BY[sport];
    const list = Array.isArray(mk) ? (sport === "football" ? mk : def) : mk && Array.isArray(mk[sport]) ? mk[sport] : def;
    return { edge: cfg && Number.isFinite(cfg.edge) ? cfg.edge : EDGE, markets: list && list.length ? list : def };
  };
  const optsOf = (m) => [...(m.options || []), ...((m.corners && m.corners.options) || []), ...((m.side && m.side.options) || [])]; // §49 side
  const EXTRA_PREFIX = "soccer_apif_";
  /* Takip kaydının yarışma anahtarı: 6 lig + ŞL/AL kodu, §48 yeni yarışmada `comp_key`, NBA "NBA", §51 Euroleague "EL";
     sonucu gelemeyecekse null. */
  const compOf = (m, sp) => m.comp || (m.extra && typeof m.comp_key === "string" && m.comp_key.startsWith(EXTRA_PREFIX) ? m.comp_key : null)
    || (sp === "basketball" ? (m.comp_key === EL_KEY ? EL_COMP : "NBA") : null);
  const isExtraPick = (p) => typeof p.comp === "string" && p.comp.startsWith(EXTRA_PREFIX);

  /* Başlamamış maçlarda (sport: football varsayılan | basketball) iddaa oranı girilmiş/çekilmiş her seçenek: {row, edge}. Maç
     başına her pazardan farkı en büyük olan (Alt 2.5 ve Alt 3.5 aynı bilgiyi iki kez saymasın). iddaa(matchId, key) → oran | null;
     source → "iddaa" | "elle". */
  function scan(matches, iddaa, source, now, cfg, sport) {
    const sp = sport === "basketball" ? "basketball" : "football";
    const c = cfgOf(cfg, sp), t = (now || new Date()).getTime(), out = [];
    for (const m of matches || []) {
      if (!m || m.sport !== sp || new Date(m.kickoff).getTime() <= t) continue;
      const names = sp === "basketball" && m.comp_key === EL_KEY ? EL_NAMES : NAMES_BY[sp];
      const best = new Map();
      for (const o of optsOf(m)) {
        if (!c.markets.includes(o.market) || !validP(o.power_prob)) continue;
        const odd = iddaa(m.id, o.key);
        if (!(typeof odd === "number" && odd > 1)) continue;
        const edge = o.power_prob * odd - 1;
        const prev = best.get(o.market);
        if (prev && prev.edge >= edge) continue;
        best.set(o.market, { edge, row: { key: o.key, match: m.id, sport: sp, competition: m.competition,
          comp: compOf(m, sp), // NBA sonucu data.json results'ta (§46); §48 yeni yarışma fixture_results'tan
          kickoff: m.kickoff, home: m.home, away: m.away, market: o.market, outcome: o.outcome, line: o.line ?? null,
          pick: o.pick, group: names[o.market] || o.market, prob: o.power_prob, fair: round(1 / o.power_prob, 2),
          iddaa: odd, edge: round(edge, 4), src: source ? source(m.id, o.key) : null, price: o.price ?? null } });
      }
      for (const b of best.values()) out.push(b);
    }
    out.sort((a, b) => b.edge - a.edge || (a.row.kickoff < b.row.kickoff ? -1 : a.row.kickoff > b.row.kickoff ? 1 : 0)
      || (a.row.key < b.row.key ? -1 : 1));
    return { rows: out.filter((x) => x.edge >= c.edge - EPS).map((x) => x.row), near: out.filter((x) => x.edge < c.edge - EPS).map((x) => x.row),
      any: out.length > 0 };
  }

  /* ---------- takip kaydı: {version, picks: {anahtar: {...giriş değerleri, result?, settledAt?}}} ---------- */
  const emptyStore = () => ({ version: VERSION, picks: {} });
  const FIELDS = ["key", "match", "kickoff", "market", "outcome", "pick"];
  function parseStore(text) {
    let o;
    try { o = JSON.parse(text); } catch { return emptyStore(); }
    const s = emptyStore();
    if (!o || o.version !== VERSION || !o.picks || typeof o.picks !== "object") return s;
    for (const [k, p] of Object.entries(o.picks)) {
      if (!p || typeof p !== "object" || p.key !== k || !FIELDS.every((f) => typeof p[f] === "string") || isNaN(new Date(p.kickoff))
        || !validP(p.prob) || !(typeof p.iddaa === "number" && p.iddaa > 1)) continue;
      if (p.result != null && !["won", "lost", "void"].includes(p.result)) continue;
      s.picks[k] = p;
    }
    return s;
  }
  const serialize = (s) => JSON.stringify({ version: VERSION, picks: s.picks });

  /* ---------- yedek (Ayarlar > Yedekle / Yedekten yükle) ----------
     Yedek dosyası kupon geçmişinin biçimi (history.js) + isteğe bağlı `hunt` alanı ({version, picks}). Eski yedeklerde alan
     yoktur; eski sürüm uygulama bu alanı yok sayar. */
  /* Yedek nesnesine (History.serialize çıktısının ayrıştırılmışı) fiyat avı kaydını ekler; kayıt boşsa eklemez. */
  function toBackup(obj, store) {
    if (store && Object.keys(store.picks).length) obj.hunt = { version: VERSION, picks: store.picks };
    return obj;
  }
  /* Yedek metninden fiyat avı kaydı; alan yoksa ya da metin okunamazsa null. Geçersiz kayıtlar tek tek atılır. */
  function fromBackup(text) {
    let o;
    try { o = JSON.parse(text); } catch { return null; }
    if (!o || typeof o !== "object" || !o.hunt) return null;
    return parseStore(JSON.stringify(o.hunt));
  }
  /* Birleştirme (kupon geçmişiyle aynı mantık): mevcut hiçbir kayıt silinmez; yeni anahtar eklenir; aynı anahtarda daha yeni
     olan kalır. Kayıt girişten sonra sadece sonuçlanınca değişir: sonucu olan, sonucu olmayandan yenidir; ikisi de sonuçluysa
     daha geç sonuçlanan. → {store, added, updated} */
  function merge(current, incoming) {
    const picks = { ...current.picks };
    let added = 0, updated = 0;
    const stamp = (p) => (p.result == null ? -Infinity : Date.parse(p.settledAt) || 0);
    for (const [k, p] of Object.entries((incoming && incoming.picks) || {})) {
      const old = picks[k];
      if (!old) { picks[k] = p; added++; } else if (stamp(p) > stamp(old)) { picks[k] = p; updated++; }
    }
    return { store: { version: VERSION, picks }, added, updated };
  }

  /* Listeye ilk giren seçimi yazar (sonradan değişen oran/olasılık kaydı değiştirmez). Sadece sonucu gelebilecek maçlar
     (`comp`: 6 lig + ŞL/AL; korner de yalnız orada; NBA "NBA"; §48 yeni yarışma anahtarı). Yeni yazılan sayı. */
  function record(store, rows, atIso) {
    let n = 0;
    for (const r of rows || []) {
      if (!r.comp || store.picks[r.key]) continue;
      store.picks[r.key] = { key: r.key, match: r.match, sport: sportOf(r), comp: r.comp, competition: r.competition || "", kickoff: r.kickoff,
        home: r.home || "", away: r.away || "", market: r.market, outcome: r.outcome, line: r.line ?? null, pick: r.pick,
        prob: r.prob, iddaa: r.iddaa, edge: r.edge, src: r.src || null, at: String(atIso) };
      n++;
    }
    return n;
  }

  /* data.json results ([{id, score, status, corners?}]) → bekleyen kayıtlara sonuç. Sadece normal süresi kesin biten maç
     ("finished"; uzatmalı kupa maçı sayılmaz), ertelenen/iptal → iade. Korner seçimi korner sayısıyla. Değişen sayı. */
  function settle(store, results, nowIso) {
    const by = new Map((results || []).map((r) => [r.id, r]));
    let n = 0;
    for (const p of Object.values(store.picks)) {
      if (p.result != null) continue;
      const r = by.get(p.match);
      if (!r) continue;
      let res = null;
      if (r.status === "postponed" || r.status === "cancelled") res = "void";
      else if (r.status === "finished") {
        const sc = p.market === "corners_totals" ? (Array.isArray(r.corners) ? `${r.corners[0]}-${r.corners[1]}` : null) : r.score;
        res = sc ? History.legFromScore(p.key, sc) : null;
      }
      if (res) { p.result = res; p.settledAt = String(nowIso); n++; }
    }
    return n;
  }
  /* Sonucu artık gelemeyecek bekleyen kayıtları siler (başlamadan 8 gün sonra). Silinen sayı. */
  function prune(store, now) {
    const t = (now || new Date()).getTime();
    let n = 0;
    for (const [k, p] of Object.entries(store.picks)) {
      if (p.result == null && new Date(p.kickoff).getTime() + DROP_MS < t) { delete store.picks[k]; n++; }
    }
    return n;
  }

  /* Özet: sonuçlanan (iade hariç), tutan, piyasanın beklediği (ortalama olasılık), birim kazanç (iddaa oranıyla),
     isabet − piyasa ± SE; pazar grupları ayrı. */
  function stats(list) {
    const dec = list.filter((p) => p.result === "won" || p.result === "lost");
    const won = dec.filter((p) => p.result === "won");
    const gaps = dec.map((p) => (p.result === "won" ? 1 : 0) - p.prob);
    const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
    const g = mean(gaps);
    const se = gaps.length > 1 ? Math.sqrt(gaps.reduce((a, x) => a + (x - g) ** 2, 0) / (gaps.length - 1) / gaps.length) : null;
    return { n: list.length, settled: dec.length, won: won.length, void: list.filter((p) => p.result === "void").length,
      pending: list.filter((p) => p.result == null).length, hit_rate: dec.length ? won.length / dec.length : null,
      market_expected: mean(dec.map((p) => p.prob)), mean_edge: mean(dec.map((p) => p.edge)),
      roi: dec.length ? (won.reduce((a, p) => a + p.iddaa - 1, 0) - (dec.length - won.length)) / dec.length : null,
      gap: se == null ? null : [g, se] };
  }
  /* Spor bazında özet (sport: football varsayılan | basketball); o sporda kayıt yoksa null. §48 futbolda `scopes`: mevcut
     ligler ("main") ve yeni yarışmalar ("extra") ayrı; yeni yarışma kaydı yoksa boş (görünüm değişmez). §51 basketbolda
     Euroleague kaydı varsa pazar grupları yarışma bazında ayrı ("Euroleague MS" …) ve `scopes` NBA / Euroleague. Üst düzey = toplam. */
  function summary(store, sport) {
    const sp = sport === "basketball" ? "basketball" : "football";
    const all = Object.values((store && store.picks) || {}).filter((p) => sportOf(p) === sp);
    if (!all.length) return null;
    const groupsOf = (list, names) => MARKETS_BY[sp].filter((mk) => list.some((p) => p.market === mk))
      .map((mk) => ({ group: names[mk], market: mk, ...stats(list.filter((p) => p.market === mk)) }));
    if (sp === "basketball") {
      const el = all.filter(isElPick), nba = all.filter((p) => !isElPick(p));
      const scopes = !el.length ? [] : [nba.length ? { scope: "nba", name: "NBA", ...stats(nba) } : null,
        { scope: "euroleague", name: "Euroleague", ...stats(el) }].filter(Boolean);
      return { ...stats(all), groups: [...groupsOf(nba, NAMES_BY.basketball), ...groupsOf(el, EL_NAMES)], scopes,
        since: all.map((p) => p.at).sort()[0] };
    }
    const groups = groupsOf(all, NAMES_BY[sp]);
    const ex = all.filter(isExtraPick), main = all.filter((p) => !isExtraPick(p));
    const scopes = !ex.length ? [] : [main.length ? { scope: "main", name: "Mevcut ligler", ...stats(main) } : null,
      { scope: "extra", name: "Yeni yarışmalar", ...stats(ex) }].filter(Boolean);
    return { ...stats(all), groups, scopes, since: all.map((p) => p.at).sort()[0] };
  }

  return { STORE, EDGE, MARKETS, NAMES, MARKETS_BY, NAMES_BY, isExtraPick, scan, emptyStore, parseStore, serialize, record, settle, prune, summary, stats,
    toBackup, fromBackup, merge };
})();

if (typeof module !== "undefined") module.exports = Hunt;
