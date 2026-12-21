const UNITS = new Map<string, number>([
  ['jeden', 1], ['dwa', 2], ['trzy', 3], ['cztery', 4], ['pięć', 5], ['sześć', 6], ['siedem', 7], ['osiem', 8], ['dziewięć', 9],
]);

const TEENS = new Map<string, number>([
  ['dziesięć', 10], ['jedenaście', 11], ['dwanaście', 12], ['trzynaście', 13], ['czternaście', 14], ['piętnaście', 15],
  ['szesnaście', 16], ['siedemnaście', 17], ['osiemnaście', 18], ['dziewiętnaście', 19],
]);

const TENS = new Map<string, number>([
  ['dwadzieścia', 20], ['trzydzieści', 30], ['czterdzieści', 40], ['pięćdziesiąt', 50], ['sześćdziesiąt', 60],
  ['siedemdziesiąt', 70], ['osiemdziesiąt', 80], ['dziewięćdziesiąt', 90],
]);

const HUNDREDS = new Map<string, number>([
  ['sto', 100], ['dwieście', 200], ['trzysta', 300], ['czterysta', 400], ['pięćset', 500], ['sześćset', 600],
  ['siedemset', 700], ['osiemset', 800], ['dziewięćset', 900],
]);

const DIGITS_RE = /^\d+(?: \d{3})*$/;
const TRAILING_PUNCTUATION_RE = /[.!]$/;

function parseNumberWords(words: string[]): number | null {
  if (words.length === 1 && words[0] === 'zero') return 0;
  let index = 0;
  let total = 0;
  const hundreds = HUNDREDS.get(words[index]);
  if (hundreds !== undefined) {
    total += hundreds;
    index++;
  }
  const teens = TEENS.get(words[index]);
  if (teens !== undefined) {
    total += teens;
    index++;
  } else {
    const tens = TENS.get(words[index]);
    if (tens !== undefined) {
      total += tens;
      index++;
    }
    const units = UNITS.get(words[index]);
    if (units !== undefined) {
      total += units;
      index++;
    }
  }
  return index === words.length && total > 0 ? total : null;
}

export function formatBareNumber(text: string): string | null {
  const body = text.trim().replace(TRAILING_PUNCTUATION_RE, '').trimEnd();
  if (body === '') return null;
  if (DIGITS_RE.test(body)) return body;
  const value = parseNumberWords(body.normalize('NFC').toLowerCase().split(/\s+/));
  return value === null ? null : String(value);
}
