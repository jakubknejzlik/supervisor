// Only fixed, locally owned diagnostics may cross the CLI boundary.
const hints = {
  registration_rejected: 'server config lacks supervisor-uploader client',
  login_required: 'run supervisor login',
  attachments_disabled: 'attachments not enabled',
  callback_port_in_use: '127.0.0.1:8791 is already in use',
};
const codes = new Set([
  ...Object.keys(hints), 'invalid_arguments', 'invalid_server', 'discovery_failed', 'invalid_metadata',
  'resource_mismatch', 'issuer_mismatch', 'invalid_endpoint', 'pkce_required', 'network_error',
  'invalid_response', 'authorization_failed', 'invalid_callback', 'state_mismatch', 'login_timeout',
  'insecure_storage', 'storage_error', 'lock_timeout', 'invalid_path', 'file_too_large', 'file_changed',
  'output_error', 'empty_file', 'unauthorized', 'forbidden', 'upload_pending', 'idempotency_conflict', 'record_not_found',
  'file_not_found', 'content_mismatch', 'attachments_unavailable', 'upload_expired', 'file_deleting',
  'insufficient_scope', 'lease_held', 'internal_error',
]);
export class CliError extends Error {
  constructor(code) { super(codes.has(code) ? code : 'invalid_response'); this.code = this.message; }
}
export function fail(code) { throw new CliError(code); }
export function diagnostic(error) {
  const code = error instanceof CliError ? error.code : 'internal_error';
  return code + (hints[code] ? `: ${hints[code]}` : '');
}
export function serverError(code) { fail(codes.has(code) ? code : 'invalid_response'); }
