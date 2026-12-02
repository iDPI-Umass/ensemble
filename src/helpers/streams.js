export function isString(value) {
  return typeof value === 'string' || value instanceof String;
}

export async function collectStreamBytes(stream) {
  const bytes = [];

  for await (const chunk of stream) {
    bytes.push(...chunk);
  }

  return Uint8Array.from(bytes);
}

export async function readBodyContent(body) {
  if (isString(body)) {
    return String(body);
  }

  if (body instanceof Uint8Array) {
    return body;
  }

  return collectStreamBytes(body);
}
