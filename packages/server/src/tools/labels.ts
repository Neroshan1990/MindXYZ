import type { GitStatusCode } from '@mindxyz/shared';

export const GIT_LABELS_PLAIN: Record<GitStatusCode, string> = {
  M: 'modified',
  A: 'added',
  D: 'deleted',
  R: 'renamed',
  U: 'untracked',
  C: 'conflict',
};
