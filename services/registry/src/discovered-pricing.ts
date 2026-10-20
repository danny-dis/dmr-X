export function resolveModelPrice(
  discovered: number | null | undefined,
  catalog?: number | null,
): number | null {
  for (const price of [discovered, catalog]) {
    if (typeof price === 'number' && Number.isFinite(price) && price >= 0) {
      return price;
    }
  }
  return null;
}
