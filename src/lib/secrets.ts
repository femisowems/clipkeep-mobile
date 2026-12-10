/**
 * Secret detection at capture time (the Privacy card in
 * Settings). The wire contract has no `sensitive` field by
 * design — exclusion happens on each device before a record
 * can sync — so detection runs here, in the capture funnel,
 * and the outcome is a local storage flag, never a record key.
 *
 * Two strengths, mirroring the two Settings toggles:
 *  - 'credential' — text that IS a credential: a labelled
 *    password, a private key, a known token shape, a JWT, a
 *    URL with an embedded password. With "Exclude passwords"
 *    on, these are refused at capture — not saved at all.
 *  - 'sensitive' — text that carries a secret: a Luhn-valid
 *    card number, an SSN, a long high-entropy token. With
 *    "Sensitive clips stay on this phone" on (the default),
 *    these — and credentials too, when exclusion is off —
 *    are stored marked secret: visible and usable here,
 *    never pushed.
 *
 * Deliberately conservative: everyday clips (prose, ordinary
 * URLs, git SHAs and other hex digests, one-time codes) must
 * not trip it. A false negative costs a sync the user can
 * delete; a false positive hides their own clipboard from
 * their other devices.
 */

export type SecretKind = 'credential' | 'sensitive';

export interface SecretMatch {
  kind: SecretKind;
}

/** A URL with an embedded password: scheme://user:pass@host.
 *  The one URL shape that IS a credential. */
const CREDENTIAL_URL_PATTERN = /^[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{2,}@/i;

const CREDENTIAL_PATTERNS: RegExp[] = [
  // Private key blocks.
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/,
  // Labelled passwords: "password: …", "pwd=…", "passcode: …".
  /\b(?:password|passwd|pwd|passcode)\s*[:=]\s*["']?\S{4,}/i,
  // Labelled keys/tokens: "api_key: …", "client_secret=…".
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|secret[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/i,
  // Known token shapes (OpenAI, GitHub, AWS, Slack, Google,
  // DigitalOcean, Shopify).
  /\b(?:sk-[A-Za-z0-9_-]{16,}|sk-ant-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[A-Za-z0-9_-]{20,}|dop_v1_[a-f0-9]{64}|shpat_[a-f0-9]{32})\b/,
  // JSON web tokens.
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  // Bearer credentials.
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/,
  // URLs with an embedded password: scheme://user:pass@host.
  CREDENTIAL_URL_PATTERN,
];

/** Luhn check for card numbers: the digit string (spaces and
 *  dashes already stripped) must be 13–19 digits and pass. */
function looksLikeCardNumber(text: string): boolean {
  const digits = text.replace(/[\s-]/g, '');
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = digits.charCodeAt(i) - 48;
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

/** A single long token with mixed character classes reads as a
 *  generated secret (a session token, a recovery key). Plain
 *  hex is excluded on purpose: git SHAs and content digests
 *  are everyday developer clips, not secrets. */
function looksLikeGeneratedToken(text: string): boolean {
  const token = text.trim();
  if (token.length < 24 || /\s/.test(token)) return false;
  if (/^[a-f0-9]+$/i.test(token)) return false;
  let classes = 0;
  if (/[a-z]/.test(token)) classes += 1;
  if (/[A-Z]/.test(token)) classes += 1;
  if (/\d/.test(token)) classes += 1;
  if (/[^A-Za-z0-9]/.test(token)) classes += 1;
  return classes >= 3;
}

/** Classify text at capture. Returns the strongest match, or
 *  null when the text is an ordinary clip. */
export function detectSecret(raw: string): SecretMatch | null {
  const text = raw.trim();
  if (!text) return null;
  // A lone URL is a link, not a token. Shared links carry
  // mixed-case tracking tails (Instagram's ?igsh=…, YouTube's
  // ?si=…, X's ?t=…) that trip the generated-token heuristic
  // below — before this exemption, nearly every link shared
  // into the app was marked sensitive, kept on the phone only
  // and never synced. A URL's only credential shape is an
  // embedded password, checked here.
  if (/^https?:\/\/\S+$/i.test(text)) {
    return CREDENTIAL_URL_PATTERN.test(text) ? { kind: 'credential' } : null;
  }
  for (const pattern of CREDENTIAL_PATTERNS) {
    if (pattern.test(text)) return { kind: 'credential' };
  }
  if (looksLikeCardNumber(text)) return { kind: 'sensitive' };
  if (/\b\d{3}-\d{2}-\d{4}\b/.test(text)) return { kind: 'sensitive' };
  if (looksLikeGeneratedToken(text)) return { kind: 'sensitive' };
  return null;
}
