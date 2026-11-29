import { Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { ManifestController } from './manifest.controller';
import { ManifestService } from './manifest.service';

@Module({
  imports: [PrismaModule],
  controllers: [ManifestController],
  providers: [ManifestService],
  exports: [ManifestService],
})
export class ManifestModule {}
