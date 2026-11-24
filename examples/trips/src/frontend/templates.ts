export interface TemplateItem {
  category: string;
  name: string;
  quantity?: number;
}

const basics: TemplateItem[] = [
  { category: 'Safety', name: 'First aid kit' },
  { category: 'Safety', name: 'Headlamp' },
  { category: 'Safety', name: 'Map and compass' },
  { category: 'Clothes', name: 'Wool underwear', quantity: 2 },
  { category: 'Clothes', name: 'Rain jacket' },
  { category: 'Other', name: 'Power bank' },
];

/** Packing lists to start from. They are in the app, so they work offline. */
export const templates: { id: string; label: string; items: TemplateItem[] }[] =
  [
    { id: 'empty', label: 'Empty list', items: [] },
    {
      id: 'cabin',
      label: 'Cabin weekend',
      items: [
        ...basics,
        { category: 'Cabin', name: 'Sheets' },
        { category: 'Cabin', name: 'Matches' },
        { category: 'Cabin', name: 'Candles', quantity: 4 },
        { category: 'Food', name: 'Coffee' },
        { category: 'Food', name: 'Breakfast', quantity: 2 },
        { category: 'Other', name: 'Card game' },
      ],
    },
    {
      id: 'tent',
      label: 'Tent trip',
      items: [
        ...basics,
        { category: 'Camp', name: 'Tent' },
        { category: 'Camp', name: 'Sleeping bag' },
        { category: 'Camp', name: 'Sleeping mat' },
        { category: 'Camp', name: 'Stove and gas' },
        { category: 'Food', name: 'Freeze-dried dinners', quantity: 2 },
        { category: 'Food', name: 'Chocolate' },
      ],
    },
    {
      id: 'ski',
      label: 'Ski trip',
      items: [
        ...basics,
        { category: 'Safety', name: 'Wind sack' },
        { category: 'Safety', name: 'Shovel' },
        { category: 'Gear', name: 'Skis and poles' },
        { category: 'Gear', name: 'Skins' },
        { category: 'Gear', name: 'Wax' },
        { category: 'Clothes', name: 'Down jacket' },
        { category: 'Food', name: 'Oranges', quantity: 3 },
      ],
    },
  ];
