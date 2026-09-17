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

    if (!row) {
      // Never configured yet -- the frontend falls back to its own default photo. Empty, not
      // an error: nothing has gone wrong, an operator simply hasn't opened Settings yet.
      return { mode: 'image', images: [], youtubeVideoId: null };
    }
    return {
      mode: row.mode as LoginBackgroundView['mode'],
      images: (row.images as string[]) ?? [],
      youtubeVideoId: row.youtubeVideoId,
    };
  }

  async updateLoginBackground(data: UpdateLoginBackgroundDto): Promise<LoginBackgroundView> {
    const [row] = await this.db
      .insert(schema.platformLoginBackground)
      .values({
        id: SINGLETON_ID,
        mode: data.mode,
        images: data.images ?? [],
        youtubeVideoId: data.youtubeVideoId,
        updatedAt: new Date(),
      })
      .onConflictDoUpdate({
        target: schema.platformLoginBackground.id,
        set: {
          mode: data.mode,
          images: data.images ?? [],
          youtubeVideoId: data.youtubeVideoId,
          updatedAt: new Date(),
        },
      })
      .returning();

    return {
      mode: row.mode as LoginBackgroundView['mode'],
      images: (row.images as string[]) ?? [],
      youtubeVideoId: row.youtubeVideoId,
    };
  }

  /** Appends one uploaded photo URL, without touching mode/youtubeVideoId or dropping any
   *  existing photo -- lets an operator build up a slideshow one upload at a time. */
  async addImage(url: string): Promise<LoginBackgroundView> {
    const current = await this.getLoginBackground();
    const images = [...current.images, url];
    const [row] = await this.db
      .insert(schema.platformLoginBackground)
      .values({ id: SINGLETON_ID, mode: current.mode, images, youtubeVideoId: current.youtubeVideoId, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: schema.platformLoginBackground.id,
        set: { images, updatedAt: new Date() },
      })
      .returning();
    return { mode: row.mode as LoginBackgroundView['mode'], images: row.images as string[], youtubeVideoId: row.youtubeVideoId };
  }

  async removeImage(url: string): Promise<LoginBackgroundView> {
    const current = await this.getLoginBackground();
    const images = current.images.filter((img) => img !== url);
    const [row] = await this.db
      .insert(schema.platformLoginBackground)
      .values({ id: SINGLETON_ID, mode: current.mode, images, youtubeVideoId: current.youtubeVideoId, updatedAt: new Date() })
      .onConflictDoUpdate({
        target: schema.platformLoginBackground.id,
        set: { images, updatedAt: new Date() },
      })
      .returning();
    return { mode: row.mode as LoginBackgroundView['mode'], images: row.images as string[], youtubeVideoId: row.youtubeVideoId };
  }
}
