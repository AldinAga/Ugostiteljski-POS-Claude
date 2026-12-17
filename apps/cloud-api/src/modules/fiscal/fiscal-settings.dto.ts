import { IsInt, IsUUID, Max, Min } from 'class-validator';

// integer column: 2^31 - 1 is the largest value Postgres stores, so the bound is the column's.
export const MAX_MINOR = 2147483647;

export class StornoThresholdQueryDto {
  @IsUUID()
  locationId!: string;
}

export class SetStornoThresholdDto {
  @IsUUID()
  locationId!: string;

  @IsInt()
  @Min(0)
  @Max(MAX_MINOR)
  thresholdMinor!: number;
}

export class AcknowledgeStornoThresholdDto {
  @IsInt()
  @Min(1)
  @Max(MAX_MINOR)
  version!: number;
}
