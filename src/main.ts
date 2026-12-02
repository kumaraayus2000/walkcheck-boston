import maplibregl, { GeoJSONSource, LngLatBoundsLike } from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import "./style.css";
import { Graph, Walk, GridSpec, Tile, parseTile, buildGraph, tilesAround, nearestNode, entryPoints, walkFrom, pathTo, WALK_M_PER_MIN } from "./graph";
import { Street, Hit, search, shardsFor, parseQuery } from "./geocode";
import { HoodData, HoodResult, computeHood, describe } from "./hood";

// ------------------------------------------------------------------ config
type Bucket = "grocery" | "pharmacy" | "laundry" | "transit" | "bus" | "bikeshare" | "coffee" | "gym" | "park" | "convenience" | "food" | "police";
const NEEDS: { id: Bucket; label: string; color: string; on: boolean }[] = [
  { id: "grocery", label: "Grocery store", color: "#2f9e44", on: true },
  { id: "pharmacy", label: "Pharmacy", color: "#e03131", on: true },
  { id: "transit", label: "T / train station", color: "#7048e8", on: true },
  { id: "bus", label: "Bus stop", color: "#9c36b5", on: false },
  { id: "laundry", label: "Laundromat", color: "#1c7ed6", on: true },
  { id: "coffee", label: "Coffee", color: "#8d5524", on: true },
  { id: "gym", label: "Gym / fitness", color: "#e67700", on: true },
  { id: "park", label: "Park", color: "#5c940d", on: true },
  { id: "bikeshare", label: "Bike share dock", color: "#1098ad", on: false },
  { id: "convenience", label: "Corner store", color: "#0b7285", on: false },
  { id: "food", label: "Restaurants", color: "#c2255c", on: false },
  { id: "police", label: "Police station", color: "#364fc7", on: false },
];
const NEED = Object.fromEntries(NEEDS.map((n) => [n.id, n])) as Record<Bucket, (typeof NEEDS)[number]>;
const HOME_COLORS = ["#155eef", "#e8590c", "#0f9d74"];
const LETTERS = ["A", "B", "C"];
const MAX_MIN = 25; // search radius; anything farther shows as "25+ min"
const EXAMPLE = [
  { label: "Example: Fenway", q: "75 Peterborough St" },
  { label: "Example: Inman Square", q: "7 Springfield St, Cambridge" },
  { label: "Example: Savin Hill", q: "49 Savin Hill Ave" },
];

// place row from build script: [bucket, name, lon, lat, node, snapMetres, address/info, groupId]
// (node is a global id in the tile file; we rewrite it to an index in the home's own graph)
// A park is several rows (access points along its edge) sharing one groupId.
type Place = [Bucket, string, number, number, number, number, string, number];
interface TileJson { places: Place[]; vibe: number[] }
interface Home {
  label: string; lon: number; lat: number;
  g?: Graph; places?: Place[]; placeIdx?: Map<Place, number>;
  town?: string | null;
  node?: number; offset?: number; walk?: Walk;
  reach?: Map<Bucket, { p: Place; min: number }[]>;
  hood?: HoodResult;
  marker?: maplibregl.Marker;
  query: string;
}

// ------------------------------------------------------------------ state
interface Meta { release: string; build: string; grid: GridSpec; tiles: number[]; nodes: number; edges: number; places: Record<string, number> }
let meta: Meta;
let towns: [string, string][] = [];   // index = town id stored per node in the tiles
let tileSet = new Set<number>();
let hood: HoodData | null = null;
let homes: Home[] = [{ label: "", lon: 0, lat: 0, query: "" }];
let selected = 0;
let limit = 10;
const needs = new Set<Bucket>(NEEDS.filter((n) => n.on).map((n) => n.id));
let route: { home: number; place: Place } | null = null;
const shards = new Map<string, Promise<Street[]>>();

const $ = <T extends HTMLElement>(s: string) => document.querySelector(s) as T;
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const fmtMin = (m: number) => (m > MAX_MIN ? `${MAX_MIN}+ min` : `${Math.max(1, Math.ceil(m))} min`);

// ------------------------------------------------------------------ map
const map = new maplibregl.Map({
  container: "map",
  style: "https://tiles.openfreemap.org/styles/positron",
  center: [-71.085, 42.345],
  zoom: 12.3,
  attributionControl: { compact: true, customAttribution: '<a href="https://overturemaps.org">Overture Maps</a>' },
});
map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");
const mapReady = new Promise<void>((r) => map.on("load", () => r()));

mapReady.then(() => {
  const empty = { type: "FeatureCollection", features: [] } as GeoJSON.FeatureCollection;
  map.addSource("walkshed", { type: "geojson", data: empty });
  map.addSource("route", { type: "geojson", data: empty });
  map.addSource("places", { type: "geojson", data: empty });
  map.addLayer({
    id: "walkshed", type: "line", source: "walkshed",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: {
      "line-color": ["get", "c"],
      "line-width": ["interpolate", ["linear"], ["zoom"], 12, 1.5, 16, 4],
      "line-opacity": ["interpolate", ["linear"], ["get", "f"], 0, 0.85, 1, 0.2],
    },
  });
  map.addLayer({
    id: "route-casing", type: "line", source: "route",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#fff", "line-width": 8 },
  });
  map.addLayer({
    id: "route", type: "line", source: "route",
    layout: { "line-cap": "round", "line-join": "round" },
    paint: { "line-color": "#111", "line-width": 4, "line-dasharray": [1, 1.4] },
  });
  map.addLayer({
    id: "places", type: "circle", source: "places",
    paint: {
      "circle-color": ["get", "c"],
      "circle-radius": ["interpolate", ["linear"], ["zoom"], 12, 3.5, 16, 7],
      "circle-stroke-color": "#fff", "circle-stroke-width": 1.5,
    },
  });
  map.addLayer({
    id: "places-label", type: "symbol", source: "places", minzoom: 15,
    layout: { "text-field": ["get", "name"], "text-size": 11, "text-offset": [0, 1.1], "text-anchor": "top", "text-font": ["Noto Sans Regular"] },
    paint: { "text-color": "#333", "text-halo-color": "#fff", "text-halo-width": 1.5 },
  });

  const popup = new maplibregl.Popup({ closeButton: false, offset: 8 });
  map.on("mouseenter", "places", () => (map.getCanvas().style.cursor = "pointer"));
  map.on("mouseleave", "places", () => (map.getCanvas().style.cursor = ""));
  map.on("click", "places", (e) => {
    const f = e.features![0];
    const p = homes[f.properties!.h as number].places![f.properties!.i as number];
    route = { home: selected, place: p };
    popup.setLngLat([p[2], p[3]])
      .setHTML(`<strong>${esc(p[1])}</strong><br>${esc(NEED[p[0]].label)} · ${f.properties!.min}${p[6] ? `<br><span class="muted">${esc(p[6])}</span>` : ""}`)
      .addTo(map);
    drawRoute();
    e.originalEvent.stopPropagation();
    (e as any).handled = true;
  });
  map.on("click", (e) => {
    if ((e as any).handled || !meta) return;
    if (map.queryRenderedFeatures(e.point, { layers: ["places"] }).length) return;
    const h = homes[selected];
    h.query = "";
    setHome(selected, `Dropped pin (${e.lngLat.lat.toFixed(4)}, ${e.lngLat.lng.toFixed(4)})`, e.lngLat.lng, e.lngLat.lat);
  });
});

// ------------------------------------------------------------------ data
// Some servers label .gz files "Content-Encoding: gzip" (the browser then inflates them for us),
// others serve the raw bytes. Inflate only if the gzip magic number is still there.
async function gunzipIfNeeded(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const b = new Uint8Array(buf, 0, 2);
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}

async function loadData() {
  // meta.json and hood.json are always revalidated; everything else is fetched as ?v=<build>, so a
  // browser or CDN holding files from a previous deploy can never mix them with the new ones
  const fresh = { cache: "no-cache" as RequestCache };
  meta = await fetch("/data/meta.json", fresh).then((r) => r.json());
  if (!meta.grid) throw new Error("stale meta.json");
  [towns, hood] = await Promise.all([
    fetch(dataUrl("towns.json")).then((r) => r.json()),
    // optional layer: the core comparison still works if it fails to load
    fetch("/data/hood.json", fresh).then((r) => (r.ok ? r.json() : null)).catch(() => null),
  ]);
  tileSet = new Set(meta.tiles);
  $("#meta-rel").textContent = meta.release + ".";
  $("#meta-net").textContent = `${(meta.edges / 1e6).toFixed(1)} million street, sidewalk and path segments across Massachusetts.`;
}

const dataUrl = (path: string, v = meta.build) => `/data/${path}?v=${v}`;

// Tiles: walking network (binary), places + neighbourhood points (JSON), walk-level crime (JSON, few tiles)
interface LoadedTile { tile: Tile; json: TileJson; crime: number[] }
const tileCache = new Map<number, Promise<LoadedTile | null>>();
function loadTile(id: number): Promise<LoadedTile | null> {
  if (!tileSet.has(id)) return Promise.resolve(null); // open water / out of state
  if (!tileCache.has(id)) {
    const hasCrime = hood?.crime_tiles.includes(id);
    const p = Promise.all([
      fetch(dataUrl(`t/${id}.bin.gz`)).then((r) => r.arrayBuffer()).then(gunzipIfNeeded).then(parseTile),
      fetch(dataUrl(`t/${id}.json`)).then((r) => r.json() as Promise<TileJson>),
      hasCrime ? fetch(dataUrl(`c/${id}.json`, hood!.crime_meta.fetched)).then((r) => (r.ok ? r.json() : [])).catch(() => []) : Promise.resolve([]),
    ]).then(([tile, json, crime]) => ({ tile, json, crime }));
    p.catch(() => tileCache.delete(id)); // let a later attempt retry after a network blip
    tileCache.set(id, p);
  }
  return tileCache.get(id)!;
}

function loadShard(key: string): Promise<Street[]> {
  if (!shards.has(key)) {
    shards.set(key, fetch(dataUrl(`addr/${key}.json`)).then((r) => (r.ok ? r.json() : [])).catch(() => []));
  }
  return shards.get(key)!;
}

async function geocode(q: string): Promise<Hit[]> {
  const keys = shardsFor(parseQuery(q).street);
  if (!keys.length) return [];
  const streets = (await Promise.all(keys.map(loadShard))).flat();
  const c = map.getCenter();
  return search(streets, q, 7, [c.lng, c.lat]);
}

// ------------------------------------------------------------------ analysis
const OUTSIDE = "That spot is outside Massachusetts, or too far from any street or path we know.";

/** Load the tiles around a home, stitch them, and run the walk. Returns an error message or null. */
async function analyse(h: Home): Promise<string | null> {
  const ids = tilesAround(meta.grid, h.lon, h.lat, MAX_MIN * WALK_M_PER_MIN + 300);
  const loaded = (await Promise.all(ids.map(loadTile))).filter((x): x is LoadedTile => !!x);
  if (!loaded.length) return OUTSIDE;
  const g = buildGraph(loaded.map((x) => x.tile));
  const snap = nearestNode(g, h.lon, h.lat);
  if (!snap || snap.dist > 300 || g.town[snap.node] >= towns.length) return OUTSIDE;
  h.g = g; h.node = snap.node; h.offset = snap.dist;
  h.walk = walkFrom(g, entryPoints(g, h.lon, h.lat), 0, MAX_MIN * WALK_M_PER_MIN);
  const [townName, county] = towns[g.town[snap.node]];
  h.town = townName;

  // places from all loaded tiles, with node ids rewritten into this graph
  const places: Place[] = [];
  const vibe: number[] = [], crime: number[] = [];
  for (const { json, crime: c } of loaded) {
    for (const p of json.places) {
      const n = g.local(p[4]);
      if (n >= 0) places.push([p[0], p[1], p[2], p[3], n, p[5], p[6], p[7]]);
    }
    for (let i = 0; i < json.vibe.length; i += 2) { const n = g.local(json.vibe[i + 1]); if (n >= 0) vibe.push(json.vibe[i], n); }
    for (let i = 0; i < c.length; i += 2) { const n = g.local(c[i + 1]); if (n >= 0) crime.push(c[i], n); }
  }
  h.places = places;
  h.placeIdx = new Map(places.map((x, i) => [x, i]));

  const reach = new Map<Bucket, { p: Place; min: number }[]>();
  for (const n of NEEDS) reach.set(n.id, []);
  const bestByGroup = new Map<number, { p: Place; min: number }>();
  for (const p of places) {
    const d = h.walk.dist[p[4]];
    if (!isFinite(d)) continue;
    const min = (d + p[5]) / WALK_M_PER_MIN;
    if (min > MAX_MIN) continue;
    const cur = bestByGroup.get(p[7]);
    if (!cur || min < cur.min) bestByGroup.set(p[7], { p, min });
  }
  for (const x of bestByGroup.values()) reach.get(x.p[0])!.push(x);
  for (const list of reach.values()) list.sort((a, b) => a.min - b.min);
  h.reach = reach;
  if (hood) {
    const parks = reach.get("park")!.filter((x) => x.min <= hood!.radius_m / WALK_M_PER_MIN).length;
    h.hood = computeHood(hood, { dist: h.walk.dist, vibe, crime, parks, town: townName, county });
  }
  return null;
}

const clearHome = (h: Home) => Object.assign(h, { g: undefined, walk: undefined, reach: undefined, hood: undefined, places: undefined, town: undefined });

async function setHome(i: number, label: string, lon: number, lat: number) {
  const h = homes[i];
  clearHome(h);
  Object.assign(h, { label, lon, lat });
  const my = (h as any).seq = ((h as any).seq ?? 0) + 1;
  selected = i;
  route = null;
  renderAll();
  $("#results").setAttribute("aria-busy", "true");
  let err: string | null;
  try { err = await analyse(h); } catch (e) { console.error(e); err = "Couldn't load the map data for that area. Check your connection and try again."; }
  $("#results").removeAttribute("aria-busy");
  if ((h as any).seq !== my || !homes.includes(h)) return; // a newer choice replaced this one
  if (err) { clearHome(h); h.label = ""; toast(err); }
  renderAll();
  saveHash();
  if (!err) fitToHome(h);
}

function fitToHome(h: Home) {
  const r = (limit * WALK_M_PER_MIN) / 111320;
  const b: LngLatBoundsLike = [[h.lon - r * 1.4, h.lat - r], [h.lon + r * 1.4, h.lat + r]];
  map.fitBounds(b, { padding: 30, duration: 600, maxZoom: 16 });
}

// ------------------------------------------------------------------ rendering
function renderHomes() {
  const box = $("#homes");
  box.innerHTML = "";
  homes.forEach((h, i) => {
    const row = document.createElement("div");
    row.className = "home" + (i === selected ? " sel" : "");
    row.style.setProperty("--c", HOME_COLORS[i]);
    row.innerHTML = `
      <button type="button" class="badge" title="Show apartment ${LETTERS[i]} on the map" aria-label="Select apartment ${LETTERS[i]}">${LETTERS[i]}</button>
      <div class="field">
        <input type="search" autocomplete="off" spellcheck="false" placeholder="Apartment address, e.g. 75 Peterborough St"
          aria-label="Address of apartment ${LETTERS[i]}" value="${esc(h.label || h.query)}" />
        <ul class="sugg" role="listbox" hidden></ul>
      </div>
      ${homes.length > 1 ? `<button type="button" class="x" aria-label="Remove apartment ${LETTERS[i]}" title="Remove">×</button>` : ""}`;
    box.appendChild(row);
    wireInput(row, i);
    row.querySelector(".badge")!.addEventListener("click", () => { selected = i; route = null; renderAll(); if (h.walk) fitToHome(h); });
    row.querySelector(".x")?.addEventListener("click", () => {
      h.marker?.remove();
      homes.splice(i, 1);
      homes.forEach((hh) => hh.marker?.remove());
      homes.forEach((hh) => (hh.marker = undefined));
      selected = Math.min(selected, homes.length - 1);
      route = null;
      renderAll(); saveHash();
    });
  });
  ($("#add-home") as HTMLButtonElement).hidden = homes.length >= 3;
}

function wireInput(row: HTMLElement, i: number) {
  const input = row.querySelector("input")!;
  const list = row.querySelector(".sugg") as HTMLUListElement;
  let hits: Hit[] = [], active = -1, timer = 0, seq = 0;
  const close = () => { list.hidden = true; active = -1; };
  const choose = (hit: Hit) => {
    close();
    homes[i].query = "";
    input.value = hit.label;
    setHome(i, hit.label, hit.lon, hit.lat);
  };
  const paint = () => {
    list.innerHTML = hits.length
      ? hits.map((h, k) => `<li role="option" class="${k === active ? "on" : ""}" data-k="${k}">${esc(h.label)}</li>`).join("")
      : `<li class="none">No Massachusetts address matches. Try the street name only, add the town after a comma, or click the map.</li>`;
    list.hidden = false;
  };
  input.addEventListener("focus", () => { if (selected !== i) { selected = i; renderMapLayers(); markHomeSelection(); } });
  input.addEventListener("input", () => {
    homes[i].query = input.value;
    clearTimeout(timer);
    const q = input.value.trim();
    if (parseQuery(q).street.length < 2) { close(); return; }
    const my = ++seq;
    timer = window.setTimeout(async () => {
      const res = await geocode(q);
      if (my !== seq) return;
      hits = res; active = hits.length ? 0 : -1; paint();
    }, 120);
  });
  input.addEventListener("keydown", (e) => {
    if (list.hidden) return;
    if (e.key === "ArrowDown") { active = Math.min(hits.length - 1, active + 1); paint(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { active = Math.max(0, active - 1); paint(); e.preventDefault(); }
    else if (e.key === "Enter" && hits[active]) { choose(hits[active]); e.preventDefault(); }
    else if (e.key === "Escape") close();
  });
  input.addEventListener("blur", () => setTimeout(close, 150));
  list.addEventListener("mousedown", (e) => {
    const li = (e.target as HTMLElement).closest("li[data-k]") as HTMLElement | null;
    if (li) { e.preventDefault(); choose(hits[+li.dataset.k!]); }
  });
}

function markHomeSelection() {
  document.querySelectorAll("#homes .home").forEach((el, i) => el.classList.toggle("sel", i === selected));
  document.querySelectorAll("#results th[data-h]").forEach((el) => el.classList.toggle("sel", +(el as HTMLElement).dataset.h! === selected));
}

function renderNeeds() {
  $("#needs").innerHTML = NEEDS.map((n) =>
    `<button type="button" class="chip ${needs.has(n.id) ? "on" : ""}" data-id="${n.id}" aria-pressed="${needs.has(n.id)}" style="--c:${n.color}"><i></i>${n.label}</button>`).join("");
  document.querySelectorAll("#limit button").forEach((b) => {
    const on = +(b as HTMLElement).dataset.min! === limit;
    b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); b.setAttribute("role", "radio");
  });
}

function renderResults() {
  const box = $("#results");
  const ready = homes.map((h, i) => ({ h, i })).filter((x) => x.h.reach);
  const pending = homes.some((h) => h.label && !h.reach);
  if (!ready.length && pending) { box.innerHTML = `<p class="hint">Loading the streets around that address…</p>`; return; }
  if (!ready.length) {
    box.innerHTML = `<div class="empty">
      <p>Add an apartment above to see its 10-minute walk. Add up to three to compare them side by side.</p>
      <button type="button" class="primary" id="example">Try it with three example addresses</button></div>`;
    $("#example").addEventListener("click", runExample);
    return;
  }
  const rows = NEEDS.filter((n) => needs.has(n.id));
  const nearest = (h: Home, b: Bucket) => h.reach!.get(b)![0];
  const within = (h: Home, b: Bucket) => h.reach!.get(b)!.filter((x) => x.min <= limit).length;
  // the score counts everyday errands; restaurants and police stations are shown but not scored
  const essentials = rows.filter((r) => r.id !== "food" && r.id !== "police");
  const scores = ready.map(({ h }) => essentials.filter((r) => (nearest(h, r.id)?.min ?? Infinity) <= limit).length);
  const best = Math.max(...scores);

  let verdict = "";
  if (ready.length > 1 && essentials.length) {
    const winners = ready.filter((_, k) => scores[k] === best).map((x) => LETTERS[x.i]);
    verdict = winners.length === ready.length
      ? `All ${ready.length} cover the same number of your needs within ${limit} min. Compare the times below.`
      : `<b>${winners.join(" & ")}</b> ${winners.length > 1 ? "cover" : "covers"} the most of what you need within ${limit} minutes.`;
  }

  let html = verdict ? `<p class="verdict">${verdict}</p>` : "";
  html += `<div class="tablewrap"><table><thead><tr><th scope="col"><span class="sr">Need</span></th>`;
  ready.forEach(({ i }, k) => {
    html += `<th scope="col" data-h="${i}" class="${i === selected ? "sel" : ""}" style="--c:${HOME_COLORS[i]}">
      <button type="button" class="hbtn" data-h="${i}"><span class="badge sm">${LETTERS[i]}</span>
      ${essentials.length ? `<span class="score">${scores[k]}/${essentials.length}</span><span class="muted">within ${limit} min</span>` : ""}</button></th>`;
  });
  html += `</tr></thead><tbody>`;
  for (const r of rows) {
    const mins = ready.map(({ h }) => nearest(h, r.id)?.min ?? Infinity);
    const bestMin = Math.min(...mins);
    html += `<tr><th scope="row"><i class="dot" style="--c:${r.color}"></i>${r.label}</th>`;
    ready.forEach(({ h, i }, k) => {
      const n = nearest(h, r.id);
      const cnt = within(h, r.id);
      if (!n) { html += `<td class="miss"><span class="t">${MAX_MIN}+ min</span><span class="muted">none nearby</span></td>`; return; }
      const ok = n.min <= limit;
      const isBest = ready.length > 1 && isFinite(bestMin) && Math.ceil(mins[k]) === Math.ceil(bestMin);
      const isRoute = route && route.home === i && route.place === n.p;
      html += `<td class="${ok ? "ok" : "far"}${isBest ? " best" : ""}${isRoute ? " routed" : ""}">
        <button type="button" class="cell" data-h="${i}" data-b="${r.id}" title="Show the walk to ${esc(n.p[1])}">
          <span class="t">${r.id === "food" ? `${cnt}` : fmtMin(n.min)}</span>
          <span class="muted">${r.id === "food" ? `within ${limit} min` : esc(n.p[1])}</span>
          ${r.id !== "food" && cnt > 1 ? `<span class="more">+${cnt - 1} more within ${limit} min</span>` : ""}
        </button></td>`;
    });
    html += `</tr>`;
  }
  html += `</tbody></table></div>
    <p class="hint">Click any time to draw the walking route. Green = within ${limit} min. Coloured lines on the map are every street you can reach from <b style="color:${HOME_COLORS[selected]}">${LETTERS[selected]}</b> in ${limit} minutes.</p>
    ${renderHood(ready)}
    <div class="share"><button type="button" class="ghost" id="copy">Copy link to this comparison</button></div>`;
  box.innerHTML = html;

  box.querySelectorAll<HTMLButtonElement>("button.cell").forEach((b) => b.addEventListener("click", () => {
    const i = +b.dataset.h!, bucket = b.dataset.b as Bucket;
    selected = i;
    const n = nearest(homes[i], bucket);
    route = n ? { home: i, place: n.p } : null;
    renderAll();
    if (route) fitRoute();
  }));
  box.querySelectorAll<HTMLButtonElement>("button.hbtn").forEach((b) => b.addEventListener("click", () => {
    selected = +b.dataset.h!; route = null; renderAll(); fitToHome(homes[selected]);
  }));
  $("#copy").addEventListener("click", async () => {
    try { await navigator.clipboard.writeText(location.href); toast("Link copied. Anyone with it sees this same comparison."); }
    catch { toast("Copy the address bar to share this comparison."); }
  });
}

const VIBE_ROWS: [string, string, string][] = [
  ["nightlife", "Nightlife", "bars, pubs, music venues"],
  ["dining", "Places to eat", "restaurants, cafés, bakeries"],
  ["shops", "Shops", "any retail"],
  ["family", "Family", "schools, daycare, playgrounds"],
  ["students", "Students", "college & campus buildings"],
  ["arts", "Arts & culture", "museums, galleries, theatres"],
  ["parks", "Green space", "parks you can reach"],
];
const CRIME_ROWS: [string, string, string][] = [
  ["person", "Against people", "assault, robbery, threats"],
  ["property", "Property", "break-ins, car & bike theft, vandalism"],
];

function pctCell(n: number | string, pct: number | null, cmp: string, warn = false) {
  if (pct === null) return `<td></td>`;
  const p = Math.min(99, Math.max(1, Math.round(pct))); // "higher than 100% of homes" can't be true
  const word = p >= 55 ? `higher than ${p}% of ${cmp}` : p <= 45 ? `lower than ${100 - p}% of ${cmp}` : `typical for ${cmp}`;
  const cls = warn ? (p >= 75 ? "hi" : p <= 35 ? "lo" : "") : "";
  return `<td><div class="pc ${cls}"><span class="t">${n}</span>
    <span class="pbar" aria-hidden="true"><i style="width:${Math.max(3, p)}%"></i></span>
    <span class="muted">${word}</span></div></td>`;
}

function townCrimeNote(h: Home): string {
  const town = h.hood?.town;
  if (!hood || !town) return "";
  const r = hood.town_crime.towns[town];
  if (!r) return `${town} police didn't report ${hood.town_crime.year} data to the FBI`;
  if (!r.ok) return `${town} reported only ${r.months} of 12 months for ${hood.town_crime.year}, too incomplete to compare`;
  return "";
}

function walkCrimeNote(h: Home): string {
  const town = h.hood?.town;
  if (!hood || !town) return "";
  if (town === "Boston") return `Boston's open-data portal was offline at the last refresh (${hood.crime_meta.fetched}); retried weekly`;
  return `${town} doesn't publish where incidents happen`;
}

function renderHood(ready: { h: Home; i: number }[]): string {
  if (!hood || !ready.some(({ h }) => h.hood)) return "";
  const R = Math.round(hood.radius_m / WALK_M_PER_MIN);
  const cols = ready.length + 1;
  let t = `<h2 class="sec">What it's like to live there</h2>
    <p class="hint">Everything within a ${R}-minute walk. Each number is compared with real homes in the same city (or county, for smaller towns), shown under each letter.</p>
    <div class="tablewrap"><table class="hood"><thead><tr><th scope="col"><span class="sr">Measure</span></th>`;
  ready.forEach(({ h, i }) => (t += `<th scope="col" style="--c:${HOME_COLORS[i]}"><span class="badge sm">${LETTERS[i]}</span>
    <span class="sub">vs. homes in ${esc(h.hood?.compareWith ?? "")}</span></th>`));
  t += `</tr></thead><tbody><tr class="tags"><th scope="row">In short</th>`;
  ready.forEach(({ h }) => (t += `<td><ul>${h.hood ? describe(h.hood).map((d) => `<li>${esc(d)}</li>`).join("") : ""}</ul></td>`));
  t += `</tr>`;
  for (const [k, label, sub] of VIBE_ROWS) {
    t += `<tr><th scope="row">${label}<span class="sub">${sub}</span></th>`;
    ready.forEach(({ h }) => (t += h.hood ? pctCell(h.hood.vibe[k].n, h.hood.vibe[k].pct, "homes") : "<td></td>"));
    t += `</tr>`;
  }

  // town-wide rates: every town that reported a full year to the FBI
  const tc = hood.town_crime;
  t += `<tr class="grp"><th scope="rowgroup" colspan="${cols}">Reported crime, whole town
    <span class="sub">per 1,000 residents, ${tc.year} · FBI NIBRS · compared with ${tc.towns_with_full_year} Massachusetts towns</span></th></tr>`;
  CRIME_ROWS.forEach(([k, label, sub], row) => {
    t += `<tr><th scope="row">${label}<span class="sub">${sub}</span></th>`;
    ready.forEach(({ h }) => {
      const r = h.hood?.townCrime;
      if (r && r.ok) t += pctCell(`${(r as any)[k].toFixed(1)} <small>${esc(h.hood!.town!)}</small>`, (r as any)["pct_" + k], "Mass. towns", true);
      else if (row === 0) t += `<td rowspan="2" class="na"><span class="muted wrap">${townCrimeNote(h)}</span></td>`;
    });
    t += `</tr>`;
  });

  // walk-level: only cities that publish incident locations
  if (ready.some(({ h }) => h.hood?.walkCrime || h.hood?.town === "Boston")) {
    t += `<tr class="grp"><th scope="rowgroup" colspan="${cols}">Reported crime within a ${R}-minute walk
      <span class="sub">last 12 months (${hood.crime_meta.since} to ${hood.crime_meta.fetched}) · city police open data</span></th></tr>`;
    CRIME_ROWS.forEach(([k, label, sub], row) => {
      t += `<tr><th scope="row">${label}<span class="sub">${sub}</span></th>`;
      ready.forEach(({ h }) => {
        const c = h.hood?.walkCrime;
        if (c) t += pctCell(c[k].n, c[k].pct, `${h.hood!.town} homes`, true);
        else if (row === 0) t += `<td rowspan="2" class="na"><span class="muted wrap">${walkCrimeNote(h)}</span></td>`;
      });
      t += `</tr>`;
    });
  }
  t += `</tbody></table></div>
    <p class="hint caveat"><b>How to read crime numbers:</b> these are police <em>reports</em>, not risk. Busy downtowns
    get more reports because more people pass through than live there, and tourist towns (Nantucket, Provincetown) look high
    because summer visitors aren't counted as residents. Shoplifting, fraud, drug and traffic offences are left out because
    they say little about living somewhere. Walk-level data exists only where a city publishes incident locations
    (Cambridge by block, Somerville by census block).</p>`;
  return t;
}

function renderMapLayers() {
  if (!map.getSource("walkshed")) return;
  const h = homes[selected];
  const graph = h?.g!;
  const shed: GeoJSON.Feature[] = [];
  const pts: GeoJSON.Feature[] = [];
  if (h?.walk && graph) {
    const lim = limit * WALK_M_PER_MIN, { dist } = h.walk, color = HOME_COLORS[selected];
    for (let u = 0; u < graph.n; u++) {
      const du = dist[u];
      if (!(du <= lim)) continue;
      for (let k = graph.off[u]; k < graph.off[u + 1]; k++) {
        const v = graph.to[k];
        if (v < u && dist[v] <= lim) continue; // draw each undirected edge once
        const dv = dist[v];
        if (dv <= lim || du + graph.w[k] <= lim + 40) {
          shed.push({ type: "Feature", properties: { f: Math.max(du, Math.min(dv, lim)) / lim, c: color },
            geometry: { type: "LineString", coordinates: [[graph.lon[u], graph.lat[u]], [graph.lon[v], graph.lat[v]]] } });
        }
      }
    }
    for (const [b, list] of h.reach!) {
      if (!needs.has(b)) continue;
      for (const { p, min } of list) {
        if (min > limit) break;
        pts.push({ type: "Feature", properties: { h: selected, i: h.placeIdx!.get(p), c: NEED[b].color, name: p[1], min: fmtMin(min) },
          geometry: { type: "Point", coordinates: [p[2], p[3]] } });
      }
    }
  }
  (map.getSource("walkshed") as GeoJSONSource).setData({ type: "FeatureCollection", features: shed });
  (map.getSource("places") as GeoJSONSource).setData({ type: "FeatureCollection", features: pts });
  drawRoute();

  homes.forEach((hh, i) => {
    // keep the pin while a new spot is loading (label set, walk not ready yet)
    if (!hh.walk && !hh.label) { hh.marker?.remove(); hh.marker = undefined; return; }
    if (!hh.marker) {
      const el = document.createElement("div");
      el.className = "pin";
      el.innerHTML = `<span>${LETTERS[i]}</span>`;
      el.title = `Apartment ${LETTERS[i]}: drag to move`;
      el.style.setProperty("--c", HOME_COLORS[i]);
      let dragged = false;
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        if (dragged) { dragged = false; return; } // the click that ends a drag isn't a selection
        selected = homes.indexOf(hh); route = null; renderAll();
      });
      const m = new maplibregl.Marker({ element: el, anchor: "bottom", draggable: true }).setLngLat([hh.lon, hh.lat]).addTo(map);
      m.on("dragstart", () => { dragged = true; });
      // drag a pin to fine-tune where the apartment is: everything is recomputed for the new spot
      m.on("dragend", () => {
        const k = homes.indexOf(hh);
        if (k < 0) return;
        const { lng, lat } = m.getLngLat();
        hh.query = "";
        setHome(k, `Dropped pin (${lat.toFixed(4)}, ${lng.toFixed(4)})`, lng, lat);
        setTimeout(() => (dragged = false), 0);
      });
      hh.marker = m;
    }
    hh.marker.setLngLat([hh.lon, hh.lat]);
    hh.marker.getElement().classList.toggle("sel", i === selected);
  });
}

function drawRoute() {
  const src = map.getSource("route") as GeoJSONSource | undefined;
  if (!src) return;
  const h = route && homes[route.home];
  if (!route || !h?.walk) { src.setData({ type: "FeatureCollection", features: [] }); return; }
  const p = route.place;
  const coords = [[h.lon, h.lat], ...pathTo(h.g!, h.walk, p[4]), ...routeEnd(p)];
  src.setData({ type: "Feature", properties: {}, geometry: { type: "LineString", coordinates: coords } });
}

// parks are reached at their edge (the access node); everything else at the place itself
const routeEnd = (p: Place): [number, number][] => (p[0] === "park" ? [] : [[p[2], p[3]]]);

function fitRoute() {
  if (!route) return;
  const h = homes[route.home], p = route.place;
  const coords = [[h.lon, h.lat], ...pathTo(h.g!, h.walk!, p[4]), ...routeEnd(p)] as [number, number][];
  const b = new maplibregl.LngLatBounds(coords[0], coords[0]);
  coords.forEach((c) => b.extend(c));
  map.fitBounds(b, { padding: 60, duration: 600, maxZoom: 17 });
}

function renderAll() {
  renderHomes();
  renderNeeds();
  renderResults();
  renderMapLayers();
}

let toastTimer = 0;
function toast(msg: string) {
  let el = document.getElementById("toast");
  if (!el) { el = document.createElement("div"); el.id = "toast"; el.setAttribute("role", "status"); document.body.appendChild(el); }
  el.textContent = msg; el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => el!.classList.remove("show"), 3500);
}

// ------------------------------------------------------------------ URL state
function saveHash() {
  const hs = homes.filter((h) => h.walk).map((h) => `${h.lat.toFixed(5)},${h.lon.toFixed(5)},${encodeURIComponent(h.label)}`);
  const parts = [];
  if (hs.length) parts.push("h=" + hs.join("~"));
  if (limit !== 10) parts.push("t=" + limit);
  const defaults = NEEDS.filter((n) => n.on).map((n) => n.id).join(",");
  const cur = NEEDS.filter((n) => needs.has(n.id)).map((n) => n.id).join(",");
  if (cur !== defaults) parts.push("n=" + cur);
  history.replaceState(null, "", parts.length ? "#" + parts.join("&") : location.pathname);
}

async function loadHash() {
  const q = new URLSearchParams(location.hash.slice(1));
  const t = +(q.get("t") ?? 10);
  if ([5, 10, 15].includes(t)) limit = t;
  if (q.has("n")) {
    needs.clear();
    q.get("n")!.split(",").forEach((id) => { if (id in NEED) needs.add(id as Bucket); });
  }
  const hs = (q.get("h") ?? "").split("~").filter(Boolean).slice(0, 3);
  if (hs.length) {
    homes = hs.map((s) => {
      const [lat, lon, ...rest] = s.split(",");
      return { lat: +lat, lon: +lon, label: decodeURIComponent(rest.join(",")), query: "" };
    }).filter((h) => isFinite(h.lat) && isFinite(h.lon));
    if (!homes.length) homes = [{ label: "", lon: 0, lat: 0, query: "" }];
    renderAll();
    await Promise.all(homes.map(async (h) => { if (await analyse(h).catch(() => OUTSIDE)) { clearHome(h); h.label = ""; } }));
  }
}

async function runExample() {
  homes.forEach((h) => h.marker?.remove());
  homes = [];
  for (const ex of EXAMPLE) {
    const [hit] = await geocode(ex.q);
    if (hit) { const h: Home = { label: hit.label, lon: hit.lon, lat: hit.lat, query: "" }; if (!(await analyse(h))) homes.push(h); }
  }
  if (!homes.length) homes = [{ label: "", lon: 0, lat: 0, query: "" }];
  selected = 0; route = null;
  renderAll(); saveHash();
  const b = new maplibregl.LngLatBounds();
  homes.forEach((h) => h.walk && b.extend([h.lon, h.lat]));
  if (!b.isEmpty()) map.fitBounds(b, { padding: 80, duration: 600, maxZoom: 15 });
}

// ------------------------------------------------------------------ wiring
$("#add-home").addEventListener("click", () => {
  if (homes.length >= 3) return;
  homes.push({ label: "", lon: 0, lat: 0, query: "" });
  selected = homes.length - 1;
  renderAll();
  (document.querySelectorAll("#homes input")[selected] as HTMLInputElement)?.focus();
});
$("#needs").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button.chip") as HTMLElement | null;
  if (!b) return;
  const id = b.dataset.id as Bucket;
  needs.has(id) ? needs.delete(id) : needs.add(id);
  renderNeeds(); renderResults(); renderMapLayers(); saveHash();
});
$("#limit").addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest("button") as HTMLElement | null;
  if (!b) return;
  limit = +b.dataset.min!;
  renderNeeds(); renderResults(); renderMapLayers(); saveHash();
  if (homes[selected]?.walk) fitToHome(homes[selected]);
});

renderNeeds();
// The comparison works without the basemap: render it as soon as our data is in, and add
// map layers whenever the tiles finish (or never, if the tile server is down).
loadData().then(async () => {
  $("#loading").textContent = "Loading the streets around your apartments…";
  await loadHash();
  $("#loading").remove();
  renderAll();
  mapReady.then(() => {
    renderMapLayers();
    const b = new maplibregl.LngLatBounds();
    homes.forEach((h) => h.walk && b.extend([h.lon, h.lat]));
    if (!b.isEmpty()) map.fitBounds(b, { padding: 100, duration: 0, maxZoom: 15 });
  });
}).catch((err) => {
  console.error(err);
  $("#loading").textContent = "Couldn't load the map data. Please refresh.";
});
