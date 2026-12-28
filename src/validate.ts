import { Ajv, type ErrorObject, type ValidateFunction } from 'ajv';
import formats from 'ajv-formats';
import { invalidInput, type ApiErrorItem, ApiError } from './errors.ts';
import type { Json, Operation, Param, Spec } from './spec.ts';

const ISO_8601 = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const isDate = (text: string) => ISO_8601.test(text) && !Number.isNaN(Date.parse(text.replace(',', '.')));

/** Request parameters after conversion to the types the model declares. */
export interface ParsedRequest {
  path: Record<string, string>;
  query: Record<string, any>;
  body: any;
}

export class Validator {
  private readonly ajv: Ajv;
  private readonly documents: Map<string, Json>;
  private readonly compiled = new Map<string, ValidateFunction>();

  constructor(spec: Spec) {
    this.documents = spec.documents;
    this.ajv = new Ajv({
      strict: false,
      allErrors: true,
      validateSchema: false,
      logger: false,
      code: { regExp: Object.assign((pattern: string) => compilePattern(pattern)!, { code: 'new RegExp' }) },
    });
    formats.default(this.ajv);
    for (const name of ['date-time', 'dateTime', 'date']) this.ajv.addFormat(name, isDate);
  }

  private validator(model: string, key: string, schema: Json): ValidateFunction {
    const cached = this.compiled.get(key);
    if (cached) return cached;
    if (!this.ajv.getSchema(`${model}#`)) {
      const definitions = toJsonSchema(this.documents.get(model).definitions ?? {});
      this.ajv.addSchema({ $id: model, definitions });
    }
    const converted = JSON.parse(
      JSON.stringify(toJsonSchema(schema)).replaceAll('"$ref":"#/', `"$ref":"${model}#/`),
    );
    const validate = this.ajv.compile(converted);
    this.compiled.set(key, validate);
    return validate;
  }

  /** Converts and checks path, query and body. Throws a 400 listing every problem. */
  parseRequest(
    operation: Operation,
    input: { path: Record<string, string>; query: URLSearchParams; headers: Record<string, unknown>; body: unknown },
  ): ParsedRequest {
    const problems: ApiErrorItem[] = [];
    // Common clients send null for optional fields they leave out.
    const body = withoutNulls(input.body);
    const parsed: ParsedRequest = { path: input.path, query: {}, body };
    const report = (message: string, details = '') => problems.push({ code: 'InvalidInput', message, details });

    for (const param of operation.params) {
      if (param.in === 'body') {
        if (body === undefined) {
          if (param.required) report('Request body is required.');
          continue;
        }
        for (const problem of this.check(operation, `${operation.key}:body`, param.schema, body)) {
          report(`Invalid request body: ${problem}`);
        }
        continue;
      }
      let raw: unknown;
      if (param.in === 'query') {
        const values = input.query.getAll(param.name);
        raw = values.length === 0 ? undefined : param.type === 'array' ? splitList(values) : values.at(-1);
      } else if (param.in === 'path') {
        raw = input.path[param.name];
      } else if (param.in === 'header') {
        raw = input.headers[param.name.toLowerCase()];
      } else {
        continue;
      }
      if (raw === undefined || raw === '') {
        if (param.required) report(`Missing required parameter '${param.name}'.`);
        else if (param.in === 'query' && param.default !== undefined) parsed.query[param.name] = param.default;
        continue;
      }
      const value = convert(param, raw);
      for (const problem of this.check(operation, `${operation.key}:${param.in}:${param.name}`, paramSchema(param), value)) {
        report(`Invalid value for parameter '${param.name}': ${problem}`);
      }
      if (param.in === 'query') parsed.query[param.name] = value;
    }
    if (problems.length > 0) throw new ApiError(400, problems);
    return parsed;
  }

  /** Returns the problems found when a response body is held against Amazon's model. */
  checkResponse(operation: Operation, status: number, body: unknown): string[] {
    const response = operation.responses[String(status)];
    if (!response) return [`the model has no ${status} response`];
    if (!response.schema) return [];
    return this.check(operation, `${operation.key}:response:${status}`, response.schema, body);
  }

  private check(operation: Operation, key: string, schema: Json, value: unknown): string[] {
    const validate = this.validator(operation.model, key, schema);
    return validate(value) ? [] : (validate.errors ?? []).map(describe);
  }
}

/** Query parameters the model doesn't know, which are nearly always typos. */
export function unknownQueryParams(operation: Operation, query: URLSearchParams): string[] {
  const known = new Set(operation.params.filter((p) => p.in === 'query').map((p) => p.name));
  return [...new Set(query.keys())].filter((name) => !known.has(name));
}

export function requireDate(name: string, value: string): number {
  const time = Date.parse(value);
  if (Number.isNaN(time)) throw invalidInput(`Invalid value for parameter '${name}'.`);
  return time;
}

function withoutNulls(value: any): any {
  if (Array.isArray(value)) return value.map(withoutNulls);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([, child]) => child !== null).map(([key, child]) => [key, withoutNulls(child)]));
}

function splitList(values: string[]): string[] {
  return values.flatMap((value) => value.split(',')).map((value) => value.trim()).filter(Boolean);
}

function convert(param: Param, raw: unknown): unknown {
  if (Array.isArray(raw)) return raw.map((item) => convertScalar(param.items?.type, item));
  return convertScalar(param.type, raw);
}

function convertScalar(type: string | undefined, raw: unknown): unknown {
  if ((type === 'integer' || type === 'number') && /^-?\d+(\.\d+)?$/.test(String(raw))) return Number(raw);
  if (type === 'boolean' && /^(true|false)$/i.test(String(raw))) return String(raw).toLowerCase() === 'true';
  return raw;
}

const SCHEMA_KEYS = [
  'type', 'format', 'enum', 'items', 'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum',
  'minLength', 'maxLength', 'minItems', 'maxItems', 'pattern',
];

function paramSchema(param: Param): Json {
  return Object.fromEntries(SCHEMA_KEYS.filter((key) => key in param).map((key) => [key, param[key]]));
}

function describe(error: ErrorObject): string {
  const where = error.instancePath ? `${error.instancePath.slice(1)} ` : '';
  if (error.keyword === 'enum') return `${where}must be one of ${(error.params.allowedValues as string[]).join(', ')}`;
  return `${where}${error.message ?? 'is invalid'}`;
}

/**
 * Swagger 2.0 schemas are nearly JSON Schema. Three things differ: a boolean
 * exclusiveMinimum, keywords beside `$ref` (which Swagger ignores), and patterns
 * written for other regex engines.
 */
export function toJsonSchema(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(toJsonSchema);
  if (schema === null || typeof schema !== 'object') return schema;
  if (typeof schema.$ref === 'string') return { $ref: schema.$ref };
  const result: Json = {};
  for (const [key, value] of Object.entries<Json>(schema)) {
    if (key === 'properties' || key === 'definitions') {
      result[key] = Object.fromEntries(Object.entries(value ?? {}).map(([name, child]) => [name, toJsonSchema(child)]));
    } else if (key === 'enum' || key === 'default') {
      result[key] = value;
    } else if (key === 'example' || key === 'description' || key.startsWith('x-')) {
      continue;
    } else if (key === 'pattern') {
      if (compilePattern(value)) result[key] = value;
    } else if ((key === 'exclusiveMinimum' || key === 'exclusiveMaximum') && typeof value === 'boolean') {
      const bound = key === 'exclusiveMinimum' ? 'minimum' : 'maximum';
      if (value && typeof schema[bound] === 'number') result[key] = schema[bound];
    } else if (key === 'required' && !Array.isArray(value)) {
      continue;
    } else {
      result[key] = toJsonSchema(value);
    }
  }
  return result;
}

/** Unicode mode is tried first because some patterns use `\p{L}`; others are only valid without it. */
export function compilePattern(pattern: string): RegExp | undefined {
  for (const flags of ['u', '']) {
    try {
      return new RegExp(pattern, flags);
    } catch {
      // Try the next mode.
    }
  }
  return undefined;
}
