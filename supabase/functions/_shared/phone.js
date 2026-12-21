// Plain ES module: runs in Deno (edge functions) and Node (tests). Must stay identical to private.norm_e164 in the migration.
export const digitsOf = (p) => String(p ?? '').replace(/\D/g, '');

export function normalizeE164(phone) {
  const raw = String(phone ?? '').trim();
  if (!raw) return '';
  const digits = digitsOf(raw);
  let n;
  if (raw.charAt(0) === '+') n = '+' + digits;
  else if (digits.startsWith('00')) n = '+' + digits.slice(2);
  else if (digits.length === 10) n = '+1' + digits; // US/Canada national number
  else if (digits.length === 11 && digits[0] === '1') n = '+' + digits;
  else return '';
  return /^\+[1-9]\d{6,14}$/.test(n) ? n : '';
}

export function requireE164(phone, label = 'Phone number') {
  const n = normalizeE164(phone);
  if (!n) throw new Error(`${label} is not a valid phone number. Use a complete number with country code, for example +13055551234. US 10-digit numbers are converted automatically.`);
  return n;
}
