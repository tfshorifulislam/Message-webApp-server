import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import { MusicLanguage } from "./music.types";
import { getMusicTrackById, listMusicTracks } from "./music.service";

export const listMusicTracksHandler = asyncHandler(
  async (req: Request, res: Response) => {
    getAuthenticatedUser(req);
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const language =
      typeof req.query.language === "string" && req.query.language.length > 0
        ? (req.query.language as MusicLanguage)
        : undefined;
    const genre =
      typeof req.query.genre === "string" && req.query.genre.length > 0
        ? req.query.genre
        : undefined;
    const mood =
      typeof req.query.mood === "string" && req.query.mood.length > 0
        ? req.query.mood
        : undefined;
    const trending = String(req.query.trending) === "true";
    const page = Number(req.query.page || 1);
    const limit = Number(req.query.limit || 24);

    const result = await listMusicTracks({
      q,
      language,
      genre,
      mood,
      trending,
      page,
      limit,
    });

    res.status(200).json({
      success: true,
      data: result.items,
      filters: result.filters,
      pagination: result.pagination,
    });
  }
);

export const getMusicTrackByIdHandler = asyncHandler(
  async (req: Request, res: Response) => {
    getAuthenticatedUser(req);
    const track = await getMusicTrackById(String(req.params.trackId));
    res.status(200).json({
      success: true,
      data: track,
    });
  }
);
