import { isDeepStrictEqual } from 'node:util';
import { deref, type Json, type Operation, type Spec } from '../src/spec.ts';

export interface ModelChanges {
  added: string[];
  removed: string[];
  changed: { operation: string; notes: string[] }[];
}

const label = (o: Operation) => `${o.key} (${o.method} ${o.path})`;
const limitText = (o: Operation) => (o.limit ? `${o.limit.rate}/s, burst ${o.limit.burst}` : 'not published');

/** Compares two sets of models by what a client would notice. */
export function diffSpecs(before: Spec, after: Spec): ModelChanges {
  const old = new Map(before.operations.map((o) => [o.key, o]));
  const current = new Map(after.operations.map((o) => [o.key, o]));
  const changes: ModelChanges = {
    added: after.operations.filter((o) => !old.has(o.key)).map(label),
    removed: before.operations.filter((o) => !current.has(o.key)).map(label),
    changed: [],
  };
  for (const [key, operation] of current) {
    const previous = old.get(key);
    if (!previous) continue;
    const notes = diffOperation(previous, before.documents.get(previous.model), operation, after.documents.get(operation.model));
    if (notes.length > 0) changes.changed.push({ operation: key, notes });
  }
  return changes;
}

function diffOperation(a: Operation, docA: Json, b: Operation, docB: Json): string[] {
  const notes: string[] = [];
  if (a.method !== b.method || a.path !== b.path) notes.push(`moved from ${a.method} ${a.path} to ${b.method} ${b.path}`);
  if (a.deprecated !== b.deprecated) notes.push(b.deprecated ? 'now deprecated' : 'no longer deprecated');
  if (!isDeepStrictEqual(a.limit, b.limit)) notes.push(`rate limit: ${limitText(a)} → ${limitText(b)}`);

  const paramsA = new Map(a.params.map((p) => [`${p.in} ${p.name}`, p]));
  const paramsB = new Map(b.params.map((p) => [`${p.in} ${p.name}`, p]));
  for (const [name, param] of paramsB) {
    const previous = paramsA.get(name);
    if (!previous) notes.push(`new ${param.required ? 'required ' : ''}parameter: ${name}`);
    else if (Boolean(previous.required) !== Boolean(param.required)) notes.push(`${name} is ${param.required ? 'now' : 'no longer'} required`);
    if (previous) notes.push(...diffFields(name, flatten(docA, previous.schema ?? previous), flatten(docB, param.schema ?? param)));
  }
  for (const name of paramsA.keys()) if (!paramsB.has(name)) notes.push(`removed parameter: ${name}`);

  for (const status of new Set([...Object.keys(a.responses), ...Object.keys(b.responses)])) {
    if (!a.responses[status]) notes.push(`new ${status} response`);
    else if (!b.responses[status]) notes.push(`removed ${status} response`);
    else if (status.startsWith('2')) {
      notes.push(...diffFields(`${status} response`, flatten(docA, a.responses[status].schema), flatten(docB, b.responses[status].schema)));
    }
  }
  return notes;
}

function diffFields(where: string, a: Map<string, string>, b: Map<string, string>): string[] {
  const notes: string[] = [];
  for (const [path, type] of b) {
    const previous = a.get(path);
    if (previous === undefined) notes.push(`${where}: new field ${path} (${type})`);
    else if (previous !== type) notes.push(`${where}: ${path || 'value'} ${describeChange(previous, type)}`);
  }
  for (const path of a.keys()) if (!b.has(path)) notes.push(`${where}: removed field ${path}`);
  return notes;
}

/** For lists of allowed values, only the difference is worth reading. */
function describeChange(before: string, after: string): string {
  const [typeA, valuesA] = before.split(' one of ');
  const [typeB, valuesB] = after.split(' one of ');
  if (typeA !== typeB || !valuesA || !valuesB) return `changed from ${before} to ${after}`;
  const a = valuesA.split('|');
  const b = valuesB.split('|');
  const added = b.filter((value) => !a.includes(value));
  const removed = a.filter((value) => !b.includes(value));
  if (added.length + removed.length === 0) return 'lists its allowed values in a new order';
  return [added.length && `now allows ${added.join(', ')}`, removed.length && `no longer allows ${removed.join(', ')}`]
    .filter(Boolean)
    .join(' and ');
}

/** Lists every field of a schema with a short type, stopping where a schema repeats itself. */
function flatten(doc: Json, schema: Json, path = '', seen: string[] = [], into = new Map<string, string>()): Map<string, string> {
  if (!schema) return into;
  if (schema.$ref) {
    if (seen.includes(schema.$ref)) return into;
    seen = [...seen, schema.$ref];
  }
  const node = deref(doc, schema) ?? {};
  const type = [node.type ?? 'object', node.format, node.enum && `one of ${node.enum.join('|')}`].filter(Boolean).join(' ');
  if (path || node.type !== 'object') into.set(path, type);
  for (const part of node.allOf ?? []) flatten(doc, part, path, seen, into);
  for (const [name, child] of Object.entries<Json>(node.properties ?? {})) {
    const required = Array.isArray(node.required) && node.required.includes(name) ? '' : '?';
    flatten(doc, child, path ? `${path}.${name}${required}` : `${name}${required}`, seen, into);
  }
  if (node.items) flatten(doc, node.items, `${path}[]`, seen, into);
  return into;
}

const MAX_NOTES = 25;

export function toMarkdown(changes: ModelChanges): string {
  const list = (items: string[]) => items.map((item) => `- ${item}`).join('\n');
  const sections: string[] = [];
  if (changes.removed.length > 0) sections.push(`### Removed operations\n\n${list(changes.removed)}`);
  if (changes.added.length > 0) sections.push(`### New operations\n\n${list(changes.added)}`);
  if (changes.changed.length > 0) {
    const blocks = changes.changed.map(({ operation, notes }) => {
      const extra = notes.length > MAX_NOTES ? [`and ${notes.length - MAX_NOTES} more`] : [];
      return `**${operation}**\n\n${list([...notes.slice(0, MAX_NOTES), ...extra])}`;
    });
    sections.push(`### Changed operations\n\n${blocks.join('\n\n')}`);
  }
  return sections.join('\n\n') || 'Only descriptions or examples changed.';
}
