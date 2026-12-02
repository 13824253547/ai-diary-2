import type { ApiRequestOptions } from '../services/api-client';
import type {
  DiscoveryBlocksPage,
  DiscoveryReportReason,
  DiscoveryLikeState,
  DiscoveryStoriesPage,
  DiscoveryStoriesQuery,
  DiscoveryStoryContract,
} from '../contracts/discovery-contract';

export type DiscoveryRepositoryErrorCode =
  | 'permission_denied'
  | 'account_session_invalid'
  | 'timeout'
  | 'cancelled'
  | 'not_found'
  | 'invalid_input'
  | 'interaction_not_available'
  | 'rate_limit_exceeded'
  | 'provider_failed';

export class DiscoveryRepositoryError extends Error {
  constructor(
    readonly code: DiscoveryRepositoryErrorCode,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'DiscoveryRepositoryError';
  }
}

export interface DiscoveryRepository {
  listStories(query: DiscoveryStoriesQuery, options?: ApiRequestOptions): Promise<DiscoveryStoriesPage>;
  getStory(storyId: string, options?: ApiRequestOptions): Promise<DiscoveryStoryContract>;
  setLike(storyId: string, liked: boolean, options?: ApiRequestOptions): Promise<DiscoveryLikeState>;
  report(storyId: string, reason: DiscoveryReportReason, options?: ApiRequestOptions): Promise<{ received: true }>;
  blockAuthor(storyId: string, options?: ApiRequestOptions): Promise<{ blocked: true }>;
  listBlocks(page: number, options?: ApiRequestOptions): Promise<DiscoveryBlocksPage>;
  unblock(blockId: string, options?: ApiRequestOptions): Promise<{ blocked: false }>;
}
