const NOT_FOUND_STATUS_CODES = new Set([403, 404]);

export function httpStatus(error) {
  return error?.$metadata?.httpStatusCode ?? error?.status ?? null;
}

export function isNotFoundError(error) {
  return NOT_FOUND_STATUS_CODES.has(httpStatus(error));
}

export function rescueNotFound(error) {
  if (!isNotFoundError(error)) {
    throw error;
  }
}
