import type { Context, Handlers } from '../context.ts';
import { ApiError, invalidInput, notFound } from '../errors.ts';
import { makeLabel, type LabelFormat } from '../labels.ts';
import { formatMinor } from '../marketplaces.ts';
import {
  CARRIER, cancelShipment, createShipment, currencyIn, deliveryOf, findByTracking, findShipment, rateFor, saveShipment, SERVICES,
  shipmentsOf, toGrams, trackingOf, type Service, type Shipment, type TrackingEvent,
} from '../shipments.ts';
import type { Json } from '../spec.ts';
import { requireDate } from '../validate.ts';
import { loadOrder, shipUnits } from './orders.ts';

const HOUR = 3_600_000;
const TOKEN_LIFETIME_MS = 10 * 60_000;

const money = (minor: number, currency: string) => ({ value: Number(formatMinor(minor, currency)), unit: currency });
const place = ({ stateOrRegion, city, countryCode, postalCode }: Json) => ({ stateOrRegion, city, countryCode, postalCode });
const label = (shipment: Shipment, trackingId: string, format: LabelFormat) =>
  makeLabel(format, [shipment.service.name, `From: ${shipment.shipFrom.name}`, `To: ${shipment.shipTo.name}`, shipment.shipTo.city], trackingId).toString('base64');

const promise = (service: Service, shipped: number, { clock }: Context) => {
  const end = deliveryOf({ service, shipped });
  return {
    deliveryWindow: { start: clock.iso(end - 12 * HOUR), end: clock.iso(end) },
    pickupWindow: { start: clock.iso(shipped), end: clock.iso(shipped + 8 * HOUR) },
  };
};

// Shipping v2

/** A shipment that was asked about but not yet paid for. */
interface Quote {
  shipFrom: Json;
  shipTo: Json;
  packages: Json[];
  shipped: number;
  currency: string;
  orderId?: string;
}

function quoteFor(body: Json, context: Context): Quote {
  const { shipFrom, packages, channelDetails } = body;
  if (!shipFrom) throw invalidInput('shipFrom is required.');
  if (!packages?.length) throw invalidInput('packages must have at least one entry.');
  const references = packages.map((entry: Json) => entry.packageClientReferenceId);
  if (new Set(references).size !== references.length) throw invalidInput('Each package needs its own packageClientReferenceId.');
  let { shipTo } = body;
  let orderId: string | undefined;
  if (channelDetails.channelType === 'AMAZON') {
    orderId = channelDetails.amazonOrderDetails?.orderId;
    if (!orderId) throw invalidInput('amazonOrderDetails.orderId is required when channelType is AMAZON.');
    const { deliveryAddress } = loadOrder(context.store, orderId).recipient;
    shipTo ??= { ...deliveryAddress, stateOrRegion: '' };
  }
  if (!shipTo) throw invalidInput('shipTo is required when channelType is EXTERNAL.');
  const shipped = body.shipDate ? requireDate('shipDate', body.shipDate) : context.clock.now();
  return { shipFrom, shipTo, packages, shipped, currency: currencyIn(shipFrom.countryCode), orderId };
}

const weights = (quote: Quote) => quote.packages.map(({ weight }) => toGrams(weight.value, weight.unit));

function buy(quote: Quote, service: Service, context: Context): Shipment {
  const { shipFrom, shipTo, shipped, currency, orderId } = quote;
  const references = quote.packages.map((entry) => entry.packageClientReferenceId);
  const purchase = () =>
    createShipment({ api: 'v2', service, charge: rateFor(service, weights(quote), currency), currency, shipped, references, shipFrom, shipTo }, context);
  if (!orderId) return purchase();
  // Buying a label for an Amazon order also confirms the shipment. Without item ids, everything left is shipped.
  const order = loadOrder(context.store, orderId);
  const contents = quote.packages.map((entry) =>
    entry.items.filter((item: Json) => item.itemIdentifier).map((item: Json) => ({ orderItemId: item.itemIdentifier, quantity: item.quantity })),
  );
  if (contents.flat().length === 0) {
    contents[0] = order.orderItems
      .filter((item: Json) => item.fulfillment.quantityUnfulfilled > 0)
      .map((item: Json) => ({ orderItemId: item.orderItemId, quantity: item.fulfillment.quantityUnfulfilled }));
  }
  return shipUnits(
    order,
    contents,
    () => {
      const shipment = purchase();
      return { result: shipment, packages: shipment.parcels.map(({ trackingId }) => ({ carrier: CARRIER.name, shippingService: service.name, shipTime: shipped, trackingNumber: trackingId })) };
    },
    context,
  );
}

function documents(shipment: Shipment, specification: Json | undefined, references?: string[]) {
  const format: LabelFormat = specification?.format ?? 'PDF';
  const types: string[] = specification?.requestedDocumentTypes ?? ['LABEL'];
  return shipment.parcels
    .filter(({ reference }) => !references || references.includes(reference))
    .map(({ reference, trackingId }) => ({
      packageClientReferenceId: reference,
      packageDocuments: types.map((type) => ({ type, format, contents: label(shipment, trackingId, format) })),
      trackingId,
    }));
}

/** Answers a repeated request with the shipment that the first one bought. */
function once(key: unknown, context: Context, purchase: () => Shipment): Shipment {
  if (!key) return purchase();
  const known = context.store.get<string>('shipping-idempotency', String(key));
  if (known) return findShipment(known, 'v2', context);
  const shipment = purchase();
  context.store.put('shipping-idempotency', String(key), shipment.id);
  return shipment;
}

const DOCUMENT_SPECIFICATIONS = (['PDF', 'PNG', 'ZPL'] as const).map((format) => ({
  format,
  size: { width: 4, length: 6, unit: 'INCH' },
  printOptions: [
    { supportedDPIs: [203, 300], supportedPageLayouts: ['DEFAULT'], supportedFileJoiningOptions: [false], supportedDocumentDetails: [{ name: 'LABEL', isMandatory: true }] },
  ],
}));

interface CollectionForm {
  id: string;
  created: number;
  shipFrom?: Json;
  parcels: string[];
}

const formDocument = (form: CollectionForm) => ({
  collectionsFormDocument: {
    base64EncodedContent: makeLabel('PDF', [`Collection form ${form.id}`, `Parcels: ${form.parcels.length}`], form.id).toString('base64'),
    documentFormat: 'application/pdf',
  },
});

const sameAddress = (a: Json, b: Json) => a.postalCode === b.postalCode && a.addressLine1 === b.addressLine1;
const waiting = (context: Context) => shipmentsOf('v2', context).filter((shipment) => !shipment.manifested && shipment.cancelled === undefined);

const linkAccount: Handlers[string] = ({ path }, { store }) => {
  const accountId = `local-account-${store.digits(8)}`;
  store.put('carrier-account', accountId, { accountId, carrierId: path.carrierId });
  return { status: 200, body: { registrationStatus: 'ACTIVE', accountId } };
};

const v2: Handlers = {
  'shippingV2.getRates': ({ body }, context) => {
    const quote = quoteFor(body, context);
    const requestToken = `local-token-${context.store.digits(16)}`;
    context.store.put('shipping-quote', requestToken, { quote, expires: context.clock.now() + TOKEN_LIFETIME_MS });
    const grams = weights(quote);
    const rates = SERVICES.map((service) => ({
      rateId: `${requestToken}-${service.id}`,
      carrierId: CARRIER.id,
      carrierName: CARRIER.name,
      serviceId: service.id,
      serviceName: service.name,
      billedWeight: { unit: 'GRAM', value: Math.round(grams.reduce((sum, value) => sum + value, 0)) },
      totalCharge: money(rateFor(service, grams, quote.currency), quote.currency),
      promise: promise(service, quote.shipped, context),
      supportedDocumentSpecifications: DOCUMENT_SPECIFICATIONS,
      requiresAdditionalInputs: false,
      paymentType: 'PAY_THROUGH_AMAZON',
    }));
    return { status: 200, body: { payload: { requestToken, rates } } };
  },
  'shippingV2.purchaseShipment': ({ body, headers }, context) => {
    const { requestToken, rateId, requestedDocumentSpecification } = body;
    const shipment = once(headers['x-amzn-idempotencykey'], context, () => {
      const saved = context.store.get<{ quote: Quote; expires: number }>('shipping-quote', requestToken);
      if (!saved) throw invalidInput('Unknown requestToken. Call getRates first.');
      if (context.clock.now() > saved.expires) {
        throw new ApiError(400, { code: 'TOKEN_EXPIRED', message: 'The rates are more than 10 minutes old. Call getRates again.' });
      }
      const service = SERVICES.find(({ id }) => rateId === `${requestToken}-${id}`);
      if (!service) throw invalidInput('The rateId does not belong to this requestToken.');
      return buy(saved.quote, service, context);
    });
    return {
      status: 200,
      body: {
        payload: {
          shipmentId: shipment.id,
          packageDocumentDetails: documents(shipment, requestedDocumentSpecification),
          promise: promise(shipment.service, shipment.shipped, context),
        },
      },
    };
  },
  'shippingV2.directPurchaseShipment': ({ body, headers }, context) => {
    const shipment = once(headers['x-amzn-idempotencykey'], context, () => buy(quoteFor(body, context), SERVICES[0]!, context));
    return { status: 200, body: { payload: { shipmentId: shipment.id, packageDocumentDetailList: documents(shipment, body.labelSpecifications) } } };
  },
  'shippingV2.oneClickShipment': ({ body }, context) => {
    const service = SERVICES.find(({ id }) => body.serviceSelection.serviceId.includes(id));
    if (!service) throw invalidInput(`serviceSelection must name one of ${SERVICES.map(({ id }) => id).join(', ')}.`);
    const shipment = buy(quoteFor(body, context), service, context);
    return {
      status: 200,
      body: {
        payload: {
          shipmentId: shipment.id,
          packageDocumentDetails: documents(shipment, body.labelSpecifications),
          promise: promise(service, shipment.shipped, context),
          carrier: CARRIER,
          service: { id: service.id, name: service.name },
          totalCharge: money(shipment.charge, shipment.currency),
        },
      },
    };
  },
  'shippingV2.getShipmentDocuments': ({ path, query }, context) => {
    const shipment = findShipment(path.shipmentId!, 'v2', context);
    if (query.format && !['PDF', 'PNG', 'ZPL'].includes(query.format)) throw invalidInput('format must be PDF, PNG or ZPL.');
    const [detail] = documents(shipment, { format: query.format }, [query.packageClientReferenceId]);
    if (!detail) throw notFound(`Package ${query.packageClientReferenceId} is not part of shipment ${shipment.id}.`);
    return { status: 200, body: { payload: { shipmentId: shipment.id, packageDocumentDetail: detail } } };
  },
  'shippingV2.cancelShipment': ({ path }, context) => {
    cancelShipment(findShipment(path.shipmentId!, 'v2', context), context);
    return { status: 200, body: { payload: {} } };
  },
  'shippingV2.getTracking': ({ query }, context) => {
    const shipment = findByTracking(query.trackingId, 'v2', context);
    if (query.carrierId !== CARRIER.id) throw notFound(`Carrier ${query.carrierId} has no tracking id ${query.trackingId}.`);
    const events = trackingOf(shipment, query.trackingId, context);
    return {
      status: 200,
      body: {
        payload: {
          trackingId: query.trackingId,
          alternateLegTrackingId: '',
          eventHistory: events.map(({ code, at, place: address }) => ({ eventCode: code, location: place(address), eventTime: context.clock.iso(at) })),
          promisedDeliveryDate: context.clock.iso(deliveryOf(shipment)),
          summary: { status: events.at(-1)!.status },
        },
      },
    };
  },

  'shippingV2.linkCarrierAccount': linkAccount,
  'shippingV2.linkCarrierAccount:POST': linkAccount,
  'shippingV2.getCarrierAccounts': (_, { store }) => ({ status: 200, body: { activeAccounts: store.list('carrier-account') } }),
  'shippingV2.unlinkCarrierAccount': ({ path, body }, { store }) => {
    const found = store
      .list<Json>('carrier-account')
      .filter((account) => account.carrierId === path.carrierId && (!body.accountId || account.accountId === body.accountId));
    if (found.length === 0) throw notFound(`No linked account of carrier ${path.carrierId} was found.`);
    for (const { accountId } of found) store.delete('carrier-account', accountId);
    return { status: 200, body: { isUnlinked: true } };
  },

  'shippingV2.getUnmanifestedShipments': (_, context) => {
    const places: Json[] = [];
    for (const { shipFrom } of waiting(context)) if (!places.some((known) => sameAddress(known, shipFrom))) places.push(shipFrom);
    const carrier = { carrierId: CARRIER.id, carrierName: CARRIER.name, unmanifestedShipmentLocationList: places.map((address) => ({ address })) };
    return { status: 200, body: { unmanifestedCarrierInformationList: places.length > 0 ? [carrier] : [] } };
  },
  'shippingV2.generateCollectionForm': ({ body }, context) => {
    const { store, clock } = context;
    const shipments = waiting(context).filter(({ shipFrom }) => body.carrierId === CARRIER.id && (!body.shipFromAddress || sameAddress(shipFrom, body.shipFromAddress)));
    if (shipments.length === 0) throw invalidInput('There are no shipments waiting for a collection form.');
    const form: CollectionForm = {
      id: `local-form-${store.digits(10)}`,
      created: clock.now(),
      shipFrom: shipments[0]!.shipFrom,
      parcels: shipments.flatMap(({ parcels }) => parcels.map(({ trackingId }) => trackingId)),
    };
    for (const shipment of shipments) saveShipment({ ...shipment, manifested: true }, context);
    store.put('collection-form', form.id, form);
    return { status: 200, body: formDocument(form) };
  },
  'shippingV2.getCollectionFormHistory': ({ body }, { store, clock }) => {
    const { startDate, endDate } = body.dateRange ?? {};
    const forms = store
      .list<CollectionForm>('collection-form')
      .filter(({ created }) => (!startDate || created >= Date.parse(startDate)) && (!endDate || created <= Date.parse(endDate)))
      .reverse()
      .slice(0, body.maxResults ?? 100);
    const collectionFormsHistoryRecordList = forms.map((form) => ({
      carrierName: CARRIER.name,
      creationDate: clock.iso(form.created),
      generationStatus: 'Completed',
      collectionFormId: form.id,
      shipFromAddress: form.shipFrom,
    }));
    return { status: 200, body: { collectionFormsHistoryRecordList, lastRefreshedDate: clock.iso() } };
  },
  'shippingV2.getCollectionForm': ({ path }, { store }) => {
    const form = store.get<CollectionForm>('collection-form', path.collectionFormId!);
    if (!form) throw notFound(`Collection form ${path.collectionFormId} was not found.`);
    return { status: 200, body: formDocument(form) };
  },
  'shippingV2.createClaim': ({ body }, context) => {
    findByTracking(body.trackingId, 'v2', context);
    return { status: 201, body: { claimId: `local-claim-${context.store.digits(10)}` } };
  },
  'shippingV2.submitNdrFeedback': ({ body }, context) => {
    findByTracking(body.trackingId, 'v2', context);
    return { status: 204 };
  },
};

// Shipping v1

const V1_SERVICES: Service[] = [
  { id: 'Amazon Shipping Ground', name: 'Amazon Shipping Ground', days: 5, base: 6, perKg: 1.2 },
  { id: 'Amazon Shipping Standard', name: 'Amazon Shipping Standard', days: 3, base: 9, perKg: 1.8 },
  { id: 'Amazon Shipping Premium', name: 'Amazon Shipping Premium', days: 1, base: 18, perKg: 3 },
];

const v1Grams = (parcels: Json[]) => parcels.map(({ weight }) => toGrams(weight.value, weight.unit));
const v1Weight = (parcels: Json[]) => ({ unit: 'g', value: Math.round(v1Grams(parcels).reduce((sum, grams) => sum + grams, 0)) });
const v1Promise = (service: Service, shipped: number, context: Context) => {
  const { deliveryWindow, pickupWindow } = promise(service, shipped, context);
  return { deliveryWindow, receiveWindow: pickupWindow };
};
const v1Labels = (shipment: Shipment, labelSpecification: Json) =>
  shipment.parcels.map(({ reference, trackingId }) => ({
    containerReferenceId: reference,
    trackingId,
    label: { labelStream: label(shipment, trackingId, 'PNG'), labelSpecification },
  }));

/** A v1 shipment exists before it is paid for. */
interface Draft {
  id: string;
  request: Json;
  created: number;
  cancelled?: boolean;
  purchased?: string;
}

function findDraft(id: string, { store }: Context): Draft {
  const draft = store.get<Draft>('shipping-draft', id);
  if (!draft) throw notFound(`Shipment ${id} was not found.`);
  return draft;
}

function buyV1(draft: Draft, service: Service, shipped: number, context: Context): Shipment {
  const { shipFrom, shipTo, containers } = draft.request;
  const currency = currencyIn(shipFrom.countryCode);
  const references = containers.map((entry: Json) => entry.containerReferenceId);
  const charge = rateFor(service, v1Grams(containers), currency);
  const shipment = createShipment({ api: 'v1', service, charge, currency, shipped, references, shipFrom, shipTo }, context);
  context.store.put('shipping-draft', draft.id, { ...draft, purchased: shipment.id });
  return shipment;
}

const v1Rate = (shipment: Shipment, containers: Json[], context: Context) => ({
  totalCharge: money(shipment.charge, shipment.currency),
  serviceType: shipment.service.id,
  promise: v1Promise(shipment.service, shipment.shipped, context),
  weight: v1Weight(containers),
});

const newDraft = (request: Json, context: Context): Draft => {
  if (request.containers.length === 0) throw invalidInput('containers must have at least one entry.');
  const draft: Draft = { id: `local-shipment-${context.store.digits(12)}`, request, created: context.clock.now() };
  context.store.put('shipping-draft', draft.id, draft);
  return draft;
};

const v1: Handlers = {
  'shipping.createShipment': ({ body }, context) => {
    const draft = newDraft(body, context);
    const { containers, shipFrom } = body;
    const currency = currencyIn(shipFrom.countryCode);
    const eligibleRates = V1_SERVICES.map((service) => ({
      rateId: `${draft.id}/${service.id.split(' ').at(-1)}`,
      totalCharge: money(rateFor(service, v1Grams(containers), currency), currency),
      billedWeight: v1Weight(containers),
      expirationTime: context.clock.iso(draft.created + TOKEN_LIFETIME_MS),
      serviceType: service.id,
      promise: v1Promise(service, draft.created, context),
    }));
    return { status: 200, body: { payload: { shipmentId: draft.id, eligibleRates } } };
  },
  'shipping.getShipment': ({ path }, context) => {
    const { id, request, purchased } = findDraft(path.shipmentId!, context);
    const { clientReferenceId, shipFrom, shipTo, containers } = request;
    const { weight: billedWeight, ...rate } = purchased ? v1Rate(findShipment(purchased, 'v1', context), containers, context) : { weight: undefined };
    return {
      status: 200,
      body: { payload: { shipmentId: id, clientReferenceId, shipFrom, shipTo, ...(purchased && { acceptedRate: { ...rate, billedWeight } }), containers } },
    };
  },
  'shipping.cancelShipment': ({ path }, context) => {
    const draft = findDraft(path.shipmentId!, context);
    if (draft.purchased) cancelShipment(findShipment(draft.purchased, 'v1', context), context);
    context.store.put('shipping-draft', draft.id, { ...draft, cancelled: true });
    return { status: 200, body: {} };
  },
  'shipping.purchaseLabels': ({ path, body }, context) => {
    const draft = findDraft(path.shipmentId!, context);
    if (draft.cancelled) throw invalidInput('This shipment was cancelled.');
    if (draft.purchased) throw invalidInput('Labels were already purchased for this shipment. Use retrieveShippingLabel.');
    const service = V1_SERVICES.find(({ id }) => body.rateId === `${draft.id}/${id.split(' ').at(-1)}`);
    if (!service) throw invalidInput('The rateId does not belong to this shipment.');
    if (context.clock.now() > draft.created + TOKEN_LIFETIME_MS) throw invalidInput('This rate has expired. Create the shipment again.');
    const shipment = buyV1(draft, service, context.clock.now(), context);
    const { weight: billedWeight, ...rate } = v1Rate(shipment, draft.request.containers, context);
    const { clientReferenceId } = draft.request;
    return {
      status: 200,
      body: { payload: { shipmentId: draft.id, clientReferenceId, acceptedRate: { ...rate, billedWeight }, labelResults: v1Labels(shipment, body.labelSpecification) } },
    };
  },
  'shipping.purchaseShipment': ({ body }, context) => {
    const service = V1_SERVICES.find(({ id }) => id === body.serviceType)!;
    const shipped = body.shipDate ? requireDate('shipDate', body.shipDate) : context.clock.now();
    const draft = newDraft(body, context);
    const shipment = buyV1(draft, service, shipped, context);
    const { weight: billableWeight, ...rate } = v1Rate(shipment, body.containers, context);
    return {
      status: 200,
      body: { payload: { shipmentId: draft.id, serviceRate: { ...rate, billableWeight }, labelResults: v1Labels(shipment, body.labelSpecification) } },
    };
  },
  'shipping.retrieveShippingLabel': ({ path, body }, context) => {
    const shipment = findShipment(findDraft(path.shipmentId!, context).purchased ?? '', 'v1', context);
    if (!shipment.parcels.some(({ trackingId }) => trackingId === path.trackingId)) throw notFound(`Tracking id ${path.trackingId} was not found.`);
    const { labelSpecification } = body;
    return { status: 200, body: { payload: { labelStream: label(shipment, path.trackingId!, 'PNG'), labelSpecification } } };
  },
  'shipping.getRates': ({ body }, context) => {
    const currency = currencyIn(body.shipFrom.countryCode);
    const shipped = body.shipDate ? requireDate('shipDate', body.shipDate) : context.clock.now();
    const serviceRates = V1_SERVICES.filter(({ id }) => body.serviceTypes.includes(id)).map((service) => ({
      totalCharge: money(rateFor(service, v1Grams(body.containerSpecifications), currency), currency),
      billableWeight: v1Weight(body.containerSpecifications),
      serviceType: service.id,
      promise: v1Promise(service, shipped, context),
    }));
    return { status: 200, body: { payload: { serviceRates } } };
  },
  'shipping.getAccount': () => ({ status: 200, body: { payload: { accountId: 'local' } } }),
  'shipping.getTrackingInformation': ({ path }, context) => {
    const trackingId = path.trackingId!;
    const shipment = findByTracking(trackingId, 'v1', context);
    const events: TrackingEvent[] = trackingOf(shipment, trackingId, context);
    return {
      status: 200,
      body: {
        payload: {
          trackingId,
          summary: { status: events.at(-1)!.status },
          promisedDeliveryDate: context.clock.iso(deliveryOf(shipment)),
          eventHistory: events.map(({ code, at, place: address }) => ({ eventCode: code, eventTime: context.clock.iso(at), location: place(address) })),
        },
      },
    };
  },
};

export const shippingHandlers: Handlers = { ...v2, ...v1 };
