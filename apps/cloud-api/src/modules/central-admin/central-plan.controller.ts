import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { SkipAuth } from '../../common/guards/jwt-auth.decorator';
import { SkipTenancy } from '../../common/guards/tenancy.decorator';
import { CentralAuthGuard } from '../central-auth/central-auth.guard';
import { CentralPlanService } from './central-plan.service';
import { CreateCentralPlanDto, UpdateCentralPlanDto } from './central-admin.dto';

/** `/central/plans` — central-admin only CRUD over the `plans` table. */
@ApiTags('central-plans')
@Controller('central/plans')
@SkipTenancy()
@SkipAuth()
@UseGuards(CentralAuthGuard)
export class CentralPlanController {
  constructor(private readonly planService: CentralPlanService) {}

  @Get()
  async list() {
    return this.planService.list();
  }

  @Post()
  async create(@Body() data: CreateCentralPlanDto) {
    return this.planService.create(data);
  }

  @Patch(':id')
  async update(@Param('id') id: string, @Body() data: UpdateCentralPlanDto) {
    return this.planService.update(id, data);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id') id: string) {
    await this.planService.delete(id);
  }
}
