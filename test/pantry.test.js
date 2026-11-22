import { tmpHome } from './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const { SamsungFood } = await import('../src/core/client.js');
await import('../src/api/index.js');
const { readSchema } = await import('../src/core/schema-build.js');
const { loadGraph } = await import('../src/core/foodgraph.js');
const { today, addDays } = await import('../src/core/dates.js');
const { memoryPlacesStore, resolvePlace, normalizePlaceList, filePlacesStore, PLACES_FILE } = await import('../src/core/places.js');
const { splitQuantity, nameKey } = await import('../src/api/pantry.js');
const { TOOLS } = await import('../src/tools/index.js');
const { hostedTools } = await import('../src/hosted/mcp.js');
const { selectTools } = await import('../src/http/server.js');
const { buildOpenApi } = await import('../src/http/openapi.js');
const { loadSqlite, openStore } = await import('../src/hosted/store.js');

const days = (max, metric = 'DAYS') => ({ min: 1, max, metric });
const product = (displayName, storing, def) => ({ canonicalName: displayName.toUpperCase(), displayName, category: 'X', default: def, storing });
fs.writeFileSync(
  path.join(tmpHome, 'foodgraph-en-us.json'),
  JSON.stringify({
    locale: 'en-us',
    products: {
      milk: product('Milk', { fridge: days(7) }, 'fridge'),
      pasta: product('Pasta', { pantry: days(360) }, 'pantry'),
      butter: product('Butter', { fridge: days(60), freezer: days(270) }, 'fridge'),
      'chicken breast': product('Chicken breast', { fridge: days(2), freezer: days(270) }, 'fridge'),
      'frozen peas': product('Frozen peas', { fridge: days(4), freezer: days(540) }, 'freezer'),
    },
  })
);
await loadGraph('en-US');

const FL = 'whisk.x.foodlist.v1.FoodlistAPI/';
const LIST = 'whisk.x.list.v1.ListAPI/';
const DICT = 'whisk.x.provision.v1.ProvisionAPI/GetDictionaries';
const tool = (name) => TOOLS.find((t) => t.name === name);
const inDays = (n) => addDays(today(), n);
const protoDate = (ymd) => {
  const [year, month, day] = ymd.split('-').map(Number);
  return { year, month, day };
};

/**
 * A fake account: a pantry the mock FoodlistAPI keeps in memory (the server sets the fridge for
 * milk, like the real one does for single-location foods) and one shopping list.
 */
function fakeAccount({ pantry = [], list = [], places = null } = {}) {
  const state = { pantry: pantry.map((i) => ({ ...i })), list: list.map((i) => ({ ...i })), next: 1 };
  const calls = [];
  const handlers = {
    [FL + 'GetItems']: () => ({ items: state.pantry }),
    [FL + 'AddItems']: (req) => {
      for (const { name } of req.items) {
        state.pantry.push({ id: `new-${state.next++}`, name, ...(/milk/i.test(name) ? { location: { code: 1 } } : {}) });
      }
      return {};
    },
    [FL + 'UpdateItems']: (req) => {
      for (const u of req.items) {
        const item = state.pantry.find((i) => i.id === u.id);
        if (req.mask.paths.includes('location')) item.location = { code: u.location };
        if (req.mask.paths.includes('expiry_date')) item.expiryDate = u.expiryDate;
      }
      return {};
    },
    [LIST + 'GetLists']: { lists: [{ list: { id: 'list-1', name: 'Home', primary: true } }] },
    [LIST + 'GetList']: () => ({ list: { id: 'list-1', name: 'Home' }, content: { items: state.list } }),
    [LIST + 'SyncItems']: (req) => {
      for (const u of req.items) state.list.find((i) => i.id === u.update.id).checked = u.update.checked;
      return {};
    },
    [DICT]: { foodItemLocations: [{ code: 1, displayName: 'Kühlschrank' }, { code: 2, displayName: 'Gefrierschrank' }, { code: 3, displayName: 'Vorratsschrank' }, { code: 4, displayName: 'Flex-Zone' }] },
  };
  const schema = readSchema();
  let sf;
  const transport = {
    call: async (method, payload) => {
      const request = sf.codec.decodeMessage(sf.codec.rpc(method).request, payload);
      calls.push({ method, request });
      const h = handlers[method];
      if (h === undefined) throw new Error(`unexpected call ${method}`);
      return sf.codec.encodeMessage(sf.codec.rpc(method).response, typeof h === 'function' ? h(request) : h);
    },
  };
  const placesStore = memoryPlacesStore(places);
  sf = new SamsungFood({ schema, transport, token: 'fake', locale: 'en-US', placesStore });
  return { sf, state, calls, placesStore, of: (m) => calls.filter((c) => c.method === m) };
}

const byName = (out, name) => out.added.find((a) => a.name === name);

/* The owner's places from the request (a realistic multi-fridge setup). */
const OWNER_PLACES = [
  { id: 'kuehlschrank-kueche', name: 'Kühlschrank Küche', location: 'fridge' },
  { id: 'gefrierfach-kueche', name: 'Gefrierfach Küche', location: 'freezer' },
  { id: 'sbs-kuehl', name: 'Side-by-Side Kühlteil', location: 'fridge', default: true },
  { id: 'sbs-gefrier', name: 'Side-by-Side Gefrierteil', location: 'freezer', default: true },
  { id: 'gefrierschrank-gartenhaus', name: 'Gefrierschrank Gartenhaus', location: 'freezer' },
  { id: 'vorrat-kueche', name: 'Vorratsschrank Küche', location: 'pantry', default: true },
  { id: 'heizraum', name: 'Heizraum', location: 'pantry' },
  { id: 'vorrat', name: 'Vorrat', location: 'auto', aliases: ['Küche', 'allgemein', 'irgendwo', 'ohne Platz'] },
];

/* ---------------------------------------------------------------- schema */

test('groceries_bought: kind write, registered in the Pantry area, validates its input', () => {
  const t = tool('groceries_bought');
  assert.equal(t.annotations.readOnlyHint, false);
  assert.equal(t.annotations.destructiveHint, false);
  assert.equal(t.annotations.idempotentHint, false);
  const ok = (a) => assert.ok(t.schema.safeParse(a).success, JSON.stringify(a));
  const bad = (a) => assert.ok(!t.schema.safeParse(a).success, JSON.stringify(a));
  ok({ items: [{ name: 'Milch' }] });
  ok({ items: [{ name: 'Milch', matchName: 'milk', location: 'Kühlschrank', expiryDate: '2026-12-01', quantity: '1 l' }], checkOffShoppingList: false, listId: 'list-1' });
  bad({ items: [] });
  bad({ items: Array.from({ length: 101 }, () => ({ name: 'x' })) });
  bad({ items: [{ name: '   ' }] });
  bad({ items: [{ name: 'Milch', expiryDate: '2026-02-30' }] });
  bad({ items: [{ name: 'Milch', amount: 2 }] });
  bad({ items: ['Milch'] });
  bad({ items: [{ name: 'Milch' }], listId: 'not an id' });
  assert.equal(t.schema.parse({ items: [{ name: 'Milch' }] }).checkOffShoppingList, true);
  assert.match(t.description, /bought/);
  assert.match(t.description, /receipt/);
});

test('pantry_places_set validates the place list', () => {
  const t = tool('pantry_places_set');
  assert.equal(t.annotations.readOnlyHint, false);
  assert.equal(t.annotations.destructiveHint, false);
  assert.ok(t.schema.safeParse({ places: OWNER_PLACES }).success);
  assert.ok(!t.schema.safeParse({ places: [{ id: 'Kühlschrank Küche', name: 'x', location: 'fridge' }] }).success, 'id must be a slug');
  assert.throws(() => normalizePlaceList([{ id: 'a', name: 'A', location: 'fridge', default: true }, { id: 'b', name: 'B', location: 'fridge', default: true }]), /more than one default/);
  assert.throws(() => normalizePlaceList([{ id: 'a', name: 'Keller', location: 'pantry' }, { id: 'b', name: 'B', location: 'pantry', aliases: ['keller'] }]), /unique/);
  assert.throws(() => normalizePlaceList([{ id: 'a', name: 'A', location: 'garage' }]), /unknown location/);
  assert.throws(() => normalizePlaceList([{ id: 'a', name: 'A', location: 'auto', default: true }]), /auto cannot be a default/);
  assert.equal(normalizePlaceList([{ id: 'a', name: 'A', location: 'Tiefkühler' }])[0].location, 'freezer');
});

/* -------------------------------------------------------------- location */

test('location from the food graph, expiry from the shelf life, German name via matchName', async () => {
  const { sf, state } = fakeAccount();
  const out = await sf.groceriesBought([{ name: 'Milch', matchName: 'milk' }, { name: 'Pasta' }, { name: 'Butter' }], { checkOffShoppingList: false });
  assert.deepEqual(
    out.added.map((a) => [a.name, a.location, a.expiryDate, a.expirySource, a.matchedProduct]),
    [
      ['Milch', 'fridge', inDays(7), 'foodGraph', 'Milk'],
      ['Pasta', 'pantry', inDays(360), 'foodGraph', 'Pasta'],
      ['Butter', 'fridge', inDays(60), 'foodGraph', 'Butter'],
    ]
  );
  assert.equal(byName(out, 'Pasta').daysLeft, 360);
  assert.equal(out.needsConfirmation, undefined, 'butter keeps 60 days in the fridge: no question');
  assert.deepEqual(state.pantry.map((i) => i.name), ['Milch', 'Pasta', 'Butter'], 'names stay in the user language');
  assert.deepEqual(out.checkedOff, []);
});

test('fridge or freezer: short-lived meat defaults to the fridge and asks; an explicit location does not', async () => {
  const { sf } = fakeAccount();
  const out = await sf.groceriesBought(
    [{ name: 'Hähnchenbrust', matchName: 'chicken breast' }, { name: 'chicken breast', location: 'Tiefkühler' }],
    { checkOffShoppingList: false }
  );
  const [fresh, frozen] = out.added;
  assert.deepEqual([fresh.location, fresh.expiryDate], ['fridge', inDays(2)]);
  assert.deepEqual([frozen.location, frozen.expiryDate, frozen.placeNote], ['freezer', inDays(270), 'Tiefkühler']);
  assert.equal(out.needsConfirmation.length, 1);
  const q = out.needsConfirmation[0];
  assert.equal(q.id, fresh.id);
  assert.match(q.question, /Fridge or freezer/);
  assert.deepEqual(q.options.map((o) => [o.location, o.expiryDate]), [['fridge', inDays(2)], ['freezer', inDays(270)]]);
});

test('the package date wins over the computed shelf life; unknown foods get no date and a warning', async () => {
  const { sf, of } = fakeAccount();
  const out = await sf.groceriesBought([{ name: 'Milch', matchName: 'milk', expiryDate: '2027-01-15' }, { name: 'Dragon fruit chips' }], { checkOffShoppingList: false });
  assert.deepEqual([out.added[0].expiryDate, out.added[0].expirySource], ['2027-01-15', 'package']);
  assert.deepEqual([out.added[1].expiryDate, out.added[1].expirySource], [null, null]);
  assert.ok(out.warnings.some((w) => /Dragon fruit chips.*not in the food graph/.test(w)));
  const sent = of(FL + 'UpdateItems').flatMap((c) => c.request.items);
  assert.deepEqual(sent.find((i) => i.id === out.added[0].id).expiryDate, protoDate('2027-01-15'));
});

test('a guessed product keeps the guessed location but gets no automatic date', async () => {
  const { sf } = fakeAccount();
  const out = await sf.groceriesBought([{ name: 'uht milk' }], { checkOffShoppingList: false });
  assert.deepEqual([out.added[0].location, out.added[0].expiryDate, out.added[0].matchedProduct], ['fridge', null, 'Milk']);
  assert.ok(out.warnings.some((w) => /closest product is "Milk".*No expiry date/.test(w)));
});

test('the Flex Zone is a location of its own with the fridge shelf life', async () => {
  const { sf, state } = fakeAccount();
  const out = await sf.groceriesBought([{ name: 'Milch', matchName: 'milk', location: 'Flex-Zone' }], { checkOffShoppingList: false });
  assert.deepEqual([out.added[0].location, out.added[0].expiryDate], ['flex', inDays(7)]);
  assert.equal(state.pantry[0].location.code, 4);
});

/* -------------------------------------------------------- shopping list */

test('matching open shopping list items are checked off (case, plural, umlauts, product)', async () => {
  const { sf, state, of } = fakeAccount({
    list: [
      { id: 'l-milk', item: { name: 'Vollmilch' }, analysis: { product: { canonicalName: 'MILK' } } },
      { id: 'l-chicken', item: { name: 'Chicken Breasts' } },
      { id: 'l-nudeln', item: { name: 'nudel' } },
      { id: 'l-done', item: { name: 'butter' }, checked: true },
      { id: 'l-other', item: { name: 'bread' } },
      { id: 'l-haehnchen', item: { name: 'Haehnchenbrust' } },
    ],
  });
  const out = await sf.groceriesBought([
    { name: 'Milch', matchName: 'milk' },
    { name: 'chicken breast', location: 'freezer' },
    { name: 'Nudeln', matchName: 'pasta' },
    { name: 'Butter' },
    { name: 'Hähnchenbrust', matchName: 'chicken breast', location: 'freezer' },
  ]);
  assert.deepEqual(out.checkedOff.map((c) => [c.itemId, c.for]), [
    ['l-milk', 'Milch'],
    ['l-chicken', 'chicken breast'],
    ['l-nudeln', 'Nudeln'],
    ['l-haehnchen', 'Hähnchenbrust'],
  ]);
  assert.equal(out.checkedOff[0].listName, 'Home');
  assert.equal(of(LIST + 'SyncItems').length, 1, 'one sync for all items');
  assert.deepEqual(state.list.filter((i) => i.checked).map((i) => i.id).sort(), ['l-chicken', 'l-done', 'l-haehnchen', 'l-milk', 'l-nudeln']);
});

test('checkOffShoppingList false leaves the list alone; a list error is only a warning', async () => {
  const { sf, of } = fakeAccount({ list: [{ id: 'l-milk', item: { name: 'milk' } }] });
  await sf.groceriesBought([{ name: 'milk' }], { checkOffShoppingList: false });
  assert.equal(of(LIST + 'GetList').length, 0);

  const broken = fakeAccount();
  broken.sf.listItems = async () => {
    throw new Error('No shopping list found');
  };
  const out = await broken.sf.groceriesBought([{ name: 'milk' }]);
  assert.equal(out.added.length, 1);
  assert.ok(out.warnings.some((w) => /Shopping list not updated: No shopping list found/.test(w)));
});

/* ------------------------------------------------------------ duplicates */

test('an unconsumed entry of the same food is reported as alreadyInPantry, the new one is added anyway', async () => {
  const { sf, state } = fakeAccount({
    pantry: [
      { id: 'old-milk', name: 'Milk', location: { code: 1 }, expiryDate: protoDate('2026-01-02'), analysis: { canonicalName: 'MILK' } },
      { id: 'old-butter', name: 'Butter', location: { code: 1 }, consumedAt: { seconds: 1700000000 } },
    ],
  });
  const out = await sf.groceriesBought([{ name: 'milk' }, { name: 'Butter' }, { name: 'milk' }], { checkOffShoppingList: false });
  assert.equal(state.pantry.length, 5, 'three new entries');
  assert.deepEqual(out.added[0].alreadyInPantry, [{ id: 'old-milk', location: null, expiryDate: '2026-01-02' }]);
  assert.equal(out.added[1].alreadyInPantry, undefined, 'consumed entries do not count');
  assert.notEqual(out.added[0].id, out.added[2].id, 'the same name twice gives two entries');
});

/* -------------------------------------------------------------- quantity */

test('quantities are echoed, never stored, and moved out of the name', async () => {
  assert.deepEqual(splitQuantity('Frische Champignons (500 g)'), { name: 'Frische Champignons', quantity: '500 g' });
  assert.deepEqual(splitQuantity('Lauch (3 Stangen)'), { name: 'Lauch', quantity: '3 Stangen' });
  assert.deepEqual(splitQuantity('500 g Hähnchenbrust'), { name: 'Hähnchenbrust', quantity: '500 g' });
  assert.deepEqual(splitQuantity('Butter 250 g'), { name: 'Butter', quantity: '250 g' });
  assert.deepEqual(splitQuantity('Vitamin B12'), { name: 'Vitamin B12', quantity: null });
  assert.deepEqual(splitQuantity('7up'), { name: '7up', quantity: null });

  const { sf, of } = fakeAccount();
  const out = await sf.groceriesBought([{ name: 'Lauch (3 Stangen)' }, { name: 'Milch', matchName: 'milk', quantity: '1 l' }], { checkOffShoppingList: false });
  assert.deepEqual(of(FL + 'AddItems')[0].request.items, [{ name: 'Lauch' }, { name: 'Milch' }]);
  assert.deepEqual(out.added.map((a) => [a.name, a.quantity]), [['Lauch', '3 Stangen'], ['Milch', '1 l']]);
  assert.match(out.note, /no quantity field/);
  assert.ok(out.warnings.some((w) => /moved out of the name/.test(w)));
});

test('nameKey folds case, umlauts and plural endings', () => {
  assert.equal(nameKey('Hähnchenbrust'), nameKey('haehnchenbrust'));
  assert.equal(nameKey('Tomaten'), nameKey('tomate'));
  assert.equal(nameKey('Tomatoes'), nameKey('tomato'));
  assert.equal(nameKey('Eggs'), nameKey('egg'));
  assert.notEqual(nameKey('milk'), nameKey('milkshake'));
});

/* ---------------------------------------------------------------- places */

test('places: exact names and aliases win over partial matches, location words map to the location', () => {
  const places = normalizePlaceList(OWNER_PLACES);
  const r = (v) => {
    const x = resolvePlace(places, v);
    return [x.place?.id ?? null, x.location];
  };
  assert.deepEqual(r('Küche'), ['vorrat', null], 'alias of the auto place');
  assert.deepEqual(r('vorrat'), ['vorrat', null]);
  assert.deepEqual(r('Vorratsschrank Kueche'), ['vorrat-kueche', 'pantry']);
  assert.deepEqual(r('Vorratsschrank'), [null, 'pantry'], 'a location word, the default place is picked later');
  assert.deepEqual(r('Gartenhaus'), ['gefrierschrank-gartenhaus', 'freezer'], 'unique partial match');
  assert.deepEqual(r('sbs-gefrier'), ['sbs-gefrier', 'freezer']);
  assert.deepEqual(r('Heizraum'), ['heizraum', 'pantry']);
  assert.deepEqual(r('Kühlschrank'), [null, 'fridge']);
  assert.deepEqual(r('Garage'), [null, null]);
  // without configured places the location words still work
  assert.deepEqual(resolvePlace([], 'Heizraum').location, 'pantry');
  assert.deepEqual(resolvePlace([], 'Gefriertruhe').location, 'freezer');
  assert.deepEqual(resolvePlace([], 'cellar').location, 'pantry');
});

test('groceries_bought with places: named place, default place with a choice, auto place', async () => {
  const { sf, placesStore } = fakeAccount();
  await sf.setPantryPlaces(OWNER_PLACES);
  const out = await sf.groceriesBought(
    [
      { name: 'Erbsen', matchName: 'frozen peas', place: 'Gartenhaus' },
      { name: 'Butter', location: 'Kühlschrank' },
      { name: 'Pasta', location: 'Heizraum' },
      { name: 'Milch', matchName: 'milk', place: 'irgendwo' },
      { name: 'Hähnchenbrust', matchName: 'chicken breast', place: 'Küche' },
    ],
    { checkOffShoppingList: false }
  );
  const row = (n) => {
    const a = byName(out, n);
    return [a.location, a.place, a.expiryDate];
  };
  assert.deepEqual(row('Erbsen'), ['freezer', 'Gefrierschrank Gartenhaus', inDays(540)]);
  assert.deepEqual(row('Butter'), ['fridge', 'Side-by-Side Kühlteil', inDays(60)]);
  assert.deepEqual(row('Pasta'), ['pantry', 'Heizraum', inDays(360)]);
  assert.deepEqual(row('Milch'), ['fridge', 'Vorrat', inDays(7)]);
  assert.deepEqual(row('Hähnchenbrust'), ['fridge', 'Vorrat', inDays(2)]);

  const asked = Object.fromEntries(out.needsConfirmation.map((q) => [q.name, q]));
  assert.deepEqual(Object.keys(asked).sort(), ['Butter', 'Hähnchenbrust'].sort());
  assert.match(asked.Butter.question, /Which fridge/);
  assert.deepEqual(asked.Butter.options.map((o) => o.placeId), ['kuehlschrank-kueche', 'sbs-kuehl']);
  assert.match(asked['Hähnchenbrust'].question, /Fridge or freezer/, 'an auto place still asks fridge or freezer');

  const stored = placesStore.load().items;
  assert.equal(stored[byName(out, 'Erbsen').id], 'gefrierschrank-gartenhaus');
  assert.equal(stored[byName(out, 'Milch').id], 'vorrat');
});

test('pantry_get shows and filters places; assignments of deleted entries are cleaned up', async () => {
  const { sf, placesStore } = fakeAccount({
    pantry: [
      { id: 'p1', name: 'Erbsen', location: { code: 2 } },
      { id: 'p2', name: 'Eis', location: { code: 2 } },
      { id: 'p3', name: 'Reis', location: { code: 3 } },
      { id: 'p4', name: 'Pesto', location: { code: 1 } },
    ],
    places: {
      places: normalizePlaceList([
        { id: 'freezer-a', name: 'Freezer A', location: 'freezer', default: true },
        { id: 'freezer-b', name: 'Garden freezer', location: 'freezer' },
        { id: 'boiler', name: 'Boiler room', location: 'pantry' },
        { id: 'any', name: 'Somewhere', location: 'auto' },
      ]),
      items: { p1: 'freezer-b', p4: 'any', gone: 'freezer-a' },
    },
  });
  const all = await sf.pantryWithPlaces();
  assert.deepEqual(all.items.map((i) => [i.id, i.place]), [['p1', 'Garden freezer'], ['p2', null], ['p3', 'Boiler room'], ['p4', 'Somewhere']]);
  assert.equal(placesStore.load().items.gone, undefined, 'stale assignment removed');

  const garden = await sf.pantryWithPlaces({ place: 'garden freezer' });
  assert.deepEqual(garden.items.map((i) => i.id), ['p1']);
  assert.equal(garden.unassignedAtLocation.count, 1);
  const freezer = await sf.pantryWithPlaces({ place: 'Tiefkühler' });
  assert.deepEqual(freezer.items.map((i) => i.id), ['p1', 'p2']);
  await assert.rejects(sf.pantryWithPlaces({ place: 'Garage' }), /unknown place/);

  const res = await tool('pantry_get').handler(tool('pantry_get').schema.parse({ place: 'Boiler room' }), sf);
  assert.deepEqual([res.total, res.items[0].place, res.place.id], [1, 'Boiler room', 'boiler']);
});

test('pantry_add and pantry_update take a place; a place-only change sends nothing to Samsung Food', async () => {
  const { sf, placesStore, of } = fakeAccount();
  await sf.setPantryPlaces(OWNER_PLACES);
  const [added] = await sf.addPantryItemsAt(['chicken breast'], { place: 'Gefrierschrank Gartenhaus' });
  assert.deepEqual([added.place, added.locationCode, added.expiryDate], ['Gefrierschrank Gartenhaus', 2, inDays(270)]);

  const [fridge] = await sf.addPantryItemsAt(['butter'], { location: 'fridge' });
  assert.equal(fridge.place, 'Side-by-Side Kühlteil');
  assert.match(fridge.needsConfirmation, /Which fridge/);

  const updates = of(FL + 'UpdateItems').length;
  const moved = await sf.updatePantryItemAt({ id: fridge.id, place: 'Küche' });
  assert.equal(moved.place, 'Vorrat');
  assert.equal(of(FL + 'UpdateItems').length, updates, 'auto place: no Samsung change');
  const back = await sf.updatePantryItemAt({ id: fridge.id, place: 'kuehlschrank-kueche' });
  assert.equal(back.place, 'Kühlschrank Küche');
  assert.equal(placesStore.load().items[fridge.id], 'kuehlschrank-kueche');
  await assert.rejects(sf.updatePantryItemAt({ id: fridge.id, place: 'Garage' }), /unknown place/);
});

test('without configured places everything works as before (no place fields)', async () => {
  const { sf } = fakeAccount();
  const out = await sf.groceriesBought([{ name: 'milk' }], { checkOffShoppingList: false });
  assert.equal('place' in out.added[0], false);
  const [item] = await sf.addPantryItemsAt(['milk']);
  assert.equal('place' in item, false);
  assert.match((await sf.pantryPlaces()).hint, /No places configured/);
});

test('pantry_places lists places with localized Samsung labels; removing a place drops its assignments', async () => {
  const { sf, placesStore } = fakeAccount();
  await sf.setPantryPlaces(OWNER_PLACES);
  const listed = await sf.pantryPlaces();
  assert.equal(listed.places.find((p) => p.id === 'heizraum').samsungLocation, 'Vorratsschrank');
  assert.equal(listed.places.find((p) => p.id === 'vorrat').samsungLocation, 'auto (per food)');
  placesStore.save({ ...placesStore.load(), items: { a: 'heizraum', b: 'vorrat' } });
  await sf.setPantryPlaces(OWNER_PLACES.filter((p) => p.id !== 'heizraum'));
  assert.deepEqual(placesStore.load().items, { b: 'vorrat' });
});

test('the local places file is written with mode 600', { skip: process.platform === 'win32' }, () => {
  filePlacesStore.save({ places: [], items: {} });
  assert.equal(path.dirname(PLACES_FILE), tmpHome);
  assert.equal(fs.statSync(PLACES_FILE).mode & 0o777, 0o600);
  assert.deepEqual(filePlacesStore.load(), { places: [], items: {} });
});

/* ------------------------------------------------- hosted and HTTP API */

test('read-only modes hide the write tools; the OpenAPI document has groceries_bought', () => {
  const ro = hostedTools({ readOnly: true, disconnect: async () => ({}) }).map((t) => t.name);
  const rw = hostedTools({ readOnly: false, disconnect: async () => ({}) }).map((t) => t.name);
  for (const n of ['groceries_bought', 'pantry_places_set']) {
    assert.ok(rw.includes(n), `hosted offers ${n}`);
    assert.ok(!ro.includes(n), `read-only hosted hides ${n}`);
    assert.ok(!selectTools(TOOLS, { readOnly: true }).some((t) => t.name === n), `read-only HTTP hides ${n}`);
  }
  assert.ok(ro.includes('pantry_places'));
  const doc = buildOpenApi(selectTools(TOOLS), { version: '0.0.0' });
  assert.ok(doc.paths['/v1/tools/groceries_bought']);
});

test('hosted store keeps places per user and deletes them with the user', { skip: loadSqlite() ? false : 'node:sqlite missing' }, () => {
  const store = openStore(':memory:');
  try {
    store.putUser('u1', null);
    store.putUser('u2', null);
    store.putPlaces('u1', { places: [{ id: 'a', name: 'A', location: 'fridge' }], items: {} });
    assert.equal(store.getPlaces('u1').places[0].id, 'a');
    assert.equal(store.getPlaces('u2'), null, 'other users see nothing');
    store.putPlaces('u1', { places: [], items: {} });
    assert.deepEqual(store.getPlaces('u1'), { places: [], items: {} });
    store.deleteUser('u1');
    assert.equal(store.getPlaces('u1'), null);
  } finally {
    store.close();
  }
});
