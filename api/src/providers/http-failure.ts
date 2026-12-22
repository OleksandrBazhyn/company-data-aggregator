import type {
  ProviderErrorClass,
  ProviderFailure,
} from './provider.interface.js';

/** Builds the failed response for an HTTP status that is not the expected answer. */
export function httpFailure(httpStatus: number): ProviderFailure {
  return {
    status: 'failed',
    errorClass: classify(httpStatus),
    reason: httpStatus === 401 || httpStatus === 403 ? 'auth' : 'http',
    httpStatus,
  };
}

function classify(status: number): ProviderErrorClass {
  if (status === 403) return 'blocked';
  if (status === 400 || status === 401 || status === 422) return 'our_fault';
  if (status === 408 || status === 429 || (status >= 500 && status <= 599)) {
    return 'transient';
  }
  // The source answered, but not with what was expected.
  return 'bad_content';
}
