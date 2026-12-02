export const DISCOVERY_CONTRACT_VERSION = 'discovery-read-v1';
export const DISCOVERY_PAGE_SIZES = [10, 20, 50, 100] as const;

export type DiscoveryStoriesQuery = {
  category: 'latest' | 'same-city';
  keyword?: string;
  city?: string;
  page: number;
  pageSize: typeof DISCOVERY_PAGE_SIZES[number];
};

export type DiscoveryStoryBlock = {
  id: string;
  type: 'text' | 'quote';
  title?: string;
  content: string;
  photos: Array<{
    photoId: string;
    caption: string;
    uri: string;
  }>;
};

export type DiscoveryStoryContract = {
  id: string;
  characterId?: string;
  title: string;
  author: string;
  coverUri: string;
  date: string;
  location: string;
  body: string;
  likesEnabled: boolean;
  likeCount: number;
  liked: boolean;
  isOwnStory?: boolean;
  blocks: DiscoveryStoryBlock[];
};

export type DiscoveryStoriesPage = {
  items: DiscoveryStoryContract[];
  page: number;
  pageSize: typeof DISCOVERY_PAGE_SIZES[number];
  total: number;
};

export type DiscoveryLikeState = {
  storyId: string;
  liked: boolean;
  likeCount: number;
};

export const DISCOVERY_REPORT_REASONS = {
  spam: '垃圾广告',
  inappropriate: '不当内容',
  harassment: '骚扰或攻击',
  privacy_rights: '侵犯隐私或版权',
  other: '其他',
} as const;
export type DiscoveryReportReason = keyof typeof DISCOVERY_REPORT_REASONS;
export type DiscoveryBlocksPage = {
  items: Array<{ id: string; displayName: string; createdAt: string }>;
  hasMore: boolean;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

export function isDiscoveryStoryContract(value: unknown): value is DiscoveryStoryContract {
  return isRecord(value)
    && isNonEmptyString(value.id)
    && (value.characterId === undefined || (
      typeof value.characterId === 'string'
      && ['character-blue', 'character-green', 'character-brown', 'character-red', 'character-brown-2', 'character-blue-2'].includes(value.characterId)
    ))
    && typeof value.title === 'string'
    && typeof value.author === 'string'
    && typeof value.coverUri === 'string'
    && typeof value.date === 'string'
    && Number.isFinite(Date.parse(value.date))
    && typeof value.location === 'string'
    && typeof value.body === 'string'
    && typeof value.likesEnabled === 'boolean'
    && Number.isSafeInteger(value.likeCount)
    && (value.likeCount as number) >= 0
    && typeof value.liked === 'boolean'
    && (value.isOwnStory === undefined || typeof value.isOwnStory === 'boolean')
    && Array.isArray(value.blocks)
    && value.blocks.every(block =>
      isRecord(block)
      && isNonEmptyString(block.id)
      && (block.type === 'text' || block.type === 'quote')
      && typeof block.content === 'string'
      && (block.title === undefined || typeof block.title === 'string')
      && Array.isArray(block.photos)
      && block.photos.every(photo =>
        isRecord(photo)
        && isNonEmptyString(photo.photoId)
        && typeof photo.caption === 'string'
        && isNonEmptyString(photo.uri)));
}

export function isDiscoveryBlocksPage(value: unknown): value is DiscoveryBlocksPage {
  return isRecord(value) && typeof value.hasMore === 'boolean'
    && Array.isArray(value.items) && value.items.length <= 20
    && value.items.every(row => isRecord(row) && isNonEmptyString(row.id)
      && typeof row.displayName === 'string' && typeof row.createdAt === 'string'
      && Number.isFinite(Date.parse(row.createdAt)));
}

export function isDiscoveryStoriesPage(value: unknown): value is DiscoveryStoriesPage {
  return isRecord(value)
    && Array.isArray(value.items)
    && value.items.every(isDiscoveryStoryContract)
    && Number.isSafeInteger(value.page)
    && (value.page as number) > 0
    && DISCOVERY_PAGE_SIZES.includes(value.pageSize as typeof DISCOVERY_PAGE_SIZES[number])
    && Number.isSafeInteger(value.total)
    && (value.total as number) >= 0
    && value.items.length <= (value.pageSize as number);
}

export function isDiscoveryLikeState(value: unknown): value is DiscoveryLikeState {
  return isRecord(value)
    && isNonEmptyString(value.storyId)
    && typeof value.liked === 'boolean'
    && Number.isSafeInteger(value.likeCount)
    && (value.likeCount as number) >= 0;
}
