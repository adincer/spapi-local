import { invalidInput } from './errors.ts';

export interface Marketplace {
  id: string;
  name: string;
  currency: string;
  country: string;
}

const entry = (id: string, name: string, currency: string, country: string): [string, Marketplace] => [id, { id, name, currency, country }];

export const MARKETPLACES = new Map<string, Marketplace>([
  entry('ATVPDKIKX0DER', 'Amazon.com', 'USD', 'US'),
  entry('A2EUQ1WTGCTBG2', 'Amazon.ca', 'CAD', 'CA'),
  entry('A1AM78C64UM0Y8', 'Amazon.com.mx', 'MXN', 'MX'),
  entry('A2Q3Y263D00KWC', 'Amazon.com.br', 'BRL', 'BR'),
  entry('A1F83G8C2ARO7P', 'Amazon.co.uk', 'GBP', 'GB'),
  entry('A1PA6795UKMFR9', 'Amazon.de', 'EUR', 'DE'),
  entry('A13V1IB3VIYZZH', 'Amazon.fr', 'EUR', 'FR'),
  entry('A1RKKUPIHCS9HS', 'Amazon.es', 'EUR', 'ES'),
  entry('APJ6JRA9NG5V4', 'Amazon.it', 'EUR', 'IT'),
  entry('A1805IZSGTT6HS', 'Amazon.nl', 'EUR', 'NL'),
  entry('AMEN7PMS3EDWL', 'Amazon.com.be', 'EUR', 'BE'),
  entry('A28R8C7NBKEWEA', 'Amazon.ie', 'EUR', 'IE'),
  entry('A2NODRKZP88ZB9', 'Amazon.se', 'SEK', 'SE'),
  entry('A1C3SOZRARQ6R3', 'Amazon.pl', 'PLN', 'PL'),
  entry('A33AVAJ2PDY3EV', 'Amazon.com.tr', 'TRY', 'TR'),
  entry('A2VIGQ35RCS4UG', 'Amazon.ae', 'AED', 'AE'),
  entry('A17E79C6D8DWNP', 'Amazon.sa', 'SAR', 'SA'),
  entry('ARBP9OOSHTCHU', 'Amazon.eg', 'EGP', 'EG'),
  entry('AE08WJ6YKNBMC', 'Amazon.co.za', 'ZAR', 'ZA'),
  entry('A21TJRUUN4KGV', 'Amazon.in', 'INR', 'IN'),
  entry('A1VC38T7YXB528', 'Amazon.co.jp', 'JPY', 'JP'),
  entry('A39IBJ37TRP1C6', 'Amazon.com.au', 'AUD', 'AU'),
  entry('A19VAU5U5O7RUS', 'Amazon.sg', 'SGD', 'SG'),
]);

export function marketplace(id: string): Marketplace {
  const found = MARKETPLACES.get(id);
  if (!found) throw invalidInput(`Unknown marketplaceId ${id}. Known ones: ${[...MARKETPLACES.keys()].join(', ')}.`);
  return found;
}

/** Amounts are kept as whole minor units, such as cents, so sums stay exact. */
export const decimalsOf = (currency: string): number => (currency === 'JPY' ? 0 : 2);

export const toMinor = (amount: number | string, currency: string): number => {
  // Rounding the decimal text avoids surprises such as 1.005 * 100 = 100.49999.
  const minor = Math.round(Number(`${Number(amount)}e${decimalsOf(currency)}`));
  return minor === 0 ? 0 : minor;
};

export const formatMinor = (minor: number, currency: string): string =>
  (minor / 10 ** decimalsOf(currency)).toFixed(decimalsOf(currency));
