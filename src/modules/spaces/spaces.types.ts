export const MAX_OWNED_SPACES = 5;
export const MAX_JOINED_OTHER_SPACES = 5;
export const MAX_TOTAL_USER_SPACES =
  MAX_OWNED_SPACES + MAX_JOINED_OTHER_SPACES;

export interface SpaceSummary {
  id: string;
  name: string;
}

export interface SpaceItem {
  id: string;
  name: string;
  description: string;
  creatorId: string | null;
  memberCount: number;
  isMember: boolean;
  createdAt: string;
}

export interface PaginatedSpaces {
  items: SpaceItem[];
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}
