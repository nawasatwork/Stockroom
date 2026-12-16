import { describe, expect, it } from 'vitest';
import {
  curlFor,
  endpointsByTag,
  exampleOf,
  fieldRows,
  openApiSchema,
  typeText,
} from './openapi.ts';

const line = {
  type: 'object',
  properties: {
    sku: { type: 'string', examples: ["O'HOOK"] },
    quantity: { type: 'integer', description: 'How many.' },
  },
  required: ['sku', 'quantity'],
};
const doc = openApiSchema.parse({
  info: { title: 'Test', description: '' },
  tags: [{ name: 'Orders' }, { name: 'Shop' }],
  paths: {
    '/orders/{id}/lines': {
      post: {
        operationId: 'add',
        tags: ['Orders'],
        summary: 'Add lines',
        'x-permission': 'orders:write',
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'Idempotency-Key', in: 'header', required: true, schema: { type: 'string' } },
        ],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Lines' } } },
        },
        responses: { 201: { description: 'Done' } },
      },
    },
  },
  components: {
    schemas: {
      Line: line,
      Lines: {
        type: 'object',
        properties: {
          lines: { type: 'array', items: { $ref: '#/components/schemas/Line' } },
          status: { type: 'string', enum: ['a', 'b'], default: 'a' },
          at: { type: ['string', 'null'], format: 'date-time' },
        },
        required: ['lines'],
      },
    },
  },
});
const lines = { $ref: '#/components/schemas/Lines' };

describe('reading the OpenAPI document', () => {
  it('lists every field, the ones inside lists included', () => {
    expect(fieldRows(doc, lines)).toEqual([
      { name: 'lines', type: 'list', required: true, description: '' },
      { name: 'lines[].sku', type: 'text', required: true, description: '' },
      { name: 'lines[].quantity', type: 'whole number', required: true, description: 'How many.' },
      {
        name: 'status',
        type: 'text',
        required: false,
        description: 'One of: a, b. If left out: a.',
      },
      { name: 'at', type: 'time or null', required: false, description: '' },
    ]);
  });

  it('puts an example together', () => {
    expect(exampleOf(doc, lines)).toEqual({
      lines: [{ sku: "O'HOOK", quantity: 1 }],
      status: 'a',
      at: 'text',
    });
    expect(typeText(doc, { type: 'boolean' })).toBe('true or false');
  });

  it('writes a command that a shell reads correctly, also with a quote in the text', () => {
    const [orders, shop] = endpointsByTag(doc);
    expect(shop?.endpoints).toEqual([]);
    const endpoint = orders?.endpoints[0];
    if (endpoint === undefined) throw new Error('No endpoint');
    const command = curlFor(doc, endpoint, 'https://x.example');
    expect(command).toContain(
      'curl -X POST "https://x.example/api/v1/orders/6b211bc514ce2de3a1784dfe/lines"',
    );
    expect(command).toContain('-H "Idempotency-Key: a-new-random-value"');
    const body = /-d '([^']*)'$/.exec(command)?.[1] ?? '';
    expect(JSON.parse(body)).toEqual(exampleOf(doc, lines));
  });
});
