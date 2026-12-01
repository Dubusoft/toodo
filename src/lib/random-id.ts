/**
 * A random version 4 UUID. `crypto.randomUUID` exists only in a secure context, and a page of a
 * server reached over plain HTTP on a private network (`http://192.168.1.10:47616`) is not one,
 * so this builds the UUID from `crypto.getRandomValues`, which every page has.
 */
export function randomId(): string {
  const hex = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte, index) =>
    // The version (4) and variant (10xx) bits of RFC 9562.
    (index === 6 ? (byte & 0x0f) | 0x40 : index === 8 ? (byte & 0x3f) | 0x80 : byte).toString(16).padStart(2, "0"),
  ).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
