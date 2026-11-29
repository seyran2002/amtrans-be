import { Test, TestingModule } from '@nestjs/testing';
import { ConflictException, ForbiddenException, InternalServerErrorException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcryptjs';
import { AuthService } from './auth.service';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { Role, UserStatus } from '../../generated/prisma';
import { SupportedLanguage } from '../email/email.templates';

describe('AuthService', () => {
  let service: AuthService;
  let mockPrismaService: {
    user: {
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
  };
  let mockEmailService: {
    sendRegistrationConfirmation: jest.Mock;
    sendVerificationEmail: jest.Mock;
  };
  let mockJwtService: {
    signAsync: jest.Mock;
  };

  beforeEach(async () => {
    mockPrismaService = {
      user: {
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
      },
    };

    mockEmailService = {
      sendRegistrationConfirmation: jest.fn().mockResolvedValue(undefined),
      sendVerificationEmail: jest.fn().mockResolvedValue(undefined),
    };

    mockJwtService = {
      signAsync: jest.fn().mockResolvedValue('mocked_jwt_token'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AuthService,
        {
          provide: PrismaService,
          useValue: mockPrismaService,
        },
        {
          provide: EmailService,
          useValue: mockEmailService,
        },
        {
          provide: JwtService,
          useValue: mockJwtService,
        },
      ],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('register', () => {
    it('should register a new user and send confirmation email', async () => {
      const registerDto = {
        email: ' TestUser@example.com ',
        password: 'password123',
        language: SupportedLanguage.EN,
      };

      mockPrismaService.user.findUnique.mockResolvedValue(null);
      mockPrismaService.user.create.mockResolvedValue({
        id: 'uuid-123',
        email: 'testuser@example.com',
        role: Role.CUSTOMER,
        status: UserStatus.PENDING,
      });

      const result = await service.register(registerDto);

      expect(mockPrismaService.user.findUnique).toHaveBeenCalledWith({
        where: { email: 'testuser@example.com' },
      });
      expect(mockPrismaService.user.create).toHaveBeenCalled();
      expect(mockEmailService.sendRegistrationConfirmation).toHaveBeenCalledWith(
        'testuser@example.com',
        'uuid-123',
        SupportedLanguage.EN,
      );
      expect(result).toEqual({
        message: 'Registration successful. Please check your email to confirm registration.',
        userId: 'uuid-123',
        email: 'testuser@example.com',
        status: UserStatus.PENDING,
      });
    });

    it('should throw ConflictException if email is already registered', async () => {
      mockPrismaService.user.findUnique.mockResolvedValue({ id: 'existing-id' });

      await expect(
        service.register({
          email: 'test@example.com',
          password: 'password123',
          language: SupportedLanguage.EN,
        }),
      ).rejects.toThrow(ConflictException);
    });

    it('should propagate error if email sending fails', async () => {
      mockPrismaService.user.findUnique.mockResolvedValue(null);
      mockPrismaService.user.create.mockResolvedValue({
        id: 'uuid-123',
        email: 'testuser@example.com',
        role: Role.CUSTOMER,
        status: UserStatus.PENDING,
      });
      mockEmailService.sendRegistrationConfirmation.mockRejectedValue(
        new InternalServerErrorException('Failed to send verification email. Please try again later.'),
      );

      await expect(
        service.register({
          email: 'testuser@example.com',
          password: 'password123',
          language: SupportedLanguage.EN,
        }),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });

  describe('login', () => {
    it('should return an access token and user info on valid credentials', async () => {
      const loginDto = {
        email: 'user@example.com',
        password: 'password123',
      };

      const hashedPassword = await bcrypt.hash('password123', 10);
      const mockUser = {
        id: 'user-uuid-123',
        email: 'user@example.com',
        password: hashedPassword,
        role: Role.CUSTOMER,
        status: UserStatus.ACTIVE,
      };

      mockPrismaService.user.findUnique.mockResolvedValue(mockUser);

      const result = await service.login(loginDto);

      expect(mockPrismaService.user.findUnique).toHaveBeenCalledWith({
        where: { email: 'user@example.com' },
      });
      expect(mockJwtService.signAsync).toHaveBeenCalledWith({
        id: mockUser.id,
        sub: mockUser.id,
        email: mockUser.email,
        role: mockUser.role,
      });
      expect(result).toEqual({
        access_token: 'mocked_jwt_token',
        user: {
          id: mockUser.id,
          email: mockUser.email,
          role: mockUser.role,
          status: mockUser.status,
        },
      });
    });

    it('should throw UnauthorizedException if user is not found', async () => {
      mockPrismaService.user.findUnique.mockResolvedValue(null);

      await expect(
        service.login({
          email: 'unknown@example.com',
          password: 'password123',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should throw UnauthorizedException if password does not match', async () => {
      const hashedPassword = await bcrypt.hash('correct_password', 10);
      mockPrismaService.user.findUnique.mockResolvedValue({
        id: 'user-uuid',
        email: 'user@example.com',
        password: hashedPassword,
        role: Role.CUSTOMER,
      });

      await expect(
        service.login({
          email: 'user@example.com',
          password: 'wrong_password',
        }),
      ).rejects.toThrow(UnauthorizedException);
    });

    it('should throw ForbiddenException if user status is PENDING', async () => {
      const hashedPassword = await bcrypt.hash('password123', 10);
      mockPrismaService.user.findUnique.mockResolvedValue({
        id: 'user-pending-123',
        email: 'pending@example.com',
        password: hashedPassword,
        role: Role.CUSTOMER,
        status: UserStatus.PENDING,
      });

      try {
        await service.login({
          email: 'pending@example.com',
          password: 'password123',
        });
        fail('Should have thrown ForbiddenException');
      } catch (err: any) {
        expect(err).toBeInstanceOf(ForbiddenException);
        expect(err.getResponse()).toEqual({
          code: 'ACCOUNT_PENDING_VERIFICATION',
          message: 'Account email is not verified yet.',
          email: 'pending@example.com',
        });
      }
    });
  });

  describe('resendVerification', () => {
    it('should generate token, update user and send email if user is PENDING', async () => {
      const mockUser = {
        id: 'pending-id',
        email: 'pending@example.com',
        status: UserStatus.PENDING,
      };

      mockPrismaService.user.findUnique.mockResolvedValue(mockUser);
      mockPrismaService.user.update.mockResolvedValue(mockUser);

      const result = await service.resendVerification({
        email: ' PENDING@example.com ',
        language: SupportedLanguage.EN,
      });

      expect(mockPrismaService.user.findUnique).toHaveBeenCalledWith({
        where: { email: 'pending@example.com' },
      });
      expect(mockPrismaService.user.update).toHaveBeenCalledWith({
        where: { id: 'pending-id' },
        data: expect.objectContaining({
          verificationToken: expect.any(String),
          verificationTokenExpires: expect.any(Date),
        }),
      });
      expect(mockEmailService.sendVerificationEmail).toHaveBeenCalledWith(
        'pending@example.com',
        expect.any(String),
        SupportedLanguage.EN,
      );
      expect(result).toEqual({
        message: 'If an account exists with this email and is pending verification, a new verification link has been sent.',
      });
    });

    it('should return generic response without sending email if user not found or not PENDING', async () => {
      mockPrismaService.user.findUnique.mockResolvedValue({
        id: 'active-id',
        email: 'active@example.com',
        status: UserStatus.ACTIVE,
      });

      const result = await service.resendVerification({
        email: 'active@example.com',
      });

      expect(mockPrismaService.user.update).not.toHaveBeenCalled();
      expect(mockEmailService.sendVerificationEmail).not.toHaveBeenCalled();
      expect(result).toEqual({
        message: 'If an account exists with this email and is pending verification, a new verification link has been sent.',
      });
    });
  });
});
