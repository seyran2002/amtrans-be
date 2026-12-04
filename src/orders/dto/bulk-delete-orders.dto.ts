import { Transform } from 'class-transformer';
import {
  ArrayNotEmpty,
  IsArray,
  IsNotEmpty,
  IsString,
  IsUUID,
} from 'class-validator';

export class BulkDeleteOrdersDto {
  @Transform(({ value }) =>
    Array.isArray(value)
      ? value.map((id) => (typeof id === 'string' ? id.trim() : id))
      : value,
  )
  @IsArray({ message: 'orderIds must be an array' })
  @ArrayNotEmpty({ message: 'orderIds must not be empty' })
  @IsString({ each: true, message: 'Each orderId must be a string' })
  @IsNotEmpty({ each: true, message: 'Each orderId must not be empty' })
  @IsUUID(undefined, {
    each: true,
    message: 'Each orderId must be a valid UUID',
  })
  orderIds: string[];
}
