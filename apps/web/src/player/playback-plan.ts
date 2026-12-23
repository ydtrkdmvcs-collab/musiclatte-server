import { mediaRoutes, type PlaybackPlan, type PlaybackQuality } from '@musiclatte/contracts';
import { ApiError, requestJson } from '../api/request';
export function decodePlaybackPlan(
  value: unknown,
  id: string,
  quality: PlaybackQuality,
): PlaybackPlan {
  if (!value || typeof value !== 'object') throw new ApiError('internal_error');
  const p = value as PlaybackPlan;
  if (
    Object.keys(p).some(
      (k) =>
        ![
          'schemaVersion',
          'requestedQuality',
          'effectiveQuality',
          'seekMode',
          'durationSeconds',
          'reason',
          'streamPath',
        ].includes(k),
    ) ||
    p.schemaVersion !== 1 ||
    p.requestedQuality !== quality ||
    !['original', 'economy'].includes(p.effectiveQuality) ||
    p.streamPath !== mediaRoutes.songStream(id, p.effectiveQuality) ||
    (p.durationSeconds !== undefined &&
      (!Number.isFinite(p.durationSeconds) || p.durationSeconds <= 0)) ||
    (p.effectiveQuality === 'economy' &&
      (quality !== 'economy' ||
        p.seekMode !== 'offset' ||
        p.durationSeconds === undefined ||
        p.reason !== undefined)) ||
    (p.effectiveQuality === 'original' && p.seekMode !== 'native') ||
    (quality === 'original' && (p.effectiveQuality !== 'original' || p.reason !== undefined)) ||
    (quality === 'economy' &&
      p.effectiveQuality === 'original' &&
      !['already_small', 'metadata_unknown', 'offset_unsupported'].includes(p.reason!))
  )
    throw new ApiError('internal_error');
  return { ...p };
}
export function fetchPlaybackPlan(
  fetcher: typeof fetch,
  apiOrigin: string,
  id: string,
  quality: PlaybackQuality,
  signal: AbortSignal,
): Promise<PlaybackPlan> {
  return requestJson(
    fetcher,
    apiOrigin + mediaRoutes.playback(id, quality),
    (value) => decodePlaybackPlan(value, id, quality),
    { signal, statusCodes: { 409: 'playback_plan_changed' } },
  );
}
