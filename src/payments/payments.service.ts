import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PaymentCurrency, Prisma, Role } from '../../generated/prisma';
import { UserFromJwt } from '../auth/jwt.strategy';
import { PrismaService } from '../prisma/prisma.service';
import { roundCurrencyAmount } from '../common/currency.utils';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { GetCashDeskQueryDto } from './dto/get-cash-desk-query.dto';

export type PaymentStatus = 'UNPAID' | 'PARTIALLY_PAID' | 'PAID';

export interface PaymentSummary {
  orderTotalAMD: string;
  totalPaidAMD: string;
  remainingAMD: string;
  remainingRUB: string;
  paymentStatus: PaymentStatus;
}

export interface CreatePaymentResponse {
  id: string;
  orderId: string;
  amount: string;
  currency: PaymentCurrency;
  createdById: string;
  createdAt: Date;
  paymentSummary: PaymentSummary;
}

export interface CashDeskOperator {
  firstName: string | null;
  lastName: string | null;
}

export interface CashDeskOffice {
  fullAddress: string;
}

export interface CashDeskPaymentItem {
  id: string;
  amount: string;
  currency: PaymentCurrency;
  createdAt: Date;
  operator: CashDeskOperator;
  office: CashDeskOffice | null;
}

export interface CashDeskResponse {
  items: CashDeskPaymentItem[];
  total: number;
}

@Injectable()
export class PaymentsService {
  constructor(private readonly prisma: PrismaService) {}

  async createPayment(
    orderId: string,
    user: UserFromJwt,
    dto: CreatePaymentDto,
  ): Promise<CreatePaymentResponse> {
    // 1. Validate payment amount
    if (dto.amount === undefined || dto.amount === null || isNaN(dto.amount) || dto.amount <= 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'INVALID_PAYMENT_AMOUNT',
        message: 'Payment amount must be greater than zero',
      });
    }

    let paymentAmountDecimal: Prisma.Decimal;
    try {
      paymentAmountDecimal = new Prisma.Decimal(dto.amount);
    } catch {
      throw new BadRequestException({
        statusCode: 400,
        error: 'INVALID_PAYMENT_AMOUNT',
        message: 'Invalid payment amount format',
      });
    }

    if (paymentAmountDecimal.lte(0)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'INVALID_PAYMENT_AMOUNT',
        message: 'Payment amount must be greater than zero',
      });
    }

    // 2. Validate currency
    if (dto.currency !== PaymentCurrency.AMD && dto.currency !== PaymentCurrency.RUB) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'UNSUPPORTED_PAYMENT_CURRENCY',
        message: 'Unsupported payment currency',
      });
    }

    // 3. Execute transaction with safe row locking
    return this.prisma.$transaction(async (tx) => {
      // Safely serialize concurrent payment attempts for the same order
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

      // Authorization check for OPERATOR
      if (user.role === Role.OPERATOR) {
        if (!user.officeId) {
          throw new ForbiddenException({
            statusCode: 403,
            message: 'You are not assigned to any office',
          });
        }
        if (order.fromOfficeId !== user.officeId && order.toOfficeId !== user.officeId) {
          throw new ForbiddenException({
            statusCode: 403,
            message: 'You can only register payments for orders involving your office',
          });
        }
      }

      // Check exchange rate if currency is RUB
      if (dto.currency === PaymentCurrency.RUB) {
        if (!order.rate || new Prisma.Decimal(order.rate).lte(0)) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'ORDER_RATE_NOT_AVAILABLE',
            message: 'Order exchange rate is not available or invalid',
          });
        }
      }

      const orderTotalAMD = new Prisma.Decimal(
        roundCurrencyAmount(order.price ?? 0, 'AMD'),
      );

      // Calculate existing paid AMD using Prisma.Decimal and rounded amounts
      let existingPaidAMD = new Prisma.Decimal(0);
      for (const payment of order.payments) {
        const paymentAmount = new Prisma.Decimal(payment.amount);
        if (payment.currency === PaymentCurrency.AMD) {
          existingPaidAMD = existingPaidAMD.add(
            new Prisma.Decimal(roundCurrencyAmount(paymentAmount.toNumber(), 'AMD')),
          );
        } else if (payment.currency === PaymentCurrency.RUB) {
          if (!order.rate || new Prisma.Decimal(order.rate).lte(0)) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'ORDER_RATE_NOT_AVAILABLE',
              message: 'Order exchange rate is not available or invalid for calculation',
            });
          }
          const rubRounded = roundCurrencyAmount(paymentAmount.toNumber(), 'RUB');
          const amdEq = roundCurrencyAmount(
            new Prisma.Decimal(rubRounded).mul(new Prisma.Decimal(order.rate)).toNumber(),
            'AMD',
          );
          existingPaidAMD = existingPaidAMD.add(new Prisma.Decimal(amdEq));
        }
      }
      existingPaidAMD = new Prisma.Decimal(
        roundCurrencyAmount(existingPaidAMD.toNumber(), 'AMD'),
      );

      const currentRemainingAMD = new Prisma.Decimal(
        roundCurrencyAmount(Math.max(0, orderTotalAMD.sub(existingPaidAMD).toNumber()), 'AMD'),
      );

      // Reject if order is already completed
      if (currentRemainingAMD.lte(0)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'PAYMENT_ALREADY_COMPLETED',
          message: 'Order is already fully paid',
        });
      }

      // Calculate new payment's AMD equivalent and validate limits
      let newPaymentAMD: Prisma.Decimal;
      if (dto.currency === PaymentCurrency.AMD) {
        const paymentAmountAMD = roundCurrencyAmount(dto.amount, 'AMD');
        if (paymentAmountAMD > currentRemainingAMD.toNumber()) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'PAYMENT_EXCEEDS_REMAINING_BALANCE',
            message: 'Payment amount exceeds the remaining balance',
          });
        }
        newPaymentAMD = new Prisma.Decimal(paymentAmountAMD);
      } else {
        const rateDecimal = new Prisma.Decimal(order.rate as Prisma.Decimal.Value);
        const currentRemainingRUB = roundCurrencyAmount(
          currentRemainingAMD.div(rateDecimal).toNumber(),
          'RUB',
        );
        const paymentAmountRUB = roundCurrencyAmount(dto.amount, 'RUB');

        if (paymentAmountRUB > currentRemainingRUB) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'PAYMENT_EXCEEDS_REMAINING_BALANCE',
            message: 'Payment amount exceeds the remaining balance',
          });
        }

        // If paying exact remaining RUB, clear remaining AMD balance exactly to prevent ghost balances
        if (paymentAmountRUB === currentRemainingRUB) {
          newPaymentAMD = currentRemainingAMD;
        } else {
          const convertedAMD = roundCurrencyAmount(
            new Prisma.Decimal(paymentAmountRUB).mul(rateDecimal).toNumber(),
            'AMD',
          );
          newPaymentAMD = new Prisma.Decimal(Math.min(currentRemainingAMD.toNumber(), convertedAMD));
        }
      }

      // Create payment record
      const createdPayment = await tx.payment.create({
        data: {
          orderId: order.id,
          amount: paymentAmountDecimal,
          currency: dto.currency,
          createdById: user.id,
        },
      });

      // Recalculate totals
      const totalPaidAMD = existingPaidAMD.add(newPaymentAMD);
      let remainingAMDNum = roundCurrencyAmount(
        Math.max(0, orderTotalAMD.sub(totalPaidAMD).toNumber()),
        'AMD',
      );
      // Prevent ghost balances: rounding difference < 5 AMD clears remaining balance to 0
      if (remainingAMDNum < 5) {
        remainingAMDNum = 0;
      }
      const remainingAMD = new Prisma.Decimal(remainingAMDNum);

      let remainingRUB: Prisma.Decimal;
      if (remainingAMD.eq(0)) {
        remainingRUB = new Prisma.Decimal(0);
      } else if (order.rate && new Prisma.Decimal(order.rate).gt(0)) {
        const rateDecimal = new Prisma.Decimal(order.rate as Prisma.Decimal.Value);
        const roundedRub = roundCurrencyAmount(remainingAMD.div(rateDecimal).toNumber(), 'RUB');
        remainingRUB = new Prisma.Decimal(roundedRub);
      } else {
        remainingRUB = new Prisma.Decimal(0);
      }

      let paymentStatus: PaymentStatus = 'PARTIALLY_PAID';
      if (remainingAMD.eq(0)) {
        paymentStatus = 'PAID';
      } else if (totalPaidAMD.eq(0)) {
        paymentStatus = 'UNPAID';
      }

      return {
        id: createdPayment.id,
        orderId: createdPayment.orderId,
        amount: new Prisma.Decimal(createdPayment.amount).toFixed(2),
        currency: createdPayment.currency,
        createdById: createdPayment.createdById,
        createdAt: createdPayment.createdAt,
        paymentSummary: {
          orderTotalAMD: orderTotalAMD.toFixed(2),
          totalPaidAMD: totalPaidAMD.toFixed(2),
          remainingAMD: remainingAMD.toFixed(2),
          remainingRUB: remainingRUB.toFixed(2),
          paymentStatus,
        },
      };
    });
  }

  private isValidCalendarDate(dateStr: string): boolean {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return false;
    const [y, m, d] = dateStr.split('-').map(Number);
    const date = new Date(Date.UTC(y, m - 1, d));
    return (
      date.getUTCFullYear() === y &&
      date.getUTCMonth() === m - 1 &&
      date.getUTCDate() === d
    );
  }

  async getCashDesk(query: GetCashDeskQueryDto): Promise<CashDeskResponse> {
    const { fromDate, toDate, officeId } = query;

    // 1. Validate dates if provided
    if (fromDate && !this.isValidCalendarDate(fromDate)) {
      throw new BadRequestException(
        'Invalid fromDate, must be a valid calendar date in YYYY-MM-DD format',
      );
    }

    if (toDate && !this.isValidCalendarDate(toDate)) {
      throw new BadRequestException(
        'Invalid toDate, must be a valid calendar date in YYYY-MM-DD format',
      );
    }

    if (fromDate && toDate && fromDate > toDate) {
      throw new BadRequestException('fromDate cannot be greater than toDate');
    }

    // 2. Validate office if provided
    if (officeId) {
      const office = await this.prisma.office.findUnique({
        where: { id: officeId.trim() },
      });
      if (!office) {
        throw new NotFoundException(`Office with id "${officeId}" not found`);
      }
    }

    // 3. Build Prisma where clause
    const where: Prisma.PaymentWhereInput = {};

    // Asia/Yerevan timezone convention (UTC+4)
    if (fromDate || toDate) {
      const createdAtFilter: Prisma.DateTimeFilter = {};

      if (fromDate) {
        createdAtFilter.gte = new Date(`${fromDate}T00:00:00+04:00`);
      }

      if (toDate) {
        const [y, m, d] = toDate.split('-').map(Number);
        const utcDate = new Date(Date.UTC(y, m - 1, d));
        utcDate.setUTCDate(utcDate.getUTCDate() + 1);
        const nextY = utcDate.getUTCFullYear();
        const nextM = String(utcDate.getUTCMonth() + 1).padStart(2, '0');
        const nextD = String(utcDate.getUTCDate()).padStart(2, '0');
        createdAtFilter.lt = new Date(
          `${nextY}-${nextM}-${nextD}T00:00:00+04:00`,
        );
      }

      where.createdAt = createdAtFilter;
    }

    if (officeId) {
      where.createdBy = {
        officeId: officeId.trim(),
      };
    }

    // 4. Query payments in single Prisma query ordered newest first
    const payments = await this.prisma.payment.findMany({
      where,
      orderBy: {
        createdAt: 'desc',
      },
      select: {
        id: true,
        amount: true,
        currency: true,
        createdAt: true,
        createdBy: {
          select: {
            firstName: true,
            lastName: true,
            office: {
              select: {
                fullAddress: true,
              },
            },
          },
        },
      },
    });

    // 5. Map items safely handling nullable operator names and office relations
    const items: CashDeskPaymentItem[] = payments.map((payment) => ({
      id: payment.id,
      amount: new Prisma.Decimal(payment.amount).toFixed(2),
      currency: payment.currency,
      createdAt: payment.createdAt,
      operator: {
        firstName: payment.createdBy?.firstName ?? null,
        lastName: payment.createdBy?.lastName ?? null,
      },
      office: payment.createdBy?.office
        ? {
            fullAddress: payment.createdBy.office.fullAddress,
          }
        : null,
    }));

    return {
      items,
      total: items.length,
    };
  }
}
