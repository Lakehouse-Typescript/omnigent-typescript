const stock = { filters: 24, grinders: 3 };

export const tools = [
  {
    name: 'inventory',
    description: 'Look up the available units for an item.',
    parameters: {
      type: 'object',
      properties: { sku: { enum: Object.keys(stock) } },
      required: ['sku'],
      additionalProperties: false,
    },
    execute: ({ sku }) => stock[sku],
  },
];

export const harnesses = {
  warehouse({ messages, turnId }) {
    const last = messages.at(-1);
    if (last.role === 'tool') {
      return {
        text: last.text === 'Tool call declined' ? 'Lookup declined.' : last.text + ' units in stock.',
      };
    }
    const sku = Object.keys(stock).find((key) => last.text.toLowerCase().includes(key));
    if (!sku) {
      return { text: 'Ask about filters or grinders.' };
    }
    return { calls: [{ id: turnId + '-count', name: 'inventory', arguments: { sku } }] };
  },
  reviewer({ messages }) {
    const count = messages.findLast((row) => row.role === 'tool')?.text;
    return { text: count ? 'Last lookup: ' + count + '.' : 'Ready for the first lookup.' };
  },
};
