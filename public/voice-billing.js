/**
 * Voice-only prepaid billing, shared by the API and both UIs.
 * Inputs and outputs use integer milli-NXT. One DTK = 100,000 milli-NXT.
 * A verified zero-second call costs zero. Round the total charge up once
 * to the smallest ledger unit, not to a minute or at every elapsed second.
 */
export function bill(rateMilliPerMin, seconds) {
  if (!Number.isSafeInteger(rateMilliPerMin) || rateMilliPerMin < 0 ||
      !Number.isSafeInteger(seconds) || seconds < 0) {
    throw new RangeError('Invalid voice billing rate or duration');
  }
  const charge = (BigInt(rateMilliPerMin) * BigInt(seconds) + 59n) / 60n;
  if (charge > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Voice charge exceeds safe integer range');
  return Number(charge);
}

/** Largest whole-second authorization whose rounded final charge fits available credit. */
export function maxSeconds(rateMilliPerMin, availableMilli, cap = 600) {
  if (!Number.isSafeInteger(rateMilliPerMin) || rateMilliPerMin <= 0 ||
      !Number.isSafeInteger(availableMilli) || availableMilli <= 0 ||
      !Number.isSafeInteger(cap) || cap <= 0) return 0;
  const affordable = BigInt(availableMilli) * 60n / BigInt(rateMilliPerMin);
  return Number(affordable < BigInt(cap) ? affordable : BigInt(cap));
}
