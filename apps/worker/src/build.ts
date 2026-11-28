declare const __SUPERVISOR_VERSION__: string;
declare const __SUPERVISOR_COMMIT__: string;
export const build = {
  version: typeof __SUPERVISOR_VERSION__ === 'string' ? __SUPERVISOR_VERSION__ : 'unknown',
  commit: typeof __SUPERVISOR_COMMIT__ === 'string' ? __SUPERVISOR_COMMIT__ : 'unknown',
};
