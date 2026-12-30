export const MAX_USER_SPACES = 5;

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
