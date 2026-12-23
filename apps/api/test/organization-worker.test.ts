import { expect, it } from 'vitest';
import { createOrganizationWorker } from '../src/metadata/organization-worker.js';

const claim = {
  itemId: 'item',
  jobId: 'job',
  libraryId: 'library',
  workerId: 'worker',
  generation: 1,
  stage: 'validating' as const,
  sourceKey: 'source.mp3',
  targetKey: 'managed/target.mp3',
  fileIdentity: 'a'.repeat(64),
  audioIdentity: 'b'.repeat(64),
  oldTrackId: 'old',
  newTrackId: null,
  preimage: null,
};
const prepared = {
  libraryId: 'library',
  sourceKey: claim.sourceKey,
  targetKey: claim.targetKey,
  sourceFenceIdentity: claim.fileIdentity,
  targetFenceIdentity: 'c'.repeat(64),
  device: '1',
  inode: '2',
  digest: 'd'.repeat(64),
  mode: 0o640,
  uid: 1000,
  gid: 1000,
  size: 100,
  audioIdentity: claim.audioIdentity,
  targetParentDevice: '1',
  targetParentInode: '3',
};

it('durably captures account references and preimage before moving', async () => {
  const calls: string[] = [];
  const worker = createOrganizationWorker({
    repository: {
      recordReferences: () => calls.push('references'),
      recordMovePreimage: () => calls.push('preimage'),
      withdrawMove: () => {},
      transition: (input) => calls.push(input.stage),
      resumeRecovery: () => calls.push('resume'),
    },
    authorize: async () => ({ client: {}, metadataRevision: 'revision-1' }),
    revision: () => 'revision-1',
    captureReferences: async () => {
      calls.push('capture');
      return { trackId: 'old', starred: true, playlists: [] };
    },
    fileIdentity: (_libraryId, key) =>
      key === claim.sourceKey ? claim.fileIdentity : prepared.targetFenceIdentity,
    fileStore: {
      assertAvailable: () => {},
      prepare: async () => {
        calls.push('prepare');
        return prepared;
      },
      move: async () => calls.push('rename'),
      classify: async () => 'source_only' as const,
    },
  });
  await worker.move(claim);
  expect(calls).toEqual([
    'capture',
    'references',
    'prepare',
    'preimage',
    'moving',
    'rename',
    'moved',
  ]);
});
