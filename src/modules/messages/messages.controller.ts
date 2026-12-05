import { Request, Response } from "express";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  deleteMessage,
  editMessage,
  getConversationMessages,
  getVoiceRecordingForUser,
  markConversationAsRead,
  markMessageAsRead,
  normalizeVoiceWaveform,
  sendMessage,
  sendVoiceMessage,
} from "./messages.service";

export const getMessagesHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 30);

  const result = await getConversationMessages(
    conversationId,
    authUser.id,
    page,
    limit
  );

  res.status(200).json({
    success: true,
    data: result.items,
    pagination: result.pagination,
  });
});

export const sendMessageHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const message = await sendMessage(conversationId, authUser.id, req.body);

  res.status(201).json({
    success: true,
    data: message,
  });
});

export const editMessageHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const messageId = String(req.params.messageId);
  const updated = await editMessage(messageId, authUser.id, req.body.content);

  res.status(200).json({
    success: true,
    data: updated,
  });
});

export const deleteMessageHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const messageId = String(req.params.messageId);
  const deleted = await deleteMessage(messageId, authUser.id);

  res.status(200).json({
    success: true,
    data: deleted,
  });
});

export const markMessageReadHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const messageId = String(req.params.messageId);
  const result = await markMessageAsRead(messageId, authUser.id);

  res.status(200).json({
    success: true,
    data: result,
  });
});

export const markConversationReadHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);
    const result = await markConversationAsRead(conversationId, authUser.id);

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const sendVoiceMessageHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);
    const audioBuffer = Buffer.isBuffer(req.body)
      ? req.body
      : Buffer.alloc(0);
    const durationMs = Number(req.query.durationMs ?? 0);
    const waveform = normalizeVoiceWaveform(req.query.waveform);
    const replyToId =
      typeof req.query.replyToId === "string" && req.query.replyToId.length > 0
        ? req.query.replyToId
        : undefined;

    const message = await sendVoiceMessage(conversationId, authUser.id, {
      audioBuffer,
      mimeType: String(req.headers["content-type"] || "audio/webm"),
      durationMs,
      waveform,
      replyToId,
    });

    res.status(201).json({
      success: true,
      data: message,
    });
  }
);

export const streamVoiceMessageHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const voiceId = String(req.params.voiceId);
    const recording = await getVoiceRecordingForUser(voiceId, authUser.id);
    const totalLength = recording.audioData.length;

    res.setHeader("Content-Type", recording.mimeType);
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");

    const rangeHeader = req.headers.range;
    if (rangeHeader && typeof rangeHeader === "string") {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
      if (!match) {
        res.status(416).setHeader("Content-Range", `bytes */${totalLength}`).end();
        return;
      }

      const rawStart = match[1];
      const rawEnd = match[2];
      let start = rawStart ? Number.parseInt(rawStart, 10) : 0;
      let end = rawEnd ? Number.parseInt(rawEnd, 10) : totalLength - 1;

      if (!rawStart && rawEnd) {
        const suffixLength = Number.parseInt(rawEnd, 10);
        start = Math.max(0, totalLength - suffixLength);
        end = totalLength - 1;
      }

      if (
        Number.isNaN(start) ||
        Number.isNaN(end) ||
        start < 0 ||
        start >= totalLength ||
        end < start
      ) {
        res.status(416).setHeader("Content-Range", `bytes */${totalLength}`).end();
        return;
      }

      end = Math.min(end, totalLength - 1);
      const chunk = recording.audioData.subarray(start, end + 1);
      res
        .status(206)
        .setHeader("Content-Range", `bytes ${start}-${end}/${totalLength}`)
        .setHeader("Content-Length", String(chunk.length))
        .send(chunk);
      return;
    }

    res.status(200).setHeader("Content-Length", String(totalLength)).send(recording.audioData);
  }
);
