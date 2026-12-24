export interface WsfProvenanceInput {
  fileComplete: boolean;
  fileLogin: string | null;
  fileAccountId: string | null;
  filePositionCount: number;
  archCliPositionCount: number;
  connectPositionCount: number;
  liveBalanceLogin: string | null;
  liveBalanceAccountId: string | null;
}

export interface WsfProvenance {
  complete: boolean;
  issues: string[];
}

/** File-only provenance for WSF reconciliation evidence. */
export function wsfSnapshotProvenance(input: WsfProvenanceInput): WsfProvenance {
  const mixedPositions = input.archCliPositionCount + input.connectPositionCount > 0;
  const identityFromFile =
    Boolean(input.fileLogin && input.fileAccountId) &&
    input.liveBalanceLogin === input.fileLogin &&
    input.liveBalanceAccountId === input.fileAccountId;
  const issues: string[] = [];
  if (mixedPositions) issues.push("mixed_snapshot_sources");
  if (!identityFromFile) issues.push("mixed_snapshot_identity");
  return {
    complete: input.fileComplete && !mixedPositions && identityFromFile,
    issues,
  };
}
