import type { Context } from './context.ts';
import { ApiError } from './errors.ts';
import { deleteListing, patchListing, putListing, readListing } from './handlers/listings.ts';
import type { Json } from './spec.ts';

/** Applies a JSON_LISTINGS_FEED. Returns the processing report, or undefined when the feed can't be read. */
export function applyListingsFeed(
  text: string,
  feedId: string,
  marketplaceIds: string[],
  base: Pick<Context, 'store' | 'clock'>,
  at: number,
): Json | undefined {
  let feed: Json;
  try {
    feed = JSON.parse(text);
  } catch {
    return undefined;
  }
  const sellerId = feed?.header?.sellerId;
  if (typeof sellerId !== 'string' || !sellerId || feed.header.version !== '2.0' || !Array.isArray(feed.messages)) return undefined;

  const issues: Json[] = [];
  const accepted = new Set<string>();
  const messageIds = new Set<unknown>();
  let invalid = 0;
  for (const message of feed.messages) {
    const problem = check(message, messageIds);
    let problems: Json[] = problem ? [{ message: problem }] : [];
    if (!problem) {
      try {
        problems = apply(message, sellerId, marketplaceIds, base, at);
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        problems = [{ message: error.message }];
      }
    }
    if (problems.length > 0) invalid++;
    else accepted.add(message.sku);
    for (const { code = 'SPAPI_LOCAL_INVALID_MESSAGE', message: text, attributeNames } of problems) {
      issues.push({
        ...(Number.isInteger(message?.messageId) && { messageId: message.messageId }),
        ...(typeof message?.sku === 'string' && message.sku && { sku: message.sku }),
        code,
        severity: 'ERROR',
        message: text,
        ...(attributeNames && { attributeName: attributeNames[0] }),
      });
    }
  }

  const { report } = feed.header;
  const items = Array.isArray(report?.includedData)
    ? [...accepted].flatMap((sku) => readListing({ sellerId, sku }, marketplaceIds, report.includedData, base) ?? [])
    : undefined;
  return {
    header: { sellerId, version: '2.0', feedId, ...(items && { report }) },
    issues,
    summary: {
      errors: issues.length,
      warnings: 0,
      messagesProcessed: feed.messages.length,
      messagesAccepted: feed.messages.length - invalid,
      messagesInvalid: invalid,
      ...(items && { itemSummary: { items: items.length, errors: 0, warnings: 0 } }),
    },
    ...(items && { items }),
  };
}

/** The rules from Amazon's message schema. */
function check(message: Json, seen: Set<unknown>): string | undefined {
  if (!Number.isInteger(message?.messageId) || message.messageId < 1) return "'messageId' must be a whole number of at least 1.";
  if (seen.has(message.messageId)) return `'messageId' ${message.messageId} is used more than once.`;
  seen.add(message.messageId);
  if (typeof message.sku !== 'string' || !message.sku) return "'sku' is required but not supplied.";
  const data = ({ UPDATE: 'attributes', PARTIAL_UPDATE: 'attributes', PATCH: 'patches', DELETE: '' } as Record<string, string>)[message.operationType];
  if (data === undefined) return "'operationType' must be one of UPDATE, PARTIAL_UPDATE, PATCH, DELETE.";
  if (!data) return undefined;
  if (typeof message.productType !== 'string' || !message.productType) return "'productType' is required but not supplied.";
  if (data === 'patches' ? !Array.isArray(message.patches) : typeof message.attributes !== 'object' || message.attributes === null) {
    return `'${data}' is required for ${message.operationType}.`;
  }
  return undefined;
}

/** Carries out one message and returns its problems. */
function apply(message: Json, sellerId: string, marketplaceIds: string[], base: Pick<Context, 'store' | 'clock'>, at: number): Json[] {
  const { sku, productType } = message;
  const id = { sellerId, sku };
  const options = { at };
  const unknown = [{ message: `SKU ${sku} doesn't exist. Create it with an UPDATE message first.` }];
  switch (message.operationType) {
    case 'UPDATE':
      return putListing(
        id,
        { productType, marketplaceIds, attributes: message.attributes, offerOnly: message.requirements === 'LISTING_OFFER_ONLY' },
        base,
        options,
      ).issues;
    case 'PARTIAL_UPDATE': {
      const patches = Object.entries(message.attributes).map(([name, value]) => ({ op: 'replace', path: `/attributes/${name}`, value }));
      return patchListing(id, patches, base, options)?.issues ?? unknown;
    }
    case 'PATCH':
      return patchListing(id, message.patches, base, options)?.issues ?? unknown;
    default:
      return deleteListing(id, marketplaceIds, base, options) ? [] : unknown;
  }
}
