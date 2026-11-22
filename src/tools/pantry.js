/**
 * MCP tools: recording a shopping trip and the user's storage places.
 * pantry_get, pantry_add, pantry_update and pantry_consume live in core.js.
 */

import { z } from 'zod';
import { defineTool, idSchema, dateSchema, shortText } from './util.js';
import { MAX_PLACES } from '../core/places.js';

const placeText = (what) => shortText(what, 100);

const boughtItem = z
  .object({
    name: shortText('name', 200).describe('Food name as the user says it, in their language, without quantity, e.g. "Hähnchenbrust". Saved as the entry name'),
    matchName: shortText('matchName', 200)
      .optional()
      .describe('English generic food name for the shelf-life lookup, e.g. "chicken breast" for "Hähnchenbrust", "frozen peas" for "TK-Erbsen". Pass it whenever name is not English'),
    location: placeText('location').optional().describe('fridge | freezer | pantry | flex (Flex Zone), or the user\'s word for it ("Kühlschrank", "Tiefkühler", "Keller", "Heizraum"). Leave out to use the usual location of the food'),
    place: placeText('place').optional().describe('Storage place from pantry_places (id, name or alias). Sets the location; wins over location'),
    expiryDate: dateSchema().optional().describe('Best-before date printed on the package, YYYY-MM-DD. Wins over the computed shelf life'),
    quantity: shortText('quantity', 50).optional().describe('e.g. "500 g" or "2". Only echoed back: Samsung Food pantry entries have no quantity'),
  })
  .strict();

const placeSchema = z
  .object({
    id: z
      .string()
      .trim()
      .min(1)
      .max(50)
      .regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, 'id must be a lower-case slug such as "freezer-garden"')
      .describe('Slug, e.g. "freezer-garden"'),
    name: shortText('name', 100).describe('Display name in the user\'s language, e.g. "Gefrierschrank Gartenhaus"'),
    location: z
      .string()
      .trim()
      .min(1)
      .max(50)
      .describe('Samsung Food location: fridge | freezer | pantry | flex, or auto for a place without a fixed location (the location then comes from the food per item)'),
    aliases: z.array(placeText('alias')).max(10).optional().describe('Other words for the place, e.g. ["Gartenhaus", "garden freezer"]'),
    default: z.boolean().optional().describe('Default place for its location when the user does not name one (at most one per location)'),
  })
  .strict();

export const tools = [
  defineTool({
    name: 'groceries_bought',
    kind: 'write',
    description:
      'Use this when the user says they bought, purchased or brought home food ("I bought ...", "habe heute ... gekauft", "war einkaufen", "eingekauft"), or sends a photo of a supermarket receipt (Kassenbon): read the receipt yourself and pass the food items; leave out non-food items, deposits (Pfand), bags and discounts. One call records the whole trip: every item becomes a pantry entry with storage location, place and expiry date, and matching open items on the shopping list are checked off. ' +
      'Per item: name in the user\'s language (without the quantity); matchName = English food name whenever name is not English (the shelf-life data is English: "Milch" needs matchName "milk", "Haehnchenbrust" "chicken breast"); location or place only if the user said where it goes (frozen goods: freezer); expiryDate only if the user gave the date from the package. ' +
      'Without a location the usual one for the food is taken. The user\'s own places (boiler room, cellar, second fridge) map to the three Samsung Food locations fridge, freezer and pantry, see pantry_places; pantry shelf life assumes room temperature. ' +
      'The result lists added entries (expirySource: package, foodGraph or samsungFood; none = no date), needsConfirmation (fridge or freezer for meat and fish, or which of several fridges or freezers: ask the user and fix with pantry_update), checkedOff shopping list items and warnings. alreadyInPantry means an unconsumed entry of the same food existed; a new one is added anyway. Samsung Food stores no quantities; they are only echoed back.',
    example: {
      items: [
        { name: 'Milch', matchName: 'milk' },
        { name: 'Hähnchenbrust', matchName: 'chicken breast', quantity: '500 g' },
        { name: 'TK-Erbsen', matchName: 'frozen peas', location: 'freezer' },
        { name: 'Butter', expiryDate: '2026-12-24' },
      ],
    },
    schema: z.object({
      items: z.array(boughtItem).min(1).max(100).describe('One entry per food item bought'),
      checkOffShoppingList: z.boolean().default(true).describe('Check matching open items off the shopping list, default true'),
      listId: idSchema('list ID').optional().describe('Shopping list to check off, default: the primary list (IDs from shopping_lists)'),
    }),
    handler: async (a, sf) => sf.groceriesBought(a.items, { checkOffShoppingList: a.checkOffShoppingList, listId: a.listId }),
  }),
  defineTool({
    name: 'pantry_places',
    kind: 'read',
    description:
      'Lists the user\'s own storage places (e.g. "Kitchen fridge", "Garden shed freezer", "Boiler room") with the Samsung Food location each one maps to (fridge, freezer, pantry, or auto = per food) and which one is the default per location. Place ids, names and aliases work as place in groceries_bought, pantry_add, pantry_update and pantry_get. Stored with this server, not in Samsung Food.',
    schema: z.object({}),
    handler: async (a, sf) => sf.pantryPlaces(),
  }),
  defineTool({
    name: 'pantry_places_set',
    kind: 'update',
    description:
      `Replaces the list of storage places (read pantry_places first and send the complete list; [] removes all). Each place maps to one Samsung Food location: fridge, freezer, pantry, or auto for a place without a fixed location. Mark one place per location as default; it is used when the user names only the location. Pantry entries of a removed place lose their place, nothing in Samsung Food changes. At most ${MAX_PLACES} places.`,
    example: {
      places: [
        { id: 'fridge-kitchen', name: 'Kitchen fridge', location: 'fridge', default: true },
        { id: 'freezer-garden', name: 'Garden shed freezer', location: 'freezer', aliases: ['garden shed'] },
        { id: 'boiler-room', name: 'Boiler room', location: 'pantry' },
      ],
    },
    schema: z.object({ places: z.array(placeSchema).max(MAX_PLACES).describe('The complete new list') }),
    handler: async (a, sf) => sf.setPantryPlaces(a.places),
  }),
];
