import { z } from 'zod';

import { parseStable, githubNotesUrl, compareStable } from './release-shared';
export * from './release-shared';
export const latestSchema = z.object({
  schema: z.literal(1),
  version: z.string().refine(value => !!parseStable(value)),
  tag: z.string(),
  publishedAt: z.string().datetime({ offset: true }),
  notesUrl: z.string().url(),
}).strict().refine(value => value.tag === `v${value.version}`);
export type LatestRelease = z.infer<typeof latestSchema>;
export type UpdateNotice = { available: false } | { available: true; installed: string; latest: string; notesUrl: string | null; howToUpdateUrl?: string };
export function updateNotice(installed: unknown, latest: unknown): UpdateNotice {
  const result = latestSchema.safeParse(latest);
  if (typeof installed !== 'string' || !parseStable(installed) || !result.success || compareStable(result.data.version, installed) !== 1) return { available: false };
  return { available: true, installed, latest: result.data.version, notesUrl: githubNotesUrl(result.data.notesUrl) };
}
