import type { Prisma } from '@prisma/client';

export const publishedDiscoveryStory = {
  publicationStatus: 'published',
  publishedAt: { not: null },
  withdrawnAt: null,
  moderationHiddenAt: null,
} satisfies Prisma.DiscoveryStoryWhereInput;

export async function visibleDiscoveryStories(
  db: Pick<Prisma.TransactionClient, 'discoveryBlock'>,
  viewerId: string,
): Promise<Prisma.DiscoveryStoryWhereInput> {
  const blocked = await db.discoveryBlock.findMany({ where: { actorId: viewerId }, select: { targetId: true } });
  return {
    ...publishedDiscoveryStory,
    ...(blocked.length ? { ownerUserId: { notIn: blocked.map(row => row.targetId) } } : {}),
  };
}
