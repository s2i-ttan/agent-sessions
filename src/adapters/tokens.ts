export function tokenTotal(raw: unknown, totalKey: string, ...parts: string[]): number | undefined {
  if (!raw || typeof raw !== "object") return;
  const usage = raw as Record<string, unknown>;
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  const total = usage[totalKey];
  if (valid(total)) return total;
  const values = parts.map(key => usage[key]).filter(n => n != null);
  if (values.length && values.every(valid)) return values.reduce((a, b) => a + b, 0);
}

export function addTokens(totals: Map<string, number>, model: string | null | undefined, n: number | undefined) {
  if (n === undefined) return;
  const key = model || "(unknown model)";
  totals.set(key, (totals.get(key) ?? 0) + n);
}
