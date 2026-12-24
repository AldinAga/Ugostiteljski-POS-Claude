import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RequireModule } from '../../common/guards/module.decorator';
import { NotificationsService } from './notifications.service';
import {
  CreateWebhookEndpointDto,
  ListNotificationsQueryDto,
  RegisterPushTokenDto,
  SetNotificationPreferenceDto,
  UpdateNotificationRuleDto,
  UpdateWebhookEndpointDto,
} from './notifications.dto';

@ApiTags('notifications')
@Controller()
@RequireModule('notifications')
export class NotificationsController {
  constructor(private readonly notificationsService: NotificationsService) {}

  @Get('notifications')
  @RequirePermission('notifications.view')
  @ApiOperation({
    summary: 'In-app notification feed for the current employee, paginated (§23/§50)',
  })
  async list(@Query() query: ListNotificationsQueryDto, @Req() request: any) {
    const [items, total] = await Promise.all([
      this.notificationsService.listForEmployee(request.tenantId, request.employeeId, query),
      this.notificationsService.countForEmployee(request.tenantId, request.employeeId, query),
    ]);
    const pageSize = this.clampPageSize(query.pageSize);
    const page = this.clampPage(query.page);
    return { items, total, page, pageSize, pageCount: Math.ceil(total / pageSize) };
  }

  // Mirrors PaymentController's paginate()/clampPage()/clampSize() helpers —
  // this repo's established envelope for paged list endpoints.
  private clampPage(page?: number): number {
    if (page === undefined || page === null) return 1;
    return Math.max(Math.trunc(page), 1);
  }

  private clampPageSize(pageSize?: number): number {
    if (pageSize === undefined || pageSize === null) return 50;
    return Math.min(Math.max(Math.trunc(pageSize), 1), 200);
  }

  @Patch('notifications/:deliveryId/ack')
  @RequirePermission('notifications.view')
  @ApiOperation({ summary: 'Acknowledge/mark a notification delivery as read' })
  ack(@Param('deliveryId') deliveryId: string, @Req() request: any) {
    return this.notificationsService.acknowledge(request.tenantId, request.employeeId, deliveryId);
  }

  @Get('notification-rules')
  @RequirePermission('notifications.rules.manage')
  @ApiOperation({ summary: 'List the tenant notification rule catalog (§24)' })
  listRules(@Req() request: any) {
    return this.notificationsService.listRules(request.tenantId);
  }

  @Patch('notification-rules/:ruleId')
  @RequirePermission('notifications.rules.manage')
  @ApiOperation({
    summary:
      'Update a notification rule (enabled/severity/channels/cooldown/conditions) — locked rules cannot be disabled (§26)',
  })
  updateRule(
    @Param('ruleId') ruleId: string,
    @Body() dto: UpdateNotificationRuleDto,
    @Req() request: any
  ) {
    return this.notificationsService.updateRule(request.tenantId, ruleId, dto);
  }

  @Get('notification-webhook-endpoints')
  @RequirePermission('notifications.rules.manage')
  @ApiOperation({
    summary: "List this tenant's outbound webhook endpoints (secret never included)",
  })
  listWebhookEndpoints(@Req() request: any) {
    return this.notificationsService.listWebhookEndpoints(request.tenantId);
  }

  @RejectApiKey() // points outbound traffic at a URL and returns a signing secret
  @Post('notification-webhook-endpoints')
  @RequirePermission('notifications.rules.manage')
  @ApiOperation({
    summary:
      'Register a new webhook endpoint — the response is the ONLY time the signing secret is returned',
  })
  createWebhookEndpoint(@Body() dto: CreateWebhookEndpointDto, @Req() request: any) {
    return this.notificationsService.createWebhookEndpoint(request.tenantId, dto);
  }

  @RejectApiKey()
  @Patch('notification-webhook-endpoints/:id')
  @RequirePermission('notifications.rules.manage')
  @ApiOperation({
    summary:
      'Update url/enabled/description, or set regenerateSecret to issue a new secret (returned once, in this response)',
  })
  updateWebhookEndpoint(
    @Param('id') id: string,
    @Body() dto: UpdateWebhookEndpointDto,
    @Req() request: any
  ) {
    return this.notificationsService.updateWebhookEndpoint(request.tenantId, id, dto);
  }

  @Delete('notification-webhook-endpoints/:id')
  @RequirePermission('notifications.rules.manage')
  @ApiOperation({ summary: 'Remove a webhook endpoint' })
  deleteWebhookEndpoint(@Param('id') id: string, @Req() request: any) {
    return this.notificationsService.deleteWebhookEndpoint(request.tenantId, id);
  }

  @Get('notification-preferences')
  @RequirePermission('notifications.manage_preferences')
  @ApiOperation({ summary: "Current employee's notification preferences (§26)" })
  listPreferences(@Req() request: any) {
    return this.notificationsService.listPreferences(request.tenantId, request.employeeId);
  }

  @Post('notification-preferences')
  @RequirePermission('notifications.manage_preferences')
  @ApiOperation({ summary: 'Set/update a notification preference for the current employee' })
  setPreference(@Body() dto: SetNotificationPreferenceDto, @Req() request: any) {
    return this.notificationsService.setPreference(request.tenantId, request.employeeId, dto);
  }

  @RejectApiKey()
  @Post('notifications/push-tokens')
  @RequirePermission('notifications.manage_preferences')
  @ApiOperation({ summary: 'Register/rotate a push token for the current employee/device (§49)' })
  registerPushToken(@Body() dto: RegisterPushTokenDto, @Req() request: any) {
    return this.notificationsService.registerPushToken(request.tenantId, request.employeeId, dto);
  }

  @Get('notifications/push-tokens')
  @RequirePermission('notifications.manage_preferences')
  @ApiOperation({ summary: "List the current employee's active push tokens" })
  async listPushTokens(@Req() request: any) {
    const rows = await this.notificationsService.listPushTokens(
      request.tenantId,
      request.employeeId
    );
    // The token is the secret that lets anyone push to that phone; an automation key sees the rest.
    return request.authMethod === 'mcp' ? rows.map(({ token, ...rest }: any) => rest) : rows;
  }

  @Delete('notifications/push-tokens/:tokenId')
  @RequirePermission('notifications.manage_preferences')
  @ApiOperation({ summary: 'Revoke an invalid/stale push token (§49)' })
  revokePushToken(@Param('tokenId') tokenId: string, @Req() request: any) {
    return this.notificationsService.revokePushToken(request.tenantId, request.employeeId, tokenId);
  }
}
