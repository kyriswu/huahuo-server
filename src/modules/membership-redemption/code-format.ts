export const redemptionCodeAlphabet = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const redemptionCodeLength = 12;

const codePattern = new RegExp(`^[${redemptionCodeAlphabet}]{${redemptionCodeLength}}$`, 'i');

export function normalizeRedemptionCode(input: string): string | undefined {
  const code = input.trim();
  // Match ASCII before uppercasing so non-ASCII lookalikes stay invalid.
  return codePattern.test(code) ? code.toUpperCase() : undefined;
}
