import { Type, Transform, plainToInstance } from 'class-transformer';
import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  IsBoolean,
  IsArray,
  ArrayMinSize,
  ValidateNested,
  IsPositive,
} from 'class-validator';
import { Currency } from '../../../generated/prisma';

export class OrderPackageDto {
  @Type(() => Number)
  @IsNumber({}, { message: 'weight must be a valid number' })
  @IsPositive({ message: 'weight must be positive' })
  weight: number;

  @Type(() => Number)
  @IsNumber({}, { message: 'length must be a valid number' })
  @IsPositive({ message: 'length must be positive' })
  length: number;

  @Type(() => Number)
  @IsNumber({}, { message: 'width must be a valid number' })
  @IsPositive({ message: 'width must be positive' })
  width: number;

  @Type(() => Number)
  @IsNumber({}, { message: 'height must be a valid number' })
  @IsPositive({ message: 'height must be positive' })
  height: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'sortOrder must be a valid number' })
  sortOrder?: number;
}

export class OrderProductDto {
  @IsString({ message: 'name must be a string' })
  @IsNotEmpty({ message: 'name is required' })
  name: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'weight must be a valid number' })
  @IsPositive({ message: 'weight must be positive' })
  weight: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'price must be a valid number' })
  @Min(0, { message: 'price must be non-negative' })
  price?: number;

  @IsOptional()
  @IsString({ message: 'tnVedCode must be a string' })
  tnVedCode?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'sortOrder must be a valid number' })
  sortOrder?: number;
}

export class CreateOrderDto {
  @IsString({ message: 'fromOfficeId must be a string' })
  @IsNotEmpty({ message: 'fromOfficeId is required' })
  fromOfficeId: string;

  @IsString({ message: 'toOfficeId must be a string' })
  @IsNotEmpty({ message: 'toOfficeId is required' })
  toOfficeId: string;

  @IsOptional()
  @IsString({ message: 'receiverId must be a string' })
  receiverId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'price must be a valid number' })
  @Min(0, { message: 'price must be non-negative' })
  price?: number;

  @IsEnum(Currency, {
    message: 'currency must be a valid Currency enum (USD, AED, EUR, RUB, AMD)',
  })
  @IsNotEmpty({ message: 'currency is required' })
  currency: Currency;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'rate must be a valid number' })
  @Min(0, { message: 'rate must be non-negative' })
  rate?: number;

  @IsOptional()
  @IsString({ message: 'marketName must be a string' })
  marketName?: string;

  @IsOptional()
  @IsString({ message: 'comment must be a string' })
  comment?: string;

  @IsOptional()
  @Transform(({ value }) => {
    if (value === 'true' || value === true) return true;
    if (value === 'false' || value === false) return false;
    return value;
  })
  @IsBoolean({ message: 'isNew must be a boolean' })
  isNew?: boolean;

  @Transform(({ value }) => {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return parsed;
    return parsed.map((item) => plainToInstance(OrderPackageDto, item));
  })
  @IsArray({ message: 'packages must be an array' })
  @ArrayMinSize(1, { message: 'packages array must contain at least 1 package' })
  @ValidateNested({ each: true })
  @Type(() => OrderPackageDto)
  packages: OrderPackageDto[];

  @Transform(({ value }) => {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!Array.isArray(parsed)) return parsed;
    return parsed.map((item) => plainToInstance(OrderProductDto, item));
  })
  @IsArray({ message: 'products must be an array' })
  @ArrayMinSize(1, { message: 'products array must contain at least 1 product' })
  @ValidateNested({ each: true })
  @Type(() => OrderProductDto)
  products: OrderProductDto[];

  // Optional form-data field to prevent forbidNonWhitelisted validation errors
  @IsOptional()
  invoice?: any;
}
