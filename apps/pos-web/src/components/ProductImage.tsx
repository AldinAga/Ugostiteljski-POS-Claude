import { appAssetUrl } from '@/utils/gatewayMode';

/**
 * A menu photo. products.image_url is a root-relative path; the till served by the gateway lives
 * under /kasa/, where the root answers 401, so every product image goes through appAssetUrl.
 */
export function ProductImage({ src }: { src: string }) {
  return <img src={appAssetUrl(src)} alt="" loading="lazy" />;
}
