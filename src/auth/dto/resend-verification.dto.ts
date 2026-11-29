import { IsEmail, IsIn, IsNotEmpty, IsOptional } from 'class-validator';
import { Transform } from 'class-transformer';
import { SupportedLanguage } from '../../email/email.templates';

export class ResendVerificationDto {
  @IsEmail({}, { message: 'Invalid email address' })
  @IsNotEmpty({ message: 'Email is required' })
  @Transform(({ value }) => (typeof value === 'string' ? value.trim().toLowerCase() : value))
  email: string;

  @IsOptional()
  @IsIn(['en', 'ru', 'hy'], { message: 'Language must be one of: en, ru, hy' })
  language?: SupportedLanguage;
}
