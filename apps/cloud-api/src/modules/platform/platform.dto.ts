import { ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, IsUrl } from 'class-validator';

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
}
