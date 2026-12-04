import { BadRequestException } from '@nestjs/common';
import { PaymentCurrency, Prisma } from '../../generated/prisma';
import { roundCurrencyAmount } from './currency.utils';

export interface OrderPricingInput {
  price: Prisma.Decimal.Value | null | undefined;
  additionalCharge?: Prisma.Decimal.Value | null | undefined;
  additionalChargeCurrency?: PaymentCurrency | null | undefined;
  rate?: Prisma.Decimal.Value | null | undefined;
}

export interface OrderPaymentInput {
  amount: Prisma.Decimal.Value;
  currency: PaymentCurrency;
}

export interface CalculatedOrderPricing {
  basePriceAMD: Prisma.Decimal;
  additionalCharge: Prisma.Decimal;
  additionalChargeCurrency: PaymentCurrency | null;
  additionalChargeAMD: Prisma.Decimal;
  totalPriceAMD: Prisma.Decimal;
  totalPaidAMD: Prisma.Decimal;
  remainingBalanceAMD: Prisma.Decimal;
}

/**
 * Calculates additionalChargeAMD using Order.rate when currency is RUB.
 * Never fetches a new exchange rate.
 */
export function calculateAdditionalChargeAMD(
  additionalCharge: Prisma.Decimal.Value | null | undefined,
  additionalChargeCurrency: PaymentCurrency | null | undefined,
  rate: Prisma.Decimal.Value | null | undefined,
): Prisma.Decimal {
  const chargeDecimal = new Prisma.Decimal(additionalCharge ?? 0);
  if (chargeDecimal.lte(0) || !additionalChargeCurrency) {
    return new Prisma.Decimal(0);
  }

  if (additionalChargeCurrency === PaymentCurrency.AMD) {
    return new Prisma.Decimal(
      roundCurrencyAmount(chargeDecimal.toNumber(), 'AMD'),
    );
  }

  if (additionalChargeCurrency === PaymentCurrency.RUB) {
    if (!rate || new Prisma.Decimal(rate).lte(0)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'ORDER_RATE_NOT_AVAILABLE',
        message: 'Order exchange rate is not available or invalid',
      });
    }
    const rateDecimal = new Prisma.Decimal(rate);
    const convertedAMD = chargeDecimal.mul(rateDecimal);
    return new Prisma.Decimal(
      roundCurrencyAmount(convertedAMD.toNumber(), 'AMD'),
    );
  }

  throw new BadRequestException({
    statusCode: 400,
    error: 'UNSUPPORTED_ADDITIONAL_CHARGE_CURRENCY',
    message: 'Unsupported additional charge currency',
  });
}

/**
 * Calculates totalPaidAMD from existing payments using Prisma.Decimal arithmetic.
 */
export function calculateTotalPaidAMD(
  payments: OrderPaymentInput[],
  rate: Prisma.Decimal.Value | null | undefined,
): Prisma.Decimal {
  let totalPaidAMD = new Prisma.Decimal(0);

  for (const payment of payments) {
    const paymentAmount = new Prisma.Decimal(payment.amount);
    if (payment.currency === PaymentCurrency.AMD) {
      totalPaidAMD = totalPaidAMD.add(
        new Prisma.Decimal(roundCurrencyAmount(paymentAmount.toNumber(), 'AMD')),
      );
    } else if (payment.currency === PaymentCurrency.RUB) {
      if (!rate || new Prisma.Decimal(rate).lte(0)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'ORDER_RATE_NOT_AVAILABLE',
          message: 'Order exchange rate is not available or invalid for calculation',
        });
      }
      const rubRounded = roundCurrencyAmount(paymentAmount.toNumber(), 'RUB');
      const amdEq = roundCurrencyAmount(
        new Prisma.Decimal(rubRounded).mul(new Prisma.Decimal(rate)).toNumber(),
        'AMD',
      );
      totalPaidAMD = totalPaidAMD.add(new Prisma.Decimal(amdEq));
    }
  }

  return new Prisma.Decimal(roundCurrencyAmount(totalPaidAMD.toNumber(), 'AMD'));
}

/**
 * Computes full order pricing breakdown (base price, additional charge, total, paid, remaining).
 * Supports negative remainingBalanceAMD when existing payments exceed totalPriceAMD (overpayment).
 */
export function calculateOrderPricing(
  order: OrderPricingInput,
  payments: OrderPaymentInput[],
): CalculatedOrderPricing {
  const basePriceAMD = new Prisma.Decimal(
    roundCurrencyAmount(order.price ?? 0, 'AMD'),
  );
  const additionalCharge = new Prisma.Decimal(order.additionalCharge ?? 0);
  const additionalChargeCurrency =
    additionalCharge.gt(0) && order.additionalChargeCurrency
      ? order.additionalChargeCurrency
      : null;

  const additionalChargeAMD = calculateAdditionalChargeAMD(
    additionalCharge,
    additionalChargeCurrency,
    order.rate,
  );

  const totalPriceAMD = basePriceAMD.add(additionalChargeAMD);
  const totalPaidAMD = calculateTotalPaidAMD(payments, order.rate);

  const rawRemaining = totalPriceAMD.sub(totalPaidAMD);
  let remainingBalanceAMD: Prisma.Decimal;
  if (rawRemaining.gt(0) && rawRemaining.lt(5)) {
    // Prevent ghost positive balances < 5 AMD
    remainingBalanceAMD = new Prisma.Decimal(0);
  } else {
    remainingBalanceAMD = new Prisma.Decimal(
      roundCurrencyAmount(rawRemaining.toNumber(), 'AMD'),
    );
  }

  return {
    basePriceAMD,
    additionalCharge: additionalCharge.gt(0)
      ? additionalCharge
      : new Prisma.Decimal(0),
    additionalChargeCurrency,
    additionalChargeAMD,
    totalPriceAMD,
    totalPaidAMD,
    remainingBalanceAMD,
  };
}
