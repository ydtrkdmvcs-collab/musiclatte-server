/** Everything an organization was accepted for. None of it changes afterwards. */
export interface OrganizationIntent {
  id: string;
  itemId: string;
  identityKey: string;
  libraryId: string;
  operationIdHash: string;
  requestHash: string;
  actorTokenId: string;
  policyRevision: number;
  policyVersion: 'id3-managed-v1';
  metadataJobId: string;
  metadataRevision: string;
  sourceEvidence: readonly { url: string; kind: string; fields: readonly string[] }[];
  mediaLinkId: string;
  sourceKey: string;
  targetKey: string;
  oldTrackId: string;
  fileIdentity: string;
  audioIdentity: string;
}

/** Selects the rows that `storedOrganizationIntent` reads; the item's own columns come along. */
export const organizationIntentRows =
  'SELECT i.*,j.identity_key,j.library_id,j.operation_id_hash,j.request_hash,j.actor_token_id,j.policy_revision,j.policy_version,j.metadata_job_id,j.metadata_revision,j.source_evidence_json FROM organization_items i JOIN organization_jobs j ON j.id=i.job_id';

export function storedOrganizationIntent(row: Record<string, unknown>): OrganizationIntent {
  return {
    id: String(row.job_id),
    itemId: String(row.id),
    identityKey: String(row.identity_key),
    libraryId: String(row.library_id),
    operationIdHash: String(row.operation_id_hash),
    requestHash: String(row.request_hash),
    actorTokenId: String(row.actor_token_id),
    policyRevision: Number(row.policy_revision),
    policyVersion: row.policy_version as 'id3-managed-v1',
    metadataJobId: String(row.metadata_job_id),
    metadataRevision: String(row.metadata_revision),
    sourceEvidence: JSON.parse(
      String(row.source_evidence_json),
    ) as OrganizationIntent['sourceEvidence'],
    mediaLinkId: String(row.media_link_id),
    sourceKey: String(row.source_key),
    targetKey: String(row.target_key),
    oldTrackId: String(row.old_track_id),
    fileIdentity: String(row.file_identity),
    audioIdentity: String(row.audio_identity),
  };
}
