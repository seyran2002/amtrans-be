import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { PaymentCurrency, Prisma, Role } from '../../generated/prisma';
import { UserFromJwt } from '../auth/jwt.strategy';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentsService } from './payments.service';

describe('PaymentsService', () => {
  let service: PaymentsService;
  let prisma: {
    $transaction: jest.Mock;
    $queryRaw: jest.Mock;
    order: {
      findUnique: jest.Mock;
    };
    payment: {
      create: jest.Mock;
    };
  };

  const mockAdminUser: UserFromJwt = {
    id: 'admin-uuid',
    email: 'admin@example.com',
    role: Role.ADMIN,
  };

  const mockOperatorUser: UserFromJwt = {
    id: 'operator-uuid',
    email: 'operator@example.com',
    role: Role.OPERATOR,
    officeId: 'office-1',
  };

  const mockOrder = {
    id: 'order-123',
    price: new Prisma.Decimal(100000),
    rate: new Prisma.Decimal(4.4),
    fromOfficeId: 'office-1',
    toOfficeId: 'office-2',
    payments: [],
  };

  beforeEach(async () => {
    prisma = {
      $transaction: jest.fn(),
      $queryRaw: jest.fn(),
      order: {
        findUnique: jest.fn(),
      },
      payment: {
        create: jest.fn(),
      },
    };

    // Default $transaction implementation executes the callback passing mock tx
    prisma.$transaction.mockImplementation(async (cb: (tx: any) => Promise<any>) => {
      const tx = {
        $queryRaw: prisma.$queryRaw,
        order: prisma.order,
        payment: prisma.payment,
      };
      return cb(tx);
    });

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentsService,
        {
          provide: PrismaService,
          useValue: prisma,
        },
      ],
    }).compile();

    service = module.get<PaymentsService>(PaymentsService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('Validation of input params', () => {
    it('should throw BadRequestException (INVALID_PAYMENT_AMOUNT) when amount is <= 0 or NaN', async () => {
      await expect(
        service.createPayment('order-123', mockAdminUser, {
          amount: 0,
          currency: PaymentCurrency.AMD,
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.createPayment('order-123', mockAdminUser, {
          amount: -50,
          currency: PaymentCurrency.AMD,
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error: 'INVALID_PAYMENT_AMOUNT' }),
      });
    });

    it('should throw BadRequestException (UNSUPPORTED_PAYMENT_CURRENCY) when currency is unsupported', async () => {
      await expect(
        service.createPayment('order-123', mockAdminUser, {
          amount: 5000,
          currency: 'USD' as any,
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error: 'UNSUPPORTED_PAYMENT_CURRENCY' }),
      });
    });
  });

  describe('Order lookup and locking', () => {
    it('should lock the order row using SELECT ... FOR UPDATE', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        payments: [],
      });
      prisma.payment.create.mockResolvedValue({
        id: 'payment-1',
        orderId: 'order-123',
        amount: new Prisma.Decimal(50000),
        currency: PaymentCurrency.AMD,
        createdById: mockAdminUser.id,
        createdAt: new Date('2026-11-25T12:00:00.000Z'),
      });

      await service.createPayment('order-123', mockAdminUser, {
        amount: 50000,
        currency: PaymentCurrency.AMD,
      });

      expect(prisma.$queryRaw).toHaveBeenCalled();
      expect(prisma.order.findUnique).toHaveBeenCalledWith({
        where: { id: 'order-123' },
        include: { payments: true },
      });
    });

    it('should throw NotFoundException (ORDER_NOT_FOUND) when order does not exist', async () => {
      prisma.order.findUnique.mockResolvedValue(null);

      await expect(
        service.createPayment('order-missing', mockAdminUser, {
          amount: 5000,
          currency: PaymentCurrency.AMD,
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error: 'ORDER_NOT_FOUND' }),
      });
    });
  });

  describe('Authorization checks', () => {
    it('should allow ADMIN to register payment for any order', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        fromOfficeId: 'diff-office-1',
        toOfficeId: 'diff-office-2',
      });
      prisma.payment.create.mockResolvedValue({
        id: 'payment-admin',
        orderId: 'order-123',
        amount: new Prisma.Decimal(10000),
        currency: PaymentCurrency.AMD,
        createdById: mockAdminUser.id,
        createdAt: new Date(),
      });

      const result = await service.createPayment('order-123', mockAdminUser, {
        amount: 10000,
        currency: PaymentCurrency.AMD,
      });

      expect(result.id).toBe('payment-admin');
    });

    it('should allow OPERATOR assigned to fromOfficeId or toOfficeId', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        fromOfficeId: 'office-1',
        toOfficeId: 'office-2',
      });
      prisma.payment.create.mockResolvedValue({
        id: 'payment-op',
        orderId: 'order-123',
        amount: new Prisma.Decimal(10000),
        currency: PaymentCurrency.AMD,
        createdById: mockOperatorUser.id,
        createdAt: new Date(),
      });

      const result = await service.createPayment('order-123', mockOperatorUser, {
        amount: 10000,
        currency: PaymentCurrency.AMD,
      });

      expect(result.id).toBe('payment-op');
    });

    it('should throw ForbiddenException if OPERATOR does not have an office or neither office matches', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        fromOfficeId: 'office-x',
        toOfficeId: 'office-y',
      });

      await expect(
        service.createPayment('order-123', mockOperatorUser, {
          amount: 10000,
          currency: PaymentCurrency.AMD,
        }),
      ).rejects.toThrow(ForbiddenException);

      const operatorNoOffice: UserFromJwt = {
        ...mockOperatorUser,
        officeId: undefined,
      };

      await expect(
        service.createPayment('order-123', operatorNoOffice, {
          amount: 10000,
          currency: PaymentCurrency.AMD,
        }),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  describe('Financial rules and calculations', () => {
    it('should successfully create partial AMD payment and return correct summary', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        price: new Prisma.Decimal(100000),
        payments: [],
      });

      const createdAtDate = new Date('2026-11-25T12:00:00.000Z');
      prisma.payment.create.mockResolvedValue({
        id: 'payment-1',
        orderId: 'order-123',
        amount: new Prisma.Decimal(52000),
        currency: PaymentCurrency.AMD,
        createdById: mockOperatorUser.id,
        createdAt: createdAtDate,
      });

      const result = await service.createPayment('order-123', mockOperatorUser, {
        amount: 52000,
        currency: PaymentCurrency.AMD,
      });

      expect(result).toEqual({
        id: 'payment-1',
        orderId: 'order-123',
        amount: '52000.00',
        currency: PaymentCurrency.AMD,
        createdById: mockOperatorUser.id,
        createdAt: createdAtDate,
        paymentSummary: {
          orderTotalAMD: '100000.00',
          totalPaidAMD: '52000.00',
          remainingAMD: '48000.00',
          remainingRUB: '10909.00', // 48000 / 4.4 = 10909.0909... -> whole ruble 10909.00
          paymentStatus: 'PARTIALLY_PAID',
        },
      });
    });

    it('should successfully create full AMD payment with status PAID', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        price: new Prisma.Decimal(100000),
        payments: [
          {
            id: 'payment-prev',
            amount: new Prisma.Decimal(60000),
            currency: PaymentCurrency.AMD,
          },
        ],
      });

      prisma.payment.create.mockResolvedValue({
        id: 'payment-final',
        orderId: 'order-123',
        amount: new Prisma.Decimal(40000),
        currency: PaymentCurrency.AMD,
        createdById: mockOperatorUser.id,
        createdAt: new Date(),
      });

      const result = await service.createPayment('order-123', mockOperatorUser, {
        amount: 40000,
        currency: PaymentCurrency.AMD,
      });

      expect(result.paymentSummary).toEqual({
        orderTotalAMD: '100000.00',
        totalPaidAMD: '100000.00',
        remainingAMD: '0.00',
        remainingRUB: '0.00',
        paymentStatus: 'PAID',
      });
    });

    it('should throw ORDER_RATE_NOT_AVAILABLE when RUB payment is attempted without order rate', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        rate: null,
      });

      await expect(
        service.createPayment('order-123', mockOperatorUser, {
          amount: 1000,
          currency: PaymentCurrency.RUB,
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error: 'ORDER_RATE_NOT_AVAILABLE' }),
      });
    });

    it('should calculate RUB payment in AMD using order.rate', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        price: new Prisma.Decimal(100000),
        rate: new Prisma.Decimal(4.4), // 5000 RUB * 4.4 = 22,000 AMD
        payments: [
          {
            id: 'p1',
            amount: new Prisma.Decimal(30000),
            currency: PaymentCurrency.AMD,
          },
        ],
      });

      prisma.payment.create.mockResolvedValue({
        id: 'payment-rub',
        orderId: 'order-123',
        amount: new Prisma.Decimal(5000),
        currency: PaymentCurrency.RUB,
        createdById: mockOperatorUser.id,
        createdAt: new Date(),
      });

      const result = await service.createPayment('order-123', mockOperatorUser, {
        amount: 5000,
        currency: PaymentCurrency.RUB,
      });

      // Total paid before: 30,000 AMD
      // New payment: 5,000 RUB * 4.4 = 22,000 AMD
      // Total paid: 52,000 AMD
      // Remaining AMD: 48,000 AMD
      // Remaining RUB: 48,000 / 4.4 = 10909.00
      expect(result.amount).toBe('5000.00');
      expect(result.currency).toBe(PaymentCurrency.RUB);
      expect(result.paymentSummary.totalPaidAMD).toBe('52000.00');
      expect(result.paymentSummary.remainingAMD).toBe('48000.00');
      expect(result.paymentSummary.remainingRUB).toBe('10909.00');
      expect(result.paymentSummary.paymentStatus).toBe('PARTIALLY_PAID');
    });

    it('should throw PAYMENT_ALREADY_COMPLETED when order is already fully paid', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        price: new Prisma.Decimal(50000),
        payments: [
          {
            id: 'p1',
            amount: new Prisma.Decimal(50000),
            currency: PaymentCurrency.AMD,
          },
        ],
      });

      await expect(
        service.createPayment('order-123', mockOperatorUser, {
          amount: 100,
          currency: PaymentCurrency.AMD,
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error: 'PAYMENT_ALREADY_COMPLETED' }),
      });
    });

    it('should throw PAYMENT_EXCEEDS_REMAINING_BALANCE when amount in AMD exceeds remaining balance', async () => {
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        price: new Prisma.Decimal(100000),
        rate: new Prisma.Decimal(4.4),
        payments: [
          {
            id: 'p1',
            amount: new Prisma.Decimal(90000),
            currency: PaymentCurrency.AMD,
          },
        ],
      });

      // Remaining is 10,000 AMD
      // Attempting 15,000 AMD
      await expect(
        service.createPayment('order-123', mockOperatorUser, {
          amount: 15000,
          currency: PaymentCurrency.AMD,
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error: 'PAYMENT_EXCEEDS_REMAINING_BALANCE' }),
      });

      // Attempting 3,000 RUB * 4.4 = 13,200 AMD > 10,000 AMD
      await expect(
        service.createPayment('order-123', mockOperatorUser, {
          amount: 3000,
          currency: PaymentCurrency.RUB,
        }),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ error: 'PAYMENT_EXCEEDS_REMAINING_BALANCE' }),
      });
    });

    it('should round AMD order total to nearest 10 and mark PAID when rounded amount is paid', async () => {
      // 65505 AMD rounds to 65510 AMD
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        price: new Prisma.Decimal(65505),
        payments: [],
      });

      prisma.payment.create.mockResolvedValue({
        id: 'p-round',
        orderId: 'order-123',
        amount: new Prisma.Decimal(65510),
        currency: PaymentCurrency.AMD,
        createdById: mockOperatorUser.id,
        createdAt: new Date(),
      });

      const result = await service.createPayment('order-123', mockOperatorUser, {
        amount: 65510,
        currency: PaymentCurrency.AMD,
      });

      expect(result.paymentSummary.orderTotalAMD).toBe('65510.00');
      expect(result.paymentSummary.totalPaidAMD).toBe('65510.00');
      expect(result.paymentSummary.remainingAMD).toBe('0.00');
      expect(result.paymentSummary.remainingRUB).toBe('0.00');
      expect(result.paymentSummary.paymentStatus).toBe('PAID');
    });

    it('should prevent ghost balances when exact remaining RUB is paid', async () => {
      // 10000 AMD at rate 4.15 -> remaining RUB is round(10000 / 4.15) = 2410 RUB
      prisma.order.findUnique.mockResolvedValue({
        ...mockOrder,
        price: new Prisma.Decimal(10000),
        rate: new Prisma.Decimal(4.15),
        payments: [],
      });

      prisma.payment.create.mockResolvedValue({
        id: 'p-rub-full',
        orderId: 'order-123',
        amount: new Prisma.Decimal(2410),
        currency: PaymentCurrency.RUB,
        createdById: mockOperatorUser.id,
        createdAt: new Date(),
      });

      const result = await service.createPayment('order-123', mockOperatorUser, {
        amount: 2410,
        currency: PaymentCurrency.RUB,
      });

      expect(result.paymentSummary.remainingAMD).toBe('0.00');
      expect(result.paymentSummary.remainingRUB).toBe('0.00');
      expect(result.paymentSummary.paymentStatus).toBe('PAID');
    });
  });
});
