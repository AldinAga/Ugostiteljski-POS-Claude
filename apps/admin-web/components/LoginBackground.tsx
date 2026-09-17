'use client';

import { useEffect, useState } from 'react';

type LoginBackgroundMode = 'image' | 'slideshow' | 'youtube';

interface LoginBackgroundConfig {
  mode: LoginBackgroundMode;
  images: string[];
  youtubeVideoId: string | null;
}

const SLIDESHOW_INTERVAL_MS = 7000;

/** Default photography, used until an operator configures something in central-admin's
 *  Postavke > Login pozadina (or if that fetch fails) -- the login screen must never render
 *  with no background at all. Photo: Pexels (royalty-free), id 30682986. */
const FALLBACK_IMAGE =
  'https://images.pexels.com/photos/30682986/pexels-photo-30682986.jpeg?auto=compress&cs=tinysrgb&w=1920';

/**
 * Fetches the platform-wide login-background config (GET /platform/login-background, public,
 * no auth -- see cloud-api's PlatformController) and renders whichever of the three modes an
 * operator picked in central-admin-web: one photo, a cross-fading slideshow of several, or an
 * autoplaying muted YouTube video. Falls back to a fixed default photo if nothing has been
 * configured yet, or if the fetch fails -- this must never leave the login screen blank.
 */
export function LoginBackground() {
  const [config, setConfig] = useState<LoginBackgroundConfig | null>(null);
  const [slideIndex, setSlideIndex] = useState(0);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/backend/platform/login-background')
      .then((res) => (res.ok ? res.json() : null))
      .then((data: LoginBackgroundConfig | null) => {
        if (!cancelled && data) setConfig(data);
      })
      .catch(() => {
        // Silently keep the fallback photo -- a broken/offline config fetch on the LOGIN
        // screen must never block or error the page a restaurant owner is about to sign in
        // from.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const images = config?.images?.length ? config.images : [FALLBACK_IMAGE];
  const mode: LoginBackgroundMode = config?.mode ?? 'image';

  useEffect(() => {
    if (mode !== 'slideshow' || images.length < 2) return;
    const timer = setInterval(
      () => setSlideIndex((i) => (i + 1) % images.length),
      SLIDESHOW_INTERVAL_MS
    );
    return () => clearInterval(timer);
  }, [mode, images.length]);

  if (mode === 'youtube' && config?.youtubeVideoId) {
    const videoId = config.youtubeVideoId;
    return (
      <div className="absolute inset-0 -z-10 overflow-hidden bg-gray-950" aria-hidden="true">
        <iframe
          className="pointer-events-none absolute left-1/2 top-1/2 h-[56.25vw] min-h-full w-[177.78vh] min-w-full -translate-x-1/2 -translate-y-1/2"
          src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?autoplay=1&mute=1&loop=1&playlist=${encodeURIComponent(videoId)}&controls=0&showinfo=0&modestbranding=1&rel=0&iv_load_policy=3`}
          title="Login background video"
          allow="autoplay; encrypted-media"
          frameBorder={0}
        />
      </div>
    );
  }

  if (mode === 'slideshow' && images.length > 1) {
    return (
      <>
        {images.map((url, i) => (
          <div
            key={url}
            className="absolute inset-0 -z-10 bg-cover bg-center transition-opacity duration-1000"
            style={{ backgroundImage: `url('${url}')`, opacity: i === slideIndex ? 1 : 0 }}
            aria-hidden="true"
          />
        ))}
      </>
    );
  }

  return (
    <div
      className="absolute inset-0 -z-10 bg-cover bg-center"
      style={{ backgroundImage: `url('${images[0]}')` }}
      aria-hidden="true"
    />
  );
}
