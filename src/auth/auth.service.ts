import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { RegisterDto } from './dto/register.dto';
import { LoginDto } from './dto/login.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { Role, UserStatus } from '../../generated/prisma';
import { SupportedLanguage } from '../email/email.templates';

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly jwtService: JwtService,
  ) {}

  async register(registerDto: RegisterDto) {
    const email = registerDto.email.trim().toLowerCase();
    const { password, language } = registerDto;

    // Check if user already exists
    const existingUser = await this.prisma.user.findUnique({
      where: { email },
    });

    if (existingUser) {
      throw new ConflictException('User with this email already exists');
    }

    // Hash password securely
    const hashedPassword = await bcrypt.hash(password, 10);

    // Create pending user with CUSTOMER role
    let user;
    try {
      user = await this.prisma.user.create({
        data: {
          email,
          password: hashedPassword,
          role: Role.CUSTOMER,
          status: UserStatus.PENDING,
        },
      });
    } catch (dbError) {
      this.logger.error('Database error during user registration:', dbError);
      throw new InternalServerErrorException('An error occurred while creating the user account');
    }

    // Send localized registration confirmation email
    await this.emailService.sendRegistrationConfirmation(user.email, user.id, language);

    return {
      message: 'Registration successful. Please check your email to confirm registration.',
      userId: user.id,
      email: user.email,
      status: user.status,
    };
  }

  async login(loginDto: LoginDto) {
    const email = loginDto.email.trim().toLowerCase();

    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    const isPasswordValid = await bcrypt.compare(loginDto.password, user.password);

    if (!isPasswordValid) {
      throw new UnauthorizedException('Invalid email or password');
    }

    if (user.status === UserStatus.PENDING) {
      throw new ForbiddenException({
        code: 'ACCOUNT_PENDING_VERIFICATION',
        message: 'Account email is not verified yet.',
        email: user.email,
      });
    }

    const payload = {
      id: user.id,
      sub: user.id,
      email: user.email,
      role: user.role,
    };

    const accessToken = await this.jwtService.signAsync(payload);

    const { password: _, ...safeUser } = user;

    return {
      access_token: accessToken,
      user: safeUser,
    };
  }

  async verifyUser(email: string, code: string) {
    const user = await this.prisma.user.findFirst({
      where: {
        email: email.trim().toLowerCase(),
        id: code,
      },
    });

    if (!user) {
      throw new NotFoundException('User not found or invalid verification code');
    }

    const { password: _, ...safeUser } = user;
    return safeUser;
  }

  async resendVerification(resendDto: ResendVerificationDto) {
    const email = resendDto.email.trim().toLowerCase();

    const genericResponse = {
      message: 'If an account exists with this email and is pending verification, a new verification link has been sent.',
    };

    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user || user.status !== UserStatus.PENDING) {
      return genericResponse;
    }

    const verificationToken = crypto.randomBytes(32).toString('hex');
    const verificationTokenExpires = new Date(Date.now() + 24 * 60 * 60 * 1000); // 24 hours

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        verificationToken,
        verificationTokenExpires,
      },
    });

    const language = resendDto.language || SupportedLanguage.HY;

    try {
      await this.emailService.sendVerificationEmail(user.email, verificationToken, language);
    } catch (err) {
      this.logger.error(`Failed to send verification email during resend for ${user.email}:`, err);
      // We still don't fail the request or leak errors to client, or we could let the emailService throw
      // But standard safe response is returning generic message
    }

    return genericResponse;
  }

  async changePassword(userId: string, changePasswordDto: ChangePasswordDto) {
    const { currentPassword, newPassword } = changePasswordDto;

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isPasswordValid) {
      throw new UnauthorizedException('Current password is incorrect');
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    await this.prisma.user.update({
      where: { id: userId },
      data: {
        password: hashedPassword,
      },
    });

    return {
      message: 'Password changed successfully',
    };
  }

  async forgotPassword(forgotPasswordDto: ForgotPasswordDto) {
    const email = forgotPasswordDto.email.trim().toLowerCase();

    const genericResponse = {
      message: 'If an account with that email exists, password reset instructions have been sent.',
    };

    const user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user || user.status === UserStatus.BLOCKED) {
      return genericResponse;
    }

    // Generate a cryptographically secure reset token
    const resetToken = crypto.randomBytes(32).toString('hex');
    const hashedToken = crypto.createHash('sha256').update(resetToken).digest('hex');
    const resetPasswordTokenExpires = new Date(Date.now() + 15 * 60 * 1000); // 15-minute expiration

    try {
      await this.prisma.user.update({
        where: { id: user.id },
        data: {
          resetPasswordToken: hashedToken,
          resetPasswordTokenExpires,
        },
      });
    } catch (dbError) {
      this.logger.error(`Database error saving password reset token for ${email}:`, dbError);
      return genericResponse;
    }

    const language = forgotPasswordDto.language || SupportedLanguage.HY;

    try {
      await this.emailService.sendPasswordResetEmail(user.email, resetToken, language);
    } catch (err) {
      this.logger.error(`Failed to send password reset email for ${user.email}:`, err);
    }

    return genericResponse;
  }

  async resetPassword(resetPasswordDto: ResetPasswordDto) {
    const { token, newPassword } = resetPasswordDto;

    const hashedToken = crypto.createHash('sha256').update(token.trim()).digest('hex');

    const user = await this.prisma.user.findFirst({
      where: {
        resetPasswordToken: hashedToken,
      },
    });

    if (!user || !user.resetPasswordTokenExpires) {
      throw new BadRequestException('Invalid or expired password reset token');
    }

    if (user.resetPasswordTokenExpires < new Date()) {
      throw new BadRequestException('Invalid or expired password reset token');
    }

    if (user.status === UserStatus.BLOCKED) {
      throw new ForbiddenException('User account is blocked');
    }

    // Hash the new password using the existing password-hashing approach
    const hashedPassword = await bcrypt.hash(newPassword, 10);

    // Update the user's password and clear reset-token fields (ensures single-use)
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        password: hashedPassword,
        resetPasswordToken: null,
        resetPasswordTokenExpires: null,
      },
    });

    return {
      message: 'Password has been reset successfully',
    };
  }
}
