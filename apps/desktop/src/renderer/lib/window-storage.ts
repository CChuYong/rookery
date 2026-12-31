// Preload supplies the slot before persist() hydrates, including on renderer reload.
// Slot zero continues to read the single-window installation's original keys.
export function windowKey(key: string, slot = globalThis.window?.rookery?.win?.slot ?? 0): string {
  return slot === 0 ? key : `${key}:window:${slot}`;
}
