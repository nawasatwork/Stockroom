// The API's documentation as an OpenAPI 3.1 document, made from the route list and the same
// schemas that check requests and answers (ADR 0029 §5). Nothing here is written twice, so
// it can't go out of date.
import {
  API_REQUESTS_PER_DAY,
  API_REQUESTS_PER_MINUTE,
  ErrorCode,
  PROBLEM_CONTENT_TYPE,
  problemDetailsSchema,
  v1AdjustStockSchema,
  v1CreateOrderSchema,
  v1CreateProductSchema,
  v1OrderSchema,
  v1OrderStepSchema,
  v1ProductSchema,
  v1ShopSchema,
  v1UpdateProductSchema,
  v1UpdateVariantSchema,
  v1VariantSchema,
} from '@stockroom/shared';
import { z } from 'zod';
import { IDEMPOTENCY_HOURS } from './idempotency.model.ts';
import { V1_ROUTES, type V1Route } from './v1.ts';

type Json = Record<string, unknown>;

/** Schemas with a name of their own in the document; the others are written out in place. */
const ANSWERS = {
  Shop: v1ShopSchema,
  Variant: v1VariantSchema,
  Product: v1ProductSchema,
  Order: v1OrderSchema,
  Problem: problemDetailsSchema,
};
const BODIES = {
  CreateProduct: v1CreateProductSchema,
  UpdateProduct: v1UpdateProductSchema,
  UpdateVariant: v1UpdateVariantSchema,
  AdjustStock: v1AdjustStockSchema,
  CreateOrder: v1CreateOrderSchema,
  OrderStep: v1OrderStepSchema,
};

let cached: Json | undefined;

/** Built on first use and kept: it only changes with a deploy. */
export function openApiDocument(): Json {
  cached ??= build();
  return cached;
}

function build(): Json {
  const paths: Record<string, Json> = {};
  for (const route of V1_ROUTES) {
    const path = route.path.replaceAll(/:(\w+)/g, '{$1}');
    (paths[path] ??= {})[route.method] = operation(route);
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Stockroom API',
      version: '1',
      description: [
        "Read and change one shop's products, stock and orders from another program.",
        `Limits, for all keys of a shop together: ${String(API_REQUESTS_PER_MINUTE)} requests in any 60 seconds and ${API_REQUESTS_PER_DAY.toLocaleString('en')} a day.`,
        'Version 1 only grows: ignore fields and values you do not know.',
      ].join('\n\n'),
    },
    servers: [{ url: '/api/v1' }],
    security: [{ apiKey: [] }],
    tags: [{ name: 'Shop' }, { name: 'Products' }, { name: 'Variants' }, { name: 'Orders' }],
    paths,
    components: {
      securitySchemes: {
        apiKey: {
          type: 'http',
          scheme: 'bearer',
          description: 'An API key from the dashboard: `Authorization: Bearer srk_...`',
        },
      },
      schemas: { ...named(ANSWERS, 'output'), ...named(BODIES, 'input') },
    },
  };
}

function operation(route: V1Route): Json {
  const words = route.path.split('/').filter((part) => part !== '' && !part.startsWith(':'));
  const tag = capital(words[0] ?? '');
  return {
    operationId: [route.method, ...words, ...(route.path.endsWith(':id') ? ['byId'] : [])]
      .join('-')
      .replaceAll(/-(\w)/g, (_, letter: string) => letter.toUpperCase()),
    tags: [tag],
    summary: route.summary,
    ...(route.description === undefined ? {} : { description: route.description }),
    // Not a standard field, so it has the "x-" that the standard asks for.
    'x-permission': route.scope,
    parameters: parameters(route),
    ...(route.body === undefined
      ? {}
      : {
          requestBody: {
            required: route.bodyOptional !== true,
            content: { 'application/json': { schema: reference(route.body, 'input') } },
          },
        }),
    responses: responses(route),
  };
}

function parameters(route: V1Route): Json[] {
  const list: Json[] = [...route.path.matchAll(/:(\w+)/g)].map(([, name]) => ({
    name,
    in: 'path',
    required: true,
    schema: { type: 'string' },
  }));
  if (route.idempotent === true) {
    list.push({
      name: 'Idempotency-Key',
      in: 'header',
      required: true,
      description: `A new random value, such as a UUID, for each new request; the same value when you repeat one. For ${String(IDEMPOTENCY_HOURS)} hours it gets the first answer again, and nothing happens twice.`,
      schema: { type: 'string', minLength: 1, maxLength: 255 },
    });
  }
  if (route.query !== undefined) {
    const schema = convert(route.query, 'input');
    const required = (schema.required ?? []) as string[];
    for (const [name, property] of Object.entries(schema.properties as Record<string, Json>)) {
      const { description, ...rest } = property;
      list.push({
        name,
        in: 'query',
        required: required.includes(name),
        ...(description === undefined ? {} : { description }),
        schema: rest,
      });
    }
  }
  return list;
}

function responses(route: V1Route): Json {
  const codes: Record<string, readonly string[]> = {
    401: [ErrorCode.UNAUTHENTICATED],
    429: [ErrorCode.RATE_LIMITED],
  };
  if (route.query !== undefined || route.body !== undefined) {
    codes[400] = [ErrorCode.VALIDATION_FAILED];
  }
  if (route.scope !== null) codes[403] = [ErrorCode.INSUFFICIENT_SCOPE];
  if (route.idempotent === true) {
    codes[400] = [ErrorCode.VALIDATION_FAILED, ErrorCode.IDEMPOTENCY_KEY_REQUIRED];
    codes[422] = [ErrorCode.IDEMPOTENCY_KEY_REUSED];
  }
  for (const [status, more] of Object.entries(route.errors ?? {})) codes[status] = more;

  return {
    [String(route.status ?? 200)]: {
      description: 'Done',
      headers: {
        'X-RateLimit-Limit': limitHeader('The closer of the two limits.'),
        'X-RateLimit-Remaining': limitHeader('Requests left.'),
        'X-RateLimit-Reset': limitHeader('Seconds until one or more come back.'),
      },
      content: { 'application/json': { schema: reference(route.response, 'output') } },
    },
    ...Object.fromEntries(
      Object.entries(codes).map(([status, list]) => [
        status,
        {
          description: list.map((code) => `\`${code}\``).join(' or '),
          content: {
            [PROBLEM_CONTENT_TYPE]: { schema: { $ref: '#/components/schemas/Problem' } },
          },
        },
      ]),
    ),
  };
}

const limitHeader = (description: string) => ({ description, schema: { type: 'integer' } });

// ---------------------------------------------------------------------------------------
// zod to JSON Schema

type Direction = 'input' | 'output';

/** A `$ref` for a schema with a name, or the schema itself with refs inside (the lists). */
function reference(schema: z.ZodType, io: Direction): Json {
  const known = io === 'output' ? ANSWERS : BODIES;
  const name = Object.entries(known).find(([, candidate]) => candidate === schema)?.[0];
  return name === undefined ? convert(schema, io) : { $ref: `#/components/schemas/${name}` };
}

function convert(schema: z.ZodType, io: Direction): Json {
  const all = { ...(io === 'output' ? ANSWERS : BODIES), Wanted: schema };
  const wanted = named(all, io).Wanted;
  if (wanted === undefined) throw new Error('zod did not convert the schema');
  return wanted;
}

/** Converts all at once, so that one names another by `$ref` instead of repeating it. */
function named(schemas: Record<string, z.ZodType>, io: Direction): Record<string, Json> {
  const registry = z.registry<{ id?: string }>();
  for (const [id, schema] of Object.entries(schemas)) registry.add(schema, { id });
  const converted = z.toJSONSchema(registry, {
    io,
    uri: (id) => `#/components/schemas/${id}`,
    override({ jsonSchema }) {
      // Answers may get new fields, so the document must not promise that there are none.
      if (io === 'output') delete jsonSchema.additionalProperties;
      // Right, but unreadable; `format` says the same.
      if (jsonSchema.format !== undefined) delete jsonSchema.pattern;
      // JavaScript's largest safe integer: a limit of the language, not a rule of ours.
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
      if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
    },
  });
  return Object.fromEntries(
    // Both belong to a schema that stands alone, not to one inside a document.
    Object.entries(converted.schemas).map(([id, schema]) => [
      id,
      { ...schema, $schema: undefined, $id: undefined },
    ]),
  );
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);
