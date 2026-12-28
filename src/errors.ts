export interface ApiErrorItem {
  code: string;
  message: string;
  details?: string;
}

/** Thrown anywhere while handling a request; becomes Amazon's `{ errors: [...] }` body. */
export class ApiError extends Error {
  readonly status: number;
  readonly errors: ApiErrorItem[];

  constructor(status: number, errors: ApiErrorItem | ApiErrorItem[]) {
    const list = Array.isArray(errors) ? errors : [errors];
    super(list.map((e) => e.message).join('; '));
    this.status = status;
    this.errors = list;
  }
}

export const invalidInput = (message: string, details = '') =>
  new ApiError(400, { code: 'InvalidInput', message, details });

export const notFound = (message: string) => new ApiError(404, { code: 'NotFound', message, details: '' });

export const denied = (details: string) =>
  new ApiError(403, { code: 'Unauthorized', message: 'Access to requested resource is denied.', details });

export const throttled = () =>
  new ApiError(429, {
    code: 'QuotaExceeded',
    message: 'You exceeded your quota for the requested resource.',
    details: '',
  });

export const internalFailure = () =>
  new ApiError(500, {
    code: 'InternalFailure',
    message: 'We encountered an internal error. Please try again.',
    details: '',
  });

export const unavailable = () =>
  new ApiError(503, {
    code: 'ServiceUnavailable',
    message: 'Service is temporarily unavailable. Please try again.',
    details: '',
  });
