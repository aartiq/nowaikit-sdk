// Browser- and Node-safe Base64 helpers shared by the client and the Batch API.

/** Base64-encode a UTF-8 string. */
export function base64Encode(input: string): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(input, 'utf8').toString('base64');
  // eslint-disable-next-line no-undef
  return btoa(unescape(encodeURIComponent(input)));
}

/** Decode Base64 to a UTF-8 string. */
export function base64Decode(b64: string): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(b64, 'base64').toString('utf8');
  // eslint-disable-next-line no-undef
  return decodeURIComponent(escape(atob(b64)));
}

/** Base64-encode binary bytes. */
export function base64FromBytes(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  // eslint-disable-next-line no-undef
  return btoa(binary);
}

/** Decode Base64 to bytes. */
export function bytesFromBase64(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(b64, 'base64'));
  // eslint-disable-next-line no-undef
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
