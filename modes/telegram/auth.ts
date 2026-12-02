/** True only when `id` is the configured owner's Telegram user id. */
export function isOwner(id: number | undefined, ownerId: string | undefined): boolean {
  if (id === undefined || !ownerId) return false;
  return String(id) === ownerId.trim();
}
