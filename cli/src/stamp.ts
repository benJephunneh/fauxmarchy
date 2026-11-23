/**
 * The identity a bake stamps into the guest at /etc/open-computer/image.
 *
 * `oc-state` compares this to the baseline it holds, so it must change when the
 * system image changes and must NOT change when only the app bundle is deployed.
 * It is read straight from the base image's own manifest, so it describes the
 * machine rather than whatever happens to be installed on top of it.
 */

export interface BaseManifestish {
  version?: string;
  omarchy_version?: string;
  image_url?: string;
  image_sha256?: string;
}

/** The `/479/` segment of a pinned image URL, which is the upstream build number. */
export function buildFromUrl(url?: string): string {
  if (!url) return '';
  const match = /\/stable\/[^/]+\/(\d+)\//.exec(url) || /\/(\d+)\/omarchy-/.exec(url);
  return match ? match[1] : '';
}

/**
 * `omarchy 4.5.0-3 · build 479 · dcb401aabf1b` → `4.5.0-3 479 dcb401aabf1b`.
 * Three fields because each one alone has been wrong before: the release name is
 * stable across builds, the build number is not in the release name, and the
 * checksum catches a re-fetched image that kept its name.
 */
export function imageStamp(meta: BaseManifestish): string {
  const parts = [
    meta.omarchy_version || meta.version || 'unknown',
    buildFromUrl(meta.image_url),
    (meta.image_sha256 || '').slice(0, 12),
  ].filter(Boolean);
  return parts.join(' ');
}
