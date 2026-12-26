import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { RequireModule } from '../../common/guards/module.decorator';
import { RequirePermission } from '../../common/guards/permissions.decorator';
import { RejectApiKey } from '../../common/guards/jwt-auth.decorator';
import { AuditService } from '../audit/audit.service';
import { SkipAudit } from '../audit/audit.decorator';
import { McpKeyScope, McpKeyService } from './mcp-key.service';

export class CreateMcpKeyDto {
  @ApiProperty()
  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  name!: string;

  @ApiProperty({ enum: ['read', 'write'] })
  @IsIn(['read', 'write'])
  scope!: McpKeyScope;

  @ApiPropertyOptional({ description: 'Days until expiry, 1-365 (default 90)' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(365)
  expiresInDays?: number;
}

/**
 * Automation keys for the MCP server. Tenant and employee come from the authenticated session
 * (request.*), never from the body. A key cannot manage keys (RejectApiKey), and the service
 * additionally requires the system role `owner`.
 */
@ApiTags('mcp-keys')
@Controller('mcp-keys')
@RequireModule('identity')
@RejectApiKey()
export class McpKeyController {
  constructor(
    private readonly keys: McpKeyService,
    private readonly audit: AuditService
  ) {}

  // The response carries the full key; the global interceptor would store it in audit_logs.after,
  // so this handler is skipped there and writes its own row without the secret.
  @Post()
  @SkipAudit()
  @RequirePermission('tenancy.roles.manage')
  @ApiOperation({ summary: 'Create an automation key (shown once)' })
  async create(@Body() dto: CreateMcpKeyDto, @Req() request: any) {
    const created = await this.keys.create(request.tenantId, request.employeeId, dto, {
      tokenIssuedAt: request.tokenIssuedAt,
    });
    await this.audit.log({
      tenantId: request.tenantId,
      actorType: 'employee',
      actorId: request.employeeId,
      action: 'mcp_key.create',
      resourceType: 'mcp-keys',
      resourceId: created.id,
      correlationId: request.correlationId,
      requestId: request.requestId,
      after: {
        id: created.id,
        keyPrefix: created.keyPrefix,
        scope: created.scope,
        expiresAt: created.expiresAt,
      },
      ipAddress: request.ip,
    });
    return created;
  }

  @Get()
  @RequirePermission('tenancy.roles.manage')
  @ApiOperation({ summary: "List the restaurant's automation keys (no secrets)" })
  list(@Req() request: any) {
    return this.keys.list(request.tenantId, request.employeeId);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RequirePermission('tenancy.roles.manage')
  @ApiOperation({ summary: 'Revoke an automation key' })
  async revoke(@Param('id', new ParseUUIDPipe()) id: string, @Req() request: any) {
    await this.keys.revoke(request.tenantId, request.employeeId, id);
  }
}
