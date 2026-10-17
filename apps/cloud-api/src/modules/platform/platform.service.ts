import { Injectable } from '@nestjs/common';

/** Same shape admin-web's LoginBackground component has always read; only the source changed. */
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

/**
 * Login-screen background for admin-web, from LOGIN_BACKGROUND_URL (one URL, or several
 * comma-separated for a slideshow). It used to be a table edited from POS's own central admin
 * and the Postavke page; that operator UI is gone, and a login backdrop is deployment
 * configuration rather than restaurant data, so it moved to the environment. Unset means the
 * empty default, on which admin-web shows its built-in photo -- nothing has gone wrong.
 */
@Injectable()
export class PlatformService {
  async getLoginBackground(): Promise<LoginBackgroundView> {
    const images = (process.env.LOGIN_BACKGROUND_URL ?? '')
      .split(',')
      .map((url) => url.trim())
      .filter(Boolean);
    return { ...DEFAULTS, images, mode: images.length > 1 ? 'slideshow' : 'image' };
  }
}
