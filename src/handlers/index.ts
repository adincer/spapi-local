import { invalidInput } from '../errors.ts';
import type { Handlers } from '../context.ts';
import { catalogHandlers } from './catalog.ts';
import { dataKioskHandlers } from './data-kiosk.ts';
import { easyShipHandlers } from './easy-ship.ts';
import { financeHandlers } from './finances.ts';
import { inventoryHandlers } from './inventory.ts';
import { jobHandlers } from './jobs.ts';
import { listingHandlers } from './listings.ts';
import { merchantFulfillmentHandlers } from './merchant-fulfillment.ts';
import { messagingHandlers } from './messaging.ts';
import { notificationHandlers } from './notifications.ts';
import { orderV0Handlers } from './orders-v0.ts';
import { orderHandlers } from './orders.ts';
import { pricingHandlers } from './pricing.ts';
import { salesHandlers } from './sales.ts';
import { shippingHandlers } from './shipping.ts';

const tokenHandlers: Handlers = {
  'tokens_2021-03-01.createRestrictedDataToken': ({ body }, { auth, caller }) => {
    if (body.restrictedResources.length === 0 || body.restrictedResources.length > 50) {
      throw invalidInput('restrictedResources must have between 1 and 50 entries.');
    }
    const { token, expiresIn } = auth.issue('Atz.sprdt', caller);
    return { status: 200, body: { restrictedDataToken: token, expiresIn } };
  },
};

/** Every operation with real behaviour. All others answer from Amazon's examples. */
export const handlers: Handlers = {
  ...orderHandlers,
  ...jobHandlers,
  ...listingHandlers,
  ...inventoryHandlers,
  ...financeHandlers,
  ...salesHandlers,
  ...messagingHandlers,
  ...notificationHandlers,
  ...catalogHandlers,
  ...pricingHandlers,
  ...orderV0Handlers,
  ...shippingHandlers,
  ...merchantFulfillmentHandlers,
  ...easyShipHandlers,
  ...dataKioskHandlers,
  ...tokenHandlers,
};
