import { Ajv2019 } from 'ajv/dist/2019.js';
import type { ValidateFunction } from 'ajv';
import type { Context } from './context.ts';
import { invalidInput } from './errors.ts';
import type { Json } from './spec.ts';
import { compilePattern } from './validate.ts';

type Base = Pick<Context, 'store'>;

/** The rules that listings of one product type must follow. */
export interface NewProductType {
  /** Such as `LUGGAGE`. */
  productType: string;
  displayName?: string;
  /** A JSON Schema for the listing attributes. A schema downloaded from Amazon works as it is. */
  schema: Json;
  /** Amazon's `propertyGroups`, if your code reads them. */
  propertyGroups?: Json;
}

const KIND = 'product-type';
const compiled = new Map<string, ValidateFunction>();

function compile(schema: Json): ValidateFunction {
  const key = JSON.stringify(schema);
  let validate = compiled.get(key);
  if (!validate) {
    // Amazon's schemas name a vocabulary of their own. Unknown keywords are ignored.
    const { $schema: _, $id: __, ...rest } = schema;
    const ajv = new Ajv2019({
      strict: false,
      allErrors: true,
      validateSchema: false,
      validateFormats: false,
      logger: false,
      code: { regExp: Object.assign((pattern: string) => compilePattern(pattern) ?? /(?:)/, { code: 'new RegExp' }) },
    });
    validate = ajv.compile(rest);
    compiled.set(key, validate);
  }
  return validate;
}

export function setProductType(input: NewProductType, { store }: Base): void {
  const unknown = Object.keys(input).filter((name) => !['productType', 'displayName', 'schema', 'propertyGroups'].includes(name));
  if (unknown.length > 0) throw invalidInput(`Unknown product type field: ${unknown.join(', ')}.`);
  if (typeof input.productType !== 'string' || !/^[A-Z0-9_]+$/.test(input.productType)) {
    throw invalidInput('productType must be capital letters, digits and underscores, such as LUGGAGE.');
  }
  if (input.schema === null || typeof input.schema !== 'object' || Array.isArray(input.schema)) throw invalidInput('schema must be a JSON Schema object.');
  try {
    compile(input.schema);
  } catch (error) {
    throw invalidInput(`The schema can't be used: ${(error as Error).message}`);
  }
  store.put(KIND, input.productType, input);
}

export const productTypeOf = (name: string, { store }: Base): NewProductType | undefined => store.get<NewProductType>(KIND, name);
export const productTypesOf = ({ store }: Base): NewProductType[] => store.list<NewProductType>(KIND);

/**
 * Checks attributes against the rules you set for a product type. Types without
 * rules accept anything. With `only`, problems elsewhere are left out.
 */
export function attributeIssues(productType: string, attributes: Json, base: Base, only?: string[]): Json[] {
  const type = productTypeOf(productType, base);
  if (!type) return [];
  const validate = compile(type.schema);
  if (validate(attributes)) return [];
  const issues = new Map<string, Json>();
  for (const { keyword, instancePath, params, message } of validate.errors ?? []) {
    // These only repeat that something inside them failed.
    if (['if', 'allOf', 'anyOf', 'oneOf'].includes(keyword)) continue;
    const path = instancePath.split('/').slice(1);
    const missing: string | undefined = keyword === 'required' ? params.missingProperty : undefined;
    const attribute = path[0] ?? missing;
    if (only && !only.includes(attribute ?? '')) continue;
    const where = [...path, ...(missing ? [missing] : [])].filter((part) => !/^\d+$/.test(part)).join('.');
    const text = missing ? `'${where}' is required but not supplied.` : `'${where}' ${message}.`;
    issues.set(text, {
      code: missing ? '90220' : '99022',
      message: text,
      severity: 'ERROR',
      ...(attribute && { attributeNames: [attribute] }),
      categories: [missing ? 'MISSING_ATTRIBUTE' : 'INVALID_ATTRIBUTE'],
    });
  }
  return [...issues.values()];
}
