import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import type { Context, Handlers } from '../context.ts';
import { invalidInput } from '../errors.ts';
import { makeLabel, type LabelFormat } from '../labels.ts';
import { formatMinor, marketplace } from '../marketplaces.ts';
import {
  CARRIER, cancelShipment, createShipment, deliveryOf, findShipment, rateFor, SERVICES, toGrams, type Service, type Shipment,
} from '../shipments.ts';
import type { Json } from '../spec.ts';
import { requireDate } from '../validate.ts';
import { loadOrder, shipUnits } from './orders.ts';

const DAY = 86_400_000;
const FORMATS: Record<string, { format: LabelFormat; type: string }> = {
  PDF: { format: 'PDF', type: 'application/pdf' },
  PNG: { format: 'PNG', type: 'image/png' },
  ZPL203: { format: 'ZPL', type: 'application/zpl' },
  ZPL300: { format: 'ZPL', type: 'application/zpl' },
};

const money = (minor: number, currency: string) => ({ CurrencyCode: currency, Amount: Number(formatMinor(minor, currency)) });
const offerId = ({ id }: Service) => `local-offer-${id}`;

/** Checks the order and its items, and works out what a service would cost. */
function quote(details: Json, context: Context) {
  const order = loadOrder(context.store, details.AmazonOrderId);
  const { currency } = marketplace(order.salesChannel.marketplaceId);
  const shipped = details.ShipDate ? requireDate('ShipDate', details.ShipDate) : context.clock.now();
  if (details.ItemList.length === 0) throw invalidInput('ItemList must have at least one entry.');
  const contents: Json[] = details.ItemList.map(({ OrderItemId, Quantity }: Json) => ({ orderItemId: OrderItemId, quantity: Quantity }));
  for (const { orderItemId, quantity } of contents) {
    const item = order.orderItems.find((entry: Json) => entry.orderItemId === orderItemId);
    if (!item) throw invalidInput(`Order item ${orderItemId} is not part of order ${order.orderId}.`);
    if (quantity < 1 || quantity > item.fulfillment.quantityUnfulfilled) {
      throw invalidInput(`Order item ${orderItemId} has ${item.fulfillment.quantityUnfulfilled} units left to ship.`);
    }
  }
  const grams = toGrams(details.Weight.Value, details.Weight.Unit);
  return { order, currency, shipped, contents, charge: (service: Service) => rateFor(service, [grams], currency) };
}

function serviceView(service: Service, options: Json, charge: number, currency: string, shipped: number, { clock }: Context) {
  const end = deliveryOf({ service, shipped });
  return {
    ShippingServiceName: service.name,
    CarrierName: CARRIER.name,
    ShippingServiceId: service.id,
    ShippingServiceOfferId: offerId(service),
    ShipDate: clock.iso(shipped),
    EarliestEstimatedDeliveryDate: clock.iso(end - DAY / 2),
    LatestEstimatedDeliveryDate: clock.iso(end),
    Rate: money(charge, currency),
    RateWithAdjustments: money(charge, currency),
    ShippingServiceOptions: options,
    AvailableLabelFormats: Object.keys(FORMATS),
    RequiresAdditionalSellerInputs: false,
  };
}

function view(shipment: Shipment, context: Context): Json {
  const { clock } = context;
  const { details, trackingId, orderId, shipTo } = shipment.details!;
  const { ShippingServiceOptions: options, LabelCustomization: custom } = details;
  const LabelFormat = FORMATS[options.LabelFormat] ? options.LabelFormat : 'PDF';
  const { format, type } = FORMATS[LabelFormat]!;
  const lines = [shipment.service.name, `Order: ${orderId}`, ...(custom?.CustomTextForLabel ? [custom.CustomTextForLabel] : [])];
  const file = makeLabel(format, lines, trackingId);
  const refunded = shipment.cancelled !== undefined && clock.now() >= shipment.cancelled + DAY;
  return {
    ShipmentId: shipment.id,
    AmazonOrderId: orderId,
    ...(details.SellerOrderId && { SellerOrderId: details.SellerOrderId }),
    ItemList: details.ItemList,
    ShipFromAddress: details.ShipFromAddress,
    ShipToAddress: shipTo,
    PackageDimensions: details.PackageDimensions,
    Weight: details.Weight,
    Insurance: options.DeclaredValue ?? money(0, shipment.currency),
    ShippingService: serviceView(shipment.service, options, shipment.charge, shipment.currency, shipment.shipped, context),
    Label: {
      ...custom,
      Dimensions: { Length: 6, Width: 4, Unit: 'inches' },
      FileContents: {
        Contents: gzipSync(file).toString('base64'),
        FileType: type,
        Checksum: createHash('md5').update(file).digest('base64'),
      },
      LabelFormat,
    },
    Status: shipment.cancelled === undefined ? 'Purchased' : refunded ? 'RefundApplied' : 'RefundPending',
    TrackingId: trackingId,
    CreatedDate: clock.iso(shipment.created),
    LastUpdatedDate: clock.iso(shipment.cancelled === undefined ? shipment.created : shipment.cancelled + (refunded ? DAY : 0)),
  };
}

export const merchantFulfillmentHandlers: Handlers = {
  'merchantFulfillmentV0.getEligibleShipmentServices': ({ body }, context) => {
    const { ShipmentRequestDetails: details, ShippingOfferingFilter: filter } = body;
    const { charge, currency, shipped } = quote(details, context);
    const inTime = (service: Service) =>
      !details.MustArriveByDate || deliveryOf({ service, shipped }) <= requireDate('MustArriveByDate', details.MustArriveByDate);
    const list = SERVICES.map((service) => ({
      service,
      view: {
        ...serviceView(service, details.ShippingServiceOptions, charge(service), currency, shipped, context),
        ...(filter?.IncludePackingSlipWithLabel !== undefined && {
          AvailableFormatOptionsForLabel: Object.keys(FORMATS).map((LabelFormat) => ({ IncludePackingSlipWithLabel: false, LabelFormat })),
        }),
      },
    }));
    return {
      status: 200,
      body: {
        payload: {
          ShippingServiceList: list.filter(({ service }) => inTime(service)).map((entry) => entry.view),
          RejectedShippingServiceList: list
            .filter(({ service }) => !inTime(service))
            .map(({ service }) => ({
              CarrierName: CARRIER.name,
              ShippingServiceName: service.name,
              ShippingServiceId: service.id,
              RejectionReasonCode: 'CARRIER_CANNOT_SHIP_TO_DESTINATION_IN_TIME',
              RejectionReasonMessage: 'This service would arrive after MustArriveByDate.',
            })),
          TemporarilyUnavailableCarrierList: [],
          TermsAndConditionsNotAcceptedCarrierList: [],
        },
      },
    };
  },

  'merchantFulfillmentV0.createShipment': ({ body }, context) => {
    const { ShipmentRequestDetails: details, ShippingServiceId, ShippingServiceOfferId } = body;
    const service = SERVICES.find(({ id }) => id === ShippingServiceId);
    if (!service || (ShippingServiceOfferId && ShippingServiceOfferId !== offerId(service))) {
      throw invalidInput('Unknown shipping service. Use one from getEligibleShipmentServices.');
    }
    const { order, charge, currency, shipped, contents } = quote(details, context);
    const { deliveryAddress: to } = order.recipient;
    const shipTo = {
      Name: to.name,
      AddressLine1: to.addressLine1,
      Email: order.buyer.buyerEmail ?? '',
      City: to.city,
      PostalCode: to.postalCode,
      CountryCode: to.countryCode,
      Phone: '',
    };
    // Buying a label also confirms the shipment.
    const shipment = shipUnits(
      order,
      [contents],
      () => {
        const created = createShipment(
          { api: 'mfn', service, charge: charge(service), currency, shipped, references: ['1'], shipFrom: { name: details.ShipFromAddress.Name }, shipTo: to },
          context,
        );
        const { trackingId } = created.parcels[0]!;
        created.details = { details, trackingId, orderId: order.orderId, shipTo };
        context.store.put('shipment', created.id, created);
        return { result: created, packages: [{ carrier: CARRIER.name, shippingService: service.name, shipTime: shipped, trackingNumber: trackingId }] };
      },
      context,
    );
    return { status: 200, body: { payload: view(shipment, context) } };
  },

  'merchantFulfillmentV0.getShipment': ({ path }, context) => ({
    status: 200,
    body: { payload: view(findShipment(path.shipmentId!, 'mfn', context), context) },
  }),
  'merchantFulfillmentV0.cancelShipment': ({ path }, context) => ({
    status: 200,
    body: { payload: view(cancelShipment(findShipment(path.shipmentId!, 'mfn', context), context), context) },
  }),
  'merchantFulfillmentV0.getAdditionalSellerInputs': ({ body }, { store }) => {
    loadOrder(store, body.OrderId);
    return { status: 200, body: { payload: { ShipmentLevelFields: [], ItemLevelFieldsList: [] } } };
  },
};
