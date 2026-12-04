import { Transform } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  ValidateIf,
  IsNumber,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { CreateOrderDto } from './create-order.dto';

export class OperatorCreateOrderDto extends CreateOrderDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'estimatedPrice must be a valid number' })
  @Min(0.01, { message: 'estimatedPrice must be a positive amount in AMD' })
  estimatedPrice?: number;

  @IsOptional()
  @IsUUID(undefined, { message: 'userId must be a valid UUID' })
  userId?: string;

  // Guest sender fields
  @ValidateIf((o: OperatorCreateOrderDto) => !o.userId && o.guestIsIndividual !== false && (o.guestIsIndividual as any) !== 'false')
  @IsString({ message: 'guestFirstName must be a string' })
  @IsNotEmpty({ message: 'guestFirstName is required when userId is not provided' })
  guestFirstName?: string;

  @IsOptional()
  @IsString({ message: 'guestLastName must be a string' })
  guestLastName?: string;

  @ValidateIf((o: OperatorCreateOrderDto) => !o.userId)
  @IsString({ message: 'guestPhoneNumber must be a string' })
  @IsNotEmpty({ message: 'guestPhoneNumber is required when userId is not provided' })
  guestPhoneNumber?: string;

  @IsOptional()
  @IsEmail({}, { message: 'guestEmail must be a valid email address' })
  guestEmail?: string;

  @IsOptional()
  @IsString({ message: 'guestHyDocumentType must be a string' })
  guestHyDocumentType?: string;

  @IsOptional()
  @IsString({ message: 'guestEnDocumentType must be a string' })
  guestEnDocumentType?: string;

  @IsOptional()
  @IsString({ message: 'guestRuDocumentType must be a string' })
  guestRuDocumentType?: string;

  @IsOptional()
  @IsString({ message: 'guestDocumentNumber must be a string' })
  guestDocumentNumber?: string;

  @IsOptional()
  @Transform(({ value }) => value === true || value === 'true')
  @IsBoolean({ message: 'guestIsIndividual must be a boolean' })
  guestIsIndividual?: boolean;

  @ValidateIf((o: OperatorCreateOrderDto) => !o.userId && (o.guestIsIndividual === false || (o.guestIsIndividual as any) === 'false'))
  @IsString({ message: 'guestCompanyName must be a string' })
  @IsNotEmpty({ message: 'guestCompanyName is required for legal entity guest orders' })
  guestCompanyName?: string;

  @IsOptional()
  @IsString({ message: 'guestTaxpayerId must be a string' })
  guestTaxpayerId?: string;

  // Guest receiver fields
  @IsOptional()
  @IsString({ message: 'guestReceiverFirstName must be a string' })
  guestReceiverFirstName?: string;

  @IsOptional()
  @IsString({ message: 'guestReceiverLastName must be a string' })
  guestReceiverLastName?: string;

  @IsOptional()
  @IsString({ message: 'guestReceiverPhoneNumber must be a string' })
  guestReceiverPhoneNumber?: string;
}
