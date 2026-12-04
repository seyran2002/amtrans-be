import { Type } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  Min,
} from 'class-validator';
import { PaymentCurrency } from '../../../generated/prisma';

export class SetAdditionalChargeDto {
  @Type(() => Number)
  @IsNumber({}, { message: 'amount must be a valid number' })
  @Min(0, { message: 'amount must not be negative' })
  @IsNotEmpty({ message: 'amount is required' })
  amount: number;

  @IsOptional()
  @IsEnum(PaymentCurrency, {
    message: 'currency must be either AMD or RUB',
  })
  currency?: PaymentCurrency;
}
