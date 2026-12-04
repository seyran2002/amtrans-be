import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString, ValidateIf } from 'class-validator';

export class AssignDriverDto {
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @ValidateIf((_, value) => value !== null)
  @IsString({ message: 'driverId must be a string or null' })
  @IsNotEmpty({ message: 'driverId must not be empty' })
  driverId: string | null;
}
