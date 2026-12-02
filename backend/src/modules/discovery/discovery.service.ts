import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { normalizeDiscoveryCity } from '../../common/discovery-publication';
import { publishedDiscoveryStory, visibleDiscoveryStories } from '../../common/discovery-visibility';
import { PrismaService } from '../../common/prisma.service';

export const DISCOVERY_PAGE_SIZES = [10, 20, 50, 100] as const;
export const DISCOVERY_REPORT_REASONS = ['spam', 'inappropriate', 'harassment', 'privacy_rights', 'other'] as const;
const readCommitted = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted };

export type DiscoveryListQuery = {
  keyword?: string;
  page: number;
  pageSize: number;
  category: 'latest' | 'same-city';
  city?: string;
};

export class DiscoveryStoryError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid_input' | 'interaction_not_available' | 'rate_limit_exceeded',
    message: string,
  ) {
    super(message);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toStoryResponse(
  story: {
    id: string;
    ownerUserId: string;
    title: string;
    authorDisplayName: string;
    coverUri: string;
    coverPhotoId: string | null;
    sourceDiaryId: string | null;
    publicContent: Prisma.JsonValue | null;
    date: Date;
    location: string;
    body: string;
    likesEnabled: boolean;
    _count?: { likes: number };
    likes?: Array<{ ownerUserId: string }>;
  },
  ownerUserId: string,
) {
  const photoUri = (photoId: string) =>
    `/photos/discovery/${encodeURIComponent(story.id)}/photo-content?photoId=${encodeURIComponent(photoId)}`;
  const content = story.publicContent;
  const publishedBlocks = Array.isArray(content)
    ? content
    : isRecord(content) && Array.isArray(content.blocks) ? content.blocks : [];
  const characterId = isRecord(content) && typeof content.characterId === 'string'
    ? content.characterId
    : 'character-blue';
  const blocks = publishedBlocks.flatMap(block => {
    if (!isRecord(block)
      || typeof block.id !== 'string'
      || (block.type !== 'text' && block.type !== 'quote')
      || typeof block.content !== 'string') return [];
    const photos = Array.isArray(block.photos)
      ? block.photos.flatMap(photo =>
          isRecord(photo) && typeof photo.photoId === 'string' && typeof photo.caption === 'string'
            ? [{ photoId: photo.photoId, caption: photo.caption, uri: photoUri(photo.photoId) }]
            : [])
      : [];
    return [{
      id: block.id,
      type: block.type,
      ...(typeof block.title === 'string' ? { title: block.title } : {}),
      content: block.content,
      photos,
    }];
  });
  return {
    id: story.id,
    title: story.title,
    author: story.authorDisplayName,
    coverUri: story.sourceDiaryId && story.coverPhotoId
      ? photoUri(story.coverPhotoId)
      : story.coverUri,
    date: story.date.toISOString(),
    location: story.location,
    body: story.body,
    blocks,
    characterId,
    likesEnabled: story.likesEnabled,
    likeCount: story._count?.likes ?? 0,
    liked: story.likes?.some(like => like.ownerUserId === ownerUserId) ?? false,
    isOwnStory: story.ownerUserId === ownerUserId,
  };
}

@Injectable()
export class DiscoveryService {
  constructor(private readonly prisma: PrismaService) {}

  async listStories(query: DiscoveryListQuery, ownerUserId: string) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) {
      throw new DiscoveryStoryError('invalid_input', 'discovery query is invalid');
    }
    if (!Number.isSafeInteger(query.page) || query.page < 1) {
      throw new DiscoveryStoryError('invalid_input', 'page must be a positive integer');
    }
    if (!DISCOVERY_PAGE_SIZES.includes(query.pageSize as typeof DISCOVERY_PAGE_SIZES[number])) {
      throw new DiscoveryStoryError('invalid_input', 'unsupported discovery page size');
    }
    if (query.category !== 'latest' && query.category !== 'same-city') {
      throw new DiscoveryStoryError('invalid_input', 'discovery category is not available');
    }
    if (query.keyword !== undefined && typeof query.keyword !== 'string') {
      throw new DiscoveryStoryError('invalid_input', 'keyword must be a string');
    }
    const cityKey = query.category === 'same-city' ? normalizeDiscoveryCity(query.city) : '';
    if (query.category === 'same-city' && !cityKey) {
      throw new DiscoveryStoryError('invalid_input', 'a valid city is required for same-city stories');
    }

    const keyword = query.keyword?.trim();
    const where = {
      ...await visibleDiscoveryStories(this.prisma, ownerUserId),
      ...(query.category === 'same-city' ? { cityKey } : {}),
      ...(keyword
        ? {
            OR: [
              { title: { contains: keyword } },
              { location: { contains: keyword } },
              { authorDisplayName: { contains: keyword } },
            ],
          }
        : {}),
    };
    const skip = (query.page - 1) * query.pageSize;
    if (!Number.isSafeInteger(skip)) {
      throw new DiscoveryStoryError('invalid_input', 'discovery page is out of range');
    }
    const [stories, total] = await this.prisma.$transaction([
      this.prisma.discoveryStory.findMany({
        where,
        orderBy: [{ date: 'desc' }, { id: 'desc' }],
        skip,
        take: query.pageSize,
        include: {
          _count: { select: { likes: true } },
          likes: { where: { ownerUserId } },
        },
      }),
      this.prisma.discoveryStory.count({ where }),
    ]);

    return {
      items: stories.map(story => toStoryResponse(story, ownerUserId)),
      page: query.page,
      pageSize: query.pageSize,
      total,
    };
  }

  async getStory(storyId: unknown, ownerUserId: string) {
    if (typeof storyId !== 'string' || !storyId.trim()) {
      throw new DiscoveryStoryError('invalid_input', 'story ID is invalid');
    }
    const story = await this.prisma.discoveryStory.findFirst({
      where: {
        id: storyId,
        ...await visibleDiscoveryStories(this.prisma, ownerUserId),
      },
      include: {
        _count: { select: { likes: true } },
        likes: { where: { ownerUserId } },
      },
    });
    if (!story) throw new DiscoveryStoryError('not_found', 'discovery story not found');
    return toStoryResponse(story, ownerUserId);
  }

  async setLike(storyId: unknown, ownerUserId: unknown, liked: unknown) {
    if (typeof storyId !== 'string' || !storyId.trim()
      || typeof ownerUserId !== 'string' || !ownerUserId.trim()
      || typeof liked !== 'boolean') {
      throw new DiscoveryStoryError('invalid_input', 'like request is invalid');
    }
    return this.prisma.$transaction(async transaction => {
      await this.lockActor(transaction, ownerUserId);
      const [story] = await transaction.$queryRaw<Array<{ id: string; likesEnabled: boolean }>>(Prisma.sql`
        SELECT \`id\`, \`likesEnabled\`
        FROM \`DiscoveryStory\`
        WHERE \`id\` = ${storyId}
          AND \`publicationStatus\` = 'published'
          AND \`publishedAt\` IS NOT NULL
          AND \`withdrawnAt\` IS NULL
          AND \`moderationHiddenAt\` IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM \`DiscoveryBlock\` AS b
            WHERE b.\`actorId\` = ${ownerUserId} AND b.\`targetId\` = \`DiscoveryStory\`.\`ownerUserId\`
          )
        FOR UPDATE
      `);
      if (!story) throw new DiscoveryStoryError('not_found', 'discovery story not found');
      if (!story.likesEnabled) {
        throw new DiscoveryStoryError('interaction_not_available', 'likes are not enabled for this story');
      }

      if (liked) {
        await transaction.discoveryLike.upsert({
          where: { storyId_ownerUserId: { storyId, ownerUserId } },
          create: { storyId, ownerUserId },
          update: {},
        });
      } else {
        await transaction.discoveryLike.deleteMany({
          where: { storyId, ownerUserId },
        });
      }

      const [likeCount, relation] = await Promise.all([
        transaction.discoveryLike.count({ where: { storyId } }),
        transaction.discoveryLike.findUnique({
          where: { storyId_ownerUserId: { storyId, ownerUserId } },
          select: { storyId: true },
        }),
      ]);
      return {
        storyId,
        liked: relation !== null,
        likeCount,
      };
    }, readCommitted);
  }

  async report(storyId: string, actorId: string, reason: unknown) {
    if (typeof reason !== 'string' || !DISCOVERY_REPORT_REASONS.some(item => item === reason)) {
      throw new DiscoveryStoryError('invalid_input', '请选择有效的举报原因。');
    }
    return this.prisma.$transaction(async tx => {
      await this.lockActor(tx, actorId);
      const story = await this.lockPublishedStory(tx, storyId);
      if (story.ownerUserId === actorId) throw new DiscoveryStoryError('invalid_input', '不能举报自己的日记。');
      if (await tx.discoveryBlock.findUnique({ where: { actorId_targetId: { actorId, targetId: story.ownerUserId } } })) {
        throw new DiscoveryStoryError('not_found', '公开日记不存在。');
      }
      const where = { reporterId_storyId: { reporterId: actorId, storyId } };
      if (!await tx.discoveryReport.findUnique({ where })) {
        await this.consumeQuota(tx, actorId, 'report', 10);
        await tx.discoveryReport.create({ data: { reporterId: actorId, storyId, reason } });
      }
      return { received: true as const };
    }, readCommitted);
  }

  async blockAuthor(storyId: string, actorId: string) {
    return this.prisma.$transaction(async tx => {
      await this.lockActor(tx, actorId);
      const story = await this.lockPublishedStory(tx, storyId);
      const targetId = story.ownerUserId;
      if (targetId === actorId) throw new DiscoveryStoryError('invalid_input', '不能屏蔽自己。');
      const where = { actorId_targetId: { actorId, targetId } };
      if (!await tx.discoveryBlock.findUnique({ where })) {
        if (!await tx.userAccount.findUnique({ where: { id: targetId }, select: { id: true } })) {
          throw new DiscoveryStoryError('not_found', '公开日记不存在。');
        }
        await this.consumeQuota(tx, actorId, 'block', 30);
        await tx.discoveryBlock.create({ data: { actorId, targetId, displayName: story.authorDisplayName } });
      }
      return { blocked: true as const };
    }, readCommitted);
  }

  async listBlocks(actorId: string, page: number) {
    const pageSize = 20;
    const rows = await this.prisma.discoveryBlock.findMany({
      where: { actorId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize + 1,
      select: { id: true, displayName: true, createdAt: true },
    });
    return { items: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
  }

  async unblock(blockId: string, actorId: string) {
    await this.prisma.$transaction(async tx => {
      await this.lockActor(tx, actorId);
      await tx.discoveryBlock.deleteMany({ where: { id: blockId, actorId } });
    }, readCommitted);
    return { blocked: false as const };
  }

  private async lockActor(tx: Prisma.TransactionClient, actorId: string) {
    const [account] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM UserAccount WHERE id = ${actorId} FOR UPDATE
    `;
    if (!account) throw new DiscoveryStoryError('not_found', '账号已不可用。');
  }

  private async lockPublishedStory(tx: Prisma.TransactionClient, storyId: string) {
    await tx.$queryRaw`SELECT id FROM DiscoveryStory WHERE id = ${storyId} FOR UPDATE`;
    const story = await tx.discoveryStory.findFirst({
      where: { id: storyId, ...publishedDiscoveryStory },
      select: { ownerUserId: true, authorDisplayName: true },
    });
    if (!story) throw new DiscoveryStoryError('not_found', '公开日记不存在。');
    return story;
  }

  private async consumeQuota(tx: Prisma.TransactionClient, actorId: string, action: string, limit: number) {
    const id = `discovery:${action}:${actorId}`;
    const now = Date.now();
    const current = await tx.authRateLimit.findUnique({ where: { id } });
    if (!current || current.expiresAt.getTime() <= now) {
      const data = { count: 1, expiresAt: new Date(now + 3_600_000) };
      await tx.authRateLimit.upsert({ where: { id }, update: data, create: { id, ...data } });
    } else {
      if (current.count >= limit) throw new DiscoveryStoryError('rate_limit_exceeded', '操作过于频繁，请稍后重试。');
      await tx.authRateLimit.update({ where: { id }, data: { count: { increment: 1 } } });
    }
  }
}
