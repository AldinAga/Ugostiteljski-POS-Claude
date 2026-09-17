import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { NodePgDatabase } from 'drizzle-orm/node-postgres';
import * as schema from '../../database/schema';
import { DRIZZLE_DB } from '../../database/database.module';
import { UpdateLoginBackgroundDto } from './platform.dto';

const SINGLETON_ID = 'default';

export interface LoginBackgroundView {
  mode: 'image' | 'slideshow' | 'youtube';
  images: string[];
  youtubeVideoId: string | null;
  youtubeStartSeconds: number;
  youtubeEndSeconds: number | null;
  youtubeLoop: boolean;
  youtubeControls: boolean;
  youtubeMuted: boolean;
  youtubeAutoplay: boolean;
}

const DEFAULTS: LoginBackgroundView = {
  mode: 'image',
  images: [],
  youtubeVideoId: null,
  youtubeStartSeconds: 0,
  youtubeEndSeconds: null,
  youtubeLoop: true,
  youtubeControls: false,
  youtubeMuted: true,
  youtubeAutoplay: true,
};

function toView(row: typeof schema.platformLoginBackground.$inferSelect): LoginBackgroundView {
  return {
    mode: row.mode as LoginBackgroundView['mode'],
    images: (row.images as string[]) ?? [],
    youtubeVideoId: row.youtubeVideoId,
    youtubeStartSeconds: row.youtubeStartSeconds,
    youtubeEndSeconds: row.youtubeEndSeconds,
    youtubeLoop: row.youtubeLoop,
    youtubeControls: row.youtubeControls,
    youtubeMuted: row.youtubeMuted,
    youtubeAutoplay: row.youtubeAutoplay,
  };
}

/**
 * Platform-level presentation config (admin-web/central-admin-web login screen background),
 * not tenant data -- there is exactly one row, id='default'. See schema/index.ts's
 * platformLoginBackground doc comment for why this is separate from tenants.branding.
 */
@Injectable()
export class PlatformService {
  constructor(@Inject(DRIZZLE_DB) private readonly db: NodePgDatabase<typeof schema>) {}

  async getLoginBackground(): Promise<LoginBackgroundView> {
    const [row] = await this.db
      .select()
      .from(schema.platformLoginBackground)
      .where(eq(schema.platformLoginBackground.id, SINGLETON_ID))
      .limit(1);

    // Never configured yet -- the frontend falls back to its own default photo. Empty, not an
    // error: nothing has gone wrong, an operator simply hasn't opened Settings yet.
    return row ? toView(row) : DEFAULTS;
  }

  /**
   * Every field except `mode` is optional and, when omitted, keeps whatever was already
   * saved -- an operator adjusting just "loop" from the youtube form must not silently reset
   * start/end/controls/muted/autoplay back to their defaults.
   */
  async updateLoginBackground(data: UpdateLoginBackgroundDto): Promise<LoginBackgroundView> {
    const current = await this.getLoginBackground();
    const merged = {
      mode: data.mode,
      images: data.images ?? current.images,
      youtubeVideoId: data.youtubeVideoId ?? current.youtubeVideoId,
      youtubeStartSeconds: data.youtubeStartSeconds ?? current.youtubeStartSeconds,
      youtubeEndSeconds:
        data.youtubeEndSeconds !== undefined ? data.youtubeEndSeconds : current.youtubeEndSeconds,
      youtubeLoop: data.youtubeLoop ?? current.youtubeLoop,
      youtubeControls: data.youtubeControls ?? current.youtubeControls,
      youtubeMuted: data.youtubeMuted ?? current.youtubeMuted,
      youtubeAutoplay: data.youtubeAutoplay ?? current.youtubeAutoplay,
    };

    const [row] = await this.db
      .insert(schema.platformLoginBackground)
      .values({ id: SINGLETON_ID, ...merged, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: schema.platformLoginBackground.id,
        set: { ...merged, updatedAt: new Date() },
      })
      .returning();

    return toView(row);
  }

  /** Appends one uploaded photo URL, without touching any other setting or dropping any
   *  existing photo -- lets an operator build up a slideshow one upload at a time. */
  async addImage(url: string): Promise<LoginBackgroundView> {
    const current = await this.getLoginBackground();
    const images = [...current.images, url];
    const [row] = await this.db
      .insert(schema.platformLoginBackground)
      .values({ id: SINGLETON_ID, ...current, images, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: schema.platformLoginBackground.id,
        set: { images, updatedAt: new Date() },
      })
      .returning();
    return toView(row);
  }

  async removeImage(url: string): Promise<LoginBackgroundView> {
    const current = await this.getLoginBackground();
    const images = current.images.filter((img) => img !== url);
    const [row] = await this.db
      .insert(schema.platformLoginBackground)
      .values({ id: SINGLETON_ID, ...current, images, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: schema.platformLoginBackground.id,
        set: { images, updatedAt: new Date() },
      })
      .returning();
    return toView(row);
  }
}
