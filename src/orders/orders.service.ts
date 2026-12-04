/// <reference types="multer" />
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { ConflictException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomInt } from 'node:crypto';
import * as QRCode from 'qrcode';
import { OrderStatus, PaymentCurrency, Prisma, Role } from '../../generated/prisma';
import {
  calculateOrderPricing,
  OrderPaymentInput,
  OrderPricingInput,
} from '../common/order-pricing.utils';
import { CloudinaryService, CloudinaryUploadResult } from '../cloudinary/cloudinary.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { TelegramService } from '../telegram/telegram.service';
import {
  getOrderNotificationMessage,
  getEstimateSubmittedTelegramTemplate,
  getEstimateAcceptedTelegramTemplate,
  getEstimateCancelledTelegramTemplate,
  getCustomerStatusUpdateTelegramTemplate,
} from './telegram.template';
import { UserFromJwt } from '../auth/jwt.strategy';
import { CreateOrderDto } from './dto/create-order.dto';
import { OperatorCreateOrderDto } from './dto/operator-create-order.dto';
import { UpdateOrderDto } from './dto/update-order.dto';
import { SetAdditionalChargeDto } from './dto/set-additional-charge.dto';
import { AssignDriverDto } from './dto/assign-driver.dto';
import { roundCurrencyAmount } from '../common/currency.utils';
import { SubmitEstimateDto } from './dto/submit-estimate.dto';
import { RespondEstimateDto, EstimateAction } from './dto/respond-estimate.dto';

const CUSTOMER_EDITABLE_FIELDS = [
  'fromOfficeId',
  'toOfficeId',
  'receiverId',
  'price',
  'currency',
  'marketName',
  'comment',
  'isNew',
  'invoice',
  'invoiceUrl',
  'packages',
  'products',
];

const ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/bmp',
  'application/pdf',
  'application/msword',
  'text/plain',
];

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB

const TRACKING_NUMBER_PREFIX = 'AMT-';
const TRACKING_NUMBER_CHARS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const TRACKING_NUMBER_LENGTH = 6;
const MAX_TRACKING_NUMBER_RETRIES = 5;

/** Reusable Prisma include for order queries with full relations. */
const ORDER_DETAIL_INCLUDE = {
  fromOffice: { include: { country: true } },
  toOffice: { include: { country: true } },
  receiver: true,
  packages: {
    orderBy: {
      sortOrder: 'asc',
    },
  },
  products: {
    orderBy: {
      sortOrder: 'asc',
    },
  },
  payments: true,
  estimatedBy: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
    },
  },
  createdBy: {
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      role: true,
    },
  },
  user: {
    select: {
      id: true,
      email: true,
      firstName: true,
      lastName: true,
      phoneNumber: true,
      code: true,
      companyName: true,
      taxpayerId: true,
      documentNumber: true,
      hyDocumentType: true,
      enDocumentType: true,
      ruDocumentType: true,
      isIndividual: true,
      role: true,
    },
  },
} as const;

@Injectable()
export class OrdersService implements OnModuleInit {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly cloudinaryService: CloudinaryService,
    private readonly configService: ConfigService,
    private readonly emailService: EmailService,
    private readonly telegramService: TelegramService,
  ) { }

  // ──────────────────────────────────────────────────────────
  // Helper methods
  // ──────────────────────────────────────────────────────────

  /**
   * Computes each package's winnerWeight = max(weight, (length * width * height) / divisor)
   * using the system setting volumetric divisor, and sums winnerWeight across packages to get totalBillableWeight.
   */
  private async calculatePackagesWinnerWeight(
    packages: Array<{
      weight: number | Prisma.Decimal | string;
      length: number | Prisma.Decimal | string;
      width: number | Prisma.Decimal | string;
      height: number | Prisma.Decimal | string;
    }>,
  ): Promise<number> {
    const setting = await this.prisma.systemSetting.findUnique({
      where: {
        key: 'volumetricDivisor',
      },
    });
    const divisor =
      setting && Number(setting.value) > 0
        ? Number(setting.value)
        : 6000;

    let totalWinnerWeight = 0;
    for (const pkg of packages) {
      const w = Number(pkg.weight) || 0;
      const l = Number(pkg.length) || 0;
      const wi = Number(pkg.width) || 0;
      const h = Number(pkg.height) || 0;

      const volumetricWeight = (l * wi * h) / divisor;
      const winnerWeight = Math.max(w, volumetricWeight);
      totalWinnerWeight += winnerWeight;
    }

    return Math.round(totalWinnerWeight * 100) / 100;
  }

  /**
   * Calculates billable weight (with 5kg minimum) and total shipping price from totalBillableWeight.
   * - chargeableWeight = totalBillableWeight
   * - billableWeight = max(chargeableWeight, 5)
   * - totalPrice = round(billableWeight * tariffPerKg)
   */
  private async calculateShippingPrice(
    totalBillableWeight: number,
    tariffPerKg: number,
  ): Promise<{
    chargeableWeight: number;
    billableWeight: number;
    totalPrice: number;
  }> {
    const chargeableWeight = Math.round(Number(totalBillableWeight) * 100) / 100;
    const billableWeight = Math.max(chargeableWeight, 5);
    const rawTotal = billableWeight * Number(tariffPerKg);
    const totalPrice = roundCurrencyAmount(rawTotal, 'AMD');

    return {
      chargeableWeight,
      billableWeight,
      totalPrice,
    };
  }

  /**
   * Determines the initial order status based on tariff availability.
   * If a tariff exists for the route, price is required and status is UNDER_REVIEW.
   * If no tariff exists, status is PENDING_ESTIMATE and price is not required.
   */
  private async determineTariffStatus(
    fromOfficeId: string,
    toOfficeId: string,
    price: number | undefined | null,
  ): Promise<OrderStatus> {
    const tariff = await this.prisma.tariff.findFirst({
      where: { fromOfficeId, toOfficeId },
    });

    if (tariff) {
      if (price === undefined || price === null) {
        throw new BadRequestException(
          'price (shipping price) is required when a tariff exists for the selected route',
        );
      }
      return OrderStatus.UNDER_REVIEW;
    }

    return OrderStatus.PENDING_ESTIMATE;
  }

  /**
   * Validates that a customer has permission to update specific fields
   * based on the current order status.
   */
  private validateCustomerFieldPermissions(
    order: { status: OrderStatus; userId: string | null },
    passedKeys: string[],
  ): void {
    const isInitialStatus =
      order.status === OrderStatus.UNDER_REVIEW ||
      order.status === OrderStatus.PENDING_ESTIMATE ||
      order.status === OrderStatus.REGISTERED;

    if (isInitialStatus) {
      if (order.status === OrderStatus.PENDING_ESTIMATE) {
        const isChangingRoute = passedKeys.includes('fromOfficeId') || passedKeys.includes('toOfficeId');
        if (passedKeys.includes('price') && !isChangingRoute) {
          throw new BadRequestException(
            'Cannot modify price for an order pending estimate. Price must be estimated by an operator and approved by customer.',
          );
        }
      }

      const unauthorizedKeys = passedKeys.filter(
        (key) => !CUSTOMER_EDITABLE_FIELDS.includes(key),
      );
      if (unauthorizedKeys.length > 0) {
        throw new BadRequestException(
          `Customers cannot modify fields: ${unauthorizedKeys.join(', ')}`,
        );
      }
    } else {
      const unauthorizedKeys = passedKeys.filter(
        (key) => key !== 'receiverId',
      );
      if (unauthorizedKeys.length > 0) {
        throw new BadRequestException(
          `Cannot update fields [${unauthorizedKeys.join(', ')}] when order status is "${order.status}". Only receiverId can be updated.`,
        );
      }
    }
  }

  /**
   * Validates operator status transitions and returns the status to set (if any).
   */
  private validateOperatorStatusTransition(
    currentStatus: OrderStatus,
    newStatus: OrderStatus,
  ): void {
    if (
      currentStatus === OrderStatus.PENDING_ESTIMATE &&
      newStatus === OrderStatus.REGISTERED
    ) {
      throw new BadRequestException(
        'Cannot register an order in PENDING_ESTIMATE status directly. Customer approval of the estimate is required.',
      );
    }

    if (
      (currentStatus === OrderStatus.CANCELLED ||
        currentStatus === OrderStatus.REJECTED) &&
      newStatus !== currentStatus
    ) {
      throw new BadRequestException(
        `Cannot change status of an order that has already been ${currentStatus.toLowerCase()}`,
      );
    }
  }

  /**
   * Builds the Prisma update data object from the DTO, only including explicitly provided fields.
   */
  private buildUpdateData(
    dto: UpdateOrderDto,
    invoiceUrl: string | undefined,
  ): Record<string, any> {
    const data: Record<string, any> = {};

    if (dto.fromOfficeId !== undefined) data.fromOfficeId = dto.fromOfficeId.trim();
    if (dto.toOfficeId !== undefined) data.toOfficeId = dto.toOfficeId.trim();
    if (dto.receiverId !== undefined) {
      data.receiverId =
        dto.receiverId && dto.receiverId.trim() !== ''
          ? dto.receiverId.trim()
          : null;
    }
    if (dto.price !== undefined) data.price = dto.price;
    if (dto.currency !== undefined) data.currency = dto.currency;
    if (dto.marketName !== undefined) {
      data.marketName = dto.marketName ? dto.marketName.trim() : null;
    }
    if (dto.comment !== undefined) {
      data.comment = dto.comment?.trim() || null;
    }
    if (dto.isNew !== undefined) data.isNew = dto.isNew;
    if (invoiceUrl !== undefined) data.invoiceUrl = invoiceUrl;

    return data;
  }

  /**
   * Collects the list of field keys explicitly provided in the DTO/request.
   */
  private collectPassedKeys(
    dto: UpdateOrderDto,
    invoiceFile?: Express.Multer.File,
  ): string[] {
    const passedKeys = Object.keys(dto).filter((key) => {
      if ((dto as any)[key] === undefined) return false;
      if (key === 'invoice' && !invoiceFile && !dto.invoice) return false;
      return true;
    });
    if (invoiceFile && !passedKeys.includes('invoice')) {
      passedKeys.push('invoice');
    }
    return passedKeys;
  }

  /**
   * Verifies that a receiver exists and that a customer owns it.
   */
  private async verifyReceiverOwnership(
    receiverId: string,
    isCustomer: boolean,
    userId: string,
  ): Promise<void> {
    const receiver = await this.prisma.receiver.findUnique({
      where: { id: receiverId.trim() },
    });
    if (!receiver) {
      throw new NotFoundException(
        `Receiver with id "${receiverId}" not found`,
      );
    }
    if (isCustomer && receiver.userId !== userId) {
      throw new ForbiddenException(
        'You do not have permission to assign this receiver to the order',
      );
    }
  }

  /**
   * Verifies that an office exists by id.
   */
  private async verifyOfficeExists(
    officeId: string,
    label: string,
  ): Promise<void> {
    const office = await this.prisma.office.findUnique({
      where: { id: officeId.trim() },
    });
    if (!office) {
      throw new NotFoundException(
        `${label} office with id "${officeId}" not found`,
      );
    }
  }

  // ──────────────────────────────────────────────────────────
  // Lifecycle
  // ──────────────────────────────────────────────────────────

  async onModuleInit() {
    await this.backfillTrackingNumbers();
  }

  /**
   * Generates a unique tracking number in format AMT-XXXXXX,
   * where XXXXXX consists of 6 cryptographically secure uppercase alphanumeric characters.
   */
  generateTrackingNumber(): string {
    let result = '';
    for (let i = 0; i < TRACKING_NUMBER_LENGTH; i++) {
      result += TRACKING_NUMBER_CHARS[randomInt(0, TRACKING_NUMBER_CHARS.length)];
    }
    return `${TRACKING_NUMBER_PREFIX}${result}`;
  }

  /**
   * Safely backfills unique tracking numbers for any existing orders missing one.
   */
  async backfillTrackingNumbers(): Promise<number> {
    try {
      const existingOrdersWithoutTracking = await this.prisma.$queryRaw<{ id: string }[]>(
        Prisma.sql`SELECT id FROM "Order" WHERE "trackingNumber" IS NULL OR "trackingNumber" = ''`,
      );

      if (!existingOrdersWithoutTracking || existingOrdersWithoutTracking.length === 0) {
        return 0;
      }

      this.logger.log(
        `Found ${existingOrdersWithoutTracking.length} orders requiring tracking number backfill. Starting safe backfill...`,
      );

      let updatedCount = 0;
      for (const order of existingOrdersWithoutTracking) {
        let updated = false;
        let attempts = 0;

        while (!updated && attempts < MAX_TRACKING_NUMBER_RETRIES) {
          attempts++;
          const trackingNumber = this.generateTrackingNumber();

          try {
            await this.prisma.$executeRaw(
              Prisma.sql`UPDATE "Order" SET "trackingNumber" = ${trackingNumber} WHERE id = ${order.id}`,
            );
            updated = true;
            updatedCount++;
          } catch (error: any) {
            const isUniqueViolation =
              error?.code === '23505' ||
              (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002');

            if (isUniqueViolation && attempts < MAX_TRACKING_NUMBER_RETRIES) {
              this.logger.warn(
                `Tracking number collision during backfill for order ${order.id}. Retrying (${attempts}/${MAX_TRACKING_NUMBER_RETRIES})...`,
              );
              continue;
            }
            throw error;
          }
        }
      }

      this.logger.log(`Successfully backfilled ${updatedCount} orders with unique tracking numbers.`);
      return updatedCount;
    } catch (error: any) {
      this.logger.error(
        `Error during tracking number backfill: ${error?.message || error}`,
        error?.stack,
      );
      return 0;
    }
  }

  private async createOrderWithUniqueTrackingNumber(
    fromOfficeId: string,
    toOfficeId: string,
    userId: string | null,
    dto: CreateOrderDto,
    invoiceUrl: string | null,
    status: OrderStatus = OrderStatus.UNDER_REVIEW,
    tariffRateAtBooking: Prisma.Decimal | null = null,
    price: number = 0,
    options?: {
      createdById?: string | null;
      receiverId?: string | null;
      guestFirstName?: string | null;
      guestLastName?: string | null;
      guestPhoneNumber?: string | null;
      guestEmail?: string | null;
      guestHyDocumentType?: string | null;
      guestEnDocumentType?: string | null;
      guestRuDocumentType?: string | null;
      guestDocumentNumber?: string | null;
      guestIsIndividual?: boolean;
      guestCompanyName?: string | null;
      guestTaxpayerId?: string | null;
      guestReceiverFirstName?: string | null;
      guestReceiverLastName?: string | null;
      guestReceiverPhoneNumber?: string | null;
      estimatedPrice?: Prisma.Decimal | null;
      estimatedById?: string | null;
      estimatedAt?: Date | null;
    },
  ) {
    let attempts = 0;

    while (attempts < MAX_TRACKING_NUMBER_RETRIES) {
      attempts++;
      const trackingNumber = this.generateTrackingNumber();

      try {
        const order = await this.prisma.order.create({
          data: {
            trackingNumber,
            fromOfficeId,
            toOfficeId,
            receiverId: options?.receiverId !== undefined ? options.receiverId : (dto.receiverId || null),
            userId,
            createdById: options?.createdById ?? null,
            currency: dto.currency,
            rate: dto.rate,
            price,
            tariffRateAtBooking,
            estimatedPrice: options?.estimatedPrice ?? null,
            estimatedById: options?.estimatedById ?? null,
            estimatedAt: options?.estimatedAt ?? null,
            marketName: dto.marketName ? dto.marketName.trim() : null,
            comment: dto.comment ? dto.comment.trim() : null,
            isNew: dto.isNew !== undefined ? dto.isNew : true,
            invoiceUrl,
            status,
            guestFirstName: options?.guestFirstName ?? null,
            guestLastName: options?.guestLastName ?? null,
            guestPhoneNumber: options?.guestPhoneNumber ?? null,
            guestEmail: options?.guestEmail ?? null,
            guestHyDocumentType: options?.guestHyDocumentType ?? null,
            guestEnDocumentType: options?.guestEnDocumentType ?? null,
            guestRuDocumentType: options?.guestRuDocumentType ?? null,
            guestDocumentNumber: options?.guestDocumentNumber ?? null,
            guestIsIndividual: options?.guestIsIndividual !== undefined ? options.guestIsIndividual : true,
            guestCompanyName: options?.guestCompanyName ?? null,
            guestTaxpayerId: options?.guestTaxpayerId ?? null,
            guestReceiverFirstName: options?.guestReceiverFirstName ?? null,
            guestReceiverLastName: options?.guestReceiverLastName ?? null,
            guestReceiverPhoneNumber: options?.guestReceiverPhoneNumber ?? null,
            packages: {
              create: dto.packages.map((pkg, index) => ({
                sortOrder: pkg.sortOrder !== undefined ? pkg.sortOrder : index,
                weight: pkg.weight,
                length: pkg.length,
                width: pkg.width,
                height: pkg.height,
              })),
            },
            products: {
              create: dto.products.map((prod, index) => ({
                sortOrder: prod.sortOrder !== undefined ? prod.sortOrder : index,
                name: prod.name.trim(),
                weight: prod.weight,
                price: prod.price !== undefined && prod.price !== null ? prod.price : null,
                tnVedCode: prod.tnVedCode?.trim() || null,
              })),
            },
          },
          include: ORDER_DETAIL_INCLUDE,
        });
        return order;
      } catch (error: any) {
        const isTrackingConflict =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          error.code === 'P2002' &&
          (!error.meta?.target ||
            (Array.isArray(error.meta.target) &&
              error.meta.target.some((t: string) => t.includes('trackingNumber'))) ||
            (typeof error.meta.target === 'string' &&
              error.meta.target.includes('trackingNumber')));

        if (isTrackingConflict && attempts < MAX_TRACKING_NUMBER_RETRIES) {
          this.logger.warn(
            `Tracking number collision detected for "${trackingNumber}" (attempt ${attempts}/${MAX_TRACKING_NUMBER_RETRIES}). Retrying with a new code...`,
          );
          continue;
        }

        throw error;
      }
    }

    throw new InternalServerErrorException(
      'Failed to generate a unique tracking number for the order. Please try again.',
    );
  }

  async create(
    user: UserFromJwt,
    dto: CreateOrderDto,
    invoiceFile?: Express.Multer.File,
  ) {
    const fromOfficeId = dto.fromOfficeId?.trim();
    const toOfficeId = dto.toOfficeId?.trim();

    // 1. Verify fromOffice and toOffice exist
    const [fromOffice, toOffice] = await Promise.all([
      this.prisma.office.findUnique({ where: { id: fromOfficeId } }),
      this.prisma.office.findUnique({ where: { id: toOfficeId } }),
    ]);

    if (!fromOffice) {
      throw new NotFoundException(
        `From office with id "${dto.fromOfficeId}" not found`,
      );
    }

    if (!toOffice) {
      throw new NotFoundException(
        `To office with id "${dto.toOfficeId}" not found`,
      );
    }

    // 2. Verify receiver exists and enforce authorization
    if (dto.receiverId) {
      const receiver = await this.prisma.receiver.findUnique({
        where: { id: dto.receiverId },
      });
      if (!receiver) {
        throw new NotFoundException(
          `Receiver with id "${dto.receiverId}" not found`,
        );
      }

      if (user.role === Role.CUSTOMER && receiver.userId !== user.id) {
        throw new ForbiddenException(
          'You do not have permission to create an order for this receiver',
        );
      }
    }

    // 3. Fetch active tariff for route, calculate shipping price, and snapshot tariff rate
    const activeTariff = await this.prisma.tariff.findFirst({
      where: { fromOfficeId, toOfficeId },
    });

    let initialStatus: OrderStatus;
    let tariffRateAtBooking: Prisma.Decimal | null = null;
    let finalPrice = 0;

    if (activeTariff) {
      initialStatus = OrderStatus.UNDER_REVIEW;
      tariffRateAtBooking = activeTariff.pricePerKg;

      const totalBillableWeight = await this.calculatePackagesWinnerWeight(dto.packages);
      const { totalPrice } = await this.calculateShippingPrice(
        totalBillableWeight,
        Number(activeTariff.pricePerKg),
      );
      finalPrice = totalPrice;
    } else {
      initialStatus = OrderStatus.PENDING_ESTIMATE;
      tariffRateAtBooking = null;
      finalPrice = 0;
    }

    // 4. Upload invoice file if provided
    let invoiceUrl: string | null = null;
    if (invoiceFile) {
      this.validateInvoiceFile(invoiceFile);
      try {
        const uploadResult = await this.uploadWithRetry(
          invoiceFile,
          'orders',
          3,
        );
        invoiceUrl = uploadResult.secureUrl;
      } catch (error: any) {
        this.logger.error(
          `Failed to upload invoice file for order: ${error?.message || error}`,
        );
        throw new InternalServerErrorException(
          'Failed to upload invoice file to Cloudinary. Please try again.',
        );
      }
    }

    // 5. Create Order in database with unique trackingNumber and locked tariff snapshot
    const order = await this.createOrderWithUniqueTrackingNumber(
      fromOfficeId,
      toOfficeId,
      user.id,
      dto,
      invoiceUrl,
      initialStatus,
      tariffRateAtBooking,
      finalPrice,
      {
        createdById: user.id,
      },
    );

    // 6. Generate QR code in backend and upload to Cloudinary
    let finalOrder = order;
    const qrCodeUrl = await this.generateAndUploadQrCode(order.id);
    if (qrCodeUrl) {
      finalOrder = await this.prisma.order.update({
        where: { id: order.id },
        data: { qrCode: qrCodeUrl },
        include: ORDER_DETAIL_INCLUDE,
      });
    }

    // 7. Notify operators via Telegram only (non-blocking)
    await this.notifyOperatorsViaTelegram(finalOrder);

    // 8. Notify customer of order submission via Telegram and Email (dual-channel, non-blocking)
    await this.notifyCustomerOfStatusUpdate(finalOrder, finalOrder.status);

    return finalOrder;
  }

  async createByOperator(
    operator: UserFromJwt,
    dto: OperatorCreateOrderDto,
    invoiceFile?: Express.Multer.File,
  ) {
    const fromOfficeId = dto.fromOfficeId?.trim();
    const toOfficeId = dto.toOfficeId?.trim();

    // 1. Verify fromOffice and toOffice exist
    const [fromOffice, toOffice] = await Promise.all([
      this.prisma.office.findUnique({ where: { id: fromOfficeId } }),
      this.prisma.office.findUnique({ where: { id: toOfficeId } }),
    ]);

    if (!fromOffice) {
      throw new NotFoundException(
        `From office with id "${dto.fromOfficeId}" not found`,
      );
    }

    if (!toOffice) {
      throw new NotFoundException(
        `To office with id "${dto.toOfficeId}" not found`,
      );
    }

    // 2. Registered client (dto.userId provided) vs. Guest client (!dto.userId)
    let targetUserId: string | null = null;
    let receiverId: string | null = null;

    let guestFirstName: string | null = null;
    let guestLastName: string | null = null;
    let guestPhoneNumber: string | null = null;
    let guestEmail: string | null = null;
    let guestHyDocumentType: string | null = null;
    let guestEnDocumentType: string | null = null;
    let guestRuDocumentType: string | null = null;
    let guestDocumentNumber: string | null = null;
    let guestIsIndividual = true;
    let guestCompanyName: string | null = null;
    let guestTaxpayerId: string | null = null;

    let guestReceiverFirstName: string | null = null;
    let guestReceiverLastName: string | null = null;
    let guestReceiverPhoneNumber: string | null = null;

    if (dto.userId && dto.userId.trim() !== '') {
      const trimmedUserId = dto.userId.trim();
      const targetUser = await this.prisma.user.findUnique({
        where: { id: trimmedUserId },
      });
      if (!targetUser) {
        throw new NotFoundException(`User with id "${dto.userId}" not found`);
      }
      targetUserId = targetUser.id;

      if (dto.receiverId && dto.receiverId.trim() !== '') {
        const trimmedReceiverId = dto.receiverId.trim();
        const receiver = await this.prisma.receiver.findUnique({
          where: { id: trimmedReceiverId },
        });
        if (!receiver) {
          throw new NotFoundException(
            `Receiver with id "${dto.receiverId}" not found`,
          );
        }
        if (receiver.userId !== targetUser.id) {
          throw new ForbiddenException(
            'Receiver does not belong to the selected user',
          );
        }
        receiverId = receiver.id;
      }

      if (dto.guestReceiverFirstName?.trim()) {
        guestReceiverFirstName = dto.guestReceiverFirstName.trim();
      }
      if (dto.guestReceiverLastName?.trim()) {
        guestReceiverLastName = dto.guestReceiverLastName.trim();
      }
      if (dto.guestReceiverPhoneNumber?.trim()) {
        guestReceiverPhoneNumber = dto.guestReceiverPhoneNumber.trim();
      }
    } else {
      // Guest client flow
      const isIndividual =
        dto.guestIsIndividual !== false &&
        (dto.guestIsIndividual as any) !== 'false';
      const fName = dto.guestFirstName?.trim();
      const pNumber = dto.guestPhoneNumber?.trim();
      const cName = dto.guestCompanyName?.trim();

      if (isIndividual && !fName) {
        throw new BadRequestException('guestFirstName is required for guest orders');
      }
      if (!isIndividual && !cName) {
        throw new BadRequestException('guestCompanyName is required for legal entity guest orders');
      }
      if (!pNumber) {
        throw new BadRequestException('guestPhoneNumber is required for guest orders');
      }
      if (dto.receiverId && dto.receiverId.trim() !== '') {
        throw new BadRequestException(
          'receiverId cannot be specified for guest orders. Use guest receiver fields instead.',
        );
      }

      targetUserId = null;
      receiverId = null;

      guestFirstName = isIndividual ? fName! : (fName || null);
      guestPhoneNumber = pNumber;
      guestLastName = isIndividual ? (dto.guestLastName?.trim() || null) : null;
      guestEmail = dto.guestEmail?.trim() || null;
      guestHyDocumentType = isIndividual ? (dto.guestHyDocumentType?.trim() || null) : null;
      guestEnDocumentType = isIndividual ? (dto.guestEnDocumentType?.trim() || null) : null;
      guestRuDocumentType = isIndividual ? (dto.guestRuDocumentType?.trim() || null) : null;
      guestDocumentNumber = isIndividual ? (dto.guestDocumentNumber?.trim() || null) : null;
      guestIsIndividual = isIndividual;
      guestCompanyName = !isIndividual ? (cName || null) : null;
      guestTaxpayerId = !isIndividual ? (dto.guestTaxpayerId?.trim() || null) : null;

      guestReceiverFirstName = dto.guestReceiverFirstName?.trim() || null;
      guestReceiverLastName = dto.guestReceiverLastName?.trim() || null;
      guestReceiverPhoneNumber = dto.guestReceiverPhoneNumber?.trim() || null;
    }

    // 3. Tariff & pricing
    const activeTariff = await this.prisma.tariff.findFirst({
      where: { fromOfficeId, toOfficeId },
    });

    let initialStatus: OrderStatus;
    let tariffRateAtBooking: Prisma.Decimal | null = null;
    let finalPrice = 0;

    if (activeTariff) {
      initialStatus = OrderStatus.UNDER_REVIEW;
      tariffRateAtBooking = activeTariff.pricePerKg;

      const totalBillableWeight = await this.calculatePackagesWinnerWeight(dto.packages);
      const { totalPrice } = await this.calculateShippingPrice(
        totalBillableWeight,
        Number(activeTariff.pricePerKg),
      );
      finalPrice = totalPrice;
    } else {
      initialStatus = OrderStatus.PENDING_ESTIMATE;
      tariffRateAtBooking = null;
      if (dto.estimatedPrice !== undefined) {
        const estimatedPrice = Number(dto.estimatedPrice);
        if (!Number.isFinite(estimatedPrice) || estimatedPrice <= 0) {
          throw new BadRequestException(
            'Estimated shipping price must be a positive number in AMD',
          );
        }
        finalPrice = Number(estimatedPrice.toFixed(2));
      } else {
        finalPrice = 0;
      }
    }

    // 4. Upload invoice file if provided
    let invoiceUrl: string | null = null;
    if (invoiceFile) {
      this.validateInvoiceFile(invoiceFile);
      try {
        const uploadResult = await this.uploadWithRetry(
          invoiceFile,
          'orders',
          3,
        );
        invoiceUrl = uploadResult.secureUrl;
      } catch (error: any) {
        this.logger.error(
          `Failed to upload invoice file for order: ${error?.message || error}`,
        );
        throw new InternalServerErrorException(
          'Failed to upload invoice file to Cloudinary. Please try again.',
        );
      }
    }

    // 5. Create Order in database with unique trackingNumber and locked tariff snapshot
    const order = await this.createOrderWithUniqueTrackingNumber(
      fromOfficeId,
      toOfficeId,
      targetUserId,
      dto,
      invoiceUrl,
      OrderStatus.ORIGIN_OFFICE,
      tariffRateAtBooking,
      finalPrice,
      {
        createdById: operator.id,
        receiverId,
        guestFirstName,
        guestLastName,
        guestPhoneNumber,
        guestEmail,
        guestHyDocumentType,
        guestEnDocumentType,
        guestRuDocumentType,
        guestDocumentNumber,
        guestIsIndividual,
        guestCompanyName,
        guestTaxpayerId,
        guestReceiverFirstName,
        guestReceiverLastName,
        guestReceiverPhoneNumber,
        ...(activeTariff || dto.estimatedPrice === undefined
          ? {}
          : {
              estimatedPrice: new Prisma.Decimal(Number(dto.estimatedPrice).toFixed(2)),
              estimatedById: operator.id,
              estimatedAt: new Date(),
            }),
      },
    );

    // 6. Generate QR code in backend and upload to Cloudinary
    let finalOrder = order;
    const qrCodeUrl = await this.generateAndUploadQrCode(order.id);
    if (qrCodeUrl) {
      finalOrder = await this.prisma.order.update({
        where: { id: order.id },
        data: { qrCode: qrCodeUrl },
        include: ORDER_DETAIL_INCLUDE,
      });
    }

    // 7. Notify operators via Telegram only (non-blocking)
    await this.notifyOperatorsViaTelegram(finalOrder);

    // 8. Guard notifyCustomerOfStatusUpdate so it only runs when finalOrder.userId is present
    if (finalOrder.userId) {
      await this.notifyCustomerOfStatusUpdate(finalOrder, finalOrder.status);
    }

    return finalOrder;
  }

  async update(
    id: string,
    user: UserFromJwt,
    dto: UpdateOrderDto,
    invoiceFile?: Express.Multer.File,
  ) {
    if (!id || !id.trim()) {
      throw new BadRequestException('Order id is required');
    }

    const order = await this.prisma.order.findUnique({
      where: { id: id.trim() },
      include: {
        packages: {
          orderBy: { sortOrder: 'asc' },
        },
        products: {
          orderBy: { sortOrder: 'asc' },
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order with id "${id}" not found`);
    }

    const isOperator = user.role === Role.OPERATOR || user.role === Role.ADMIN;
    const isCustomer = user.role === Role.CUSTOMER;

    if (!isOperator && !isCustomer) {
      throw new ForbiddenException(
        'You do not have permission to update this order',
      );
    }

    // 1. Customer-specific permission checks
    if (isCustomer) {
      if (order.userId !== user.id) {
        throw new ForbiddenException(
          'You do not have permission to update this order',
        );
      }

      const passedKeys = this.collectPassedKeys(dto, invoiceFile);
      this.validateCustomerFieldPermissions(order, passedKeys);
    }

    // 2. Verify receiver ownership if provided
    if (
      dto.receiverId !== undefined &&
      dto.receiverId !== null &&
      dto.receiverId.trim() !== ''
    ) {
      await this.verifyReceiverOwnership(dto.receiverId, isCustomer, user.id);
    }

    // 3. Verify offices exist if provided
    if (dto.fromOfficeId !== undefined && dto.fromOfficeId.trim() !== '') {
      await this.verifyOfficeExists(dto.fromOfficeId, 'From');
    }
    if (dto.toOfficeId !== undefined && dto.toOfficeId.trim() !== '') {
      await this.verifyOfficeExists(dto.toOfficeId, 'To');
    }

    // 4. Handle route change: re-evaluate tariff, reset prices and estimate
    const effectiveFromOfficeId = dto.fromOfficeId?.trim() ?? order.fromOfficeId;
    const effectiveToOfficeId = dto.toOfficeId?.trim() ?? order.toOfficeId;
    const routeChanged =
      effectiveFromOfficeId !== order.fromOfficeId ||
      effectiveToOfficeId !== order.toOfficeId;

    let routeChangeResets: Record<string, any> | null = null;

    if (routeChanged) {
      if (effectiveFromOfficeId && effectiveToOfficeId && effectiveFromOfficeId === effectiveToOfficeId) {
        throw new BadRequestException(
          'Origin and destination offices cannot be the same',
        );
      }

      // When route changes, always reset all estimatedPrice and related fields to null
      routeChangeResets = {
        estimatedPrice: null,
        estimatedById: null,
        estimatedAt: null,
      };

      // Only re-evaluate status for orders still in an initial editable state
      const isInitial =
        order.status === OrderStatus.UNDER_REVIEW ||
        order.status === OrderStatus.PENDING_ESTIMATE ||
        order.status === OrderStatus.REGISTERED;

      if (isInitial) {
        const tariff = await this.prisma.tariff.findFirst({
          where: { fromOfficeId: effectiveFromOfficeId, toOfficeId: effectiveToOfficeId },
        });

        if (tariff) {
          // New route has a tariff: calculate price with new route tariff and lock tariffRateAtBooking
          const packagesToCalculate = dto.packages ?? order.packages;
          const totalBillableWeight = await this.calculatePackagesWinnerWeight(packagesToCalculate);

          const { totalPrice } = await this.calculateShippingPrice(
            totalBillableWeight,
            Number(tariff.pricePerKg),
          );

          routeChangeResets.status = OrderStatus.UNDER_REVIEW;
          routeChangeResets.tariffRateAtBooking = tariff.pricePerKg;
          routeChangeResets.price = totalPrice;
        } else {
          // New route has no tariff: inquiry flow, clear all pricing and tariff snapshot
          routeChangeResets.status = OrderStatus.PENDING_ESTIMATE;
          routeChangeResets.tariffRateAtBooking = null;
          routeChangeResets.price = 0;
        }
      }
    }

    // 5. Upload invoice file if provided
    let invoiceUrl: string | undefined = undefined;
    if (invoiceFile) {
      this.validateInvoiceFile(invoiceFile);
      try {
        const uploadResult = await this.uploadWithRetry(
          invoiceFile,
          'orders',
          3,
        );
        invoiceUrl = uploadResult.secureUrl;
      } catch (error: any) {
        this.logger.error(
          `Failed to upload invoice file for order: ${error?.message || error}`,
        );
        throw new InternalServerErrorException(
          'Failed to upload invoice file to Cloudinary. Please try again.',
        );
      }
    } else if (dto.invoiceUrl !== undefined) {
      invoiceUrl = dto.invoiceUrl;
    }

    // 6. Build update data from provided fields
    const data = this.buildUpdateData(dto, invoiceUrl);

    // Apply route change resets (resets estimatedPrice, estimatedById, estimatedAt, and sets price & status)
    if (routeChangeResets) {
      Object.assign(data, routeChangeResets);
    } else {
      // 6b. Route did not change: if packages are modified,
      // recalculate the price using the existing order's locked tariffRateAtBooking
      // (or fallback to estimatedPrice if tariffRateAtBooking is empty)
      const packagesModified = dto.packages !== undefined;

      if (packagesModified) {
        let lockedRate: number | null = null;

        if (order.tariffRateAtBooking !== null && order.tariffRateAtBooking !== undefined) {
          lockedRate = Number(order.tariffRateAtBooking);
        } else if (order.estimatedPrice !== null && order.estimatedPrice !== undefined) {
          lockedRate = Number(order.estimatedPrice);
        }

        const totalBillableWeight = await this.calculatePackagesWinnerWeight(dto.packages!);

        if (lockedRate !== null && !isNaN(lockedRate) && lockedRate > 0) {
          const { totalPrice } = await this.calculateShippingPrice(
            totalBillableWeight,
            lockedRate,
          );

          data.price = totalPrice;
        } else if (order.status !== OrderStatus.PENDING_ESTIMATE) {
          // Fallback for legacy orders created before tariffRateAtBooking was introduced
          const activeTariff = await this.prisma.tariff.findFirst({
            where: { fromOfficeId: order.fromOfficeId, toOfficeId: order.toOfficeId },
          });

          if (activeTariff) {
            const { totalPrice } = await this.calculateShippingPrice(
              totalBillableWeight,
              Number(activeTariff.pricePerKg),
            );

            data.price = totalPrice;
            data.tariffRateAtBooking = activeTariff.pricePerKg;
          }
        }
      }
    }

    // 7. Operator-specific fields
    if (isOperator) {
      if (dto.status !== undefined) {
        this.validateOperatorStatusTransition(order.status, dto.status);
        data.status = dto.status;
      }
      if (dto.tnVedCode !== undefined) {
        data.tnVedCode = dto.tnVedCode?.trim() || null;
      }
    }

    const updatedOrder = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id.trim()} FOR UPDATE`;

      const lockedOrder = await tx.order.findUnique({
        where: { id: id.trim() },
        select: { status: true },
      });

      if (!lockedOrder) {
        throw new NotFoundException(`Order with id "${id}" not found`);
      }

      const updateData: Prisma.OrderUpdateInput = { ...data };
      const nextStatus = data.status as OrderStatus | undefined;
      if (this.shouldClearDriverOnStatusChange(lockedOrder.status, nextStatus)) {
        updateData.driver = { disconnect: true };
      }

      if (dto.packages !== undefined) {
        await tx.orderPackage.deleteMany({
          where: { orderId: id.trim() },
        });
        if (dto.packages.length > 0) {
          await tx.orderPackage.createMany({
            data: dto.packages.map((pkg, index) => ({
              orderId: id.trim(),
              sortOrder: pkg.sortOrder !== undefined ? pkg.sortOrder : index,
              weight: pkg.weight,
              length: pkg.length,
              width: pkg.width,
              height: pkg.height,
            })),
          });
        }
      }

      if (dto.products !== undefined) {
        await tx.orderProduct.deleteMany({
          where: { orderId: id.trim() },
        });
        if (dto.products.length > 0) {
          await tx.orderProduct.createMany({
            data: dto.products.map((prod, index) => ({
              orderId: id.trim(),
              sortOrder: prod.sortOrder !== undefined ? prod.sortOrder : index,
              name: prod.name.trim(),
              weight: prod.weight,
              price: prod.price !== undefined && prod.price !== null ? prod.price : null,
              tnVedCode: prod.tnVedCode?.trim() || null,
            })),
          });
        }
      }

      return tx.order.update({
        where: { id: id.trim() },
        data: updateData,
        include: ORDER_DETAIL_INCLUDE,
      });
    });

    if (data.status && data.status !== order.status) {
      // When status becomes PENDING_ESTIMATE on update, notify operators via Telegram (same as on create)
      if (data.status === OrderStatus.PENDING_ESTIMATE) {
        await this.notifyOperatorsViaTelegram(updatedOrder);
      }
      await this.notifyCustomerOfStatusUpdate(updatedOrder, data.status);
    } else if (data.status === OrderStatus.PENDING_ESTIMATE && routeChanged) {
      // If route changed to a route requiring inquiry while already in PENDING_ESTIMATE, notify operators
      await this.notifyOperatorsViaTelegram(updatedOrder);
    }

    return updatedOrder;
  }

  private shouldClearDriverOnStatusChange(
    currentStatus: OrderStatus,
    nextStatus?: OrderStatus,
  ): boolean {
    return (
      currentStatus === OrderStatus.IN_TRANSIT &&
      nextStatus !== undefined &&
      nextStatus !== OrderStatus.IN_TRANSIT
    );
  }

  async updateStatus(id: string, status: OrderStatus) {
    if (!id || !id.trim()) {
      throw new BadRequestException('Order id is required');
    }

    if (!status) {
      throw new BadRequestException('Status is required');
    }

    const trimmedId = id.trim();

    const { oldStatus, updatedOrder } = await this.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${trimmedId} FOR UPDATE`;

        const order = await tx.order.findUnique({
          where: { id: trimmedId },
        });

        if (!order) {
          throw new NotFoundException(`Order with id "${id}" not found`);
        }

        this.validateOperatorStatusTransition(order.status, status);

        const shouldClearDriver = this.shouldClearDriverOnStatusChange(
          order.status,
          status,
        );

        const updated = await tx.order.update({
          where: { id: trimmedId },
          data: {
            status,
            ...(shouldClearDriver ? { driverId: null } : {}),
          },
          include: ORDER_DETAIL_INCLUDE,
        });

        return {
          oldStatus: order.status,
          updatedOrder: updated,
        };
      },
    );

    if (oldStatus !== status) {
      // When status becomes PENDING_ESTIMATE on status update, notify operators via Telegram
      if (status === OrderStatus.PENDING_ESTIMATE) {
        await this.notifyOperatorsViaTelegram(updatedOrder);
      }
      await this.notifyCustomerOfStatusUpdate(updatedOrder, status);
    }

    return updatedOrder;
  }

  async submitEstimate(
    id: string,
    user: UserFromJwt,
    dto: SubmitEstimateDto,
  ) {
    if (!id || !id.trim()) {
      throw new BadRequestException('Order id is required');
    }

    const order = await this.prisma.order.findUnique({
      where: { id: id.trim() },
    });

    if (!order) {
      throw new NotFoundException(`Order with id "${id}" not found`);
    }

    // Role verification: Only operators and admins can submit estimates
    if (user.role !== Role.ADMIN && user.role !== Role.OPERATOR) {
      throw new ForbiddenException(
        'Only operators and administrators can submit price estimates',
      );
    }

    // Office authorization: Operator must belong to the order's origin office
    if (user.role === Role.OPERATOR) {
      if (!user.officeId || user.officeId !== order.fromOfficeId) {
        throw new ForbiddenException(
          'Operators can only submit price estimates for orders originating from their assigned office',
        );
      }
    }

    // Status validation: Order must be in PENDING_ESTIMATE status
    if (order.status !== OrderStatus.PENDING_ESTIMATE) {
      throw new BadRequestException(
        `Cannot submit price estimate for an order with status "${order.status}". Order must be in PENDING_ESTIMATE status.`,
      );
    }

    // Prevent duplicate estimates / overwrites
    if (order.estimatedPrice !== null && order.estimatedPrice !== undefined) {
      throw new ConflictException(
        'A price estimate has already been submitted for this order',
      );
    }

    // Validate positive price in AMD
    const proposedPrice = Number(dto.estimatedPrice);
    if (!Number.isFinite(proposedPrice) || proposedPrice <= 0) {
      throw new BadRequestException(
        'Estimated shipping price must be a positive number in AMD',
      );
    }

    const updatedOrder = await this.prisma.order.update({
      where: { id: order.id },
      data: {
        estimatedPrice: new Prisma.Decimal(proposedPrice.toFixed(2)),
        estimatedById: user.id,
        estimatedAt: new Date(),
        price: dto.price,
        // Keep status as PENDING_ESTIMATE
      },
      include: ORDER_DETAIL_INCLUDE,
    });

    // Notify customer via Telegram (non-blocking)
    await this.notifyCustomerOfEstimateSubmitted(updatedOrder, proposedPrice);

    return updatedOrder;
  }

  async acceptEstimate(id: string, user: UserFromJwt) {
    if (!id || !id.trim()) {
      throw new BadRequestException('Order id is required');
    }

    const updatedOrder = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: id.trim() },
      });

      if (!order) {
        throw new NotFoundException(`Order with id "${id}" not found`);
      }

      // Security: Only the authenticated order owner can accept the estimate
      if (order.userId !== user.id) {
        throw new ForbiddenException(
          'Only the order owner can accept the price estimate',
        );
      }

      // Concurrency/State check: Must be in PENDING_ESTIMATE status
      if (order.status !== OrderStatus.PENDING_ESTIMATE) {
        throw new BadRequestException(
          `Cannot accept estimate for order with status "${order.status}". Order must be in PENDING_ESTIMATE status.`,
        );
      }

      // Must have an estimate submitted by operator
      if (order.estimatedPrice === null || order.estimatedPrice === undefined) {
        throw new BadRequestException(
          'Cannot accept estimate: No price estimate has been submitted by an operator yet',
        );
      }

      const estimatedPriceNum = Number(order.estimatedPrice);
      if (!Number.isFinite(estimatedPriceNum) || estimatedPriceNum <= 0) {
        throw new BadRequestException('The estimated shipping price is invalid');
      }

      // Concurrency-safe atomic transition: update where id and status match
      const updateResult = await tx.order.updateMany({
        where: {
          id: order.id,
          status: OrderStatus.PENDING_ESTIMATE,
        },
        data: {
          price: order.price ?? order.estimatedPrice,
          tariffRateAtBooking: order.tariffRateAtBooking ?? order.estimatedPrice,
          status: OrderStatus.REGISTERED,
        },
      });

      if (updateResult.count === 0) {
        throw new ConflictException(
          'Order status was updated concurrently. Please refresh and try again.',
        );
      }

      return tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: ORDER_DETAIL_INCLUDE,
      });
    });

    // Notify origin office operators via Telegram (non-blocking)
    await this.notifyOperatorsOfEstimateDecision(updatedOrder, 'accept');

    return updatedOrder;
  }

  async cancelEstimate(id: string, user: UserFromJwt) {
    if (!id || !id.trim()) {
      throw new BadRequestException('Order id is required');
    }

    const updatedOrder = await this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findUnique({
        where: { id: id.trim() },
      });

      if (!order) {
        throw new NotFoundException(`Order with id "${id}" not found`);
      }

      // Security: Only the authenticated order owner can cancel the tariff inquiry
      if (order.userId !== user.id) {
        throw new ForbiddenException(
          'Only the order owner can cancel the tariff inquiry',
        );
      }

      // Concurrency/State check: Must be in PENDING_ESTIMATE status
      if (order.status !== OrderStatus.PENDING_ESTIMATE) {
        throw new BadRequestException(
          `Cannot cancel tariff inquiry for order with status "${order.status}". Order must be in PENDING_ESTIMATE status.`,
        );
      }

      // Concurrency-safe atomic transition: update where id and status match
      const updateResult = await tx.order.updateMany({
        where: {
          id: order.id,
          status: OrderStatus.PENDING_ESTIMATE,
        },
        data: {
          status: OrderStatus.CANCELLED,
        },
      });

      if (updateResult.count === 0) {
        throw new ConflictException(
          'Order status was updated concurrently. Please refresh and try again.',
        );
      }

      return tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: ORDER_DETAIL_INCLUDE,
      });
    });

    // Notify origin office operators via Telegram (non-blocking)
    await this.notifyOperatorsOfEstimateDecision(updatedOrder, 'cancel');

    return updatedOrder;
  }

  async respondToEstimate(
    id: string,
    user: UserFromJwt,
    dto: RespondEstimateDto,
  ) {
    if (dto.action === EstimateAction.ACCEPT) {
      return this.acceptEstimate(id, user);
    } else if (dto.action === EstimateAction.CANCEL) {
      return this.cancelEstimate(id, user);
    } else {
      throw new BadRequestException(
        `Invalid action "${dto.action}". Must be "accept" or "cancel"`,
      );
    }
  }

  private attachOrderPricing<
    T extends OrderPricingInput & { payments?: OrderPaymentInput[] },
  >(order: T) {
    const pricing = calculateOrderPricing(order, order.payments ?? []);

    return {
      ...order,
      price: pricing.basePriceAMD.toFixed(2),
      additionalCharge: pricing.additionalCharge.toFixed(2),
      additionalChargeCurrency: pricing.additionalChargeCurrency,
      additionalChargeAMD: pricing.additionalChargeAMD.toFixed(2),
      totalPrice: pricing.totalPriceAMD.toFixed(2),
      totalPaid: pricing.totalPaidAMD.toFixed(2),
      remainingBalance: pricing.remainingBalanceAMD.toFixed(2),
    };
  }

  async findByOfficeId(officeId: string) {
    if (!officeId || !officeId.trim()) {
      throw new BadRequestException('officeId is required');
    }

    const orders = await this.prisma.order.findMany({
      where: {
        OR: [
          { fromOfficeId: officeId.trim() },
          { toOfficeId: officeId.trim() },
        ],
      },
      orderBy: { createdAt: 'desc' },
      include: ORDER_DETAIL_INCLUDE,
    });

    return orders.map((order) => this.attachOrderPricing(order));
  }

  async findOne(id: string, user: UserFromJwt) {
    if (!id || !id.trim()) {
      throw new BadRequestException('Order id is required');
    }

    const order = await this.prisma.order.findUnique({
      where: { id: id.trim() },
      include: {
        fromOffice: {
          include: {
            country: true,
          },
        },
        toOffice: {
          include: {
            country: true,
          },
        },
        receiver: true,
        packages: {
          orderBy: { sortOrder: 'asc' },
        },
        products: {
          orderBy: { sortOrder: 'asc' },
        },
        payments: true,
        estimatedBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            role: true,
          },
        },
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phoneNumber: true,
            code: true,
            companyName: true,
            taxpayerId: true,
            documentNumber: true,
            hyDocumentType: true,
            enDocumentType: true,
            ruDocumentType: true,
            isIndividual: true,
            role: true,
            receivers: {
              orderBy: { createdAt: 'desc' },
            },
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException(`Order with id "${id}" not found`);
    }

    if (user.role === Role.CUSTOMER && order.userId !== user.id) {
      throw new ForbiddenException('You do not have permission to view this order');
    }

    return this.attachOrderPricing(order);
  }

  async findAll() {
    return this.prisma.order.findMany({
      orderBy: { createdAt: 'desc' },
      include: {
        fromOffice: {
          include: {
            country: true,
          },
        },
        toOffice: {
          include: {
            country: true,
          },
        },
        receiver: true,
        packages: {
          orderBy: { sortOrder: 'asc' },
        },
        products: {
          orderBy: { sortOrder: 'asc' },
        },
        payments: true,
        estimatedBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
          },
        },
        createdBy: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            email: true,
            role: true,
          },
        },
        user: {
          select: {
            id: true,
            email: true,
            firstName: true,
            lastName: true,
            phoneNumber: true,
            code: true,
            companyName: true,
            isIndividual: true,
            role: true,
          },
        },
      },
    });
  }

  async findMyOrders(userId: string) {
    const orders = await this.prisma.order.findMany({
      where: { userId: userId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        trackingNumber: true,
        status: true,
        currency: true,
        rate: true,
        marketName: true,
        tariffRateAtBooking: true,
        price: true,
        additionalCharge: true,
        additionalChargeCurrency: true,
        isNew: true,
        packages: {
          orderBy: { sortOrder: 'asc' },
        },
        products: {
          orderBy: { sortOrder: 'asc' },
        },
        payments: true,
        invoiceUrl: true,
        qrCode: true,
        comment: true,
        estimatedPrice: true,
        estimatedById: true,
        estimatedAt: true,
        createdAt: true,
        fromOffice: {
          select: {
            id: true,
            city: true,
            province: true,
            fullAddress: true,
            country: { select: { id: true, enName: true, hyName: true, ruName: true } },
          },
        },
        toOffice: {
          select: {
            id: true,
            city: true,
            province: true,
            fullAddress: true,
            country: { select: { id: true, enName: true, hyName: true, ruName: true } },
          },
        },
        receiver: {
          select: {
            id: true,
            firstName: true,
            lastName: true,
            phoneNumber: true,
          },
        },
      },
    });

    return orders.map((order) => this.attachOrderPricing(order));
  }

  async getOriginOfficeSummary(officeId: string) {
    const packageStats = await this.prisma.orderPackage.aggregate({
      where: {
        order: {
          fromOfficeId: officeId,
          status: OrderStatus.ORIGIN_OFFICE,
        },
      },
      _count: {
        _all: true,
      },
      _sum: {
        weight: true,
      },
    });

    return {
      officeId,
      status: OrderStatus.ORIGIN_OFFICE,
      totalPackagesQuantity: packageStats._count._all,
      totalActualWeight: Number(packageStats._sum.weight ?? 0),
    };
  }

  private async notifyOperatorsViaTelegram(order: {
    id: string;
    trackingNumber?: string | null;
    status: OrderStatus;
    fromOfficeId: string;
    fromOffice?: { city?: string | null; province?: string | null } | null;
  }): Promise<void> {
    try {
      if (
        order.status !== OrderStatus.PENDING_ESTIMATE &&
        order.status !== OrderStatus.UNDER_REVIEW
      ) {
        return;
      }

      if (!order.fromOfficeId) {
        return;
      }

      const officeId = order.fromOfficeId.trim();

      // Find operators assigned to the order's origin office
      const operators = await this.prisma.user.findMany({
        where: {
          role: Role.OPERATOR,
          officeId,
        },
        select: {
          id: true,
          email: true,
          telegramChatId: true,
        },
      });

      // Format origin office name
      let fromOfficeName = '';
      if (order.fromOffice) {
        if (order.fromOffice.city && order.fromOffice.province && order.fromOffice.city !== order.fromOffice.province) {
          fromOfficeName = `${order.fromOffice.city}, ${order.fromOffice.province}`;
        } else {
          fromOfficeName = order.fromOffice.city || order.fromOffice.province || '';
        }
      }

      if (!fromOfficeName) {
        const office = await this.prisma.office.findUnique({
          where: { id: officeId },
          select: { city: true, province: true },
        });
        if (office) {
          if (office.city && office.province && office.city !== office.province) {
            fromOfficeName = `${office.city}, ${office.province}`;
          } else {
            fromOfficeName = office.city || office.province || '';
          }
        }
      }

      if (!fromOfficeName) {
        fromOfficeName = officeId;
      }

      const rawFrontendUrl = this.configService.get<string>('FRONTEND_URL') || 'https://www.amtrans.am/';
      const cleanFrontendUrl = rawFrontendUrl.trim().replace(/\/+$/, '');
      const orderUrl = `${cleanFrontendUrl}/dashboard/manage-orders/${order.id}`;

      const notificationParams = {
        trackingNumber: order.trackingNumber || order.id,
        fromOffice: fromOfficeName,
        orderUrl,
      };

      const telegramMessage = getOrderNotificationMessage(order.status, notificationParams);

      if (!telegramMessage) {
        return;
      }

      // Telegram recipients: deduplicate by telegramChatId
      const validTelegramRecipients = operators.filter(
        (op) => op.telegramChatId && op.telegramChatId.trim() !== '',
      );
      const seenChatIds = new Set<string>();
      const uniqueTelegramRecipients = validTelegramRecipients.filter((op) => {
        const chatId = op.telegramChatId!.trim();
        if (seenChatIds.has(chatId)) return false;
        seenChatIds.add(chatId);
        return true;
      });

      if (uniqueTelegramRecipients.length === 0) {
        this.logger.debug(
          `No operators with telegramChatId found for office ${officeId} (order ${order.id}). Telegram notification skipped.`,
        );
        return;
      }

      // Operators are notified via Telegram only (no email)
      const telegramPromises = uniqueTelegramRecipients.map(async (op) => {
        try {
          await this.telegramService.sendMessage(op.telegramChatId!.trim(), telegramMessage, { parse_mode: 'HTML' });
        } catch (err: any) {
          this.logger.warn(
            `Failed to send Telegram message to operator ${op.id} (chatId ${op.telegramChatId}) for order ${order.id}: ${err?.message || err}`,
          );
        }
      });

      await Promise.allSettled(telegramPromises);
    } catch (error: any) {
      this.logger.error(
        `Failed to process operator Telegram notifications for order ${order.id}: ${error?.message || error}`,
      );
    }
  }

  private async notifyCustomerOfEstimateSubmitted(
    order: {
      id: string;
      userId?: string | null;
      user?: { email?: string | null } | null;
      trackingNumber?: string | null;
      estimatedPrice?: Prisma.Decimal | number | null;
    },
    proposedPrice: number,
  ): Promise<void> {
    try {
      if (!order.userId && !order.user?.email) {
        this.logger.debug(
          `No userId or user relation on order ${order.id}. Skipping customer estimate notification.`,
        );
        return;
      }

      let customerEmail = order.user?.email;
      let customerTelegramChatId: string | null | undefined;
      let customerId = order.userId || '';

      if (!customerEmail || customerTelegramChatId === undefined) {
        const customer = await this.prisma.user.findUnique({
          where: { id: order.userId! },
          select: { id: true, email: true, telegramChatId: true },
        });

        if (!customer) {
          this.logger.warn(
            `Customer user ${order.userId} not found for order ${order.id}. Estimate notification skipped.`,
          );
          return;
        }

        customerId = customer.id;
        customerEmail = customer.email;
        customerTelegramChatId = customer.telegramChatId;
      }

      const rawFrontendUrl = this.configService.get<string>('FRONTEND_URL') || 'https://www.amtrans.am/';
      const cleanFrontendUrl = rawFrontendUrl.trim().replace(/\/+$/, '');
      const orderUrl = `${cleanFrontendUrl}/dashboard/orders`;

      const displayPrice = order.estimatedPrice !== null && order.estimatedPrice !== undefined
        ? Number(order.estimatedPrice)
        : proposedPrice;

      const templateParams = {
        trackingNumber: order.trackingNumber || order.id,
        estimatedPrice: displayPrice,
        orderUrl,
      };

      const message = getEstimateSubmittedTelegramTemplate(templateParams);

      const promises: Promise<any>[] = [];

      // Channel 1: Telegram
      if (customerTelegramChatId && customerTelegramChatId.trim() !== '') {
        promises.push(
          this.telegramService.sendMessage(customerTelegramChatId.trim(), message, { parse_mode: 'HTML' }).catch((err: any) => {
            this.logger.warn(
              `Failed to send Telegram estimate notification to customer ${customerId} for order ${order.id}: ${err?.message || err}`,
            );
          }),
        );
      } else {
        this.logger.debug(
          `Customer ${customerId} has no telegramChatId for order ${order.id}. Telegram estimate notification skipped.`,
        );
      }

      // Channel 2: Email
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (customerEmail && emailRegex.test(customerEmail.trim())) {
        promises.push(
          this.emailService.sendUserEstimateNotification(
            customerEmail.trim(),
            templateParams,
          ).catch((err: any) => {
            this.logger.warn(
              `Failed to send estimate email to customer ${customerId} (${customerEmail}) for order ${order.id}: ${err?.message || err}`,
            );
          }),
        );
      } else {
        this.logger.warn(
          `Customer ${customerId} has no valid email for order ${order.id}. Email estimate notification skipped.`,
        );
      }

      await Promise.allSettled(promises);
    } catch (error: any) {
      this.logger.error(
        `Failed to send estimate notification for order ${order.id}: ${error?.message || error}`,
        error?.stack,
      );
    }
  }

  private async notifyOperatorsOfEstimateDecision(
    order: {
      id: string;
      trackingNumber?: string | null;
      fromOfficeId?: string | null;
      estimatedPrice?: Prisma.Decimal | number | null;
    },
    decision: 'accept' | 'cancel',
  ): Promise<void> {
    try {
      if (!order.fromOfficeId) {
        return;
      }

      const officeId = order.fromOfficeId.trim();

      // Find operators assigned to the order's origin office
      const operators = await this.prisma.user.findMany({
        where: {
          role: Role.OPERATOR,
          officeId,
        },
        select: {
          id: true,
          email: true,
          telegramChatId: true,
        },
      });

      const rawFrontendUrl = this.configService.get<string>('FRONTEND_URL') || 'https://www.amtrans.am/';
      const cleanFrontendUrl = rawFrontendUrl.trim().replace(/\/+$/, '');
      const orderUrl = `${cleanFrontendUrl}/dashboard/manage-orders/${order.id}`;

      const displayPrice = order.estimatedPrice !== null && order.estimatedPrice !== undefined
        ? Number(order.estimatedPrice)
        : 0;

      const templateParams = {
        trackingNumber: order.trackingNumber || order.id,
        estimatedPrice: displayPrice,
        orderUrl,
      };

      const message =
        decision === 'accept'
          ? getEstimateAcceptedTelegramTemplate(templateParams)
          : getEstimateCancelledTelegramTemplate(templateParams);

      if (!message) {
        return;
      }

      // Telegram recipients: deduplicate by telegramChatId
      const validTelegramRecipients = operators.filter(
        (op) => op.telegramChatId && op.telegramChatId.trim() !== '',
      );
      const seenChatIds = new Set<string>();
      const uniqueTelegramRecipients = validTelegramRecipients.filter((op) => {
        const chatId = op.telegramChatId!.trim();
        if (seenChatIds.has(chatId)) return false;
        seenChatIds.add(chatId);
        return true;
      });

      if (uniqueTelegramRecipients.length === 0) {
        this.logger.debug(
          `No operators with telegramChatId found for office ${officeId} on estimate decision (${decision}). Telegram notification skipped.`,
        );
        return;
      }

      // Operators are notified via Telegram only (no email)
      const telegramPromises = uniqueTelegramRecipients.map(async (op) => {
        try {
          await this.telegramService.sendMessage(op.telegramChatId!.trim(), message, { parse_mode: 'HTML' });
        } catch (err: any) {
          this.logger.warn(
            `Failed to send Telegram estimate decision message to operator ${op.id} (chatId ${op.telegramChatId}) for order ${order.id}: ${err?.message || err}`,
          );
        }
      });

      await Promise.allSettled(telegramPromises);
    } catch (error: any) {
      this.logger.error(
        `Failed to process operator estimate decision Telegram notifications for order ${order.id} (${decision}): ${error?.message || error}`,
        error?.stack,
      );
    }
  }

  private async notifyCustomerOfStatusUpdate(
    order: {
      id: string;
      userId?: string | null;
      user?: { email?: string | null } | null;
      trackingNumber?: string | null;
      status: OrderStatus;
    },
    newStatus: OrderStatus,
  ): Promise<void> {
    try {
      if (!order.userId && !order.user?.email) {
        this.logger.debug(
          `No userId or user relation on order ${order.id}. Skipping customer status update notification (${newStatus}).`,
        );
        return;
      }

      let customerEmail = order.user?.email;
      let customerTelegramChatId: string | null | undefined;
      let customerId = order.userId || '';

      if (!customerEmail || customerTelegramChatId === undefined) {
        const customer = await this.prisma.user.findUnique({
          where: { id: order.userId! },
          select: { id: true, email: true, telegramChatId: true },
        });

        if (!customer) {
          this.logger.warn(
            `Customer user ${order.userId} not found for order ${order.id}. Status update notification skipped.`,
          );
          return;
        }

        customerId = customer.id;
        customerEmail = customer.email;
        customerTelegramChatId = customer.telegramChatId;
      }

      const rawFrontendUrl = this.configService.get<string>('FRONTEND_URL') || 'https://www.amtrans.am/';
      const cleanFrontendUrl = rawFrontendUrl.trim().replace(/\/+$/, '');
      const orderUrl = `${cleanFrontendUrl}/dashboard/orders`;

      const params = {
        trackingNumber: order.trackingNumber || order.id,
        orderUrl,
      };

      const message = getCustomerStatusUpdateTelegramTemplate(newStatus, params);

      const promises: Promise<any>[] = [];

      // Attempt Telegram channel
      if (message && customerTelegramChatId && customerTelegramChatId.trim() !== '') {
        promises.push(
          this.telegramService.sendMessage(customerTelegramChatId.trim(), message, { parse_mode: 'HTML' }).catch((err: any) => {
            this.logger.warn(
              `Failed to send Telegram status update notification to customer ${customerId} for order ${order.id} (${newStatus}): ${err?.message || err}`,
            );
          }),
        );
      } else {
        this.logger.debug(
          `Customer ${customerId} has no telegramChatId for order ${order.id}. Telegram status update notification skipped.`,
        );
      }

      // Attempt Email channel
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (customerEmail && emailRegex.test(customerEmail.trim())) {
        promises.push(
          this.emailService.sendUserOrderStatusUpdateNotification(
            customerEmail.trim(),
            newStatus,
            params,
          ).catch((err: any) => {
            this.logger.warn(
              `Failed to send status update email to customer ${customerId} (${customerEmail}) for order ${order.id} (${newStatus}): ${err?.message || err}`,
            );
          }),
        );
      } else {
        this.logger.warn(
          `Customer ${customerId} has no valid email for order ${order.id}. Email status update notification skipped.`,
        );
      }

      await Promise.allSettled(promises);
    } catch (error: any) {
      this.logger.error(
        `Failed to process dual-channel status update notification for order ${order.id} (${newStatus}): ${error?.message || error}`,
        error?.stack,
      );
    }
  }

  private validateInvoiceFile(file: Express.Multer.File) {
    if (!file || !file.buffer || file.buffer.length === 0) {
      throw new BadRequestException('Invoice file buffer is empty');
    }

    if (file.size && file.size > MAX_FILE_SIZE) {
      throw new BadRequestException(
        'Invoice file size exceeds the maximum limit of 10MB',
      );
    }

    if (file.buffer.length > MAX_FILE_SIZE) {
      throw new BadRequestException(
        'Invoice file size exceeds the maximum limit of 10MB',
      );
    }

    const isAllowedMime =
      ALLOWED_MIME_TYPES.includes(file.mimetype) ||
      file.mimetype?.startsWith('image/') ||
      file.mimetype === 'application/pdf';

    const isPdfExt =
      file.originalname && file.originalname.toLowerCase().endsWith('.pdf');
    const isImageExt =
      file.originalname &&
      /\.(jpg|jpeg|png|webp|gif|bmp)$/i.test(file.originalname);

    if (!isAllowedMime && !isPdfExt && !isImageExt) {
      throw new BadRequestException(
        'Invalid file type. Only images (JPEG, PNG, WEBP, GIF) and PDF files are allowed for invoices.',
      );
    }
  }

  private async generateAndUploadQrCode(orderId: string): Promise<string | null> {
    const frontendUrl =
      this.configService.get<string>('FRONTEND_URL') ||
      process.env.FRONTEND_URL ||
      'https://www.amtrans.am/';
    const cleanFrontendUrl = frontendUrl.trim().replace(/\/+$/, '');
    const qrContent = `${cleanFrontendUrl}/dashboard/manage-orders/${orderId}`;

    try {
      const qrBuffer = await QRCode.toBuffer(qrContent, {
        type: 'png',
        width: 300,
        margin: 2,
        errorCorrectionLevel: 'M',
      });

      const uploadResult = await this.uploadWithRetry(
        qrBuffer,
        'orders',
        3,
      );

      return uploadResult.secureUrl;
    } catch (error: any) {
      this.logger.error(
        `Failed to generate or upload QR code for order ${orderId}: ${error?.message || error}`,
      );
      return null;
    }
  }

  private async uploadWithRetry(
    file: { buffer: Buffer } | Buffer,
    folder: string,
    maxRetries = 3,
  ): Promise<CloudinaryUploadResult> {
    let lastError: any;
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await this.cloudinaryService.uploadImage(file, folder);
      } catch (error: any) {
        lastError = error;
        this.logger.warn(
          `Cloudinary upload attempt ${attempt}/${maxRetries} to "${folder}" failed: ${error?.message || error}`,
        );
        if (attempt < maxRetries) {
          await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        }
      }
    }
    throw lastError;
  }

  async bulkDeleteOrders(
    orderIds: string[],
  ): Promise<{ deletedCount: number }> {
    const uniqueOrderIds = Array.from(
      new Set(
        (orderIds || [])
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter(Boolean),
      ),
    );

    if (uniqueOrderIds.length === 0) {
      throw new BadRequestException(
        'orderIds must be a non-empty array of valid order IDs',
      );
    }

    const result = await this.prisma.$transaction(async (tx) => {
      return tx.order.deleteMany({
        where: {
          id: { in: uniqueOrderIds },
        },
      });
    });

    return {
      deletedCount: result.count,
    };
  }

  async setAdditionalCharge(
    orderId: string,
    user: UserFromJwt,
    dto: SetAdditionalChargeDto,
  ) {
    if (
      dto.amount === undefined ||
      dto.amount === null ||
      Number.isNaN(dto.amount) ||
      dto.amount < 0
    ) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'INVALID_ADDITIONAL_CHARGE_AMOUNT',
        message: 'Additional charge amount must not be negative',
      });
    }

    let amountDecimal: Prisma.Decimal;
    try {
      amountDecimal = new Prisma.Decimal(dto.amount);
    } catch {
      throw new BadRequestException({
        statusCode: 400,
        error: 'INVALID_ADDITIONAL_CHARGE_AMOUNT',
        message: 'Invalid additional charge amount format',
      });
    }

    if (amountDecimal.lt(0)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'INVALID_ADDITIONAL_CHARGE_AMOUNT',
        message: 'Additional charge amount must not be negative',
      });
    }

    if (amountDecimal.gt(0)) {
      if (!dto.currency) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'ADDITIONAL_CHARGE_CURRENCY_REQUIRED',
          message: 'currency is required when additional charge is greater than zero',
        });
      }
      if (
        dto.currency !== PaymentCurrency.AMD &&
        dto.currency !== PaymentCurrency.RUB
      ) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'UNSUPPORTED_ADDITIONAL_CHARGE_CURRENCY',
          message: 'currency must be either AMD or RUB',
        });
      }
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;

      const order = await tx.order.findUnique({
        where: { id: orderId },
        include: {
          payments: true,
        },
      });

      if (!order) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'ORDER_NOT_FOUND',
          message: 'Order not found',
        });
      }

      if (user.role === Role.OPERATOR) {
        if (!user.officeId) {
          throw new ForbiddenException({
            statusCode: 403,
            message: 'You are not assigned to any office',
          });
        }
        if (
          order.fromOfficeId !== user.officeId &&
          order.toOfficeId !== user.officeId
        ) {
          throw new ForbiddenException({
            statusCode: 403,
            message:
              'You can only update additional charges for orders involving your office',
          });
        }
      }

      const isClearing = amountDecimal.eq(0);
      let nextCurrency: PaymentCurrency | null = null;
      let nextAmount = new Prisma.Decimal(0);

      if (!isClearing) {
        nextCurrency = dto.currency!;
        nextAmount = amountDecimal;

        if (nextCurrency === PaymentCurrency.RUB) {
          if (!order.rate || new Prisma.Decimal(order.rate).lte(0)) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'ORDER_RATE_NOT_AVAILABLE',
              message: 'Order exchange rate is not available or invalid',
            });
          }
        }
      }

      const updatedOrder = await tx.order.update({
        where: { id: order.id },
        data: {
          additionalCharge: nextAmount,
          additionalChargeCurrency: nextCurrency,
        },
      });

      const pricing = calculateOrderPricing(updatedOrder, order.payments);

      return {
        orderId: updatedOrder.id,
        price: pricing.basePriceAMD.toFixed(2),
        additionalCharge: pricing.additionalCharge.toFixed(2),
        additionalChargeCurrency: pricing.additionalChargeCurrency,
        additionalChargeAMD: pricing.additionalChargeAMD.toFixed(2),
        totalPrice: pricing.totalPriceAMD.toFixed(2),
        remainingBalance: pricing.remainingBalanceAMD.toFixed(2),
      };
    });
  }

  async assignDriver(orderId: string, dto: AssignDriverDto) {
    const trimmedOrderId = orderId?.trim();
    if (!trimmedOrderId) {
      throw new BadRequestException('Order id is required');
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${trimmedOrderId} FOR UPDATE`;

      const order = await tx.order.findUnique({
        where: { id: trimmedOrderId },
      });

      if (!order) {
        throw new NotFoundException(`Order with id "${trimmedOrderId}" not found`);
      }

      if (order.status !== OrderStatus.IN_TRANSIT) {
        throw new BadRequestException(
          'Driver can only be assigned or unassigned when order status is IN_TRANSIT',
        );
      }

      if (dto.driverId !== null) {
        const driver = await tx.driver.findUnique({
          where: { id: dto.driverId },
        });

        if (!driver) {
          throw new NotFoundException(`Driver with id "${dto.driverId}" not found`);
        }
      }

      const updatedOrder = await tx.order.update({
        where: { id: order.id },
        data: {
          driverId: dto.driverId,
        },
        include: {
          ...ORDER_DETAIL_INCLUDE,
          driver: true,
        },
      });

      return this.attachOrderPricing(updatedOrder);
    });
  }
}
