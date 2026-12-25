import { query } from "../../config/database";
import { AppError } from "../../utils/app-error";
import {
  MusicLanguage,
  MusicTrack,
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
