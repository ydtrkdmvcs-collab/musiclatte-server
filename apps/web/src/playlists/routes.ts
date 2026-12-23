export type PlaylistRoute = { kind: 'list' } | { kind: 'detail'; id: string };

export function playlistHref(base: string, id?: string): string {
  return id === undefined ? `${base}playlists` : `${base}playlists/${encodeURIComponent(id)}`;
}
