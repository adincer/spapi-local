import type { Context } from './context.ts';
import { invalidInput, notFound } from './errors.ts';
import { MARKETPLACES, toMinor } from './marketplaces.ts';
import type { Json } from './spec.ts';

type Base = Pick<Context, 'store' | 'clock'>;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export const CARRIER = { id: 'LOCAL_CARRIER', name: 'Local Carrier' };

/** An invented delivery service. The price is `base` plus `perKg` for every started kilogram. */
export interface Service {
  id: string;
  name: string;
  days: number;
  base: number;
  perKg: number;
}

export const SERVICES: Service[] = [
  { id: 'LOCAL_GROUND', name: 'Local Ground', days: 5, base: 6, perKg: 1.2 },
  { id: 'LOCAL_EXPRESS', name: 'Local Express', days: 2, base: 14, perKg: 2.5 },
];

const GRAMS: Record<string, number> = {
  g: 1, gram: 1, grams: 1, kg: 1000, kilogram: 1000, oz: 28.349523125, ounce: 28.349523125, lb: 453.59237, pound: 453.59237,
};

export const toGrams = (value: number, unit: string): number => value * GRAMS[unit.toLowerCase()]!;

/** The price for some parcels, in whole minor units. */
export function rateFor(service: Service, parcelGrams: number[], currency: string): number {
  return parcelGrams.reduce((sum, grams) => sum + toMinor(service.base + service.perKg * Math.max(1, Math.ceil(grams / 1000)), currency), 0);
}

export const currencyIn = (country: string): string =>
  [...MARKETPLACES.values()].find((market) => market.country === country)?.currency ?? 'USD';

export const OUTCOMES = ['Delivered', 'Lost', 'Undeliverable', 'Rejected', 'DeliveryAttempted'] as const;
export type DeliveryOutcome = (typeof OUTCOMES)[number];

export interface Parcel {
  reference: string;
  trackingId: string;
}

export interface Shipment {
  id: string;
  /** Which API made it. Each API sees only its own shipments. */
  api: 'v1' | 'v2' | 'mfn';
  service: Service;
  charge: number;
  currency: string;
  /** When the parcels are handed over. */
  shipped: number;
  created: number;
  cancelled?: number;
  parcels: Parcel[];
  shipFrom: Json;
  shipTo: Json;
  /** Listed on a collection form. */
  manifested?: boolean;
  /** What the API needs to show the shipment again. */
  details?: Json;
}

const KIND = 'shipment';

export function createShipment(
  input: Omit<Shipment, 'id' | 'created' | 'parcels'> & { references: string[] },
  { store, clock }: Base,
): Shipment {
  const { references, ...rest } = input;
  const parcels = references.map((reference) => ({ reference, trackingId: `LOCAL${store.digits(12)}` }));
  // Merchant Fulfillment accepts only ids in the form of a UUID.
  const id = store.digits(32).replace(/^(.{8})(.{4})(.{4})(.{4})/, '$1-$2-$3-$4-');
  const shipment: Shipment = { id, created: clock.now(), ...rest, parcels };
  saveShipment(shipment, { store });
  for (const { trackingId } of parcels) store.put('tracking', trackingId, shipment.id);
  return shipment;
}

export const saveShipment = (shipment: Shipment, { store }: Pick<Base, 'store'>): void => store.put(KIND, shipment.id, shipment);
export const shipmentsOf = (api: Shipment['api'], { store }: Pick<Base, 'store'>): Shipment[] =>
  store.list<Shipment>(KIND).filter((shipment) => shipment.api === api);

export function findShipment(id: string, api: Shipment['api'], { store }: Pick<Base, 'store'>): Shipment {
  const shipment = store.get<Shipment>(KIND, id);
  if (shipment?.api !== api) throw notFound(`Shipment ${id} was not found.`);
  return shipment;
}

export function findByTracking(trackingId: string, api: Shipment['api'] | undefined, { store }: Pick<Base, 'store'>): Shipment {
  const shipment = store.get<Shipment>(KIND, store.get<string>('tracking', trackingId) ?? '');
  if (!shipment || (api && shipment.api !== api)) throw notFound(`Tracking id ${trackingId} was not found.`);
  return shipment;
}

const pickedUpAt = (shipment: Shipment) => shipment.shipped + 4 * HOUR;
export const deliveryOf = (shipment: Pick<Shipment, 'shipped' | 'service'>): number => shipment.shipped + shipment.service.days * DAY;

export function cancelShipment(shipment: Shipment, base: Base): Shipment {
  if (shipment.cancelled !== undefined) return shipment;
  if (base.clock.now() >= pickedUpAt(shipment)) throw invalidInput('This shipment was already picked up, so it can no longer be cancelled.');
  const cancelled = { ...shipment, cancelled: base.clock.now() };
  saveShipment(cancelled, base);
  return cancelled;
}

/** Chooses how the journey of a parcel ends. */
export function setDeliveryOutcome(trackingId: string, outcome: DeliveryOutcome, base: Pick<Base, 'store'>): void {
  if (!OUTCOMES.includes(outcome)) throw invalidInput(`outcome must be one of ${OUTCOMES.join(', ')}.`);
  findByTracking(trackingId, undefined, base);
  base.store.put('delivery-outcome', trackingId, outcome);
}

export interface TrackingEvent {
  code: string;
  status: string;
  at: number;
  /** Where it happened, as a shipping address. */
  place: Json;
}

/** The journey so far. It follows from the clock, so moving time forward moves the parcel. Oldest first. */
export function trackingOf(shipment: Shipment, trackingId: string, { store, clock }: Base): TrackingEvent[] {
  const { shipFrom, shipTo, created } = shipment;
  const start = { code: 'ReadyForReceive', status: 'PreTransit', at: created, place: shipFrom };
  if (shipment.cancelled !== undefined) {
    return [start, { code: 'PickupCancelled', status: 'PickupCancelled', at: shipment.cancelled, place: shipFrom }];
  }
  const outcome = store.get<DeliveryOutcome>('delivery-outcome', trackingId) ?? 'Delivered';
  const end = deliveryOf(shipment);
  const pickup = pickedUpAt(shipment);
  return [
    start,
    { code: 'PickupDone', status: 'InTransit', at: pickup, place: shipFrom },
    { code: 'ArrivedAtCarrierFacility', status: 'InTransit', at: pickup + (end - pickup) / 2, place: shipTo },
    // A lost parcel never gets this far.
    ...(outcome === 'Lost' ? [] : [{ code: 'OutForDelivery', status: 'OutForDelivery', at: end - 8 * HOUR, place: shipTo }]),
    { code: outcome, status: outcome, at: end, place: shipTo },
  ].filter((event) => event.at <= clock.now());
}
