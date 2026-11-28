/**
 * Whether a Content-Type names a JSON media type: `application/json`, or a
 * subtype with the `+json` structured syntax suffix (RFC 6839, 3.1), such
 * as `application/problem+json` (RFC 9457). Type and subtype are
 * case-insensitive (RFC 9110, 8.3.1); parameters may follow.
 */
export function isJsonMediaType(contentType: string): boolean {
  return JSON_MEDIA_TYPE.test(contentType);
}

// A subtype is a token (RFC 9110, 5.6.2); `+` is one of its characters, so
// a suffix is what follows the last one.
const JSON_MEDIA_TYPE =
  /^application\/(?:[!#$%&'*+.^_`|~0-9a-z-]*\+)?json[\t ]*(?:;.*)?$/i;
