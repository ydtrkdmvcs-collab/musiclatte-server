import type { FeatureKey } from '@musiclatte/contracts';
import type { SessionState } from '../auth/session-store';
import { featureState } from '../capabilities/client-features';
import type { MessageKey } from '../i18n';
import { musicRoute, parseSearchReturnTo } from '../music/queries';

/** An address below the SPA base: no slash at either end, and never a dot or empty segment. */
interface Address {
  base: string;
  path: string;
  /** The text after `?`, or null without one. */
  query: string | null;
}

/**
 * Everything the app has to know about one screen, apart from its component in `screen-views`.
 * Whatever is left out follows the common rule named in the field's comment.
 */
interface ScreenDeclaration {
  path: string;
  /** Makes this the detail screen `path/<id>`; returns null for a segment that is not an id. */
  id?: (segment: string) => string | null;
  /** Replaces the match on `path` for a screen that owns a family of addresses. */
  owns?: (address: Address) => boolean;
  /** Opens with any query. Otherwise an address with a query is not this screen. */
  anyQuery?: true;
  /** Accepts a query after signing in. Otherwise signing in never restores one. */
  returnQuery?: (address: Address) => boolean;
  title: MessageKey;
  /** The page names its content in the title while it is open. */
  ownTitle?: true;
  /** The feature that must be available. A screen without one opens for every account. */
  feature?: FeatureKey;
  /**
   * During an outage the screen closes, unless it says otherwise:
   * `keep` leaves an opened screen in place and stops its actions, so unsaved input survives.
   * `show` always renders the page, which explains the outage itself.
   */
  outage?: 'keep' | 'show';
  /** Texts for a screen that is not open. The defaults are the `status.*` texts. */
  copy?: Partial<Record<ClosedCopy, MessageKey>>;
  /** The label in the music section navigation, which lists screens in declaration order. */
  section?: MessageKey;
}
type ClosedCopy =
  | 'loading'
  | 'denied'
  | 'deniedHelp'
  | 'unavailable'
  | 'unavailableHelp'
  | 'unsupported'
  | 'unsupportedHelp'
  | 'back';

function decoded(segment: string): string | null {
  try {
    const id = decodeURIComponent(segment);
    return id && id.length <= 2048 ? id : null;
  } catch {
    return null;
  }
}
const mixId = (segment: string) => {
  const id = decoded(segment);
  return id && /^[0-9a-f-]{36}$/i.test(id) ? id : null;
};
/** Job ids come from links this client wrote, so only that exact encoding is one. */
const jobId = (segment: string) => {
  const id = decoded(segment);
  return id && /^[A-Za-z0-9_.:-]{1,1024}$/.test(id) && encodeURIComponent(id) === segment
    ? id
    : null;
};
const atMusic = ({ base, path, query }: Address) =>
  musicRoute(`${base}${path}${query === null ? '' : `?${query}`}`, base);

const mixes = {
  title: 'mix.title',
  feature: 'mixes.saved',
  anyQuery: true,
  outage: 'keep',
  copy: { unavailable: 'mix.unavailable' },
} as const;
const listening = { feature: 'listening.history', anyQuery: true } as const;
const playlists = {
  title: 'playlists.title',
  feature: 'playlists.read',
  copy: {
    loading: 'playlists.loading',
    deniedHelp: 'playlists.deniedHelp',
    unavailableHelp: 'playlists.unavailableHelp',
    back: 'playlists.browseMusic',
  },
} as const;

const declarations = {
  settings: { path: 'settings', title: 'shell.settings', anyQuery: true },
  music: {
    path: 'music',
    owns: (address) => atMusic(address) !== null,
    anyQuery: true,
    returnQuery: (address) => {
      const { kind, query } = atMusic(address)!;
      const allowed =
        kind === 'search'
          ? ['q', 'musicFolderId', 'songOffset', 'artistOffset', 'albumOffset', 'returnTo']
          : ['musicFolderId'];
      return (
        [...query.keys()].every((key) => allowed.includes(key) && query.getAll(key).length === 1) &&
        (!query.has('returnTo') || parseSearchReturnTo(query, address.base) !== null)
      );
    },
    title: 'music.title',
    ownTitle: true,
    feature: 'music.browse',
    copy: { loading: 'music.loading' },
    section: 'music.all',
  },
  history: {
    ...listening,
    path: 'music/history',
    title: 'listening.history',
    section: 'listening.history',
  },
  top: { ...listening, path: 'music/top', title: 'listening.top', section: 'listening.top' },
  mixes: { ...mixes, path: 'music/mixes', section: 'mix.title' },
  mix: { ...mixes, path: 'music/mixes', id: mixId },
  curation: {
    path: 'music/curation',
    title: 'curation.title',
    feature: 'metadata.curation',
    outage: 'keep',
    copy: {
      loading: 'curation.loading',
      deniedHelp: 'curation.unavailableHelp',
      unavailable: 'curation.unavailable',
      unavailableHelp: 'curation.unavailableHelp',
    },
    section: 'curation.title',
  },
  recent: {
    path: 'music/recent',
    title: 'recent.title',
    feature: 'library.recentDownloads',
    outage: 'show',
    copy: {
      loading: 'recent.loading',
      denied: 'recent.denied',
      deniedHelp: 'recent.deniedHelp',
      unsupported: 'recent.unsupported',
      unsupportedHelp: 'recent.deniedHelp',
    },
    section: 'recent.title',
  },
  favorites: {
    path: 'music/favorites',
    title: 'favorites.title',
    feature: 'favorites.songs',
    copy: {
      loading: 'favorites.loading',
      deniedHelp: 'favorites.deniedHelp',
      unavailableHelp: 'favorites.unavailableHelp',
    },
    section: 'favorites.title',
  },
  playlists: { ...playlists, path: 'playlists' },
  playlist: { ...playlists, path: 'playlists', id: decoded, ownTitle: true },
  imports: {
    path: 'imports',
    title: 'imports.title',
    feature: 'imports.youtube',
    outage: 'keep',
    copy: {
      loading: 'imports.loading',
      denied: 'imports.denied',
      deniedHelp: 'imports.deniedHelp',
      unavailable: 'imports.unavailable',
      unavailableHelp: 'imports.unavailableHelp',
      unsupported: 'imports.unsupported',
      unsupportedHelp: 'imports.unsupportedHelp',
    },
  },
  // Not gated: these pages tell an account without editing what it can see.
  metadataJobs: { path: 'metadata-jobs', title: 'metadata.history' },
  metadataJob: { path: 'metadata-jobs', id: jobId, title: 'metadata.job' },
} as const satisfies Record<string, ScreenDeclaration>;

export type ScreenName = keyof typeof declarations;
export type SectionName = {
  [N in ScreenName]: (typeof declarations)[N] extends { section: MessageKey } ? N : never;
}[ScreenName];
const screens: Record<ScreenName, ScreenDeclaration> = declarations;
const names = Object.keys(declarations) as ScreenName[];

/** One place in the app: the screen, and which item it shows when it is a detail screen. */
export interface ScreenPlace {
  name: ScreenName;
  id?: string;
  screen: ScreenDeclaration;
}

function readAddress(location: string, base: string): Address | null {
  const mark = location.indexOf('?');
  const full = mark < 0 ? location : location.slice(0, mark);
  if (!full.startsWith(base)) return null;
  const path = full.slice(base.length).replace(/\/$/, '');
  const safe = path.split('/').every((segment) => {
    const id = decoded(segment);
    return id !== null && id !== '.' && id !== '..';
  });
  return safe ? { base, path, query: mark < 0 ? null : location.slice(mark + 1) } : null;
}
function match(address: Address): ScreenPlace | null {
  for (const name of names) {
    const screen = screens[name];
    if (address.query && !screen.anyQuery) continue;
    if (screen.owns ? screen.owns(address) : !screen.id && address.path === screen.path)
      return { name, screen };
    if (!screen.id || !address.path.startsWith(`${screen.path}/`)) continue;
    const segment = address.path.slice(screen.path.length + 1);
    const id = segment.includes('/') ? null : screen.id(segment);
    if (id !== null) return { name, id, screen };
  }
  return null;
}

/** The screen at an address, or null when the app has none there. One trailing slash is ignored. */
export function findScreen(location: string, base: string): ScreenPlace | null {
  const address = readAddress(location, base);
  return address && match(address);
}

/** The exact address of a known screen with an approved query, or null. Never anything else. */
export function restorableAddress(location: string, base: string): string | null {
  const address = readAddress(location, base);
  const place = address && match(address);
  if (!place) return null;
  if (address.query === null) return `${base}${address.path}`;
  // A second `?` would hide the rest of the query from the check below.
  return address.query && !address.query.includes('?') && place.screen.returnQuery?.(address)
    ? `${base}${address.path}?${address.query}`
    : null;
}

export type ScreenState = 'open' | 'loading' | 'denied' | 'unavailable' | 'unsupported';

/** Whether the account can use a feature now. Only the first feature read counts as loading. */
export function screenState(
  { feature }: Pick<ScreenDeclaration, 'feature'>,
  {
    capabilities,
    capabilityUnavailable,
  }: Pick<SessionState, 'capabilities' | 'capabilityUnavailable'>,
): ScreenState {
  if (!feature) return 'open';
  if (!capabilities) return capabilityUnavailable ? 'unavailable' : 'loading';
  if (!capabilities.features[feature]) return 'unsupported';
  const state = featureState(capabilities.features[feature]);
  return state === 'available' ? 'open' : state === 'unknown' ? 'unavailable' : state;
}

/** The music sections in order. "All music" stays as the way back when a section is open alone. */
export function musicSections(available: readonly FeatureKey[]) {
  return names.flatMap((name) => {
    const { section, path, feature } = screens[name];
    return section && (name === 'music' || (feature && available.includes(feature)))
      ? [{ name: name as SectionName, label: section, path }]
      : [];
  });
}
