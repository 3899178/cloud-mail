import { fail } from '../../../../shared/unified-mail/index.mjs';
export function text(value, max = 1024, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.length) || Buffer.byteLength(value) > max || value.includes('\0')) fail('INVALID_INPUT');
  return value;
}
export function integer(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_INPUT');
  return value;
}
export function choice(value, allowed) { if (!allowed.includes(value)) fail('INVALID_INPUT'); return value; }

export function mailboxPreferences(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).sort().join(',') !== 'alias,group,pinned,revision' || typeof input.pinned !== 'boolean') fail('INVALID_INPUT');
  const label = (raw, limit) => {
    // Reject invisible direction overrides and line breaks even at the edges.
    if (typeof raw !== 'string' || /[\p{Cc}\p{Cs}\p{Bidi_Control}\u2028\u2029]/u.test(raw)) fail('INVALID_INPUT');
    const value = raw.trim().normalize('NFC');
    if ([...value].length > limit) fail('INVALID_INPUT');
    return value;
  };
  return { alias:label(input.alias,40), group:label(input.group,24), pinned:input.pinned,
    revision:integer(input.revision,0,Number.MAX_SAFE_INTEGER-1) };
}
// Never persist a provider exception/message in an error DTO.
export function errorCode(value) {
  if (value == null) return null;
  return choice(value, ['AUTH_REQUIRED', 'PROVIDER_TIMEOUT', 'PROVIDER_UNAVAILABLE', 'RATE_LIMITED', 'STORAGE_FULL', 'SYNC_FAILED', 'SEND_UNCERTAIN', 'RESYNC_REQUIRED', 'CAPACITY_EXCEEDED']);
}
