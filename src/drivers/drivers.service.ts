import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { CreateDriverDto } from './dto/create-driver.dto';
import { UpdateDriverDto } from './dto/update-driver.dto';

@Injectable()
export class DriversService {
  constructor(private readonly prisma: PrismaService) {}

  async create(dto: CreateDriverDto) {
    const existing = await this.prisma.driver.findUnique({
      where: { phone: dto.phone },
    });

    if (existing) {
      throw new ConflictException('Driver with this phone number already exists');
    }

    try {
      return await this.prisma.driver.create({
        data: {
          name: dto.name,
          surname: dto.surname ?? null,
          phone: dto.phone,
        },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('Driver with this phone number already exists');
      }
      throw error;
    }
  }

  async findAll() {
    return this.prisma.driver.findMany({
      orderBy: { createdAt: 'desc' },
    });
  }

  async findOne(id: string) {
    const trimmedId = id?.trim();
    if (!trimmedId) {
      throw new BadRequestException('Driver id is required');
    }

    const driver = await this.prisma.driver.findUnique({
      where: { id: trimmedId },
    });

    if (!driver) {
      throw new NotFoundException(`Driver with id "${trimmedId}" not found`);
    }

    return driver;
  }

  async getOrdersForPrint(id: string) {
    const trimmedId = id?.trim();
    if (!trimmedId) {
      throw new BadRequestException('Driver id is required');
    }

    const driver = await this.prisma.driver.findUnique({
      where: { id: trimmedId },
      select: {
        name: true,
        surname: true,
        phone: true,
        orders: {
          orderBy: { createdAt: 'desc' },
          select: {
            trackingNumber: true,
            guestReceiverFirstName: true,
            guestReceiverLastName: true,
            guestReceiverPhoneNumber: true,
            receiver: {
              select: {
                firstName: true,
                lastName: true,
                phoneNumber: true,
              },
            },
            fromOffice: {
              select: {
                fullAddress: true,
                phone: true,
              },
            },
            toOffice: {
              select: {
                fullAddress: true,
                phone: true,
              },
            },
            packages: {
              select: {
                weight: true,
              },
            },
          },
        },
      },
    });

    if (!driver) {
      throw new NotFoundException(`Driver with id "${trimmedId}" not found`);
    }

    return {
      driver: {
        name: driver.name,
        surname: driver.surname,
        phone: driver.phone,
      },
      orders: driver.orders.map((order) => {
        const firstName = order.receiver
          ? order.receiver.firstName
          : order.guestReceiverFirstName;
        const lastName = order.receiver
          ? order.receiver.lastName
          : order.guestReceiverLastName;
        const phone = order.receiver
          ? order.receiver.phoneNumber
          : order.guestReceiverPhoneNumber;

        const fullName = [firstName, lastName]
          .map((part) => part?.trim())
          .filter(Boolean)
          .join(' ');

        const totalWeight = order.packages.reduce(
          (sum, pkg) => sum + Number(pkg.weight),
          0,
        );

        return {
          trackingNumber: order.trackingNumber,
          receiver: {
            fullName: fullName || null,
            phone: phone?.trim() || null,
          },
          fromOffice: {
            fullAddress: order.fromOffice.fullAddress,
            phone: order.fromOffice.phone,
          },
          toOffice: {
            fullAddress: order.toOffice.fullAddress,
            phone: order.toOffice.phone,
          },
          qty: order.packages.length,
          totalWeight: Number(totalWeight.toFixed(3)),
        };
      }),
    };
  }

  async update(id: string, dto: UpdateDriverDto) {
    const existing = await this.findOne(id);

    if (dto.phone && dto.phone !== existing.phone) {
      const duplicate = await this.prisma.driver.findUnique({
        where: { phone: dto.phone },
      });

      if (duplicate) {
        throw new ConflictException('Driver with this phone number already exists');
      }
    }

    const data: Prisma.DriverUpdateInput = {};
    if (dto.name !== undefined) data.name = dto.name;
    if (dto.surname !== undefined) data.surname = dto.surname;
    if (dto.phone !== undefined) data.phone = dto.phone;

    try {
      return await this.prisma.driver.update({
        where: { id: existing.id },
        data,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        throw new ConflictException('Driver with this phone number already exists');
      }
      throw error;
    }
  }

  async remove(id: string) {
    const existing = await this.findOne(id);

    await this.prisma.driver.delete({
      where: { id: existing.id },
    });

    return {
      message: 'Driver deleted successfully',
      id: existing.id,
    };
  }
}
