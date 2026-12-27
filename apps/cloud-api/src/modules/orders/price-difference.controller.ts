import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';
import { RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { AuditAction } from '../audit/audit.decorator';
import { PriceDifferenceService } from './price-difference.service';

export class WriteOffPriceDifferenceDto {
  @IsString()
  @MinLength(3)
  @MaxLength(500)
  note!: string;
}

@ApiTags('narudžbe')
@Controller('price-differences')
@RequireModule('orders')
export class PriceDifferenceController {
  constructor(private readonly service: PriceDifferenceService) {}

  @Get()
  @RequirePermission('orders.force_close')
  @ApiOperation({ summary: 'Razlike u ceni offline prodaje (otvorene ili otpisane)' })
  list(@Req() request: any, @Query('status') status?: string, @Query('orderId') orderId?: string) {
    const s = status === 'open' || status === 'written_off' ? status : undefined;
    return this.service.list(request.tenantId, s, orderId);
  }

  // Manager only (the same permission as force-close) and a person only: a write-off is money.
  @Post(':id/write-off')
  @HttpCode(200)
  @RejectApiKey()
  @RequirePermission('orders.force_close')
  @AuditAction('orders.price_difference_write_off', 'orders')
  @ApiOperation({ summary: 'Otpiši razliku u ceni (šef; upisuje ko i kada)' })
  @ApiResponse({ status: 200, description: 'Razlika je otpisana' })
  @ApiResponse({ status: 409, description: 'Već rešena ili gost je platio više (nije otpis)' })
  writeOff(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: WriteOffPriceDifferenceDto,
    @Req() request: any
  ) {
    return this.service.writeOff(
      id,
      request.tenantId,
      request.employeeId ?? request.employee?.id,
      body.note
    );
  }
}
