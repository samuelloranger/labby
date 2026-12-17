import type { JellyfinSession } from '../types';

// Emby and Jellyfin expose the same /Sessions payload shape; only the auth
// header, error labels and image-proxy prefix differ between the two clients.
// `posterPrefix` is that proxy prefix (e.g. `/api/emby/image/`).
export function normalizeMediaSessions(
  raw: Record<string, unknown>[],
  posterPrefix: string,
): JellyfinSession[] {
  const sessions: JellyfinSession[] = [];

  for (const s of raw) {
    const nowPlaying = s.NowPlayingItem as Record<string, unknown> | undefined;
    if (!nowPlaying) continue;

    const playState = (s.PlayState ?? {}) as Record<string, unknown>;
    const position = Number(playState.PositionTicks ?? 0);
    const duration = Number(nowPlaying.RunTimeTicks ?? 0);
    const progress = duration > 0 ? Math.round((position / duration) * 100) : 0;

    const transcode = Boolean(s.TranscodingInfo);
    const videoStream = ((nowPlaying.MediaStreams as Record<string, unknown>[]) ?? []).find(
      (m) => m.Type === 'Video',
    );
    const height = videoStream?.Height;
    const quality = height ? `${height}p` : 'unknown';

    const year = nowPlaying.ProductionYear ? String(nowPlaying.ProductionYear) : '';
    const series = nowPlaying.SeriesName ? String(nowPlaying.SeriesName) : '';
    const episode =
      nowPlaying.IndexNumber != null && nowPlaying.ParentIndexNumber != null
        ? `S${String(nowPlaying.ParentIndexNumber).padStart(2, '0')}E${String(nowPlaying.IndexNumber).padStart(2, '0')}`
        : '';
    const title = series
      ? `${series} — ${episode || String(nowPlaying.Name ?? 'Unknown')}`
      : String(nowPlaying.Name ?? 'Unknown');

    sessions.push({
      id: String(s.Id ?? crypto.randomUUID()),
      title,
      subtitle: [year, quality, transcode ? 'transcode' : 'direct play']
        .filter(Boolean)
        .join(' · '),
      user: String((s.UserName as string) ?? 'unknown'),
      device: String((s.Client as string) ?? (s.DeviceName as string) ?? 'unknown'),
      progress,
      // Route through the backend proxy so the API key never reaches the browser.
      posterUrl: nowPlaying.Id
        ? `${posterPrefix}${encodeURIComponent(String(nowPlaying.Id))}`
        : undefined,
      isTranscoding: transcode,
    });
  }

  return sessions;
}
