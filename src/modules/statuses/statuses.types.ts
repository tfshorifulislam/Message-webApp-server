export type StatusType = "text" | "image" | "video" | "audio" | "poll";

export type StatusVisibility = "public";

export interface StatusAuthor {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
  /** Effective Verified Profile status (paid subscription active). */
  isVerified?: boolean;
  verifiedUntil?: string | null;
}

export interface PostMention {
  id: string;
  username: string;
}

export interface PostRepostInfo {
  id: string;
  user: {
    id: string;
    name: string;
    username: string;
    avatarUrl: string | null;
  };
  quoteText: string | null;
  createdAt: string;
}

export interface StatusItem {
  id: string;
  userId: string;
  type: StatusType;
  textContent: string | null;
  backgroundColor: string | null;
  imageUrl: string | null;
  imageMimeType: string | null;
  imageByteSize: number | null;
  videoUrl: string | null;
  videoPreviewUrl?: string | null;
  videoMimeType: string | null;
  videoByteSize: number | null;
  videoDurationSeconds: number | null;
  videoWidth: number | null;
  videoHeight: number | null;
  audioUrl: string | null;
  audioMimeType: string | null;
  audioByteSize: number | null;
  audioDurationSeconds: number | null;
  audioWaveform: number[] | null;
  visibility: StatusVisibility;
  expiresAt: string | null;
  createdAt: string;
  reactionCount: number;
  commentCount: number;
  reactedByMe: boolean;
  savedByMe?: boolean;
  repostCount?: number;
  repostedByMe?: boolean;
  repost?: PostRepostInfo | null;
  author: StatusAuthor;
  mentionedUsers?: PostMention[];
  poll?: import("../polls/polls.types").PollData | null;
  space?: import("../spaces/spaces.types").SpaceSummary | null;
}

export const MAX_DAILY_POST_EDITS = 5;
export const MAX_DAILY_POST_SAVES = 10;
export const MAX_DAILY_POST_REPOSTS = 15;
export const MAX_DAILY_POST_QUOTE_REPOSTS = 15;

export interface PostSaveQuota {
  limit: number;
  used: number;
  remaining: number;
}

export interface PostRepostQuota {
  limit: number;
  used: number;
  remaining: number;
}

export interface PostEditQuota {
  limit: number;
  used: number;
  remaining: number;
}

export function computePostEditQuota(
  postEditDate: string | null | undefined,
  postEditCount: number | null | undefined,
  todayDhaka: string
): PostEditQuota {
  const used =
    postEditDate === todayDhaka
      ? Math.max(0, Number(postEditCount ?? 0))
      : 0;
  return {
    limit: MAX_DAILY_POST_EDITS,
    used,
    remaining: Math.max(0, MAX_DAILY_POST_EDITS - used),
  };
}

export interface PaginatedStatuses {
  items: StatusItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface B2StatusUploadAuth {
  uploadUrl: string;
  folder: string;
  publicId: string;
  uploadToken: string;
  publicUrl: string;
}

export interface B2VideoPreviewUploadAuth {
  uploadUrl: string;
  publicId: string;
  objectKey: string;
  uploadToken: string;
  contentType: "image/webp";
  maxBytes: number;
}

export type B2VideoStatusUploadAuth = B2StatusUploadAuth & {
  preview?: B2VideoPreviewUploadAuth;
};
export type B2AudioStatusUploadAuth = B2StatusUploadAuth;
