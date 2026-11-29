import type { FeatureCapability, FeatureKey, CapabilitiesResponse } from '@musiclatte/contracts';
/** S08 enables browsing; transport and future product consumers remain closed. */
export const clientFeatures = {
  'music.browse': true,
  'music.stream': true,
  'library.randomSongs': true,
  'library.scan': true,
  'library.deleteFile': true,
  'playlists.read': true,
  'playlists.write': true,
  'favorites.songs': true,
  'library.recentDownloads': true,
  'imports.youtube': true,
  'engine.manage': true,
  'metadata.write': true,
  'metadata.lyrics.write': true,
  'metadata.curation': true,
  'metadata.organization': false,
  'automation.tokens': true,
  'mixes.saved': true,
  'listening.history': true,
  'music.streamQuality': true,
  'music.artistInfo': true,
} satisfies Record<FeatureKey, boolean>;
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
export function availableEntries(
  capabilities: CapabilitiesResponse | null,
  implemented: Record<FeatureKey, boolean> = clientFeatures,
): FeatureKey[] {
  return (Object.keys(implemented) as FeatureKey[]).filter(
    (key) => implemented[key] && featureState(capabilities?.features[key]) === 'available',
  );
}
