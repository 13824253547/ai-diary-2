import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { EmailVerificationMailer } from '../auth/email-verification-mailer';

const minute = 60_000;
const maxAttempts = 5;

@Injectable()
export class DiscoveryReportMailer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DiscoveryReportMailer.name);
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<void>;

  constructor(private readonly prisma: PrismaService, private readonly mailer: EmailVerificationMailer) {}

  onModuleInit() {
    const recipient = process.env.MODERATION_NOTIFY_EMAIL?.trim();
    if (!recipient || !/^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/u.test(recipient)) return;
    this.timer = setInterval(() => {
      if (this.running) return;
      this.running = this.deliver(recipient)
        .catch(() => this.logger.warn('Could not scan discovery report notifications.'))
        .finally(() => { this.running = undefined; });
    }, minute);
    this.timer.unref();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    await this.running;
  }

  async deliver(recipient: string) {
    const now = new Date();
    await this.prisma.discoveryReport.updateMany({
      where: { mailState: 'pending', mailAttempts: { gte: maxAttempts }, nextMailAt: { lte: now } },
      data: { mailState: 'failed' },
    });
    const pending = await this.prisma.discoveryReport.findMany({
      where: { mailState: 'pending', mailAttempts: { lt: maxAttempts }, nextMailAt: { lte: now } },
      select: { id: true, mailAttempts: true },
      orderBy: [{ nextMailAt: 'asc' }, { id: 'asc' }],
      take: 20,
    });
    for (const report of pending) {
      const attempt = report.mailAttempts + 1;
      const lease = new Date(Date.now() + 5 * minute);
      const claimed = await this.prisma.discoveryReport.updateMany({
        where: { id: report.id, mailState: 'pending', mailAttempts: report.mailAttempts, nextMailAt: { lte: now } },
        data: { mailAttempts: attempt, nextMailAt: lease },
      });
      if (!claimed.count) continue;
      let delivered = false;
      try {
        await this.mailer.sendModerationNotice(recipient, report.id);
        delivered = true;
      } catch {
        this.logger.warn('Discovery report notification failed.');
      }
      await this.prisma.discoveryReport.updateMany({
        where: { id: report.id, mailState: 'pending', mailAttempts: attempt, nextMailAt: lease },
        data: delivered ? { mailState: 'sent' } : {
          mailState: attempt === maxAttempts ? 'failed' : 'pending',
          nextMailAt: new Date(Date.now() + 5 * minute * 2 ** (attempt - 1)),
        },
      });
    }
  }
}
