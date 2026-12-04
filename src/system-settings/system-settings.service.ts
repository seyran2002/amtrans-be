import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { UpdateSystemSettingsDto } from './dto/update-system-settings.dto';

export const ALLOWED_SETTINGS = ['volumetricDivisor', 'minWeight'] as const;
export type AllowedSettingKey = (typeof ALLOWED_SETTINGS)[number];

const DEFAULT_SETTINGS: Record<AllowedSettingKey, string> = {
  volumetricDivisor: '6000',
  minWeight: '1',
};

@Injectable()
export class SystemSettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async getSettings() {
    const existing = await this.prisma.systemSetting.findMany({
      where: { key: { in: [...ALLOWED_SETTINGS] } },
      orderBy: { key: 'asc' },
    });

    const existingKeys = new Set(existing.map((setting) => setting.key));
    const missingKeys = ALLOWED_SETTINGS.filter((key) => !existingKeys.has(key));

    if (missingKeys.length > 0) {
      await this.prisma.$transaction(
        missingKeys.map((key) =>
          this.prisma.systemSetting.upsert({
            where: { key },
            update: {},
            create: {
              key,
              value: DEFAULT_SETTINGS[key],
            },
          }),
        ),
      );

      return this.prisma.systemSetting.findMany({
        where: { key: { in: [...ALLOWED_SETTINGS] } },
        orderBy: { key: 'asc' },
      });
    }

    return existing;
  }

  async updateSettings(dto: UpdateSystemSettingsDto) {
    const entries = ALLOWED_SETTINGS.filter(
      (key) => dto[key] !== undefined,
    ).map((key) => ({
      key,
      value: dto[key]!,
    }));

    if (entries.length === 0) {
      throw new BadRequestException(
        'At least one allowed setting (volumetricDivisor, minWeight) must be provided',
      );
    }

    for (const { key, value } of entries) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw new BadRequestException(`${key} must be a positive number`);
      }
      if (key === 'volumetricDivisor' && !Number.isInteger(value)) {
        throw new BadRequestException(
          'volumetricDivisor must be a positive integer',
        );
      }
    }

    await this.prisma.$transaction(
      entries.map(({ key, value }) =>
        this.prisma.systemSetting.upsert({
          where: { key },
          update: { value: String(value) },
          create: { key, value: String(value) },
        }),
      ),
    );

    return this.getSettings();
  }
}
