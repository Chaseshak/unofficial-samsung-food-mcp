/**
 * Storage places: the user's own names for where food is kept ("Freezer garden shed", "Boiler
 * room"), each mapped to one of the three storage locations Samsung Food knows (fridge, freezer,
 * pantry). Shelf life is always computed for the Samsung location. A place with location "auto"
 * ("Vorrat", "somewhere") has no fixed location: the location comes from the food graph per item.
 *
 * Samsung Food pantry entries have no free text field besides the name, so the place of an entry is
 * kept next to the configuration: { places: [...], items: { <pantry item id>: <place id> } }.
 * The default store is places.json in the config directory (mode 600); the hosted connector passes
 * a store per user. A store is { load() -> data|null, save(data) }.
 */

import fs from 'node:fs';
import path from 'node:path';
import { CONFIG_DIR } from './auth.js';
import { writeFileAtomic } from './fsutil.js';
import { normalizeLocation } from './foodgraph.js';

export const PLACES_FILE = path.join(CONFIG_DIR, 'places.json');
export const MAX_PLACES = 30;
const LOCATIONS = ['fridge', 'freezer', 'pantry', 'flex'];

export const filePlacesStore = {
  load() {
    try {
      return JSON.parse(fs.readFileSync(PLACES_FILE, 'utf8'));
    } catch {
      return null;
    }
  },
  save(data) {
    writeFileAtomic(PLACES_FILE, `${JSON.stringify(data, null, 2)}\n`, 0o600);
  },
};

/** A store in memory (tests, one-off clients). */
export function memoryPlacesStore(initial = null) {
  let data = initial ? structuredClone(initial) : null;
  return {
    load: () => (data ? structuredClone(data) : null),
    save: (d) => {
      data = structuredClone(d);
    },
  };
}

/** Lower case, umlauts spelled out, only letters and digits: "Gefrierschrank Gartenhaus" -> "gefrierschrankgartenhaus". */
export function foldKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

const words = (text) =>
  String(text ?? '')
    .split(/[^\p{L}\p{N}]+/u)
    .map(foldKey)
    .filter(Boolean);

/** Reads the stored data; always returns { places, items }. */
export function loadPlaces(store) {
  const d = store?.load() ?? null;
  return { places: Array.isArray(d?.places) ? d.places : [], items: d?.items && typeof d.items === 'object' ? d.items : {} };
}

/**
 * Validates and normalizes a new place list (throws with a readable message).
 * Location aliases ("Tiefkühler") are accepted and stored as fridge | freezer | pantry | flex.
 */
export function normalizePlaceList(list) {
  if (list.length > MAX_PLACES) throw new Error(`at most ${MAX_PLACES} places`);
  const out = [];
  const keys = new Map();
  const claim = (key, owner) => {
    if (!key) return;
    const other = keys.get(key);
    if (other && other !== owner) throw new Error(`"${key}" is used by two places (${other} and ${owner}); names and aliases must be unique`);
    keys.set(key, owner);
  };
  for (const p of list) {
    const location = String(p.location).trim().toLowerCase() === 'auto' ? 'auto' : normalizeLocation(p.location);
    if (!location) throw new Error(`place "${p.name}": unknown location "${p.location}" (fridge | freezer | pantry | flex | auto)`);
    if (location === 'auto' && p.default) throw new Error(`place "${p.name}": a place with location auto cannot be a default`);
    const id = p.id;
    if (out.some((o) => o.id === id)) throw new Error(`duplicate place id "${id}"`);
    const aliases = [...new Set((p.aliases ?? []).map((a) => a.trim()).filter(Boolean))];
    for (const k of [id, p.name, ...aliases]) claim(foldKey(k), id);
    out.push({ id, name: p.name.trim(), location, ...(aliases.length ? { aliases } : {}), ...(p.default ? { default: true } : {}) });
  }
  for (const loc of LOCATIONS) {
    const defs = out.filter((p) => p.location === loc && p.default);
    if (defs.length > 1) throw new Error(`more than one default place for ${loc}: ${defs.map((p) => p.id).join(', ')}`);
  }
  return out;
}

/** The place an entry goes to when only the Samsung location is known, plus whether that is a real choice. Auto places are never picked. */
export function placeForLocation(places, location) {
  const here = places.filter((p) => p.location === location);
  if (!here.length) return { place: null, choices: [] };
  if (here.length === 1) return { place: here[0], choices: [] };
  return { place: here.find((p) => p.default) ?? null, choices: here };
}

/**
 * Resolves a user's word for a place: a configured place (id, name or alias, tolerant spelling),
 * else a storage location word ("Kühlschrank", "cellar"), else a configured place whose name
 * contains all the given words, if exactly one does ("Gartenhaus"). Exact names and aliases always
 * win over partial matches.
 * @returns {{place: object|null, location: string|null}}  both null when nothing fits; location is
 *   null for an auto place (the caller picks it per item)
 */
export function resolvePlace(places, value) {
  const key = foldKey(value);
  if (!key) return { place: null, location: null };
  const exact = places.find((p) => [p.id, p.name, ...(p.aliases ?? [])].some((k) => foldKey(k) === key));
  if (exact) return { place: exact, location: fixed(exact) };
  const location = normalizeLocation(value) ?? normalizeLocation(String(value).split(/[\s-]+/)[0]);
  if (location) return { place: null, location };
  const q = words(value);
  const partial = places.filter((p) => {
    const w = new Set([p.name, ...(p.aliases ?? [])].flatMap(words));
    return q.every((t) => w.has(t));
  });
  if (partial.length === 1) return { place: partial[0], location: fixed(partial[0]) };
  return { place: null, location: null };
}

const fixed = (p) => (p.location === 'auto' ? null : p.location);

/** The place of a pantry entry: its assignment if it still fits the entry's location, else the only place there. */
export function placeOfItem(data, item) {
  const loc = normalizeLocation(item.locationCode);
  const assigned = data.places.find((p) => p.id === data.items[item.id]);
  if (assigned && (!loc || assigned.location === 'auto' || assigned.location === loc)) return assigned;
  if (!loc) return null;
  const here = data.places.filter((p) => p.location === loc);
  return here.length === 1 ? here[0] : null;
}

export const placeRef = (p) => (p ? { id: p.id, name: p.name } : null);
