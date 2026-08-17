import { Controller, Get, Post, Param, Body, Query } from '@nestjs/common';
import { PlanService } from './plan.service';
import { ApiTags, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { CreatePlanDto } from './subscription.dto';
import { RequireModule } from '../../common/guards/module.decorator';

@ApiTags('plans')
@Controller('plans')
@RequireModule('subscription')
export class PlanController {
  constructor(private readonly planService: PlanService) {}

  @Post()
  @ApiOperation({ summary: 'Create a plan (central-admin only)' })
  @ApiResponse({ status: 201, description: 'Plan created' })
  async create(@Body() data: CreatePlanDto) {
    return this.planService.create(data);
  }

  @Get()
  @ApiOperation({ summary: 'List plans' })
  @ApiResponse({ status: 200, description: 'List of plans' })
  async findAll(@Query('activeOnly') activeOnly?: string) {
    return this.planService.listAll(activeOnly === 'true');
  }

  @Get('code/:code')
  @ApiOperation({ summary: 'Get plan by code' })
  async findByCode(@Param('code') code: string) {
    return this.planService.findByCode(code);
  }

  @Get(':id')
  @ApiOperation({ summary: 'Get plan by ID' })
  async findById(@Param('id') id: string) {
    return this.planService.findById(id);
  }
}
