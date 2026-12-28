#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { parseDuration } from './clock.ts';
import { handlers } from './handlers/index.ts';
import { SpapiLocal } from './server.ts';

const HELP = `spapi-local: a local mock of Amazon's Selling Partner API

Usage: spapi-local [options]

  --port <n>            Port to listen on (default 4000)
  --host <address>      Address to listen on (default 127.0.0.1)
  --public-url <url>    Address to use in document links, if clients see another one
  --db <file>           Keep data in a SQLite file instead of memory
  --orders <n>          Sample orders to create on first start (default 10)
  --seed <text>         Same seed, same ids
  --now <date>          Freeze the clock at this time
  --rate-limits <v>     on, off, or a number that multiplies the refill rate (default on)
  --processing <time>   How long reports and feeds take, such as 3s (default 3s)
  --strict-auth         Accept only access tokens issued by this server
  --help                Show this text
`;

function wholeNumber(name: string, text: string): number {
  if (!/^\d+$/.test(text)) throw new Error(`--${name} must be a whole number.`);
  return Number(text);
}

function rateLimits(text: string): boolean | number {
  if (text === 'on') return true;
  if (text === 'off') return false;
  const speed = Number(text);
  if (!(speed > 0)) throw new Error('--rate-limits must be on, off or a number above 0.');
  return speed;
}

try {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '4000' },
      host: { type: 'string', default: '127.0.0.1' },
      'public-url': { type: 'string' },
      db: { type: 'string' },
      orders: { type: 'string', default: '10' },
      seed: { type: 'string' },
      now: { type: 'string' },
      'rate-limits': { type: 'string', default: 'on' },
      processing: { type: 'string', default: '3s' },
      'strict-auth': { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help) {
    process.stdout.write(HELP);
  } else {
    const mock = await new SpapiLocal({
      port: wholeNumber('port', values.port),
      host: values.host,
      publicUrl: values['public-url'],
      db: values.db,
      orders: wholeNumber('orders', values.orders),
      seed: values.seed,
      now: values.now,
      rateLimits: rateLimits(values['rate-limits']),
      processingMs: parseDuration(values.processing),
      strictAuth: values['strict-auth'],
    }).start();
    console.log(`spapi-local is running at ${mock.url}`);
    console.log(`${mock.spec.operations.length} operations, ${Object.keys(handlers).length} of them stateful`);
    console.log(`Token endpoint: ${mock.url}/auth/o2/token   Controls: ${mock.url}/_local`);
    const stop = () => void mock.stop().then(() => process.exit(0));
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
}
