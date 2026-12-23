import { describe, expect, it } from 'vitest';
import {
  advanceOrganizationState,
  claimOrganizationState,
  failOrganizationState,
  organizationPathDrivingFields,
  organizationStages,
  organizationWorkFor,
  restoreOrganizationState,
  type OrganizationState,
} from '../src/metadata/organization-state.js';

describe('organization state machine', () => {
  /** Path freshness uses exactly the metadata fields consumed by id3-managed-v1 path planning. */
  it('should expose the canonical path-driving metadata field set', () => {
    expect(organizationPathDrivingFields).toEqual([
      'title',
      'album',
      'albumArtist',
      'artist',
      'trackNumber',
    ]);
  });

  it('accepts only the ordered happy path', () => {
    const path = organizationStages.slice(1, -3);
    let state: OrganizationState = { stage: 'queued', errorCode: null, nextOwner: null };
    for (const stage of path) state = advanceOrganizationState(state, stage);
    expect(state.stage).toBe('succeeded');
    expect(() => advanceOrganizationState(state, 'verifying')).toThrow('invalid_transition');
  });

  it('classifies failure before and after the rename boundary', () => {
    expect(failOrganizationState({ stage: 'validating' }, 'metadata_incomplete')).toEqual({
      stage: 'failed',
      errorCode: 'metadata_incomplete',
      nextOwner: null,
    });
    expect(failOrganizationState({ stage: 'moving' }, 'move_uncertain')).toEqual({
      stage: 'recovery_required',
      errorCode: 'move_uncertain',
      nextOwner: 'filesystem',
    });
    expect(failOrganizationState({ stage: 'scanning' }, 'scan_timeout')).toEqual({
      stage: 'recovery_required',
      errorCode: 'scan_timeout',
      nextOwner: 'gonic',
    });
    expect(failOrganizationState({ stage: 'migrating_references' }, 'reference_conflict')).toEqual({
      stage: 'recovery_required',
      errorCode: 'reference_conflict',
      nextOwner: 'references',
    });
    expect(failOrganizationState({ stage: 'validating' }, 'destination_conflict')).toEqual({
      stage: 'conflict',
      errorCode: 'destination_conflict',
      nextOwner: null,
    });
    expect(failOrganizationState({ stage: 'moved' }, 'destination_conflict')).toMatchObject({
      stage: 'recovery_required',
      nextOwner: 'filesystem',
    });
  });

  it('rejects skipped, reversed, and terminal transitions', () => {
    for (const [from, to] of [
      ['queued', 'moving'],
      ['references_captured', 'validating'],
      ['moved', 'succeeded'],
      ['failed', 'queued'],
      ['conflict', 'validating'],
      ['succeeded', 'recovery_required'],
    ] as const)
      expect(() => advanceOrganizationState({ stage: from }, to)).toThrow('invalid_transition');
  });

  /** Stage, work and recovery owner agree for every stage, including one left by a dead worker. */
  it.each([
    ['queued', 'move', { stage: 'validating' }],
    ['validating', 'move', { stage: 'validating' }],
    ['references_captured', 'move', { stage: 'references_captured' }],
    ['moving', 'recover', { stage: 'recovery_required', nextOwner: 'filesystem' }],
    ['moved', 'register', { stage: 'moved' }],
    ['scanning', 'register', { stage: 'recovery_required', nextOwner: 'gonic' }],
    ['rebound', 'references', { stage: 'rebound' }],
    ['migrating_references', 'references', { stage: 'recovery_required', nextOwner: 'references' }],
    ['verifying', 'references', { stage: 'recovery_required', nextOwner: 'verification' }],
  ] as const)('should hand %s to %s', (stage, work, claimed) => {
    expect(organizationWorkFor({ stage })).toBe(work);
    const next = claimOrganizationState({ stage });
    expect(next).toMatchObject(claimed);
    expect(organizationWorkFor(next)).toBe(work);
  });

  it('should have no work for a finished operation', () => {
    for (const stage of ['succeeded', 'failed', 'conflict'] as const) {
      expect(organizationWorkFor({ stage })).toBeNull();
      expect(() => failOrganizationState({ stage }, 'any')).toThrow('invalid_transition');
    }
  });

  it.each([
    ['queued', { stage: 'queued' }],
    ['references_captured', { stage: 'queued' }],
    ['moved', { stage: 'recovery_required', nextOwner: 'filesystem' }],
    ['rebound', { stage: 'recovery_required', nextOwner: 'references' }],
    ['verifying', { stage: 'recovery_required', nextOwner: 'verification' }],
    ['succeeded', { stage: 'succeeded' }],
  ] as const)('should restore %s where work can start again', (stage, restored) => {
    expect(restoreOrganizationState({ stage })).toMatchObject(restored);
  });
});
