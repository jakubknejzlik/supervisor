export {};

declare global {
  // Runtime records are free-form MCP data; the UI validates/normalizes them at entry.
  interface Window { SUPERVISOR_DATA?: Record<string, any> }
  interface SupervisorElementMap {
    search: HTMLInputElement;
    state: HTMLSelectElement;
    sort: HTMLSelectElement;
    'include-done': HTMLInputElement;
    'waiting-you': HTMLInputElement;
    'without-source': HTMLInputElement;
    published: HTMLTimeElement;
    'record-dialog': HTMLDialogElement;
    'settings-dialog': HTMLDialogElement;
    'show-disabled-sources': HTMLInputElement;
    'source-form': HTMLFormElement;
    'source-type': HTMLInputElement;
    'source-name': HTMLInputElement;
    'source-hints': HTMLTextAreaElement;
    'source-interval': HTMLSelectElement;
    'source-delete-dialog': HTMLDialogElement;
    'source-delete-confirm': HTMLButtonElement;
  }
  type SupervisorElement<T extends string> = T extends keyof SupervisorElementMap
    ? SupervisorElementMap[T] : HTMLElement;
}
