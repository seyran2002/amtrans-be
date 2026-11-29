import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Query,
  UseGuards,
} from '@nestjs/common';
import { Role } from '../../generated/prisma';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { GetManifestDto } from './dto/get-manifest.dto';
import { ManifestService } from './manifest.service';
import { ManifestOfficeInfo, ManifestResponse } from './manifest.types';

@Controller('manifests')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.ADMIN, Role.OPERATOR)
export class ManifestController {
  constructor(private readonly manifestService: ManifestService) {}

  /**
   * GET /manifests?fromOfficeId=...&toOfficeId=...
   * Fetches cargo manifest for a specific route.
   * Strictly enforces that only orders in "AIRPORT" status are included.
   */
  @Get()
  @HttpCode(HttpStatus.OK)
  async getManifest(
    @Query() query: GetManifestDto,
  ): Promise<ManifestResponse> {
    return this.manifestService.getManifest(query);
  }

  /**
   * GET /manifests/offices
   * Fetches available offices with countries for origin/destination route selection.
   */
  @Get('offices')
  @HttpCode(HttpStatus.OK)
  async getOffices(): Promise<ManifestOfficeInfo[]> {
    return this.manifestService.getOffices();
  }
}
