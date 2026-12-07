/** Renders an ISO timestamp as a short local date + time, or '—' when absent. */
export function formatDate(iso?: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function plural(
  n: number,
  singular: string,
  pluralForm?: string,
): string {
  const form = n === 1 ? singular : (pluralForm ?? `${singular}s`);
  return `${n} ${form}`;
}

/** Coerces a diagnostic run result (object or string) to display text. */
export function resultText(
  result: { text?: string } | string | undefined,
): string {
  if (result === undefined || result === null) return "";
  return typeof result === "string" ? result : (result.text ?? "");
}
