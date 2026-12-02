/** Mask a secret for display: keeps a short prefix/suffix, never the middle. */
export function maskSecret(value: string | undefined): string {
  if (!value) return "(not set)";
  const v = value.trim();
  if (v.length <= 8) return "•".repeat(v.length);
  return `${v.slice(0, 4)}…${v.slice(-4)}`;
}

/** Replace every occurrence of the given secrets in `text` with a masked form. */
export function redactSecrets(text: string, secrets: Array<string | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 6) out = out.split(s).join(maskSecret(s));
  }
  return out;
}
