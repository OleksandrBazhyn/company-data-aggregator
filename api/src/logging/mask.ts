const MASK = '***';

// Looked for anywhere in a name, with `_`, `-` and `.` ignored.
const SECRET_PART =
  /password|passwd|pwd|passphrase|secret|token|apikey|credential|authorization|cookie|sessionid|sessid|sessionkey|privatekey|signature/;
// Too short to look for inside other words (`bypass`, `design`, `inner`).
const SECRET_WORD = /^(?:pass|sig)$/;
/** Names of a phone or a tax number, which mask a value of any shape. */
const PERSONAL_NAME =
  /phone|tax ?(?:id|code|number)|rnokpp|рнокпп|телефон|податковий (?:номер|код)|(?:^|\s)(?:tel|ipn|inn|іпн|інн|тел|моб)(?:\s|$)/;

function isPersonalName(name: string): boolean {
  const words = name
    .replace(/([a-z\d])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^\p{L}\d]+/u)
    .filter(Boolean);
  return PERSONAL_NAME.test(words.join(' '));
}

function isSensitiveName(name: string): boolean {
  // A source file in a stack trace: `token.service.js:12` is not a secret.
  if (/\.[cm]?[jt]s$/.test(name)) return false;

  // Also without a suffix such as `[0]` or `.value`.
  return [name, name.replace(/[.[].*$/, '')].some((candidate) => {
    const words = candidate
      .replace(/([a-z\d])([A-Z])/g, '$1 $2')
      .toLowerCase()
      .split(/[^a-z\d]+/)
      .filter(Boolean);
    return (
      SECRET_PART.test(words.join('')) ||
      words.some((word) => SECRET_WORD.test(word)) ||
      // `session` or `userSession`, but not `sessionCount`.
      words.at(-1) === 'session' ||
      isPersonalName(candidate)
    );
  });
}

/** Query parameters whose value may be logged; any other may hold anything. */
const LOGGED_PARAMETERS = new Set(['refresh', 'stale']);

function maskQuery(_: string, query: string): string {
  const parameters = query.split('&').map((parameter) => {
    const [name = ''] = parameter.split('=', 1);
    if (parameter === '' || LOGGED_PARAMETERS.has(name)) return parameter;
    return parameter.includes('=') ? `${name}=${MASK}` : MASK;
  });
  return `?${parameters.join('&')}`;
}

// A name and what separates it from its value, also inside (escaped) quotes.
const ASSIGNMENT =
  /(?<![\w.%-])((?:(?:sess(?:ion)?|private) (?:id|key)|[\w.-]+)(?:\[[\w.%-]*\])*)(?:\\*["'])?\s*(?:=>|[:=])\s*/gi;
const VALUE = new RegExp(
  [
    // Quoted in JSON that was serialized again: closed by the same escaping.
    /(\\+)(["'])[\s\S]*?(?<!\\)\1\2/,
    /"(?:\\.|[^"\\])*(?:"|$)/,
    /'(?:\\.|[^'\\])*(?:'|$)/,
    // An object or a list: the rest of the line.
    /[{[][^\r\n]*/,
    /[^\s&]+/,
  ]
    .map((part) => part.source)
    .join('|'),
  'y',
);
// A number written in groups, which `VALUE` would cut at the first space.
const GROUPED_VALUE = /[+(]?\d(?:[\s().+_/-]{0,3}\d)*/y;

function maskAssignments(text: string): string {
  let result = '';
  let copied = 0;

  for (const match of text.matchAll(ASSIGNMENT)) {
    const [found, name = ''] = match;
    const start = match.index + found.length;
    // Inside a value that is already masked, or not a name to hide.
    if (match.index < copied || !isSensitiveName(name)) continue;

    let end = 0;
    for (const pattern of isPersonalName(name)
      ? [GROUPED_VALUE, VALUE]
      : [VALUE]) {
      pattern.lastIndex = start;
      if (pattern.test(text)) {
        end = pattern.lastIndex;
        break;
      }
    }
    if (end === 0) continue;

    result += text.slice(copied, start) + MASK;
    copied = end;
  }

  return result + text.slice(copied);
}

// A label in front of a phone or a tax number, with or without `:`. At least
// 9 digits, so that a company code after such a label stays.
const LABELLED_NUMBER =
  /(?<![\p{L}\p{N}])((?:tax[ _-]?(?:number|id|code)|phone(?:[ _-]?number)?|telephone|mobile|tel|ipn|inn|rnokpp|іпн|інн|рнокпп|податковий (?:номер|код)|(?:номер )?телефону?|тел|моб)(?![\p{L}\p{N}])["']?[\s:=№#.\u2013\u2014-]*)[+(]?\d(?:[\s().+_/-]{0,3}\d){8,}/giu;

// A password may hold quotes, `/`, spaces or `@`: it ends at the last `@` that
// a host follows. After a web scheme `host:port` is not taken for credentials.
const URL_PASSWORD =
  /(?<![a-z0-9+.-])((?:(?:https?|wss?|ftp|file):\/\/(?![^\s/:@]*(?::\d{1,5})?(?:[/?#\s"']|$))|(?!(?:https?|wss?|ftp|file):)[a-z][a-z0-9+.-]*:\/\/))[^\s/:@"']*:[^\r\n]{0,200}@(?=(?:\[[\da-f:.]+\]|[\w.-]+)(?::\d+)?(?:[/?#\s"',;)\]}]|$))/gi;

// The lookbehinds let a match start only once per word, which keeps it linear.
const SECRETS: readonly ((text: string) => string)[] = [
  (text) => text.replace(URL_PASSWORD, `$1${MASK}@`),
  // Any other credentials of a URL, such as a bare token.
  (text) =>
    text.replace(
      /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/"']*@/gi,
      `$1${MASK}@`,
    ),
  // A row in a PostgreSQL error: `Key (column)=(value) already exists.`
  (text) => text.replace(/(Key \([^)\r\n]*\)=\()[^\r\n]*\)/g, `$1${MASK})`),
  // The whole rest of the line: a cookie header holds several values.
  (text) =>
    text.replace(
      /\b((?:set-)?cookie|authorization)(["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\r\n"'][^\r\n]*)/gi,
      `$1$2${MASK}`,
    ),
  (text) => text.replace(/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${MASK}`),
  (text) => text.replace(/(?<![\w-])eyJ[\w-]+\.[\w-]+\.[\w-]+/g, MASK),
  // A query: after a path or a word, or anywhere if it has a `name=value`.
  (text) =>
    text.replace(/(?:(?<=[\w/.%~-])\?|\?(?=[^\s=?]*=))(\S+)/g, maskQuery),
  maskAssignments,
  (text) => text.replace(LABELLED_NUMBER, `$1${MASK}`),
  (text) =>
    text.replace(
      /(?<![\p{L}\p{N}._%+'’-])[\p{L}\p{N}._%+'’-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu,
      MASK,
    ),
];

// UUIDs and dates: their digits are not a phone or a code. Captured, so that
// `split` keeps them.
const NOT_PERSONAL =
  /([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}|(?<!\d)(?:(?:0[1-9]|[12]\d|3[01])(?:\.(?:0[1-9]|1[0-2])\.|\/(?:0[1-9]|1[0-2])\/)(?:19|20)\d\d|(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01]))(?!\d))/i;

const NUMBERS: readonly ((text: string) => string)[] = [
  // A phone written with separators: starts with `+`, `0` or `380`, and not
  // with 8 digits in a row, which are a company code.
  (text) =>
    text.replace(
      /(?<![a-z\d])(?<!\d[.-])(?!\(?\d{8}(?!\d))(?:\+\d|\(?0|38[\s().-]*0)(?:[\s().+_/\u2010-\u2015-]{0,3}\d){8,13}/gi,
      MASK,
    ),
  // A code split by `_` or `/`; no group is as long as a company code.
  (text) =>
    text.replace(
      /(?<!\d)\d{1,7}([_/])\d{1,7}(?:\1\d{1,7})*(?!\d)/g,
      (found) => {
        const digits = found.replace(/\D/g, '').length;
        return digits >= 9 && digits <= 12 ? MASK : found;
      },
    ),
  // Tax numbers and unseparated phones. 8 digits are a company code and stay.
  (text) => text.replace(/\d{9,}/g, MASK),
];
/** The smallest number with 9 digits. */
const PERSONAL_NUMBER = 1e8;

function applyPatterns(text: string): string {
  return SECRETS.reduce((result, mask) => mask(result), text)
    .split(NOT_PERSONAL)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : NUMBERS.reduce((result, mask) => mask(result), part),
    )
    .join('');
}

function percentDecode(text: string): string {
  return text.replace(/(?:%[\da-f]{2})+/gi, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      // Not valid UTF-8: the ASCII characters are still readable.
      return run.replace(/%([0-7][\da-f])/gi, (_, hex: string) =>
        String.fromCharCode(parseInt(hex, 16)),
      );
    }
  });
}

/** Removes secrets and personal data from free text. */
export function maskText(text: string): string {
  // Before decoding too: an encoded `&` or `/` must not cut a secret in two.
  let result = applyPatterns(text);

  // Bounded, for values that were encoded more than once.
  for (let pass = 0; pass < 3; pass++) {
    const decoded = percentDecode(result);
    if (decoded === result) break;
    result = applyPatterns(decoded);
  }

  return result;
}

/** A request URL: whatever follows the first `?` is its query. */
function maskUrl(url: string): string {
  const start = url.indexOf('?');
  if (start === -1) return maskText(url);
  return maskText(url.slice(0, start) + maskQuery('', url.slice(start + 1)));
}

function maskValue(value: unknown): unknown {
  if (typeof value === 'string') return maskText(value);
  if (typeof value === 'number') {
    return Number.isInteger(value) && Math.abs(value) >= PERSONAL_NUMBER
      ? MASK
      : value;
  }
  if (Array.isArray(value)) return value.map(maskValue);
  if (typeof value !== 'object' || value === null) return value;

  return Object.fromEntries(
    Object.entries(value).map(([key, field]) => [
      maskText(key),
      maskField(key, field),
    ]),
  );
}

function maskField(name: string, value: unknown): unknown {
  if (value !== null && isSensitiveName(name)) return MASK;
  if (name === 'url' && typeof value === 'string') return maskUrl(value);
  return maskValue(value);
}

/**
 * Masks a serialized log record. Working on the finished line covers everything
 * a record is made of: message, bindings, errors and fields nobody foresaw.
 */
export function maskLine(line: string): string {
  try {
    const record = JSON.parse(line) as Record<string, unknown>;
    const masked = maskValue(record) as Record<string, unknown>;
    // The only field of the logger itself that looks like personal data.
    if (typeof record['time'] === 'number') masked['time'] = record['time'];
    return `${JSON.stringify(masked)}\n`;
  } catch {
    // Better to lose a record than to write it unmasked.
    return '{"level":50,"msg":"Dropped a log record that could not be masked"}\n';
  }
}
