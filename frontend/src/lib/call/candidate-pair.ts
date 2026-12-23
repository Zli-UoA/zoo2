/** An old pair may still be nominated after ICE has selected another path. */
export function selectedPairId(items: readonly Record<string, unknown>[]): string | null {
  let selected: string | null = null;
  let nominated: string | null = null;
  for (const item of items) {
    if (item.type === "transport" && typeof item.selectedCandidatePairId === "string")
      return item.selectedCandidatePairId;
    if (item.type !== "candidate-pair" || typeof item.id !== "string") continue;
    if (item.selected === true) selected ??= item.id;
    if (item.nominated === true && (item.state === "succeeded" || item.state === undefined))
      nominated = item.id;
  }
  return selected ?? nominated;
}
