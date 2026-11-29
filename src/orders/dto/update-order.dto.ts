import { Type, Transform, plainToInstance } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsBoolean,
  IsString,
  Min,
  IsArray,
  ArrayMinSize,
  ValidateNested,
} from 'class-validator';
import { Currency, OrderStatus } from '../../../generated/prisma';
import { OrderPackageDto, OrderProductDto } from './create-order.dto';

export class UpdateOrderDto {
  @IsOptional()
  @IsString({ message: 'fromOfficeId must be a string' })
  @IsNotEmpty({ message: 'fromOfficeId cannot be empty' })
  fromOfficeId?: string;

  @IsOptional()
  @IsString({ message: 'toOfficeId must be a string' })
  @IsNotEmpty({ message: 'toOfficeId cannot be empty' })
  toOfficeId?: string;

  @IsOptional()
  @IsString({ message: 'receiverId must be a string' })
  receiverId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'price must be a valid number' })
  @Min(0, { message: 'price must be non-negative' })
  price?: number;

  @IsOptional()
  @IsEnum(Currency, {
    message: 'currency must be a valid Currency enum (USD, AED, EUR, RUB, AMD)',
  })
  currency?: Currency;

  @IsOptional()
  @IsString({ message: 'marketName must be a string' })
  marketName?: string;

  @IsOptional()
  @IsString({ message: 'comment must be a string' })
  comment?: string;

  @IsOptional()
  @IsString({ message: 'invoiceUrl must be a string' })
  invoiceUrl?: string;

  @IsOptional()
  @IsEnum(OrderStatus, {
    message: 'status must be a valid OrderStatus enum value',
  })
  status?: OrderStatus;

  @IsOptional()
  @IsString({ message: 'tnVedCode must be a string' })
  tnVedCode?: string;

  @IsOptional()
  @Transform(({ value }) => {
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    return value;
  })
  @IsBoolean({ message: 'isNew must be a boolean' })
  isNew?: boolean;

  @IsOptional()
  @Transform(({ value }) => {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return parsed;
    return parsed.map((item) => plainToInstance(OrderPackageDto, item));
  })
  @IsArray({ message: 'packages must be an array' })
  @ArrayMinSize(1, { message: 'packages array must contain at least 1 package if provided' })
  @ValidateNested({ each: true })
  @Type(() => OrderPackageDto)
  packages?: OrderPackageDto[];

  @IsOptional()
  @Transform(({ value }) => {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return parsed;
    return parsed.map((item) => plainToInstance(OrderProductDto, item));
  })
  @IsArray({ message: 'products must be an array' })
  @ArrayMinSize(1, { message: 'products array must contain at least 1 product if provided' })
  @ValidateNested({ each: true })
  @Type(() => OrderProductDto)
  products?: OrderProductDto[];

  // Optional form-data field to prevent forbidNonWhitelisted validation errors
  @IsOptional()
  invoice?: any;
}
