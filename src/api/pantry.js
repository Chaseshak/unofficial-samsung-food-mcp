/**
 * Client methods: pantry with storage places, and recording a shopping trip (groceries_bought).
 * Installed onto SamsungFood.prototype by ./index.js. The plain pantry calls live in core/client.js.
 */

import { toProtoDate } from '../core/client.js';
import { today, addDays } from '../core/dates.js';
import { loadGraph, storageInfo, locationCode, normalizeLocation, LOCATION_LABEL, LOCATION } from '../core/foodgraph.js';
import { loadPlaces, normalizePlaceList, placeForLocation, placeOfItem, placeRef, resolvePlace, foldKey } from '../core/places.js';

const FL = 'whisk.x.foodlist.v1.FoodlistAPI/';
const LOCATION_NAMES = ['fridge', 'freezer', 'pantry', 'flex'];

/** A default place that only keeps a few days and could go in the freezer: worth asking. */
const SHORT_SHELF_LIFE_DAYS = 7;

/** Word stem for tolerant name comparison: "Nudeln" = "nudel", "Tomatoes" = "tomato", "Hähnchen" = "haehnchen". */
function stem(word) {
  if (word.length > 4 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  for (const suffix of ['en', 'er', 'es', 'e', 'n', 's']) {
    if (word.length >= suffix.length + 3 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  }
  return word;
}

/** Comparable form of a food name: folded, word stems joined. */
export function nameKey(text) {
  return String(text ?? '')
    .split(/[^\p{L}\p{N}]+/u)
    .map(foldKey)
    .filter(Boolean)
    .map(stem)
    .join(' ');
}

/** Food graph entry for an item: an exact hit on the name, then on matchName, then the best guess. */
function lookupFood(name, matchName) {
  const own = storageInfo(name);
  if (own?.exact) return own;
  const alt = matchName ? storageInfo(matchName) : null;
  if (alt?.exact) return alt;
  return own ?? alt;
}

/** "Frische Champignons (500 g)" -> name "Frische Champignons", quantity "500 g"; "2 Zwiebeln" -> "Zwiebeln", "2". */
const UNIT = String.raw`(?:g|kg|mg|ml|cl|dl|l|lb|oz|x|st|stk|stück|pcs?|pack|packs?|packung(?:en)?|dosen?|cans?|stangen?|bund|bunches?|beutel|flaschen?|bottles?|gläser|glas|jars?|becher|scheiben|slices?)\.?`;
const TRAILING_QTY = new RegExp(String.raw`^(.*\S)\s*[(\[]\s*(\d[^)\]]*)[)\]]$`, 'u');
const LEADING_QTY = new RegExp(String.raw`^(\d+(?:[.,]\d+)?\s*(?:${UNIT})?|\d+\s*x\s*\d+(?:[.,]\d+)?\s*(?:${UNIT})?)\s+(\p{L}.*)$`, 'iu');
const TRAILING_AMOUNT = new RegExp(String.raw`^(\p{L}.*\S)\s+(\d+(?:[.,]\d+)?\s*${UNIT})$`, 'iu');
export function splitQuantity(name) {
  const t = TRAILING_QTY.exec(name) ?? TRAILING_AMOUNT.exec(name);
  if (t) return { name: t[1], quantity: t[2].trim() };
  const l = LEADING_QTY.exec(name);
  if (l) return { name: l[2], quantity: l[1].trim() };
  return { name, quantity: null };
}

/** Labels of the storage locations in the account language, from the app's dictionaries (built-in English labels if that fails). */
async function locationLabels(sf) {
  if (sf._cache.locationLabels) return sf._cache.locationLabels;
  const labels = { ...LOCATION_LABEL };
  try {
    const res = await sf.call('whisk.x.provision.v1.ProvisionAPI/GetDictionaries', {
      language: sf.locale.split('-')[0].toLowerCase(),
      responseMask: { paths: ['food_item_locations'] },
    });
    for (const l of res.foodItemLocations ?? []) if (l.code && l.displayName) labels[l.code] = l.displayName;
  } catch {
    // labels are cosmetic
  }
  return (sf._cache.locationLabels = labels);
}

const label = (labels, loc) => (loc === 'auto' ? 'auto (per food)' : loc ? labels[LOCATION[loc]] : null);
const isLocationWord = (raw) => LOCATION_NAMES.includes(String(raw).trim().toLowerCase());

/**
 * Resolves place/location input of one entry.
 * @returns {{place, location, placeNote, unknown}}
 */
function resolveInput(places, { place, location }) {
  const raw = place ?? location;
  if (raw == null) return { place: null, location: null, placeNote: null, unknown: null };
  const r = resolvePlace(places, raw);
  if (!r.location && !r.place) return { place: null, location: null, placeNote: raw, unknown: raw };
  return { place: r.place, location: r.location, placeNote: r.place || isLocationWord(raw) ? null : raw, unknown: null };
}

/** Sends location / expiry changes with one UpdateItems call per field combination. */
async function sendPatches(sf, patches) {
  const groups = new Map();
  for (const p of patches) {
    const paths = [p.location !== undefined && 'location', p.expiryDate !== undefined && 'expiry_date'].filter(Boolean);
    if (!paths.length) continue;
    const key = paths.join(',');
    if (!groups.has(key)) groups.set(key, { paths, items: [] });
    groups.get(key).items.push({
      id: p.id,
      ...(p.location !== undefined ? { location: p.location } : {}),
      ...(p.expiryDate !== undefined ? { expiryDate: toProtoDate(p.expiryDate) } : {}),
    });
  }
  for (const { paths, items } of groups.values()) {
    await sf.call(FL + 'UpdateItems', { mask: { paths }, items });
  }
  return groups.size;
}

export const methods = {
  /** The configured storage places, grouped with their Samsung location and default flag. */
  async pantryPlaces() {
    const { places } = loadPlaces(this.placesStore);
    const labels = places.length ? await locationLabels(this) : LOCATION_LABEL;
    return {
      places: places.map((p) => ({ ...p, samsungLocation: label(labels, p.location) })),
      ...(places.length ? {} : { hint: 'No places configured; entries only have the Samsung locations fridge, freezer and pantry. Set some with pantry_places_set.' }),
    };
  },

  /** Replaces the place list. Assignments to removed places are dropped. */
  async setPantryPlaces(list) {
    const places = normalizePlaceList(list);
    const data = loadPlaces(this.placesStore);
    const ids = new Set(places.map((p) => p.id));
    const items = Object.fromEntries(Object.entries(data.items).filter(([, placeId]) => ids.has(placeId)));
    this.placesStore.save({ places, items });
    return this.pantryPlaces();
  },

  /**
   * Pantry entries with their place. Assignments of entries that no longer exist are removed.
   * @param {{includeConsumed?: boolean, place?: string}} opts  place: id, name or alias, or a location word
   */
  async pantryWithPlaces({ includeConsumed = false, place } = {}) {
    const all = await this.pantry({ includeConsumed: true });
    const data = loadPlaces(this.placesStore);
    const existing = new Set(all.map((i) => i.id));
    const stale = Object.keys(data.items).filter((id) => !existing.has(id));
    if (stale.length) {
      for (const id of stale) delete data.items[id];
      this.placesStore.save(data);
    }
    let items = (includeConsumed ? all : all.filter((i) => !i.consumedAt)).map((i) => {
      const p = placeOfItem(data, i);
      return data.places.length ? { ...i, place: p?.name ?? null, placeId: p?.id ?? null } : i;
    });
    const out = {};
    if (place) {
      const r = resolvePlace(data.places, place);
      if (!r.location && !r.place) throw new Error(`unknown place "${place}"; see pantry_places for the configured places`);
      if (r.place) {
        const unassigned = items.filter((i) => !i.placeId && normalizeLocation(i.locationCode) === r.place.location).length;
        items = items.filter((i) => i.placeId === r.place.id);
        out.place = placeRef(r.place);
        if (unassigned && r.location) out.unassignedAtLocation = { location: r.place.location, count: unassigned, hint: `${unassigned} ${r.place.location} entries have no place yet; set it with pantry_update.` };
      } else {
        items = items.filter((i) => normalizeLocation(i.locationCode) === r.location);
        out.location = r.location;
      }
    }
    return { ...out, items };
  },

  /** pantry_add with an optional place: the place decides the location and is remembered per entry. */
  async addPantryItemsAt(names, { location, place } = {}) {
    const data = loadPlaces(this.placesStore);
    const input = resolveInput(data.places, { place, location });
    if (input.unknown) throw new Error(`unknown place "${input.unknown}"; use fridge, freezer, pantry or a place from pantry_places`);
    const created = await this.addPantryItems(names, input.location ? { location: input.location } : {});
    if (!data.places.length) return created;
    let changed = false;
    const out = created.map((item) => {
      const loc = normalizeLocation(item.locationCode);
      const pick = input.place ? { place: input.place, choices: [] } : placeForLocation(data.places, loc);
      if (pick.place) {
        data.items[item.id] = pick.place.id;
        changed = true;
      }
      return {
        ...item,
        place: pick.place?.name ?? null,
        placeId: pick.place?.id ?? null,
        ...(pick.choices.length
          ? { needsConfirmation: `Which ${loc}? Saved in ${pick.place ? `"${pick.place.name}"` : 'no place'}; options: ${pick.choices.map((p) => `"${p.name}" (${p.id})`).join(', ')}. Change with pantry_update {id, place}.` }
          : {}),
      };
    });
    if (changed) this.placesStore.save(data);
    return out;
  },

  /** pantry_update with an optional place; a location change without a place picks the only or default place there. */
  async updatePantryItemAt({ id, place, location, ...rest }) {
    const data = loadPlaces(this.placesStore);
    const input = resolveInput(data.places, { place, location });
    if (input.unknown) throw new Error(`unknown place "${input.unknown}"; use fridge, freezer, pantry or a place from pantry_places`);
    const changes = { ...rest, ...(input.location ? { location: input.location } : {}) };
    const hasChange = Object.values(changes).some((v) => v !== undefined);
    // Only the place changes (an auto place, or the place of the current location): nothing to send.
    const item = hasChange ? await this.updatePantryItem({ id, ...changes }) : (await this.pantry()).find((i) => i.id === id);
    if (!item) throw new Error(`pantry entry ${id} not found`);
    if (!data.places.length || (!input.location && !input.place)) return data.places.length ? { ...item, place: placeOfItem(data, item)?.name ?? null } : item;
    const target = input.place ?? placeForLocation(data.places, input.location).place;
    if (target) data.items[id] = target.id;
    else delete data.items[id];
    this.placesStore.save(data);
    return { ...item, place: target?.name ?? null, placeId: target?.id ?? null };
  },

  /**
   * Records a shopping trip: adds every item to the pantry with location, place and expiry date,
   * and checks matching open items off the shopping list.
   *
   * @param {Array<{name:string, matchName?:string, location?:string, place?:string, expiryDate?:string, quantity?:string}>} items
   * @param {{checkOffShoppingList?: boolean, listId?: string}} opts
   */
  async groceriesBought(items, { checkOffShoppingList = true, listId } = {}) {
    await loadGraph(this.locale).catch(() => null);
    const data = loadPlaces(this.placesStore);
    const warnings = [];

    // Quantities belong in quantity, not in the entry name ("Lauch (3 Stangen)").
    items = items.map((it) => {
      const s = splitQuantity(it.name.trim());
      if (!s.quantity) return it;
      warnings.push(`"${it.name}": the quantity "${s.quantity}" was moved out of the name.`);
      return { ...it, name: s.name, quantity: it.quantity ?? s.quantity };
    });

    const plans = items.map((it) => {
      const input = resolveInput(data.places, it);
      if (input.unknown) warnings.push(`"${it.name}": "${input.unknown}" is not a known place or storage location; the location was chosen from the food graph instead.`);
      if (it.place && it.location) {
        const loc = resolveInput(data.places, { location: it.location }).location;
        if (loc && input.location && loc !== input.location) warnings.push(`"${it.name}": place "${it.place}" is in the ${input.location}, location said ${loc}; the place wins.`);
      }
      return { it, input, info: lookupFood(it.name, it.matchName) };
    });

    const before = await this.pantry();
    const beforeIds = new Set(before.map((i) => i.id));
    await this.call(FL + 'AddItems', { items: items.map((i) => ({ name: i.name })) });
    const fresh = (await this.pantry()).filter((i) => !beforeIds.has(i.id));

    // Pair each sent item with one new entry of the same name (the same name can come twice).
    const taken = new Set();
    for (const plan of plans) {
      const want = plan.it.name.trim().toLowerCase();
      plan.item = fresh.find((i) => !taken.has(i.id) && String(i.name ?? '').trim().toLowerCase() === want) ?? null;
      if (plan.item) taken.add(plan.item.id);
      else warnings.push(`"${plan.it.name}" was sent but not found in the pantry afterwards; check pantry_get.`);
    }

    const patches = [];
    const added = [];
    const needsConfirmation = [];
    const now = today();
    let placesChanged = false;

    for (const plan of plans.filter((p) => p.item)) {
      const { it, input, info, item } = plan;
      const exact = Boolean(info?.exact);
      const serverLoc = normalizeLocation(item.locationCode);
      const loc = input.location ?? (exact ? info.suggestedLocation : (serverLoc ?? info?.suggestedLocation ?? null));
      // The food graph knows no Flex Zone; it is a fridge compartment.
      const days = exact && loc ? (info.options[loc]?.days ?? (loc === 'flex' ? info.options.fridge?.days : null) ?? null) : null;

      let expiryDate = null;
      let expirySource = null;
      if (it.expiryDate) [expiryDate, expirySource] = [it.expiryDate, 'package'];
      else if (item.expiryDate && loc === serverLoc) [expiryDate, expirySource] = [item.expiryDate, 'samsungFood'];
      else if (days != null) [expiryDate, expirySource] = [addDays(now, days), 'foodGraph'];
      else if (item.expiryDate) [expiryDate, expirySource] = [item.expiryDate, 'samsungFood'];

      const patch = { id: item.id };
      if (loc && locationCode(loc) !== item.locationCode) patch.location = locationCode(loc);
      if (expiryDate && expiryDate !== item.expiryDate) patch.expiryDate = expiryDate;
      patches.push(patch);

      const pick = input.place ? { place: input.place, choices: [] } : loc ? placeForLocation(data.places, loc) : { place: null, choices: [] };
      if (pick.place) {
        data.items[item.id] = pick.place.id;
        placesChanged = true;
      }

      // Ask when the location was a guess between a few days in the fridge and months in the freezer.
      const askLocation = !input.location && exact && info.ambiguous && info.locations.includes('freezer') && (info.options[loc]?.days ?? Infinity) <= SHORT_SHELF_LIFE_DAYS;
      if (askLocation || pick.choices.length) {
        const where = pick.place ? `"${pick.place.name}" (${loc})` : `the ${loc}`;
        const parts = [];
        if (askLocation) parts.push(info.locations.map((l) => `${info.options[l].days} days in the ${l}`).join(', '));
        if (pick.choices.length) parts.push(`places for the ${loc}: ${pick.choices.map((p) => p.name).join(', ')}`);
        needsConfirmation.push({
          id: item.id,
          name: it.name,
          question: `${askLocation ? `Fridge or freezer for "${it.name}"?` : `Which ${loc} for "${it.name}"?`} Saved in ${where}. ${parts.join('; ')}. Change with pantry_update {id, place} or {id, location, expiryDate}.`,
          options: [
            ...(askLocation
              ? info.locations.flatMap((l) => {
                  const ps = data.places.filter((p) => p.location === l);
                  const expiry = it.expiryDate ?? addDays(now, info.options[l].days);
                  return ps.length ? ps.map((p) => ({ location: l, place: p.name, placeId: p.id, expiryDate: expiry })) : [{ location: l, expiryDate: expiry }];
                })
              : pick.choices.map((p) => ({ location: p.location, place: p.name, placeId: p.id }))),
          ],
        });
      }

      const itemKey = nameKey(it.name);
      const dupes = before.filter(
        (b) => !b.consumedAt && (nameKey(b.name) === itemKey || (item.product && b.product === item.product))
      );
      if (info && !exact) warnings.push(`"${it.name}": ${info.warning}${it.expiryDate ? '' : ' No expiry date was set automatically; pass expiryDate or an English matchName.'}`);
      else if (!info && !it.expiryDate && !expiryDate) warnings.push(`"${it.name}" is not in the food graph${it.matchName ? ` (matchName "${it.matchName}" neither)` : ''}: no expiry date; pass expiryDate from the package or an English matchName.`);

      added.push({
        id: item.id,
        name: it.name,
        location: loc,
        ...(data.places.length ? { place: pick.place?.name ?? null } : {}),
        ...(input.placeNote ? { placeNote: input.placeNote } : {}),
        expiryDate,
        daysLeft: expiryDate ? Math.round((Date.parse(`${expiryDate}T12:00:00Z`) - Date.parse(`${now}T12:00:00Z`)) / 86400000) : null,
        expirySource,
        ...(it.quantity ? { quantity: it.quantity } : {}),
        ...(info ? { matchedProduct: info.product } : {}),
        ...(dupes.length ? { alreadyInPantry: dupes.slice(0, 3).map((d) => ({ id: d.id, location: d.location, expiryDate: d.expiryDate })) } : {}),
      });
    }

    await sendPatches(this, patches);
    if (placesChanged) this.placesStore.save(data);

    let checkedOff = [];
    if (checkOffShoppingList) {
      try {
        checkedOff = await checkOff(this, plans, listId);
      } catch (err) {
        warnings.push(`Shopping list not updated: ${err.message}`);
      }
    }

    return {
      added,
      ...(needsConfirmation.length ? { needsConfirmation } : {}),
      checkedOff,
      ...(items.some((i) => i.quantity) ? { note: 'Samsung Food pantry entries have no quantity field; quantities are only echoed here.' } : {}),
      warnings,
    };
  },
};

/** Checks open shopping list items that match a bought item (each list item at most once). */
async function checkOff(sf, plans, listId) {
  const list = await sf.listItems(listId);
  const open = list.items.filter((i) => !i.checked && i.id);
  const used = new Set();
  const hits = [];
  for (const { it, info } of plans) {
    const keys = new Set([nameKey(it.name), it.matchName && nameKey(it.matchName)].filter(Boolean));
    const product = info?.exact ? info.canonicalName : null;
    const hit = open.find(
      (l) => !used.has(l.id) && (keys.has(nameKey(l.name)) || (product && l.product && l.product.toUpperCase() === product.toUpperCase()))
    );
    if (!hit) continue;
    used.add(hit.id);
    hits.push({ itemId: hit.id, text: hit.text ?? hit.name, for: it.name });
  }
  if (hits.length) await sf.checkListItems(hits.map((h) => h.itemId), true, { listId: list.listId });
  return hits.map((h) => ({ ...h, listId: list.listId, listName: list.name }));
}
