import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OrderStatus } from '../../generated/prisma';
import { GetManifestDto } from './dto/get-manifest.dto';
import {
  ManifestCountryInfo,
  ManifestItem,
  ManifestOfficeInfo,
  ManifestRecipient,
  ManifestResponse,
  ManifestSender,
  ManifestWaybill,
} from './manifest.types';

@Injectable()
export class ManifestService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Fetches cargo manifest for a specific route (fromCountryId -> toCountryId).
   * Collects all offices in origin & destination countries and strictly enforces
   * that only orders in "AIRPORT" status are included.
   */
  async getManifest(dto: GetManifestDto): Promise<ManifestResponse> {
    const { fromCountryId, toCountryId } = dto;

    // 1. Verify existence of both origin and destination countries and load their offices
    const [fromCountry, toCountry] = await Promise.all([
      this.prisma.country.findUnique({
        where: { id: fromCountryId },
        include: { offices: { select: { id: true } } },
      }),
      this.prisma.country.findUnique({
        where: { id: toCountryId },
        include: { offices: { select: { id: true } } },
      }),
    ]);

    if (!fromCountry) {
      throw new NotFoundException(`Origin country with id "${fromCountryId}" not found`);
    }

    if (!toCountry) {
      throw new NotFoundException(`Destination country with id "${toCountryId}" not found`);
    }

    const originOfficeIds = fromCountry.offices.map((office) => office.id);
    const destinationOfficeIds = toCountry.offices.map((office) => office.id);

    // 2. Fetch orders strictly with status "AIRPORT" across all matching origin -> destination offices
    const orders =
      originOfficeIds.length > 0 && destinationOfficeIds.length > 0
        ? await this.prisma.order.findMany({
            where: {
              fromOfficeId: { in: originOfficeIds },
              toOfficeId: { in: destinationOfficeIds },
              status: OrderStatus.AIRPORT,
            },
            include: {
              user: true,
              receiver: true,
              products: {
                orderBy: { sortOrder: 'asc' },
              },
              packages: {
                orderBy: { sortOrder: 'asc' },
              },
            },
            orderBy: [
              { createdAt: 'asc' },
              { trackingNumber: 'asc' },
            ],
          })
        : [];

    // 3. Map orders to manifest waybill entries
    let totalQuantity = 0;
    let totalWeightAccumulator = 0;

    const waybills: ManifestWaybill[] = orders.map((order) => {
      // 3.1 Map Sender
      const sender = this.mapSender(order);

      // 3.2 Map Recipient
      const recipient = this.mapRecipient(order);

      // 3.3 Map Products first & compute order product weight
      let orderProductWeight = 0;
      const items: ManifestItem[] = (order.products || []).map((prod) => {
        const weightKg = prod.weight ? Number(prod.weight) : 0;
        orderProductWeight += weightKg;

        // Build "100 AMD" / "120 USD" string; null when price is missing or zero
        let price: string | null = null;
        if (prod.price !== null && prod.price !== undefined) {
          const numericPrice = Number(prod.price);
          if (numericPrice > 0) {
            const currency = order.currency || null;
            price = currency
              ? `${numericPrice % 1 === 0 ? numericPrice.toFixed(0) : numericPrice.toString()} ${currency}`
              : numericPrice % 1 === 0
              ? numericPrice.toFixed(0)
              : numericPrice.toString();
          }
        }

        return {
          id: prod.id,
          name: prod.name ? prod.name.trim() : '',
          price,
          weightKg: this.round3Decimals(weightKg),
          tnVedCode: prod.tnVedCode?.trim() || null,
        };
      });

      const orderWeightKg = this.round3Decimals(orderProductWeight);
      totalWeightAccumulator += orderWeightKg;

      // 3.4 Resolve package count (quantity)
      const quantity = Array.isArray(order.packages) ? order.packages.length : 0;
      totalQuantity += quantity;

      return {
        orderId: order.id,
        waybillNumber: order.trackingNumber,
        sender,
        recipient,
        items,
        quantity,
        weightKg: orderWeightKg,
        comment: order.comment?.trim() || null,
        createdAt: order.createdAt,
      };
    });

    // 4. Return complete manifest response with countries, summary, and waybills
    return {
      fromCountry: this.formatCountry(fromCountry),
      toCountry: this.formatCountry(toCountry),
      status: 'AIRPORT',
      generatedAt: new Date().toISOString(),
      summary: {
        waybillCount: waybills.length,
        totalQuantity,
        totalWeightKg: this.round3Decimals(totalWeightAccumulator),
      },
      waybills,
    };
  }

  /**
   * Fetches all available countries for route selection.
   */
  async getCountries(): Promise<ManifestCountryInfo[]> {
    const countries = await this.prisma.country.findMany({
      orderBy: { enName: 'asc' },
    });

    return countries.map((country) => this.formatCountry(country));
  }

  /**
   * Fetches all available offices with country info for route selection.
   */
  async getOffices(): Promise<ManifestOfficeInfo[]> {
    const offices = await this.prisma.office.findMany({
      include: {
        country: true,
      },
      orderBy: { city: 'asc' },
    });

    return offices.map((o) => this.formatOffice(o));
  }

  /**
   * Maps sender details prioritizing registered user over guest fields.
   */
  private mapSender(order: any): ManifestSender {
    let isIndividual = true;
    let name: string | null = null;
    let phoneNumber: string | null = null;
    let documentNumber: string | null = null;
    let taxpayerId: string | null = null;

    if (order.user) {
      isIndividual = order.user.isIndividual ?? true;
      phoneNumber = order.user.phoneNumber?.trim() || null;

      if (!isIndividual && order.user.companyName?.trim()) {
        name = order.user.companyName.trim();
      } else {
        const parts = [order.user.firstName, order.user.lastName]
          .filter(Boolean)
          .map((p: string) => p.trim())
          .filter(Boolean);
        name = parts.length > 0 ? parts.join(' ') : (order.user.companyName?.trim() || null);
      }

      if (isIndividual) {
        documentNumber = order.user.documentNumber?.trim() || null;
        taxpayerId = null;
      } else {
        taxpayerId = order.user.taxpayerId?.trim() || null;
        documentNumber = null;
      }
    } else {
      isIndividual = order.guestIsIndividual ?? true;
      phoneNumber = order.guestPhoneNumber?.trim() || null;

      if (!isIndividual && order.guestCompanyName?.trim()) {
        name = order.guestCompanyName.trim();
      } else {
        const parts = [order.guestFirstName, order.guestLastName]
          .filter(Boolean)
          .map((p: string) => p.trim())
          .filter(Boolean);
        name = parts.length > 0 ? parts.join(' ') : (order.guestCompanyName?.trim() || null);
      }

      if (isIndividual) {
        documentNumber = order.guestDocumentNumber?.trim() || null;
        taxpayerId = null;
      } else {
        taxpayerId = order.guestTaxpayerId?.trim() || null;
        documentNumber = null;
      }
    }

    return {
      isIndividual,
      name: name || null,
      phoneNumber: phoneNumber || null,
      documentNumber: documentNumber || null,
      taxpayerId: taxpayerId || null,
    };
  }

  /**
   * Maps recipient details prioritizing registered receiver over guest receiver fields.
   */
  private mapRecipient(order: any): ManifestRecipient {
    let name: string | null = null;
    let phoneNumber: string | null = null;

    if (order.receiver) {
      const parts = [order.receiver.firstName, order.receiver.lastName]
        .filter(Boolean)
        .map((p: string) => p.trim())
        .filter(Boolean);
      name = parts.length > 0 ? parts.join(' ') : null;
      phoneNumber = order.receiver.phoneNumber?.trim() || null;
    } else {
      const parts = [order.guestReceiverFirstName, order.guestReceiverLastName]
        .filter(Boolean)
        .map((p: string) => p.trim())
        .filter(Boolean);
      name = parts.length > 0 ? parts.join(' ') : null;
      phoneNumber = order.guestReceiverPhoneNumber?.trim() || null;
    }

    return {
      name: name || null,
      phoneNumber: phoneNumber || null,
    };
  }

  /**
   * Formats country into clean DTO.
   */
  private formatCountry(country: any): ManifestCountryInfo {
    return {
      id: country.id,
      enName: country.enName?.trim() || null,
      hyName: country.hyName?.trim() || null,
      ruName: country.ruName?.trim() || null,
      icon: country.icon || null,
    };
  }

  /**
   * Formats office and country into clean DTO.
   */
  private formatOffice(office: any): ManifestOfficeInfo {
    return {
      id: office.id,
      city: office.city,
      province: office.province,
      postalCode: office.postalCode?.trim() || null,
      fullAddress: office.fullAddress,
      phone: office.phone,
      country: office.country ? this.formatCountry(office.country) : null,
    };
  }

  /**
   * Avoids IEEE floating-point drift for weight calculations.
   */
  private round3Decimals(value: number): number {
    return Math.round((value + Number.EPSILON) * 1000) / 1000;
  }
}
