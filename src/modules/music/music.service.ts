import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  MusicLanguage,
  MusicTrack,
  PaginatedMusicTracks,
} from "./music.types";

interface MusicTrackRow {
  id: string;
  title: string;
  artist: string;
  language: MusicLanguage;
  genre: string;
  mood: string;
  duration_seconds: number;
  audio_url: string;
  cover_image_url: string | null;
  license_type: string;
  source: string;
  is_trending: boolean;
  play_count: number;
}

export function mapMusicTrackRow(row: MusicTrackRow): MusicTrack {
  return {
    id: row.id,
    title: row.title,
    artist: row.artist,
    language: row.language,
    genre: row.genre,
    mood: row.mood,
    durationSeconds: Number(row.duration_seconds),
    audioUrl: row.audio_url,
    coverImageUrl: row.cover_image_url,
    licenseType: row.license_type,
    source: row.source,
    isTrending: Boolean(row.is_trending),
    playCount: Number(row.play_count ?? 0),
  };
}

export async function listMusicTracks(options: {
  q?: string;
  language?: MusicLanguage;
  genre?: string;
  mood?: string;
  trending?: boolean;
  page: number;
  limit: number;
}): Promise<PaginatedMusicTracks> {
  const { q, language, genre, mood, trending, page, limit } = options;
  const offset = (page - 1) * limit;

  const conditions = ["is_active = TRUE"];
  const params: unknown[] = [];

  if (q && q.trim()) {
    const pattern = `%${q.trim()}%`;
    const pIdx = params.push(pattern);
    conditions.push(`(title ILIKE $${pIdx} OR artist ILIKE $${pIdx})`);
  }
  if (language) {
    conditions.push(`language = $${params.push(language)}`);
  }
  if (genre) {
    conditions.push(`LOWER(genre) = LOWER($${params.push(genre)})`);
  }
  if (mood) {
    conditions.push(`LOWER(mood) = LOWER($${params.push(mood)})`);
  }
  if (trending) {
    conditions.push("is_trending = TRUE");
  }

  const whereClause = conditions.join(" AND ");
  const countRes = await query<{ total: string }>(
    `SELECT COUNT(*)::text AS total FROM music_tracks WHERE ${whereClause}`,
    params
  );
  const total = Number(countRes.rows[0]?.total || 0);
  const totalPages = Math.max(1, Math.ceil(total / limit));

  const listParams = [...params];
  const limitParam = `$${listParams.push(limit)}`;
  const offsetParam = `$${listParams.push(offset)}`;

  const [rowsRes, metaRes] = await Promise.all([
    query<MusicTrackRow>(
      `SELECT id, title, artist, language, genre, mood, duration_seconds,
              audio_url, cover_image_url, license_type, source, is_trending, play_count
       FROM music_tracks
       WHERE ${whereClause}
       ORDER BY is_trending DESC, play_count DESC, created_at DESC
       LIMIT ${limitParam} OFFSET ${offsetParam}`,
      listParams
    ),
    query<{ genres: string[] | null; moods: string[] | null }>(
      `SELECT
         ARRAY(SELECT DISTINCT genre FROM music_tracks WHERE is_active = TRUE ORDER BY genre) AS genres,
         ARRAY(SELECT DISTINCT mood FROM music_tracks WHERE is_active = TRUE ORDER BY mood) AS moods`
    ),
  ]);

  return {
    items: rowsRes.rows.map(mapMusicTrackRow),
    filters: {
      genres: metaRes.rows[0]?.genres ?? [],
      moods: metaRes.rows[0]?.moods ?? [],
    },
    pagination: {
      page,
      limit,
      total,
      totalPages,
    },
  };
}

export async function getMusicTrackById(trackId: string): Promise<MusicTrack> {
  const res = await query<MusicTrackRow>(
    `SELECT id, title, artist, language, genre, mood, duration_seconds,
            audio_url, cover_image_url, license_type, source, is_trending, play_count
     FROM music_tracks
     WHERE id = $1 AND is_active = TRUE`,
    [trackId]
  );

  if (!res.rows[0]) {
    throw new AppError("Music track not found", 404, "MUSIC_TRACK_NOT_FOUND");
  }

  return mapMusicTrackRow(res.rows[0]);
}

export async function incrementMusicTrackPlayCount(trackId: string): Promise<void> {
  await query(
    `UPDATE music_tracks SET play_count = play_count + 1 WHERE id = $1`,
    [trackId]
  );
}
