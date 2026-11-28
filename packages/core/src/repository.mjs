/** Shared by the dependency-free installer and the runtime schema. */
export function validReleaseRepository(value) {
  return typeof value === 'string' && value === value.trim() && /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(value) && !['.', '..'].includes(value.split('/')[1]);
}
