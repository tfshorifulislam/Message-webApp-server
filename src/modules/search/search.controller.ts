import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  getPostsByHashtag,
  unifiedSearch,
  type SearchTabType,
} from "./search.service";

export const unifiedSearchHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const q = String(req.query.q ?? "");
    const type = String(req.query.type ?? "top") as SearchTabType;
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 20);

    const result = await unifiedSearch(authUser.id, { q, type, page, limit });
    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const getHashtagPostsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const tag = String(req.params.tag ?? "");
    const page = Number(req.query.page ?? 1);
    const limit = Number(req.query.limit ?? 20);

    const result = await getPostsByHashtag(authUser.id, tag, page, limit);
    res.status(200).json({
      success: true,
      data: {
        hashtag: result.hashtag,
        items: result.items,
      },
      pagination: result.pagination,
    });
  }
);
