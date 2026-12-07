export type MusicLanguage = "Bangla" | "Hindi" | "English";

export interface MusicTrack {
  id: string;
  title: string;
  artist: string;
  language: MusicLanguage;
  genre: string;
  mood: string;
  durationSeconds: number;
  audioUrl: string;
  coverImageUrl: string | null;
  licenseType: string;
  source: string;
  isTrending: boolean;
  playCount: number;
}

export interface PaginatedMusicTracks {
  items: MusicTrack[];
  filters: {
    genres: string[];
    moods: string[];
  };
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
