import type { Operation } from './spec.ts';

interface Route {
  operation: Operation;
  pattern: RegExp;
  names: string[];
  /** Fixed segments sort before `{variables}`, so `/orders/scheduled` beats `/orders/{id}`. */
  rank: string;
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export class Router {
  private readonly routes: Route[];

  constructor(operations: Operation[]) {
    this.routes = operations
      .map((operation) => {
        const names: string[] = [];
        const segments = operation.path.split('/').slice(1);
        const source = segments
          .map((segment) =>
            segment
              .split(/(\{[^}]+\})/)
              .map((part) => {
                if (!part.startsWith('{')) return escape(part);
                names.push(part.slice(1, -1));
                // Uploads names a resource by its whole path, slashes included.
                return part === '{resource}' ? '(.+?)' : '([^/]+)';
              })
              .join(''),
          )
          .join('/');
        return {
          operation,
          names,
          pattern: new RegExp(`^/${source}/?$`),
          rank: segments.map((segment) => (segment.includes('{') ? '1' : '0')).join(''),
        };
      })
      .sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));
  }

  match(method: string, path: string): { operation: Operation; pathParams: Record<string, string> } | undefined {
    for (const route of this.routes) {
      if (route.operation.method !== method) continue;
      const match = route.pattern.exec(path);
      if (!match) continue;
      const pathParams: Record<string, string> = {};
      route.names.forEach((name, index) => {
        pathParams[name] = safeDecode(match[index + 1]!);
      });
      return { operation: route.operation, pathParams };
    }
    return undefined;
  }

  /** Methods that would have matched this path, for a clearer error message. */
  methodsFor(path: string): string[] {
    return [...new Set(this.routes.filter((r) => r.pattern.test(path)).map((r) => r.operation.method))];
  }
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
