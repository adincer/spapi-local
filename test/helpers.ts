import type { TestContext } from 'node:test';
import { startSpapiLocal, type Options, type SpapiLocal } from '../src/index.ts';

export const US = 'ATVPDKIKX0DER';

export interface Reply {
  status: number;
  headers: Headers;
  body: any;
}

export type Call = (method: string, path: string, body?: unknown, headers?: Record<string, string>) => Promise<Reply>;

/** Starts a mock that stops with the test, and checks every API response against Amazon's model. */
export async function start(t: TestContext, options: Options = {}): Promise<{ mock: SpapiLocal; call: Call }> {
  const mock = await startSpapiLocal(options);
  t.after(() => mock.stop());
  const call: Call = async (method, path, body, headers = {}) => {
    const response = await fetch(mock.url + path, {
      method,
      headers: { 'x-amz-access-token': 'test-token', 'content-type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    const reply = { status: response.status, headers: response.headers, body: text ? JSON.parse(text) : undefined };
    const key = mock.requests.at(-1)?.operation;
    const operation = mock.spec.operations.find((o) => o.key === key);
    if (operation && !path.startsWith('/_local') && operation.responses[String(reply.status)]) {
      const problems = mock.validator.checkResponse(operation, reply.status, reply.body);
      if (problems.length > 0 && operation.responses[String(reply.status)].schema) {
        throw new Error(`${key} returned a ${reply.status} that breaks the model: ${problems.join('; ')}`);
      }
    }
    return reply;
  };
  return { mock, call };
}
