import { Transform } from 'class-transformer';
import { IsNotEmpty, IsString } from 'class-validator';

export class GetManifestDto {
  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString({ message: 'fromCountryId must be a string' })
  @IsNotEmpty({ message: 'fromCountryId is required' })
  fromCountryId: string;

  @Transform(({ value }) =>
    typeof value === 'string' ? value.trim() : value,
  )
  @IsString({ message: 'toCountryId must be a string' })
  @IsNotEmpty({ message: 'toCountryId is required' })
  toCountryId: string;
}
