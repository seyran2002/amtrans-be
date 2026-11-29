import { Type } from 'class-transformer';
import { IsEnum, IsNotEmpty, IsNumber, IsPositive } from 'class-validator';
import { PaymentCurrency } from '../../../generated/prisma';

export class CreatePaymentDto {
  @Type(() => Number)
  @IsNumber({}, { message: 'amount must be a valid number' })
  @IsPositive({ message: 'amount must be positive' })
  @IsNotEmpty({ message: 'amount is required' })
  amount: number;

  @IsEnum(PaymentCurrency, {
    message: 'currency must be either AMD or RUB',
  })
  @IsNotEmpty({ message: 'currency is required' })
  currency: PaymentCurrency;
}
