import { Prisma, PrismaClient } from '@prisma/client';
import { publishedDiscoveryStory } from '../common/discovery-visibility';

const metadata = {
  id: true, storyId: true, reason: true, createdAt: true, resolution: true,
  resolvedAt: true, resolvedBy: true, mailState: true, mailAttempts: true,
} satisfies Prisma.DiscoveryReportSelect;

export async function moderateDiscovery(prisma: PrismaClient, action: string, id?: string, operator?: string) {
  if (action === 'list') {
    const page = Number(id ?? 1);
    if (!Number.isSafeInteger(page) || page < 1 || page > 1_000_000) throw new Error('Invalid list page.');
    const rows = await prisma.discoveryReport.findMany({
      select: metadata, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], skip: (page - 1) * 100, take: 101,
      where: { OR: [{ resolution: null }, { mailState: 'failed' }] },
    });
    return { items: rows.slice(0, 100), hasMore: rows.length > 100 };
  }
  if (!id || id.length > 191) throw new Error('A valid report ID is required.');
  if (action === 'show') {
    const report = await prisma.discoveryReport.findUnique({ where: { id }, select: metadata });
    if (!report) throw new Error('Report not found.');
    const publicStory = await prisma.discoveryStory.findFirst({
      where: { id: report.storyId, ...publishedDiscoveryStory },
      select: { title: true, publicContent: true, body: true },
    });
    return { ...report, publicStory };
  }
  if (!operator || !/^[\w.@-]{1,80}$/u.test(operator)) throw new Error('Set MODERATION_OPERATOR before making changes.');
  if (action === 'requeue') {
    const res = await prisma.discoveryReport.updateMany({
      where: { id, mailState: 'failed' },
      data: { mailState: 'pending', mailAttempts: 0, nextMailAt: new Date() },
    });
    return { requeued: !!res.count };
  }
  if (action !== 'hide' && action !== 'dismiss') throw new Error('Unknown moderation command.');
  return prisma.$transaction(async tx => {
    const report = await tx.discoveryReport.findUnique({ where: { id }, select: metadata });
    if (!report) throw new Error('Report not found.');
    // Lock story first, matching report creation and story deletion.
    await tx.$queryRaw`SELECT id FROM DiscoveryStory WHERE id = ${report.storyId} FOR UPDATE`;
    const now = new Date();
    const resolution = action === 'hide' ? 'hidden' : 'dismissed';
    const updated = await tx.discoveryReport.updateMany({
      where: { id, resolution: null },
      data: { resolution, resolvedAt: now, resolvedBy: operator },
    });
    if (updated.count && action === 'hide') {
      await tx.discoveryStory.updateMany({
        where: { id: report.storyId, moderationHiddenAt: null },
        data: { moderationHiddenAt: now },
      });
    }
    return tx.discoveryReport.findUnique({ where: { id }, select: metadata });
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

async function main() {
  const [action, id, extra] = process.argv.slice(2);
  if (!action || extra || !['list', 'show', 'hide', 'dismiss', 'requeue'].includes(action)) {
    console.error('Usage: discovery:moderation -- list [page] | show <id> | hide <id> | dismiss <id> | requeue <id>');
    process.exitCode = 1;
    return;
  }
  const prisma = new PrismaClient();
  try {
    console.log(JSON.stringify(await moderateDiscovery(prisma, action, id, process.env.MODERATION_OPERATOR), null, 2));
  } catch (error) {
    console.error(error instanceof Prisma.PrismaClientKnownRequestError || error instanceof Prisma.PrismaClientInitializationError
      ? 'Moderation database request failed.'
      : error instanceof Error ? error.message : 'Moderation request failed.');
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

if (require.main === module) void main();
