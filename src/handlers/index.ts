import { invalidInput } from '../errors.ts';
import type { Handlers } from '../context.ts';
import { financeHandlers } from './finances.ts';
import { inventoryHandlers } from './inventory.ts';
import { jobHandlers } from './jobs.ts';
import { listingHandlers } from './listings.ts';
import { messagingHandlers } from './messaging.ts';
import { notificationHandlers } from './notifications.ts';
import { orderHandlers } from './orders.ts';
import { salesHandlers } from './sales.ts';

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
  ...tokenHandlers,
};
