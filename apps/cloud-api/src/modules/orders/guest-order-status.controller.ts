import {
  Controller,
  Get,
  Inject,
  Injectable,
  NotFoundException,
  Param,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { and, eq, sql } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { GuestAllowed } from '../../common/guards/guest-allowed.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { AllowLapsedLicence } from '../../common/guards/lapsed-licence.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import {
  GuestRequestThrottleGuard,
  GuestThrottle,
} from '../guest-requests/guest-request-throttle.guard';
import { AuthenticatedRequest, requireGuestTable } from '../guest-requests/guest-principal';

export interface GuestOrderStatusView {
  orderId: string;
  orderStatus: string;
  /** Number of order lines per order_items.status. No names, prices or staff fields. */
  itemCounts: Record<string, number>;
}

@Injectable()
export class GuestOrderStatusService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>) {}

  /**
   * The tenant and the table are part of the WHERE itself, so another table's order id (even in
   * the same tenant) is indistinguishable from a missing one: both are 404.
   */
  async statusForTable(
    tenantId: string,
    tableId: string,
    orderId: string
  ): Promise<GuestOrderStatusView> {
    const [order] = await this.db
      .select({ id: schema.orders.id, status: schema.orders.status })
      .from(schema.orders)
      .where(
        and(
          eq(schema.orders.id, orderId),
          eq(schema.orders.tenantId, tenantId),
          eq(schema.orders.tableId, tableId)
        )
      )
      .limit(1);
    if (!order) throw new NotFoundException('Narudžba nije pronađena');

    const rows = await this.db
      .select({ status: schema.orderItems.status, count: sql<number>`count(*)::int` })
      .from(schema.orderItems)
      .where(eq(schema.orderItems.orderId, order.id))
      .groupBy(schema.orderItems.status);

    const itemCounts: Record<string, number> = {};
    for (const row of rows) itemCounts[row.status] = row.count;
    return { orderId: order.id, orderStatus: order.status, itemCounts };
  }
}

/**
 * Guest side of order progress. Same containment as GuestRequestsGuestController: the table
 * comes from the token claim only, the route is per-table throttled (guest-web polls it), and
 * the IP-keyed backstop is raised because a venue's guests share one Wi-Fi address.
 */
@ApiTags('guest')
@RequireModule('orders')
@Controller('guest/orders')
@Throttle({ default: { limit: 300, ttl: 60_000 } })
@UseGuards(GuestRequestThrottleGuard)
@GuestAllowed()
export class GuestOrderStatusController {
  constructor(private readonly service: GuestOrderStatusService) {}

  @Get(':id/status')
  @AllowLapsedLicence()
  @RequirePermission('orders.create')
  // guest-web polls every 10s (~6/min) while the order is unfinished.
  @GuestThrottle(30, 60_000)
  @ApiOperation({ summary: "Status of this table's own order (item counts per status only)" })
  @ApiResponse({ status: 200, description: 'Status counts' })
  @ApiResponse({ status: 404, description: 'No such order at this table' })
  async status(@Param('id') id: string, @Req() request: AuthenticatedRequest) {
    const { tenantId, tableId } = requireGuestTable(request);
    return this.service.statusForTable(tenantId, tableId, id);
  }
}
