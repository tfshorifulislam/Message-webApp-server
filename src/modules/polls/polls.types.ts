export const POLL_ALLOWED_DURATIONS_HOURS = [1, 24, 72, 168] as const;
export type PollDurationHours = (typeof POLL_ALLOWED_DURATIONS_HOURS)[number];

export const MAX_POLL_QUESTION_LENGTH = 200;
export const MAX_POLL_OPTION_LENGTH = 80;
export const MIN_POLL_OPTIONS = 2;
export const MAX_POLL_OPTIONS = 4;

export interface PollOptionData {
  id: string;
  text: string;
  position: number;
  voteCount: number;
  percentage: number;
}

export interface PollData {
  id: string;
  statusId: string;
  userId: string;
  question: string;
  options: PollOptionData[];
  totalVotes: number;
  expiresAt: string;
  isClosed: boolean;
  isExpired: boolean;
  closedAt: string | null;
  createdAt: string;
  hasVoted: boolean;
  userVotedOptionId: string | null;
}

export interface PollResultsData {
  pollId: string;
  statusId: string;
  question: string;
  options: PollOptionData[];
  totalVotes: number;
  expiresAt: string;
  isClosed: boolean;
  isExpired: boolean;
  closedAt: string | null;
  hasVoted: boolean;
  userVotedOptionId: string | null;
}
