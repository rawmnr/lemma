const entries = new Map<string, unknown>();
let activeEpoch: number | undefined;
let epochSequence = 0;

function entryKey(epoch: number, key: string) {
  return `${epoch}\u0000${key}`;
}

/** Synchronously fences and purges all data belonging to the prior session. */
export function purgeMemorySWR(epoch: number): void {
  entries.clear();
  epochSequence = Math.max(epochSequence, epoch);
  activeEpoch = epoch;
}

export function beginMemorySWRSession(): number {
  const epoch = epochSequence + 1;
  purgeMemorySWR(epoch);
  return epoch;
}

export function readMemorySWR<T>(epoch: number, key: string): T | undefined {
  if (activeEpoch !== epoch) return undefined;
  return entries.get(entryKey(epoch, key)) as T | undefined;
}

/** Late requests from a purged session cannot repopulate its cache. */
export function writeMemorySWR<T>(
  epoch: number,
  key: string,
  value: T,
): boolean {
  if (activeEpoch !== epoch) return false;
  entries.set(entryKey(epoch, key), value);
  return true;
}

export function deleteMemorySWR(epoch: number, key: string): void {
  if (activeEpoch === epoch) entries.delete(entryKey(epoch, key));
}
