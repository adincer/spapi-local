import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Json = any;
export const HTTP_METHODS = ['get', 'put', 'post', 'delete', 'patch'] as const;

export interface Param {
  name: string;
  in: 'query' | 'path' | 'header' | 'body' | 'formData';
  required?: boolean;
  type?: string;
  items?: Json;
  schema?: Json;
  default?: unknown;
  [key: string]: unknown;
}

/** One request/response pair from Amazon's static sandbox. */
export interface SandboxCase {
  status: number;
  params: Record<string, unknown>;
  response: unknown;
}

export interface Operation {
  /** Unique across all models, for example `orders_2026-01-01.getOrder`. */
  key: string;
  /** Amazon's operationId. The same id can appear in several API versions. */
  id: string;
  model: string;
  method: string;
  path: string;
  params: Param[];
  responses: Record<string, Json>;
  successStatus: number;
  /** Published default rate limit. Undefined when Amazon's model doesn't state one. */
  limit?: { rate: number; burst: number };
  deprecated: boolean;
  description: string;
}

export interface Spec {
  operations: Operation[];
  /** Raw documents by model name, used to resolve `$ref`s. */
  documents: Map<string, Json>;
}

export const DEFAULT_MODELS_DIR = fileURLToPath(new URL('../models', import.meta.url));

/** Follows a local `#/a/b` reference inside one document. */
export function deref(doc: Json, node: Json): Json {
  let current = node;
  for (let hops = 0; current && typeof current.$ref === 'string' && hops < 20; hops++) {
    current = (current.$ref as string)
      .slice(2)
      .split('/')
      .reduce((value: Json, part) => value?.[part.replace(/~1/g, '/').replace(/~0/g, '~')], doc);
  }
  return current;
}

/** Amazon publishes limits only as a Markdown table inside each description. */
export function parseLimit(description: string): { rate: number; burst: number } | undefined {
  const match = /\|\s*(\d*\.?\d+)\s*\|\s*(\d*\.?\d+)\s*\|/.exec(description);
  if (!match) return undefined;
  const rate = Number(match[1]);
  const burst = Number(match[2]);
  return rate > 0 && burst > 0 ? { rate, burst } : undefined;
}

function modelFiles(dir: string): string[] {
  if (!existsSync(dir)) throw new Error(`Model folder not found: ${dir}`);
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.json') && file.includes(sep))
    .sort();
}

export function loadSpec(dir = DEFAULT_MODELS_DIR): Spec {
  const documents = new Map<string, Json>();
  const operations: Operation[] = [];
  for (const file of modelFiles(dir)) {
    const doc = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    if (!doc.paths) continue;
    const model = relative('.', file).split(sep).pop()!.replace(/\.json$/, '');
    if (documents.has(model)) throw new Error(`Two model files are named ${model}.json`);
    documents.set(model, doc);
    operations.push(...readOperations(model, doc));
  }
  return { operations, documents };
}

export function readOperations(model: string, doc: Json): Operation[] {
  const operations: Operation[] = [];
  const base = doc.basePath && doc.basePath !== '/' ? String(doc.basePath).replace(/\/$/, '') : '';
  for (const [path, item] of Object.entries<Json>(doc.paths)) {
    for (const method of HTTP_METHODS) {
      const op = item[method];
      if (!op) continue;
      const params = new Map<string, Param>();
      for (const raw of [...(item.parameters ?? []), ...(op.parameters ?? [])]) {
        const param = deref(doc, raw) as Param;
        params.set(`${param.in}:${param.name}`, param);
      }
      const responses: Record<string, Json> = {};
      for (const [status, response] of Object.entries<Json>(op.responses ?? {})) {
        responses[status] = deref(doc, response);
      }
      const success = Object.keys(responses).filter((s) => s.startsWith('2')).sort()[0];
      // Amazon reuses one operationId for two methods in shippingV2; the later one gets a suffix.
      const name = `${model}.${op.operationId}`;
      operations.push({
        key: operations.some((o) => o.key === name) ? `${name}:${method.toUpperCase()}` : name,
        id: op.operationId,
        model,
        method: method.toUpperCase(),
        path: base + path,
        params: [...params.values()],
        responses,
        successStatus: success ? Number(success) : 200,
        limit: parseLimit(op.description ?? ''),
        deprecated: op.deprecated === true,
        description: op.description ?? '',
      });
    }
  }
  return operations;
}

export function sandboxCases(operation: Operation): SandboxCase[] {
  const cases: SandboxCase[] = [];
  for (const [status, response] of Object.entries(operation.responses)) {
    for (const entry of response?.['x-amzn-api-sandbox']?.static ?? []) {
      const params: Record<string, unknown> = {};
      for (const [name, holder] of Object.entries<Json>(entry.request?.parameters ?? {})) {
        params[name] = holder?.value;
      }
      cases.push({ status: Number(status), params, response: entry.response });
    }
  }
  return cases;
}
