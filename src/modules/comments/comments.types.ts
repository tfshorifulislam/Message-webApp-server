export type PostCommentType = "text" | "audio";

export interface PostCommentAuthor {
  id: string;
  name: string;
  username: string;
  avatarUrl: string | null;
  isVerified?: boolean;
  verifiedUntil?: string | null;
}

export interface PostCommentMention {
  id: string;
  username: string;
}

export interface PostCommentItem {
  id: string;
  postId: string;
  parentCommentId: string | null;
  rootCommentId: string;
  /** 0 for top-level comments; parent depth + 1 for replies (max 9). */
  depth: number;
  type: PostCommentType;
  /** Empty string for soft-deleted placeholder comments or audio-only voice comments. */
  content: string;
  audioUrl: string | null;
  audioMimeType: string | null;
  audioByteSize: number | null;
  audioDurationSeconds: number | null;
  audioWaveform: number[] | null;
  isDeleted: boolean;
  author: PostCommentAuthor | null;
  mentionedUsers: PostCommentMention[];
  /** Number of visible direct replies (active, or deleted placeholders with active descendants). */
  replyCount: number;
  isMine: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePostCommentInput {
  content: string;
  parentCommentId?: string;
}

export interface AuthorizeVoiceCommentInput {
  fileName: string;
  mimeType: string;
  byteSize: number;
  durationSeconds: number;
  parentCommentId?: string;
}

export interface AuthorizeVoiceCommentResult {
  uploadUrl: string;
  folder: string;
  publicId: string;
  uploadToken: string;
  publicUrl: string;
}

export interface CreateVoiceCommentInput {
  uploadToken: string;
  publicId: string;
  secureUrl: string;
  bytes: number;
  durationSeconds: number;
  mimeType: string;
  fileName?: string;
  waveform?: number[];
  parentCommentId?: string;
}

export interface CreatePostCommentResult {
  comment: PostCommentItem;
  /** Durable active-comment count for the post after this create. */
  commentCount: number;
}

export interface ListPostCommentsResult {
  items: PostCommentItem[];
  /** Durable active-comment count for the post (includes replies). */
  commentCount: number;
  pagination: {
    page: number;
    limit: number;
    /** Visible top-level comments (incl. deleted placeholders). */
    total: number;
    totalPages: number;
  };
}

export interface ListPostCommentRepliesResult {
  items: PostCommentItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

export interface UpdatePostCommentResult {
  comment: PostCommentItem;
  commentCount: number;
}

export interface DeletePostCommentResult {
  postId: string;
  commentId: string;
  commentCount: number;
  isDeleted: true;
}
