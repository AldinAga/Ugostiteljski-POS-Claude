import { ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUrl,
  Min,
} from 'class-validator';

// require_tld: false -- ObjectStorageService's local-disk fallback (see modules/storage)
// returns plain http://localhost:PORT/uploads/... URLs when no S3-compatible backend is
// configured, which a default IsUrl() (require_tld: true) rejects outright.
const URL_OPTIONS = { require_tld: false };

export class UpdateLoginBackgroundDto {
  @ApiPropertyOptional({ enum: ['image', 'slideshow', 'youtube'] })
  @IsIn(['image', 'slideshow', 'youtube'])
  mode!: 'image' | 'slideshow' | 'youtube';

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsUrl(URL_OPTIONS, { each: true })
  images?: string[];

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  youtubeVideoId?: string;

  @ApiPropertyOptional({ description: 'Where playback starts, in seconds' })
  @IsOptional()
  @IsInt()
  @Min(0)
  youtubeStartSeconds?: number;

  @ApiPropertyOptional({
    description: 'Where playback loops back to the start, in seconds (omit to play to the end)',
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  youtubeEndSeconds?: number;

  @ApiPropertyOptional({ description: 'Restart automatically when it reaches the end' })
  @IsOptional()
  @IsBoolean()
  youtubeLoop?: boolean;

  @ApiPropertyOptional({ description: "Show YouTube's own play/pause/seek bar" })
  @IsOptional()
  @IsBoolean()
  youtubeControls?: boolean;

  @ApiPropertyOptional({
    description: 'Muted playback -- most browsers refuse to autoplay video with sound at all',
  })
  @IsOptional()
  @IsBoolean()
  youtubeMuted?: boolean;

  @ApiPropertyOptional({ description: 'Start playing without a click' })
  @IsOptional()
  @IsBoolean()
  youtubeAutoplay?: boolean;
}

export class UpdateTurnstileDto {
  // undefined = leave unchanged, '' = clear, anything else = save. Mirrors
  // DeliverySettingsService's own resolveSecret convention (delivery module).
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  siteKey?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  secretKey?: string;
}
