import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { Role } from '../../generated/prisma';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { UserFromJwt } from '../auth/jwt.strategy';
import { Roles } from '../auth/roles.decorator';
import { RolesGuard } from '../auth/roles.guard';
import { CreatePaymentDto } from './dto/create-payment.dto';
import { GetCashDeskQueryDto } from './dto/get-cash-desk-query.dto';
import {
  CashDeskResponse,
  CreatePaymentResponse,
  PaymentsService,
} from './payments.service';

@Controller()
@UseGuards(JwtAuthGuard)
export class PaymentsController {
  constructor(private readonly paymentsService: PaymentsService) { }

  @Post('orders/:orderId/payments')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.OPERATOR)
  @HttpCode(HttpStatus.CREATED)
  async createPayment(
    @Param('orderId') orderId: string,
    @Request() req: { user: UserFromJwt },
    @Body() createPaymentDto: CreatePaymentDto,
  ): Promise<CreatePaymentResponse> {
    return this.paymentsService.createPayment(orderId, req.user, createPaymentDto);
  }

  @Get('admin/cash-desk')
  @UseGuards(RolesGuard)
  @Roles(Role.ADMIN, Role.OPERATOR)
  @HttpCode(HttpStatus.OK)
  async getCashDesk(
    @Request() req: { user: UserFromJwt },
    @Query() query: GetCashDeskQueryDto,
  ): Promise<CashDeskResponse> {
    return this.paymentsService.getCashDesk(query, req.user);
  }
}
