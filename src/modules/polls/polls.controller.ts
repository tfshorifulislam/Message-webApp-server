import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  closePoll,
  createPoll,
  getPollById,
  getPollResults,
  voteOnPoll,
} from "./polls.service";
import type { PollDurationHours } from "./polls.types";

export const createPollHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const { question, options, durationHours, spaceId } = req.body as {
      question: string;
      options: string[];
      durationHours: PollDurationHours;
      spaceId?: string | null;
    };

    const statusItem = await createPoll(authUser.id, {
      question,
      options,
      durationHours,
      spaceId,
    });
    res.status(201).json({ success: true, data: statusItem });
  }
);

export const getPollByIdHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const pollId = String(req.params.pollId);
    const poll = await getPollById(pollId, authUser.id);
    res.json({ success: true, data: poll });
  }
);

export const getPollResultsHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const pollId = String(req.params.pollId);
    const results = await getPollResults(pollId, authUser.id);
    res.json({ success: true, data: results });
  }
);

export const voteOnPollHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const pollId = String(req.params.pollId);
    const { optionId } = req.body as { optionId: string };
    const poll = await voteOnPoll(pollId, authUser.id, optionId);
    res.json({ success: true, data: poll });
  }
);

export const closePollHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const pollId = String(req.params.pollId);
    const poll = await closePoll(pollId, authUser.id);
    res.json({ success: true, data: poll });
  }
);
