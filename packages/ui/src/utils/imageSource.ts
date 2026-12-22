const INLINE_IMAGE_SIGNATURES = [
  ["/9j/", "image/jpeg"],
  ["iVBORw0KGgo", "image/png"],
  ["R0lGOD", "image/gif"],
  ["UklGR", "image/webp"],
] as const;

export const normalizeInlineImageSource = (
  source: string | null | undefined,
): string | null | undefined => {
  if (!source) return source;

  const trimmedSource = source.trim();
  if (trimmedSource.startsWith("data:") || trimmedSource.startsWith("blob:")) {
    return trimmedSource;
  }

  const signature = INLINE_IMAGE_SIGNATURES.find(([prefix]) =>
    trimmedSource.startsWith(prefix),
  );
  if (!signature) return source;

  return `data:${signature[1]};base64,${trimmedSource}`;
};

export const imageDataStringToSource = (imageData: string): string => {
  const normalizedSource = normalizeInlineImageSource(imageData);
  if (
    normalizedSource !== imageData ||
    imageData.startsWith("data:") ||
    imageData.startsWith("blob:") ||
    imageData.startsWith("http://") ||
    imageData.startsWith("https://") ||
    imageData.startsWith("/images/")
  ) {
    return normalizedSource || imageData;
  }

  return `data:image/jpeg;base64,${imageData}`;
};

/**
 * Nothing on screen draws a cover above 280 px, so ask for Spotify's 300 px
 * album cover instead of the 640 px one, which is about four times larger to
 * send over Bluetooth.
 */
export const toDisplaySizedImageUrl = (url: string): string =>
  url.replace("/image/ab67616d0000b273", "/image/ab67616d00001e02");

/** The 64 px version of an album cover, about 3 KB, or null for other artwork. */
export const toPreviewImageUrl = (
  url: string | null | undefined,
): string | null =>
  url && /\/image\/ab67616d0000(b273|1e02)/.test(url)
    ? url.replace(/\/image\/ab67616d0000(b273|1e02)/, "/image/ab67616d00004851")
    : null;
