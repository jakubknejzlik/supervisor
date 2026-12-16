import { translate, stateKey, lifecycleLabel, type Locale } from '@supervisor/core/i18n';
import { waitingOnYou } from '@supervisor/core/identity';
import { followUpStatus } from '@supervisor/core/next-action';
import { taskSummary, type Identity, type RecordValue, type RelationshipView } from '@supervisor/core/schema';
import type { SourceAttempt, SourceLink, SourceView } from '@supervisor/core/sources';
import { originStatus, storedHandledRequests, storedOrigin } from '@supervisor/core/origins';

import { build } from './build';

import { normalizeLinks } from '@supervisor/core/links';
export { normalizeLinks } from '@supervisor/core/links';

type Snapshot = {
  version: number; records: (RecordValue & { relationships?: RelationshipView[]; attachmentCount?: number })[];
  sources?: (SourceView & { attempts: SourceAttempt[] })[]; deletedSources?: Omit<SourceLink, 'state'>[];
};
// Resolve a task's registry link at read time. Unknown IDs project nothing.
function sourceLinks(snapshot: Snapshot) {
  const links = new Map<string, SourceLink>();
  for (const { id, type, name } of snapshot.deletedSources ?? []) links.set(id, { id, type, name, state: 'deleted' });
  for (const { id, type, name, enabled } of snapshot.sources ?? []) links.set(id, { id, type, name, state: enabled ? 'enabled' : 'disabled' });
  return links;
}
export function dashboardData(snapshot: Snapshot, viewer?: Identity, locale: Locale = 'en', timezone = 'UTC', attachments = false) {
  const { records, version } = snapshot;
  const links = sourceLinks(snapshot);
  return {
    schemaVersion: 1, version, build, ...(attachments ? { attachmentsEnabled: true } : {}), title: translate(locale, 'appTitle'), locale, timezone,
    generatedAt: new Date().toISOString(), sourceRevision: `do:${version}`,
    // Every registry row, including disabled ones; the client hides disabled rows by default.
    repository: null, sourceCoverage: snapshot.sources ?? [],
    records: records.map(r => {
      // Read-time follow-up interpretation; a stored `followUp` key never reaches the UI.
      // Origin fields are projected validated; malformed stored values show as a missing origin.
      const { followUp: _stored, origin: _origin, handledRequests: _handled, ...data } = r.data;
      const origin = storedOrigin(r.data.origin), handledRequests = storedHandledRequests(r.data.handledRequests);
      const followUp = followUpStatus(r.data);
      const claim = r.data.lastCheck as Record<string, unknown> | undefined;
      const claimed = claim && typeof claim === 'object' && 'actor' in claim;
      const summary = taskSummary(r);
      const state = stateKey(summary.state);
      const kind = typeof r.data.kind === 'string' && r.data.kind ? null : 'task';
      const sourceLink = typeof r.data.sourceId === 'string' ? links.get(r.data.sourceId) : undefined;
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
        // Omitted without a registry link so other records keep their shape.
        ...(sourceLink ? { sourceLink } : {}),
        // Without an origin the client shows "Add source"; records keep their existing shape.
        ...(origin ? { origin: { ...origin, status: originStatus(origin) } } : {}),
        ...(handledRequests.length ? { handledRequests } : {}),
      };
    }),
  };
}
