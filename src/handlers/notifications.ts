import type { Context, Handlers } from '../context.ts';
import { ApiError, invalidInput, notFound } from '../errors.ts';
import { sendTest, type Subscription } from '../notifications.ts';
import { paginate } from '../paging.ts';
import type { Json } from '../spec.ts';

const conflict = (message: string) => new ApiError(409, { code: 'Conflict', message, details: '' });
const view = ({ notificationType: _, ...subscription }: Subscription) => subscription;

function checkType(type: string): string {
  if (!/^[A-Z0-9_]+$/.test(type)) throw invalidInput(`${type} is not a notification type. Use a form like ORDER_CHANGE.`);
  return type;
}

function findDestination(id: string, { store }: Context): Json {
  const destination = store.get<Json>('destination', id);
  if (!destination) throw notFound(`Destination ${id} was not found.`);
  return destination;
}

function findSubscription(path: Record<string, string>, { store }: Context): Subscription {
  const found = store.get<Subscription>('subscription', path.subscriptionId!);
  if (!found || found.notificationType !== path.notificationType) throw notFound(`Subscription ${path.subscriptionId} was not found.`);
  return found;
}

export const notificationHandlers: Handlers = {
  'notifications.createDestination': ({ body }, { store }) => {
    const { sqs, eventBridge } = body.resourceSpecification;
    if (Boolean(sqs) === Boolean(eventBridge)) throw invalidInput('resourceSpecification needs either sqs or eventBridge.');
    if (store.list<Json>('destination').some((entry) => entry.name === body.name)) {
      throw conflict(`A destination named ${body.name} already exists.`);
    }
    const destinationId = `local-destination-${store.digits(12)}`;
    const resource = sqs ? { sqs } : { eventBridge: { name: `aws.partner/sellingpartnerapi.amazon.com/${eventBridge.accountId}/spapi-local`, ...eventBridge } };
    const destination = { name: body.name, destinationId, resource };
    store.put('destination', destinationId, destination);
    return { status: 200, body: { payload: destination } };
  },
  'notifications.getDestinations': (_, { store }) => ({ status: 200, body: { payload: store.list('destination') } }),
  'notifications.getDestination': ({ path }, context) => ({
    status: 200,
    body: { payload: findDestination(path.destinationId!, context) },
  }),
  'notifications.deleteDestination': ({ path }, context) => {
    const id = path.destinationId!;
    findDestination(id, context);
    if (context.store.list<Subscription>('subscription').some((entry) => entry.destinationId === id)) {
      throw conflict(`Destination ${id} still has subscriptions. Delete them first.`);
    }
    context.store.delete('destination', id);
    return { status: 200, body: {} };
  },

  'notifications.createSubscription': ({ path, body }, context) => {
    const { store } = context;
    const notificationType = checkType(path.notificationType!);
    findDestination(body.destinationId, context);
    // More than one subscription to the same version is only useful, and only allowed, with a filter expression.
    const taken = store
      .list<Subscription>('subscription')
      .some(
        (entry) =>
          entry.notificationType === notificationType &&
          entry.payloadVersion === body.payloadVersion &&
          entry.processingDirective?.filterExpression === body.processingDirective?.filterExpression,
      );
    if (taken) throw conflict(`A subscription to ${notificationType} version ${body.payloadVersion} already exists.`);
    const subscription: Subscription = {
      subscriptionId: `local-subscription-${store.digits(12)}`,
      notificationType,
      payloadVersion: body.payloadVersion,
      destinationId: body.destinationId,
      ...(body.processingDirective && { processingDirective: body.processingDirective }),
    };
    store.put('subscription', subscription.subscriptionId, subscription);
    return { status: 200, body: { payload: view(subscription) } };
  },
  'notifications.getSubscriptions': ({ query }, { store, clock }) => {
    if (query.notificationTypes.length !== 1) throw invalidInput('notificationTypes takes one notification type.');
    const found = store
      .list<Subscription>('subscription')
      .filter(
        (entry) =>
          query.notificationTypes.includes(entry.notificationType) &&
          (!query.payloadVersion || entry.payloadVersion === query.payloadVersion),
      );
    const { page, nextToken } = paginate(found, { query, tokenName: 'nextToken', pageSize: query.pageSize, now: clock.now() });
    return { status: 200, body: { payload: { subscriptions: page.map(view), ...(nextToken && { nextToken }) } } };
  },
  'notifications.getSubscription': ({ path, query }, { store }) => {
    const found = store
      .list<Subscription>('subscription')
      .filter(
        (entry) =>
          entry.notificationType === path.notificationType && (!query.payloadVersion || entry.payloadVersion === query.payloadVersion),
      )
      .sort((a, b) => (a.payloadVersion < b.payloadVersion ? 1 : -1))[0];
    if (!found) throw notFound(`There is no subscription to ${path.notificationType}.`);
    return { status: 200, body: { payload: view(found) } };
  },
  'notifications.getSubscriptionById': ({ path }, context) => ({
    status: 200,
    body: { payload: view(findSubscription(path, context)) },
  }),
  'notifications.deleteSubscriptionById': ({ path }, context) => {
    findSubscription(path, context);
    context.store.delete('subscription', path.subscriptionId!);
    return { status: 200, body: {} };
  },

  'notifications.sendTestNotification': ({ path, body }, context) => {
    const type = checkType(path.notificationType!);
    const version = body.testNotification?.payloadVersion;
    const subscribed = context.store
      .list<Subscription>('subscription')
      .find((entry) => entry.notificationType === type && (!version || entry.payloadVersion === version));
    const destinationId = body.destinationId ?? subscribed?.destinationId;
    if (!destinationId) throw invalidInput('Give a destinationId, or subscribe to this notification type first.');
    findDestination(destinationId, context);
    sendTest(type, destinationId, version ?? '1.0', context);
    return { status: 200, body: {} };
  },
};
