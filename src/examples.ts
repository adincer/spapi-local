import { isDeepStrictEqual } from 'node:util';
import { deref, sandboxCases, type Json, type Operation, type Spec } from './spec.ts';
import { compilePattern, type ParsedRequest, type Validator } from './validate.ts';

export interface ExampleResponse {
  status: number;
  body: unknown;
  source: 'sandbox-match' | 'model-example' | 'generated';
}

/**
 * Answers operations that have no hand-written behaviour. In order of preference:
 * the sandbox case Amazon defines for exactly this request, any success example in
 * the model that passes the model's own schema, or a body built from the schema.
 */
export class Examples {
  private readonly spec: Spec;
  private readonly validator: Validator;
  private readonly defaults = new Map<string, ExampleResponse>();

  constructor(spec: Spec, validator: Validator) {
    this.spec = spec;
    this.validator = validator;
  }

  respond(operation: Operation, request: ParsedRequest): ExampleResponse {
    return this.sandboxMatch(operation, request) ?? this.defaultFor(operation);
  }

  sandboxMatch(operation: Operation, request: ParsedRequest): ExampleResponse | undefined {
    const bodyName = operation.params.find((p) => p.in === 'body')?.name;
    const candidates = sandboxCases(operation)
      .filter((entry) => {
        const expected = Object.entries(entry.params);
        return (
          expected.length > 0 &&
          expected.every(([name, value]) => {
            const actual = name === bodyName || name === 'body' ? request.body : request.path[name] ?? request.query[name];
            return isDeepStrictEqual(normalise(actual), normalise(value));
          })
        );
      })
      .sort((a, b) => Object.keys(b.params).length - Object.keys(a.params).length);
    const match = candidates[0];
    return match && { status: match.status, body: match.response, source: 'sandbox-match' };
  }

  defaultFor(operation: Operation): ExampleResponse {
    const cached = this.defaults.get(operation.key);
    if (cached) return cached;
    const status = operation.successStatus;
    const response = operation.responses[String(status)];
    let result: ExampleResponse;
    if (!response?.schema) {
      result = { status, body: undefined, source: 'generated' };
    } else {
      const examples = [
        ...sandboxCases(operation).filter((entry) => entry.status === status).map((entry) => entry.response),
        ...Object.values<Json>(response.examples ?? {}),
      ];
      const usable = examples.find(
        (body) => body !== undefined && this.validator.checkResponse(operation, status, body).length === 0,
      );
      result = usable
        ? { status, body: usable, source: 'model-example' }
        : { status, body: generate(this.spec.documents.get(operation.model), response.schema), source: 'generated' };
    }
    this.defaults.set(operation.key, result);
    return result;
  }
}

/** Sandbox values are written loosely: numbers as text, single values for lists. */
function normalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.length === 1 ? normalise(value[0]) : value.map(normalise);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalise(child)]));
  }
  return value === undefined ? undefined : String(value);
}

/** Builds the smallest useful body that a schema accepts. */
export function generate(doc: Json, schema: Json, depth = 0): unknown {
  const node = deref(doc, schema) ?? {};
  if (node.example !== undefined && typeof node.example !== 'object' && node.type === typeof node.example) return node.example;
  if (node.enum) return node.enum[0];
  if (node.allOf) {
    return Object.assign({}, ...node.allOf.map((part: Json) => generate(doc, part, depth)), generateObject(doc, node, depth));
  }
  switch (node.type ?? (node.properties ? 'object' : undefined)) {
    case 'array': {
      const count = Math.max(node.minItems ?? 0, depth < 4 ? 1 : 0);
      return Array.from({ length: count }, () => generate(doc, node.items ?? {}, depth + 1));
    }
    case 'integer':
    case 'number':
      return node.minimum !== undefined ? node.minimum + (node.exclusiveMinimum ? 1 : 0) : Math.min(1, node.maximum ?? 1);
    case 'boolean':
      return false;
    case 'string':
      return generateString(node);
    default:
      return generateObject(doc, node, depth);
  }
}

function generateObject(doc: Json, node: Json, depth: number): Record<string, unknown> {
  const required = new Set<string>(Array.isArray(node.required) ? node.required : []);
  const result: Record<string, unknown> = {};
  for (const [name, child] of Object.entries<Json>(node.properties ?? {})) {
    // Deep optional fields are skipped, which also ends recursive schemas.
    if (required.has(name) || depth < 3) result[name] = generate(doc, child, depth + 1);
  }
  return result;
}

const STRING_SAMPLES = ['string', '1', '0.00', 'A', 'US', 'USD', 'ATVPDKIKX0DER', 'B000000000', '902-1234567-1234567', '2026-01-01', '+15555550100', 'EN', 'en_US', '12:00', 'https://example.com/file'];

function generateString(node: Json): string {
  if (node.format === 'date-time' || node.format === 'dateTime') return '2026-01-01T00:00:00Z';
  if (node.format === 'date') return '2026-01-01';
  if (node.format === 'uri') return 'https://example.com/file';
  if (node.format === 'byte') return 'c3RyaW5n';
  if (node.pattern) {
    const pattern = compilePattern(node.pattern);
    const sample = pattern && STRING_SAMPLES.find((text) => pattern.test(text) && fits(node, text));
    if (sample) return sample;
  }
  return 'string'.padEnd(node.minLength ?? 0, 'x').slice(0, node.maxLength ?? undefined);
}

const fits = (node: Json, text: string) => text.length >= (node.minLength ?? 0) && text.length <= (node.maxLength ?? Infinity);
