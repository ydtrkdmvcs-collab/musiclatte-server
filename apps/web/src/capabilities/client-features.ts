import {
  featureKeys,
  type CapabilitiesResponse,
  type FeatureCapability,
  type FeatureKey,
} from '@musiclatte/contracts';

/** Features this client offers nowhere on their own. Organizing files needs an access token. */
const withoutEntry: ReadonlySet<FeatureKey> = new Set(['metadata.organization']);

export function featureState(feature: FeatureCapability | undefined) {
  if (feature?.supported === false) return 'unsupported';
  if (feature?.permission === 'denied') return 'denied';
  if (feature?.availability === 'temporarily_unavailable') return 'unavailable';
  if (
    feature?.supported === true &&
    feature.permission === 'allowed' &&
    feature.availability === 'available'
  )
    return 'available';
  return 'unknown';
}
export function availableEntries(capabilities: CapabilitiesResponse | null): FeatureKey[] {
  return featureKeys.filter(
    (key) => !withoutEntry.has(key) && featureState(capabilities?.features[key]) === 'available',
  );
}
