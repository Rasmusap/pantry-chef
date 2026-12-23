#!/usr/bin/env node
// Bentes køkken — fetches this week's supermarket offers and writes offers.json for the app.
//
// Usage:  node tools/fetch_offers.js [web-folder]     (default: ../web next to this file, or .. when published)
// Exit:   0 = all chains fine · 2 = at least one chain failed its check (old data for it is kept)
//
// A chain that fails its check is tried again a few times before it counts as failed (see WAITS): the
// source sometimes serves a half-empty leaflet for a while (Kvickly on 2026-12-22: 4 of about 160 offers).
//
// Each chain has one small READER below. When a chain changes how it publishes its leaflet, only its
// reader needs fixing. Readers return raw offers: [{ heading, price, prePrice, quantity, from, till }].
// The script keeps only offers that match an ingredient the app knows (core.js offerIngredient).
//
// Source today: the Tjek leaflet service the chains' own "avis" pages use (no key needed, read-only).
// Be gentle: a handful of requests per chain, twice a day.
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.resolve(process.argv[2] || (fs.existsSync(path.join(__dirname, '../web/core.js')) ? path.join(__dirname, '../web') : path.join(__dirname, '..')));
const OUT = path.join(WEB, 'offers.json');
const UA = 'bentes-koekken-offers/1.0 (weekly offers for a small recipe app)';
const MIN_OFFERS = 15; // fewer matched offers valid today than this from a chain = something is broken
const WAITS = process.env.CI ? [60, 300, 900] : [5]; // seconds before each new try; GitHub has time, a person at the keyboard doesn't

// ---------- load the app's ingredient knowledge ----------
globalThis.window = globalThis;
require(path.join(WEB, 'data.js'));
require(path.join(WEB, 'i18n.js'));
const R = path.join(WEB, 'recipes');
for (const f of ['words.js', ...fs.readdirSync(R).filter((x) => /^batch-.*\.js$/.test(x)).sort()]) require(path.join(R, f));
const C = require(path.join(WEB, 'core.js'));

// ---------- helpers ----------
const clock = { sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }; // replaced in the tests
async function getOnce(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: ctrl.signal });
    if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status} for ${url}`), { refused: res.status < 500 && res.status !== 429 });
    return await res.json();
  } finally { clearTimeout(timer); }
}
// Tries a dropped connection or a busy server again; a refusal (401, 403, 404 …) is final.
async function getJSON(url) {
  for (let attempt = 1; ; attempt += 1) {
    try { return await getOnce(url); } catch (e) {
      if (e.refused || attempt >= 3) throw e;
      await clock.sleep(attempt * 2000);
    }
  }
}
const dkDay = (iso) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Europe/Copenhagen' }); // YYYY-MM-DD in Danish time
function quantityText(q) {
  if (!q || !q.size || !q.unit) return '';
  const num = (n) => String(Math.round(n * 100) / 100).replace('.', ',');
  const size = q.size.from === q.size.to ? num(q.size.from) : `${num(q.size.from)}–${num(q.size.to)}`;
  const unit = { pcs: 'stk', g: 'g', kg: 'kg', ml: 'ml', cl: 'cl', l: 'l' }[q.unit.symbol] || q.unit.symbol;
  const pieces = q.pieces && q.pieces.from > 1 ? `${q.pieces.from} × ` : '';
  return `${pieces}${size} ${unit}`;
}

// ---------- reader: Tjek leaflet service ----------
// Picks the leaflets that are valid today and look like the weekly food leaflet, then reads their offers.
const TJEK = 'https://squid-api.tjek.com/v2';
const SKIP_LEAFLET = /nonfood|non-food|legetøj|julegave|katalog|skønhed|ud af huset|opskrift|magasin|vin\b|flasker|have|bolig|elektronik/i;
async function tjekReader(dealerId) {
  const now = Date.now();
  const catalogs = await getJSON(`${TJEK}/catalogs?dealer_ids=${dealerId}&limit=24`);
  const current = catalogs.filter((c) => Date.parse(c.run_from) <= now && now <= Date.parse(c.run_till) && !SKIP_LEAFLET.test(c.label || ''));
  const offers = [];
  for (const cat of current.slice(0, 3)) {
    for (let offset = 0; offset < Math.min(cat.offer_count || 0, 600); offset += 100) {
      await clock.sleep(400);
      const page = await getJSON(`${TJEK}/offers?catalog_id=${encodeURIComponent(cat.id)}&limit=100&offset=${offset}`);
      for (const o of page) {
        offers.push({ heading: o.heading, price: o.pricing && o.pricing.price, prePrice: o.pricing && o.pricing.pre_price,
          quantity: quantityText(o.quantity), from: dkDay(o.run_from), till: dkDay(o.run_till) });
      }
      if (page.length < 100) break;
    }
  }
  return { leaflets: current.map((c) => c.label), offers };
}

// ---------- the chains ----------
const CHAINS = [
  { id: 'netto', name: 'Netto', read: () => tjekReader('9ba51') },
  { id: 'foetex', name: 'føtex', read: () => tjekReader('bdf5A') },
  { id: 'meny', name: 'MENY', read: () => tjekReader('267e1m') },
  { id: 'kvickly', name: 'Kvickly', read: () => tjekReader('c1edq') },
];

// Raw offers → the ones the app can use. Throws when the result can't be right.
function check(chain, { leaflets, offers }, previous) {
  const seen = new Set();
  const matched = [];
  for (const o of offers) {
    if (typeof o.heading !== 'string' || typeof o.price !== 'number' || !(o.price > 0)) continue;
    const [c, ...more] = C.offerIngredients(o.heading); // "mayonnaise eller remoulade" counts for both
    if (!c) continue;
    const key = `${o.heading}|${o.price}|${o.till}`;
    if (seen.has(key)) continue;
    seen.add(key);
    matched.push({ h: o.heading.trim().slice(0, 120), c, ...(more.length ? { m: more } : {}), p: o.price, pp: typeof o.prePrice === 'number' ? o.prePrice : null, q: o.quantity, from: o.from, till: o.till });
  }
  const today = dkDay(Date.now());
  const valid = matched.filter((o) => o.from <= today && today <= o.till).length;
  const where = leaflets.length ? `leaflet: ${leaflets.join(', ')}` : 'no weekly leaflet found';
  if (valid < MIN_OFFERS) throw new Error(`only ${valid} food offers for today, from ${offers.length} offers in all (${where})`);
  // The same leaflet doesn't lose half its offers: then the source is only giving us a part of it.
  if (previous && previous.leaflets && previous.leaflets.join() === leaflets.join() && offers.length < previous.read / 2) {
    throw new Error(`only ${offers.length} offers where the same leaflet had ${previous.read} last time (${where})`);
  }
  matched.sort((a, b) => a.c.localeCompare(b.c) || a.p - b.p);
  return { name: chain.name, fetched: new Date().toISOString(), leaflets, read: offers.length, offers: matched };
}

// Reads every chain; the ones that fail get new tries after a wait. Returns the new file and what still failed.
async function refresh(previous, chains = CHAINS, waits = WAITS) {
  const before = (previous && previous.chains) || {};
  const done = {};
  const why = {};
  let todo = chains;
  for (let round = 0; todo.length && round <= waits.length; round += 1) {
    if (round) {
      console.log(`waiting ${waits[round - 1]} s before trying again: ${todo.map((c) => c.name).join(', ')}`);
      await clock.sleep(waits[round - 1] * 1000);
    }
    const again = [];
    for (const chain of todo) {
      try {
        if (process.env.OFFERS_BREAK === chain.id) throw new Error('forced failure (self-test of the alarm)');
        const r = check(chain, await chain.read(), before[chain.id]);
        done[chain.id] = r;
        console.log(`OK    ${chain.name}: ${r.offers.length} food offers kept of ${r.read} (${r.leaflets.join(', ')})`);
      } catch (e) {
        why[chain.id] = e.message;
        again.push(chain);
        console.log(`try ${round + 1} failed  ${chain.name}: ${e.message}`);
      }
      await clock.sleep(600);
    }
    todo = again;
  }
  const out = { v: 1, updated: new Date().toISOString(), note: 'Offers from the chains\' weekly leaflets. Prices can differ in your shop.', chains: {} };
  for (const chain of chains) {
    const data = done[chain.id] || before[chain.id]; // a failed chain keeps its last good offers; the app hides the expired ones
    if (data) out.chains[chain.id] = data;
  }
  const failed = todo.map((chain) => {
    const old = before[chain.id];
    const kept = old ? `the offers from ${dkDay(old.fetched || previous.updated)} are kept` : 'there are no older offers to show';
    return { name: chain.name, message: `${why[chain.id]}; ${kept}` };
  });
  // Check that the app itself accepts the file.
  const clean = C.sanitizeOffers(out);
  for (const id of Object.keys(out.chains)) {
    if (!clean.chains[id] || clean.chains[id].offers.length !== out.chains[id].offers.length) failed.push({ name: out.chains[id].name, message: 'the app would reject some of these offers' });
  }
  return { out, failed };
}

async function main() {
  let previous = null;
  try { previous = JSON.parse(fs.readFileSync(OUT, 'utf8')); } catch { /* first run */ }
  const { out, failed } = await refresh(previous);
  fs.writeFileSync(OUT, JSON.stringify(out));
  console.log(`wrote ${path.relative(process.cwd(), OUT)} (${Math.round(fs.statSync(OUT).size / 1024)} KB)`);
  for (const f of failed) {
    console.error(`FAIL  ${f.name}: ${f.message}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::error title=${f.name}::${f.message}`); // shown at the top of the run's page
  }
  process.exit(failed.length ? 2 : 0);
}
if (require.main === module) main().catch((e) => { console.error('FAIL  ' + e.message); process.exit(1); });
else module.exports = { refresh, check, tjekReader, clock, MIN_OFFERS };
