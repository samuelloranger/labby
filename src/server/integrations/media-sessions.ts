import { z } from 'zod';
import type { JellyfinSession } from '../types';
import { num, text } from './http';

// Emby and Jellyfin expose the same /Sessions payload shape; only the auth
// header, error labels and image-proxy prefix differ between the two clients.
// `posterPrefix` is that proxy prefix (e.g. `/api/emby/image/`).
export const SessionsSchema = z.array(
  z.object({
    Id: z.string(),
    UserName: text,
    Client: text,
    DeviceName: text,
    TranscodingInfo: z.unknown().optional(),
    PlayState: z.object({ PositionTicks: num }).nullish(),
    NowPlayingItem: z
      .object({
        Id: text,
        Name: text,
        SeriesName: text,
        ProductionYear: num,
        IndexNumber: num,
        ParentIndexNumber: num,
        RunTimeTicks: num,
        MediaStreams: z.array(z.object({ Type: text, Height: num })).nullish(),
      })
      .nullish(),
  }),
);

export function normalizeMediaSessions(
  raw: z.output<typeof SessionsSchema>,
  posterPrefix: string,
): JellyfinSession[] {
  const sessions: JellyfinSession[] = [];

  for (const s of raw) {
    const nowPlaying = s.NowPlayingItem;
    if (!nowPlaying) continue;

    const position = s.PlayState?.PositionTicks ?? 0;
    const duration = nowPlaying.RunTimeTicks ?? 0;
    const progress = duration > 0 ? Math.round((position / duration) * 100) : 0;

    const transcode = Boolean(s.TranscodingInfo);
    const videoStream = nowPlaying.MediaStreams?.find((m) => m.Type === 'Video');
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
      id: s.Id,
      title,
      subtitle: [year, quality, transcode ? 'transcode' : 'direct play']
        .filter(Boolean)
        .join(' · '),
      user: s.UserName ?? 'unknown',
      device: s.Client ?? s.DeviceName ?? 'unknown',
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
