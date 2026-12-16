// Reads the API's OpenAPI document for the /developers page: only the parts our own
// document uses (it is made by apps/api/src/modules/public-api/openapi.ts).
import { z } from 'zod';

export interface JsonSchema {
  $ref?: string | undefined;
  type?: string | string[] | undefined;
  description?: string | undefined;
  enum?: unknown[] | undefined;
  default?: string | number | undefined;
  examples?: unknown[] | undefined;
  format?: string | undefined;
  properties?: Record<string, JsonSchema> | undefined;
  required?: string[] | undefined;
  items?: JsonSchema | undefined;
}

const jsonSchema: z.ZodType<JsonSchema> = z.lazy(() =>
  z.object({
    $ref: z.string().optional(),
    type: z.union([z.string(), z.array(z.string())]).optional(),
    description: z.string().optional(),
    enum: z.array(z.unknown()).optional(),
    default: z.union([z.string(), z.number()]).optional(),
    examples: z.array(z.unknown()).optional(),
    format: z.string().optional(),
    properties: z.record(z.string(), jsonSchema).optional(),
    required: z.array(z.string()).optional(),
    items: jsonSchema.optional(),
  }),
);

const contentSchema = z.record(z.string(), z.object({ schema: jsonSchema }));

const operationSchema = z.object({
  operationId: z.string(),
  tags: z.array(z.string()),
  summary: z.string(),
  description: z.string().optional(),
  'x-permission': z.string().nullable(),
  parameters: z.array(
    z.object({
      name: z.string(),
      in: z.enum(['path', 'query', 'header']),
      required: z.boolean(),
      description: z.string().optional(),
      schema: jsonSchema,
    }),
  ),
  requestBody: z.object({ required: z.boolean(), content: contentSchema }).optional(),
  responses: z.record(
    z.string(),
    z.object({ description: z.string(), content: contentSchema.optional() }),
  ),
});
export type Operation = z.infer<typeof operationSchema>;

export const openApiSchema = z.object({
  info: z.object({ title: z.string(), description: z.string() }),
  tags: z.array(z.object({ name: z.string() })),
  paths: z.record(z.string(), z.record(z.string(), operationSchema)),
  components: z.object({ schemas: z.record(z.string(), jsonSchema) }),
});
export type OpenApi = z.infer<typeof openApiSchema>;

export interface Endpoint {
  method: string;
  path: string;
  operation: Operation;
}

/** The operations of each tag, in the document's order. */
export function endpointsByTag(doc: OpenApi): { tag: string; endpoints: Endpoint[] }[] {
  const all = Object.entries(doc.paths).flatMap(([path, methods]) =>
    Object.entries(methods).map(([method, operation]) => ({ method, path, operation })),
  );
  return doc.tags.map(({ name }) => ({
    tag: name,
    endpoints: all.filter(({ operation }) => operation.tags.includes(name)),
  }));
}

function resolve(doc: OpenApi, schema: JsonSchema): JsonSchema {
  if (schema.$ref === undefined) return schema;
  return doc.components.schemas[schema.$ref.replace('#/components/schemas/', '')] ?? {};
}

export interface FieldRow {
  /** "lines[].quantity" */
  name: string;
  type: string;
  required: boolean;
  description: string;
}

/** Every field of an object, the ones inside it included, as rows for a table. */
export function fieldRows(doc: OpenApi, schema: JsonSchema, prefix = ''): FieldRow[] {
  const { properties = {}, required = [] } = resolve(doc, schema);
  return Object.entries(properties).flatMap(([key, property]) => {
    const field = resolve(doc, property);
    const inner = field.items === undefined ? field : resolve(doc, field.items);
    const name = prefix + key;
    return [
      {
        name,
        type: typeText(doc, property),
        required: required.includes(key),
        description: describeField(property),
      },
      ...fieldRows(doc, inner, `${name}${field.items === undefined ? '' : '[]'}.`),
    ];
  });
}

/** The description, the possible values and the default, in one text. */
export function describeField(schema: JsonSchema): string {
  const parts = [
    schema.description,
    schema.enum === undefined ? undefined : `One of: ${schema.enum.map(String).join(', ')}.`,
    schema.default === undefined || schema.default === ''
      ? undefined
      : `If left out: ${String(schema.default)}.`,
  ];
  return parts.filter((part) => part !== undefined).join(' ');
}

/** "text", "whole number or null", "list": for people, not for a validator. */
export function typeText(doc: OpenApi, schema: JsonSchema): string {
  const { type, format } = resolve(doc, schema);
  const names = [type ?? []].flat().map((name) => {
    if (name === 'string') return format === 'date-time' ? 'time' : 'text';
    if (name === 'integer') return 'whole number';
    if (name === 'boolean') return 'true or false';
    return name === 'array' ? 'list' : name;
  });
  return names.join(' or ');
}

/** An example value, put together from the fields' own examples. */
export function exampleOf(doc: OpenApi, schema: JsonSchema): unknown {
  const full = resolve(doc, schema);
  if (full.examples !== undefined && full.examples.length > 0) return full.examples[0];
  if (full.properties !== undefined) {
    return Object.fromEntries(
      Object.entries(full.properties).map(([key, property]) => [key, exampleOf(doc, property)]),
    );
  }
  if (full.items !== undefined) return [exampleOf(doc, full.items)];
  if (full.default !== undefined) return full.default;
  if (full.enum !== undefined) return full.enum[0];
  const type = [full.type ?? []].flat()[0];
  if (type === 'boolean') return false;
  if (type === 'integer') return 1;
  return type === 'string' ? 'text' : null;
}

/** The JSON body of a request or an answer, if it has one. */
export function jsonBody(
  content: Record<string, { schema: JsonSchema }> | undefined,
): JsonSchema | undefined {
  return content?.['application/json']?.schema;
}

/**
 * The request as a curl command. The body has no single quotes in it, so it can stand
 * between them.
 */
export function curlFor(doc: OpenApi, { method, path, operation }: Endpoint, origin: string) {
  const ids = path.replaceAll(/\{\w+\}/g, '6b211bc514ce2de3a1784dfe');
  const query = operation.parameters
    .filter((p) => p.in === 'query' && p.required)
    .map((p) => `${p.name}=HOOK-1`)
    .join('&');
  const url = `${origin}/api/v1${ids}${query === '' ? '' : `?${query}`}`;
  const body = jsonBody(operation.requestBody?.content);
  return [
    `curl ${method === 'get' ? '' : `-X ${method.toUpperCase()} `}"${url}"`,
    '-H "Authorization: Bearer srk_..."',
    ...operation.parameters
      .filter((p) => p.in === 'header')
      .map((p) => `-H "${p.name}: a-new-random-value"`),
    ...(body === undefined
      ? []
      : [
          '-H "Content-Type: application/json"',
          `-d '${JSON.stringify(exampleOf(doc, body)).replaceAll("'", '\\u0027')}'`,
        ]),
  ].join(' \\\n  ');
}
