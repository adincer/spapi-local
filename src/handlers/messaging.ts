import type { Context, Handler, HandlerRequest, Handlers } from '../context.ts';
import { ApiError, invalidInput, notFound } from '../errors.ts';
import { createDocument, documentLink, type StoredDocument } from '../documents.ts';
import { marketplace } from '../marketplaces.ts';
import { paginate } from '../paging.ts';
import type { Json } from '../spec.ts';
import { loadOrder } from './orders.ts';

const DAY = 86_400_000;

/** What a seller sent, kept so that tests can check it. */
export interface SentMessage {
  time: string;
  orderId: string;
  marketplaceId: string;
  type: string;
  content: Json;
}

function orderFor({ path, query }: HandlerRequest, { store }: Context): Json {
  const order = loadOrder(store, path.amazonOrderId!);
  if (query.marketplaceIds.length !== 1) throw invalidInput('marketplaceIds takes one marketplace.');
  if (query.marketplaceIds[0] !== order.salesChannel.marketplaceId) {
    throw invalidInput(`Order ${order.orderId} was not placed in marketplace ${query.marketplaceIds[0]}.`);
  }
  return order;
}

const EUROPE = ['GB', 'DE', 'FR', 'ES', 'IT', 'NL', 'BE', 'IE', 'SE', 'PL', 'TR', 'AE', 'SA', 'EG', 'ZA', 'IN'];

/**
 * Amazon says only that the choice depends on things like whether the order was
 * fulfilled, so these rules are ours. The one on unexpectedProblem is Amazon's.
 */
function availableMessages(order: Json, now: number): string[] {
  const { fulfillmentStatus: status, fulfilledBy, deliverByWindow } = order.fulfillment;
  if (!['UNSHIPPED', 'PARTIALLY_SHIPPED', 'SHIPPED'].includes(status)) return [];
  if (now > Date.parse(deliverByWindow.latestDateTime) + 30 * DAY) return [];
  const beforeShipping = fulfilledBy === 'MERCHANT' && status !== 'SHIPPED';
  const inEurope = EUROPE.includes(marketplace(order.salesChannel.marketplaceId).country);
  return [
    ...(beforeShipping ? ['confirmCustomizationDetails', 'confirmDeliveryDetails', 'confirmOrderDetails', 'confirmServiceDetails'] : []),
    'legalDisclosure',
    'digitalAccessKey',
    'warranty',
    'invoice',
    ...(fulfilledBy === 'MERCHANT' && !inEurope ? ['unexpectedProblem'] : []),
  ];
}

const REVIEW = 'productReviewAndSellerFeedback';

function availableSolicitations(order: Json, { store, clock }: Context): string[] {
  const delivered = Date.parse(order.fulfillment.deliverByWindow.latestDateTime);
  const inWindow = clock.now() >= delivered + 5 * DAY && clock.now() <= delivered + 30 * DAY;
  const asked = store.list<SentMessage>('message').some((entry) => entry.orderId === order.orderId && entry.type === REVIEW);
  return order.fulfillment.fulfillmentStatus === 'SHIPPED' && inWindow && !asked ? [REVIEW] : [];
}

function actionList(base: string, folder: string, names: string[], marketplaceId: string) {
  const query = `?marketplaceIds=${marketplaceId}`;
  return {
    status: 200,
    body: { _links: { self: { href: base + query }, actions: names.map((name) => ({ href: `${base}/${folder}/${name}${query}`, name })) } },
  };
}

function record(order: Json, type: string, content: Json, { store, clock }: Context): void {
  const message: SentMessage = {
    time: clock.iso(),
    orderId: order.orderId,
    marketplaceId: order.salesChannel.marketplaceId,
    type,
    content,
  };
  store.put('message', store.digits(20), message);
}

const refused = (message: string) => new ApiError(403, { code: 'Unauthorized', message, details: '' });

const send = (type: string): Handler => (request, context) => {
  const order = orderFor(request, context);
  if (!availableMessages(order, context.clock.now()).includes(type)) {
    throw refused(`A ${type} message can't be sent for order ${order.orderId} at this time. Check getMessagingActionsForOrder first.`);
  }
  for (const { uploadDestinationId } of request.body.attachments ?? []) {
    const file = context.store.get<StoredDocument>('document', uploadDestinationId);
    if (!file) throw invalidInput(`Upload destination ${uploadDestinationId} was not found.`);
    if (file.content === undefined) throw invalidInput(`Nothing was uploaded to ${uploadDestinationId}.`);
  }
  record(order, type, request.body, context);
  return { status: 201, body: {} };
};

const LANGUAGES: Record<string, string> = {
  MX: 'es', BR: 'pt', DE: 'de', FR: 'fr', ES: 'es', IT: 'it', NL: 'nl', BE: 'fr', SE: 'sv', PL: 'pl', TR: 'tr', AE: 'ar', SA: 'ar', EG: 'ar', JP: 'ja',
};

interface Automation {
  automationId: string;
  marketplaceAutomations: Json[];
  [field: string]: unknown;
}

function findAutomation({ path, query }: HandlerRequest, { store }: Context): Automation {
  const found = store.get<Automation>('automation', path.automationId!);
  if (!found || !inMarkets(found, query.marketplaceIds)) throw notFound(`Automation ${path.automationId} was not found.`);
  return found;
}

const inMarkets = (automation: Automation, ids: string[]) =>
  automation.marketplaceAutomations.some((entry) => ids.includes(entry.marketplaceId));

export const messagingHandlers: Handlers = {
  'messaging.getMessagingActionsForOrder': (request, context) => {
    const order = orderFor(request, context);
    const names = availableMessages(order, context.clock.now());
    return actionList(`/messaging/v1/orders/${order.orderId}`, 'messages', names, order.salesChannel.marketplaceId);
  },
  'messaging.GetAttributes': (request, context) => {
    const { country } = marketplace(orderFor(request, context).salesChannel.marketplaceId);
    return { status: 200, body: { buyer: { locale: `${LANGUAGES[country] ?? 'en'}-${country}` } } };
  },
  'messaging.confirmCustomizationDetails': send('confirmCustomizationDetails'),
  'messaging.createConfirmDeliveryDetails': send('confirmDeliveryDetails'),
  'messaging.createLegalDisclosure': send('legalDisclosure'),
  'messaging.createConfirmOrderDetails': send('confirmOrderDetails'),
  'messaging.createConfirmServiceDetails': send('confirmServiceDetails'),
  'messaging.CreateWarranty': send('warranty'),
  'messaging.createDigitalAccessKey': send('digitalAccessKey'),
  'messaging.createUnexpectedProblem': send('unexpectedProblem'),
  'messaging.sendInvoice': send('invoice'),

  'solicitations.getSolicitationActionsForOrder': (request, context) => {
    const order = orderFor(request, context);
    const base = `/solicitations/v1/orders/${order.orderId}`;
    return actionList(base, 'solicitations', availableSolicitations(order, context), order.salesChannel.marketplaceId);
  },
  'solicitations.createProductReviewAndSellerFeedbackSolicitation': (request, context) => {
    const order = orderFor(request, context);
    if (availableSolicitations(order, context).length === 0) {
      throw refused('A review can be requested once per order, between 5 and 30 days after the delivery date.');
    }
    record(order, REVIEW, {}, context);
    return { status: 201, body: {} };
  },

  'messaging_2026-04-20.createAutomationConfiguration': ({ body }, { store, clock }) => {
    for (const { marketplaceId } of body.marketplaceAutomations) marketplace(marketplaceId);
    const automation: Automation = {
      automationId: `local-automation-${store.digits(12)}`,
      automationType: body.automationType,
      ...(body.automationSubType && { automationSubType: body.automationSubType }),
      automationStatus: 'ACTIVE',
      automationDisplayName: body.automationDisplayName,
      currentAutomationVersion: 1,
      latestAutomationVersion: 1,
      marketplaceAutomations: body.marketplaceAutomations,
      createdDateTime: clock.iso(),
      lastUpdatedDateTime: clock.iso(),
    };
    store.put('automation', automation.automationId, automation);
    return { status: 200, body: automation };
  },
  'messaging_2026-04-20.updateAutomationConfiguration': (request, context) => {
    const automation = findAutomation(request, context);
    const { automationDisplayName, automationStatus, marketplaceAutomations } = request.body;
    for (const { marketplaceId } of marketplaceAutomations) marketplace(marketplaceId);
    const version = Number(automation.latestAutomationVersion) + 1;
    const updated = {
      ...automation,
      automationDisplayName,
      automationStatus,
      marketplaceAutomations,
      currentAutomationVersion: version,
      latestAutomationVersion: version,
      lastUpdatedDateTime: context.clock.iso(),
    };
    context.store.put('automation', automation.automationId, updated);
    return { status: 200, body: updated };
  },
  'messaging_2026-04-20.getAutomationConfiguration': (request, context) => ({ status: 200, body: findAutomation(request, context) }),
  'messaging_2026-04-20.listAutomationConfigurations': ({ query }, { store, clock }) => {
    const found = store
      .list<Automation>('automation')
      .filter(
        (entry) =>
          inMarkets(entry, query.marketplaceIds) &&
          (!query.automationType || entry.automationType === query.automationType) &&
          (!query.automationSubType || entry.automationSubType === query.automationSubType),
      );
    const { page, nextToken } = paginate(found, {
      query,
      tokenName: 'paginationToken',
      pageSize: query.pageSize ?? 10,
      now: clock.now(),
    });
    const full = query.includeMarketplaceAutomations === 'TRUE';
    return {
      status: 200,
      body: {
        automationConfigurations: page.map(({ marketplaceAutomations, ...rest }) => (full ? { ...rest, marketplaceAutomations } : rest)),
        ...(nextToken && { pagination: { nextToken } }),
      },
    };
  },

  'uploads_2020-11-01.createUploadDestinationForResource': ({ query }, context) => {
    const contentType = query.contentType ?? 'application/octet-stream';
    const id = createDocument(context, { contentType });
    return {
      status: 201,
      body: { payload: { uploadDestinationId: id, url: documentLink(id, context), headers: { 'Content-Type': contentType } } },
    };
  },
};
