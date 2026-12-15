import { translate, stateKey, lifecycleLabel, type Locale } from '@supervisor/core/i18n';
import { waitingOnYou } from '@supervisor/core/identity';
import { followUpStatus } from '@supervisor/core/next-action';
import { taskSummary, type Identity, type RecordValue, type RelationshipView } from '@supervisor/core/schema';

import { build } from './build';

import { normalizeLinks } from '@supervisor/core/links';
export { normalizeLinks } from '@supervisor/core/links';

export function dashboardData(snapshot: { version: number; records: (RecordValue & { relationships?: RelationshipView[]; attachmentCount?: number })[] }, viewer?: Identity, locale: Locale = 'en', timezone = 'UTC', attachments = false) {
  const { records, version } = snapshot;
  return {
    schemaVersion: 1, version, build, ...(attachments ? { attachmentsEnabled: true } : {}), title: translate(locale, 'appTitle'), locale, timezone,
    generatedAt: new Date().toISOString(), sourceRevision: `do:${version}`,
    repository: null, sourceCoverage: [],
    records: records.map(r => {
      // Read-time follow-up interpretation; a stored `followUp` key never reaches the UI.
      const { followUp: _stored, ...data } = r.data;
      const followUp = followUpStatus(r.data);
      const claim = r.data.lastCheck as Record<string, unknown> | undefined;
      const claimed = claim && typeof claim === 'object' && 'actor' in claim;
      const summary = taskSummary(r);
      const state = stateKey(summary.state);
      const kind = typeof r.data.kind === 'string' && r.data.kind ? null : 'task';
      return {
        recordId: r.id, project: '', agent: '', kind: translate(locale, 'task'),
        goal: '', owner: '', status: '', nextStep: '', waitingOn: '',
        sourceAt: null, evidenceType: 'recorded_evidence', independentFunctionalTest: false,
        ...data, ...summary, links: normalizeLinks(r.data.links), checkedAt: r.checkedAt, rev: r.rev, updatedAt: r.updatedAt,
        stateLabel: lifecycleLabel(locale, summary.state),
        // Preserve stored check wording separately; no migration of existing records.
        checkLabel: typeof r.data.stateLabel === 'string' ? r.data.stateLabel : null,
        ...(claimed ? { evidenceType: 'client_claim', independentFunctionalTest: false } : {}),
        // Keys identify generated UI labels, never user text or identity matches.
        generatedLabels: { state, kind },
        // Always overwrite any stored/client-supplied projection.
        waitingOnYou: waitingOnYou(r.data, viewer),
        relationships: r.relationships ?? [],
        // Omitted when absent so records without follow-up keep their existing shape.
        ...(followUp ? { followUp } : {}),
        ...(attachments ? { attachmentCount: r.attachmentCount ?? 0 } : {}),
      };
    }),
  };
}
