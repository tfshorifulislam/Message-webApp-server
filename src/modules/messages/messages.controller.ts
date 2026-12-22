import { Request, Response } from "express";
import { pipeline } from "stream/promises";
import { getAuthenticatedUser } from "../../types/auth";
import { asyncHandler } from "../../utils/async-handler";
import {
  authorizeDirectAttachmentUpload,
  deleteMessage,
  editMessage,
  finalizeDirectAttachmentUpload,
  forwardMessage,
  getAttachmentForUser,
  getConversationMessages,
  getVoiceRecordingForUser,
  listStarredMessages,
  markConversationAsRead,
  markMessageAsRead,
  normalizeVoiceWaveform,
  removeMessageReaction,
  sendAttachmentMessage,
  sendMessage,
  sendVoiceMessage,
  setMessagePinned,
  starMessage,
  toggleMessageReaction,
  uploadAttachmentForMessage,
} from "./messages.service";

export const getMessagesHandler = asyncHandler(async (req: Request, res: Response) => {
  const authUser = getAuthenticatedUser(req);
  const conversationId = String(req.params.conversationId);
  const page = Number(req.query.page ?? 1);
  const limit = Number(req.query.limit ?? 10);
  const before =
    typeof req.query.before === "string" && req.query.before.length > 0
      ? req.query.before
      : null;

  const result = await getConversationMessages(
    conversationId,
    authUser.id,
    page,
    limit,
    before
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
  const updated = await editMessage(messageId, authUser.id, req.body.content, {
    isEncrypted: req.body.isEncrypted,
    encryptionVersion: req.body.encryptionVersion,
    senderDeviceId: req.body.senderDeviceId,
    encryptedEnvelopes: req.body.encryptedEnvelopes,
  });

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
      const clientMessageId =
        typeof req.query.clientMessageId === "string" &&
        req.query.clientMessageId.length > 0
          ? req.query.clientMessageId
          : undefined;
  
      const message = await sendVoiceMessage(conversationId, authUser.id, {
        audioBuffer,
        mimeType: String(req.headers["content-type"] || "audio/webm"),
        durationMs,
        waveform,
        replyToId,
        clientMessageId,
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

export const uploadAttachmentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);
    const fileBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const fileName = String(req.query.fileName || "attachment");

    const result = await uploadAttachmentForMessage(conversationId, authUser.id, {
      fileBuffer,
      fileName,
      mimeType: String(req.headers["content-type"] || "application/octet-stream"),
    });

    res.status(201).json({
      success: true,
      data: result,
    });
  }
);

export const authorizeDirectAttachmentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);

    const result = await authorizeDirectAttachmentUpload(conversationId, authUser.id, {
      fileName: String(req.body.fileName),
      mimeType: String(req.body.mimeType),
      byteSize: Number(req.body.byteSize),
    });

    res.status(200).json({
      success: true,
      data: result,
    });
  }
);

export const finalizeDirectAttachmentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);

    const result = await finalizeDirectAttachmentUpload(conversationId, authUser.id, {
      uploadToken: String(req.body.uploadToken),
      publicId: String(req.body.publicId),
      secureUrl: String(req.body.secureUrl),
      bytes: Number(req.body.bytes),
      fileName: String(req.body.fileName),
      mimeType: String(req.body.mimeType),
    });

    res.status(201).json({
      success: true,
      data: result,
    });
  }
);

export const sendAttachmentMessageHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const conversationId = String(req.params.conversationId);
    const fileBuffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const fileName = String(req.query.fileName || "attachment");
      const replyToId =
        typeof req.query.replyToId === "string" && req.query.replyToId.length > 0
          ? req.query.replyToId
          : undefined;
      const clientMessageId =
        typeof req.query.clientMessageId === "string" &&
        req.query.clientMessageId.length > 0
          ? req.query.clientMessageId
          : undefined;
  
      const message = await sendAttachmentMessage(conversationId, authUser.id, {
        fileBuffer,
        fileName,
        mimeType: String(req.headers["content-type"] || "application/octet-stream"),
        replyToId,
        clientMessageId,
      });

    res.status(201).json({
      success: true,
      data: message,
    });
  }
);

export const downloadAttachmentHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const attachmentId = String(req.params.attachmentId);
    const forceDownload =
      req.query.download === "1" || req.query.download === "true";
    const attachment = await getAttachmentForUser(attachmentId, authUser.id);

    res.setHeader("Content-Type", attachment.mimeType);
    if (attachment.contentLength) {
      res.setHeader("Content-Length", String(attachment.contentLength));
    }
    res.setHeader(
      "Content-Disposition",
      `${forceDownload ? "attachment" : "inline"}; filename="${encodeURIComponent(
        attachment.fileName
      )}"`
    );
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.status(200);
    try {
      // Streamed (not buffered) so large attachments stay under platform
      // response-size limits and are not held fully in memory.
      await pipeline(attachment.body, res);
    } catch {
      res.destroy();
    }
  }
);


export const toggleReactionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const messageId = String(req.params.messageId);
    const result = await toggleMessageReaction(
      messageId,
      authUser.id,
      String(req.body.emoji)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const removeReactionHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const messageId = String(req.params.messageId);
    const result = await removeMessageReaction(
      messageId,
      authUser.id,
      String(req.body.emoji)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const pinMessageHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const messageId = String(req.params.messageId);
    const result = await setMessagePinned(
      messageId,
      authUser.id,
      Boolean(req.body.pinned)
    );
    res.status(200).json({ success: true, data: result });
  }
);

export const starMessageHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const messageId = String(req.params.messageId);
    const result = await starMessage(messageId, authUser.id, true);
    res.status(200).json({ success: true, data: result });
  }
);

export const unstarMessageHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const messageId = String(req.params.messageId);
    const result = await starMessage(messageId, authUser.id, false);
    res.status(200).json({ success: true, data: result });
  }
);

export const listStarredMessagesHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const items = await listStarredMessages(authUser.id);
    res.status(200).json({ success: true, data: items });
  }
);

export const forwardMessageHandler = asyncHandler(
  async (req: Request, res: Response) => {
    const authUser = getAuthenticatedUser(req);
    const messageId = String(req.params.messageId);
    const items = await forwardMessage(
      messageId,
      authUser.id,
      req.body.conversationIds
    );
    res.status(201).json({ success: true, data: items });
  }
);
