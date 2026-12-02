import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { DiscoveryController } from './discovery.controller';
import { DiscoveryService } from './discovery.service';
import { DiscoveryReportMailer } from './discovery-report-mailer';

@Module({
  controllers: [DiscoveryController],
  imports: [AuthModule],
  providers: [DiscoveryService, DiscoveryReportMailer],
})
export class DiscoveryModule {}
