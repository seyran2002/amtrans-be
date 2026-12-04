import { IsInt, IsNumber, IsOptional, IsPositive } from 'class-validator';

export class UpdateSystemSettingsDto {
  @IsOptional()
  @IsInt({ message: 'volumetricDivisor must be a positive integer' })
  @IsPositive({ message: 'volumetricDivisor must be a positive integer' })
  volumetricDivisor?: number;

  @IsOptional()
  @IsNumber({}, { message: 'minWeight must be a positive number' })
  @IsPositive({ message: 'minWeight must be a positive number' })
  minWeight?: number;
}
