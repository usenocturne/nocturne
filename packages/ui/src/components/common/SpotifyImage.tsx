import { useState, useEffect, useCallback, useRef } from "react";
import type { CSSProperties, ImgHTMLAttributes } from "react";
import { useImageLoader } from "../../hooks/useImageLoader";
import type { SpotifyImage as SpotifyImageEntry } from "../../types";
import { extractColorsFromImage } from "../../utils/colorExtractor";
import {
  imageDataStringToSource,
  normalizeInlineImageSource,
  toPreviewImageUrl,
} from "../../utils/imageSource";

type ImageData = string | ArrayBuffer | Uint8Array;

const STALE_ARTWORK_GRACE_MS = 4000;

type RemoteArtworkLoadAction = "load" | "clear-stale" | "disable";

export const getRemoteArtworkLoadAction = ({
  disableSpotifyFetch,
  skipFetchWhenNowPlaying,
  isReceivingNowPlayingUpdates,
  currentSrc,
  fallbackSrc,
  isCurrentArtworkLoaded,
}: {
  disableSpotifyFetch: boolean;
  skipFetchWhenNowPlaying: boolean;
  isReceivingNowPlayingUpdates: boolean;
  currentSrc: string;
  fallbackSrc: string;
  isCurrentArtworkLoaded: boolean;
}): RemoteArtworkLoadAction => {
  if (disableSpotifyFetch) return "disable";
  if (
    skipFetchWhenNowPlaying &&
    isReceivingNowPlayingUpdates &&
    currentSrc !== fallbackSrc &&
    !isCurrentArtworkLoaded
  ) {
    return "clear-stale";
  }
  return "load";
};

export const shouldReuseLoadedArtwork = ({
  imageUrl,
  loadedUrl,
  currentSrc,
  fallbackSrc,
}: {
  imageUrl: string | null | undefined;
  loadedUrl: string | null;
  currentSrc: string;
  fallbackSrc: string;
}): boolean =>
  Boolean(imageUrl && loadedUrl === imageUrl && currentSrc !== fallbackSrc);

interface SpotifyImageProps extends Omit<
  ImgHTMLAttributes<HTMLImageElement>,
  "onLoad" | "onError"
> {
  images?: SpotifyImageEntry[] | string | null;
  preferredSizeIndex?: number;
  alt?: string;
  className?: string;
  style?: CSSProperties;
  priority?: number;
  fallbackSrc?: string;
  onLoad?: () => void;
  onError?: (error: Error) => void;
  extractColors?: boolean;
  onColorsExtracted?: (colors: string[]) => void;
  useDirectUrl?: boolean;
  skipFetchWhenNowPlaying?: boolean;
  isReceivingNowPlayingUpdates?: boolean;
  disableSpotifyFetch?: boolean;
  showPreview?: boolean;
}
export default function SpotifyImage({
  images,
  preferredSizeIndex = 1,
  alt = "",
  className = "",
  style = {},
  priority = 0,
  fallbackSrc = "/images/not-playing.webp",
  onLoad,
  onError,
  extractColors = false,
  onColorsExtracted,
  useDirectUrl = false,
  skipFetchWhenNowPlaying = false,
  isReceivingNowPlayingUpdates = false,
  disableSpotifyFetch = false,
  showPreview = false,
  ...props
}: SpotifyImageProps) {
  const {
    loadImage,
    getImageSize,
    addUrlListener,
    hasImageFailed,
    isImageCached,
    loadPreview,
    isSpotifyReady,
  } = useImageLoader({ subscribe: false });
  const [currentSrc, setCurrentSrc] = useState<string>(fallbackSrc);
  const [preview, setPreview] = useState<{ url: string; src: string } | null>(
    null,
  );
  const [isLoading, setIsLoading] = useState(false);
  const [hasError, setHasError] = useState(false);
  const [, forceUpdate] = useState({});
  const isMountedRef = useRef(true);
  const currentImageUrlRef = useRef<string | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const failedImageUrlRef = useRef<string | null>(null);
  const loadedUrlRef = useRef<string | null>(null);
  const staleGraceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeLoadCancelRef = useRef<(() => void) | null>(null);
  const fullCoverUrlRef = useRef<string | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);

  const clearStaleGraceTimer = useCallback(() => {
    if (staleGraceTimerRef.current) {
      clearTimeout(staleGraceTimerRef.current);
      staleGraceTimerRef.current = null;
    }
  }, []);

  const selectedImageUrl =
    typeof images === "string"
      ? images
      : getImageSize(images, preferredSizeIndex);
  const imageUrl = normalizeInlineImageSource(selectedImageUrl);
  const previewUrl =
    showPreview && !disableSpotifyFetch && !useDirectUrl
      ? toPreviewImageUrl(imageUrl)
      : null;
  const previewSrc = preview?.url === imageUrl ? preview?.src : null;

  useEffect(() => {
    if (!imageUrl) {
      return undefined;
    }

    return addUrlListener(imageUrl, () => {
      if (isMountedRef.current) {
        forceUpdate({});
      }
    });
  }, [imageUrl, addUrlListener]);

  const cleanupBlobUrl = useCallback(() => {
    if (blobUrlRef.current && blobUrlRef.current.startsWith("blob:")) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
  }, []);

  const loadImageData = useCallback(async () => {
    if (!isMountedRef.current || activeLoadCancelRef.current) return;

    const requestedImageUrl = imageUrl;

    clearStaleGraceTimer();

    if (failedImageUrlRef.current && failedImageUrlRef.current === imageUrl) {
      loadedUrlRef.current = imageUrl;
      setCurrentSrc(fallbackSrc);
      setHasError(true);
      setIsLoading(false);
      return;
    }

    if (!imageUrl || hasImageFailed(imageUrl)) {
      loadedUrlRef.current = imageUrl || null;
      setCurrentSrc(fallbackSrc);
      setHasError(true);
      setIsLoading(false);
      return;
    }

    if (imageUrl === fallbackSrc) {
      loadedUrlRef.current = imageUrl;
      setCurrentSrc(fallbackSrc);
      setIsLoading(false);
      setHasError(false);
      return;
    }

    if (
      shouldReuseLoadedArtwork({
        imageUrl,
        loadedUrl: loadedUrlRef.current,
        currentSrc,
        fallbackSrc,
      })
    ) {
      setIsLoading(false);
      setHasError(false);
      return;
    }

    const isLocalUrl =
      imageUrl.startsWith("/") ||
      imageUrl.startsWith("./") ||
      imageUrl.startsWith("../") ||
      imageUrl.startsWith("blob:") ||
      imageUrl.startsWith("data:") ||
      (!imageUrl.startsWith("http://") && !imageUrl.startsWith("https://"));

    if (useDirectUrl || isLocalUrl) {
      if (!imageUrl.startsWith("blob:")) {
        cleanupBlobUrl();
      }
      loadedUrlRef.current = imageUrl;
      setCurrentSrc(imageUrl);
      setIsLoading(false);
      setHasError(false);

      if (extractColors && onColorsExtracted) {
        extractColorsFromImage(imageUrl).then((colors) => {
          if (
            isMountedRef.current &&
            currentImageUrlRef.current === requestedImageUrl
          ) {
            onColorsExtracted(colors);
          }
        });
      }

      if (onLoad) {
        onLoad();
      }
      return;
    }

    const remoteLoadAction = getRemoteArtworkLoadAction({
      disableSpotifyFetch,
      skipFetchWhenNowPlaying,
      isReceivingNowPlayingUpdates,
      currentSrc,
      fallbackSrc,
      isCurrentArtworkLoaded: loadedUrlRef.current === imageUrl,
    });
    if (remoteLoadAction !== "load") {
      if (loadedUrlRef.current !== imageUrl) {
        loadedUrlRef.current = imageUrl;
        setCurrentSrc(fallbackSrc);
      }
      setIsLoading(false);
      setHasError(false);
      return;
    }

    if (loadedUrlRef.current !== imageUrl) {
      const staleForUrl = imageUrl;
      staleGraceTimerRef.current = setTimeout(() => {
        staleGraceTimerRef.current = null;
        if (
          isMountedRef.current &&
          currentImageUrlRef.current === staleForUrl &&
          loadedUrlRef.current !== staleForUrl
        ) {
          loadedUrlRef.current = staleForUrl;
          setCurrentSrc(fallbackSrc);
        }
      }, STALE_ARTWORK_GRACE_MS);
    }

    setIsLoading(true);
    setHasError(false);

    let cancelImageRequest: (() => void) | null = null;
    try {
      const imageRequest = loadImage(imageUrl, priority, extractColors);
      cancelImageRequest = imageRequest.cancel;
      activeLoadCancelRef.current = cancelImageRequest;
      const result = await imageRequest;
      if (
        !isMountedRef.current ||
        currentImageUrlRef.current !== requestedImageUrl
      ) {
        return;
      }

      const { data: imageData, colors } = result;

      if (colors && onColorsExtracted) {
        onColorsExtracted(colors);
      }

      if (imageData) {
        let blobUrl: string;
        if (typeof imageData === "string") {
          blobUrl = imageDataStringToSource(imageData);
        } else if (imageData instanceof ArrayBuffer) {
          const blob = new Blob([imageData], { type: "image/jpeg" });
          blobUrl = URL.createObjectURL(blob);
        } else if (imageData instanceof Uint8Array) {
          const bytes = imageData.buffer.slice(
            imageData.byteOffset,
            imageData.byteOffset + imageData.byteLength,
          ) as ArrayBuffer;
          const blob = new Blob([bytes], { type: "image/jpeg" });
          blobUrl = URL.createObjectURL(blob);
        } else {
          blobUrl = String(imageData);
        }

        if (!isMountedRef.current) {
          if (blobUrl.startsWith("blob:")) {
            URL.revokeObjectURL(blobUrl);
          }
          return;
        }

        clearStaleGraceTimer();
        cleanupBlobUrl();
        blobUrlRef.current = blobUrl;
        loadedUrlRef.current = imageUrl;
        fullCoverUrlRef.current = imageUrl;
        setCurrentSrc(blobUrl);
        previewAbortRef.current?.abort();
        setPreview(null);

        if (onLoad) {
          onLoad();
        }
      } else {
        throw new Error("No image data received");
      }
    } catch (error) {
      if (
        !isMountedRef.current ||
        currentImageUrlRef.current !== requestedImageUrl
      ) {
        return;
      }

      clearStaleGraceTimer();

      if (error instanceof Error && error.message === "Request cancelled") {
        return;
      }

      const errorObj =
        error instanceof Error ? error : new Error(String(error));
      console.error("Failed to load image:", errorObj);
      if (imageUrl) {
        failedImageUrlRef.current = imageUrl;
      }
      loadedUrlRef.current = imageUrl;
      setCurrentSrc(fallbackSrc);
      setHasError(true);

      if (onError) {
        onError(errorObj);
      }
    } finally {
      const ownsActiveLoad = Boolean(
        cancelImageRequest &&
        activeLoadCancelRef.current === cancelImageRequest,
      );
      if (ownsActiveLoad) {
        activeLoadCancelRef.current = null;
      }
      if (
        ownsActiveLoad &&
        isMountedRef.current &&
        currentImageUrlRef.current === requestedImageUrl
      ) {
        setIsLoading(false);
      }
    }
  }, [
    imageUrl,
    loadImage,
    priority,
    extractColors,
    fallbackSrc,
    hasImageFailed,
    onLoad,
    onError,
    onColorsExtracted,
    useDirectUrl,
    cleanupBlobUrl,
    skipFetchWhenNowPlaying,
    isReceivingNowPlayingUpdates,
    disableSpotifyFetch,
    currentSrc,
    clearStaleGraceTimer,
  ]);

  useEffect(() => {
    isMountedRef.current = true;

    return () => {
      isMountedRef.current = false;
      activeLoadCancelRef.current?.();
      activeLoadCancelRef.current = null;
      clearStaleGraceTimer();
      cleanupBlobUrl();
    };
  }, [cleanupBlobUrl, clearStaleGraceTimer]);

  useEffect(() => {
    if (
      activeLoadCancelRef.current &&
      currentImageUrlRef.current === imageUrl &&
      !disableSpotifyFetch &&
      !useDirectUrl
    ) {
      return;
    }
    activeLoadCancelRef.current?.();
    activeLoadCancelRef.current = null;
    currentImageUrlRef.current = imageUrl ?? null;

    if (imageUrl) {
      loadImageData();
    } else {
      clearStaleGraceTimer();
      cleanupBlobUrl();
      loadedUrlRef.current = null;
      setCurrentSrc(fallbackSrc);
      setHasError(false);
      setIsLoading(false);
    }
  }, [
    imageUrl,
    loadImageData,
    disableSpotifyFetch,
    useDirectUrl,
    fallbackSrc,
    cleanupBlobUrl,
    clearStaleGraceTimer,
  ]);

  useEffect(() => {
    if (
      !previewUrl ||
      !imageUrl ||
      !isSpotifyReady ||
      isImageCached(imageUrl) ||
      fullCoverUrlRef.current === imageUrl
    ) {
      return undefined;
    }

    const abortController = new AbortController();
    previewAbortRef.current = abortController;
    loadPreview(previewUrl, abortController.signal)
      .then((data) => {
        if (data && !abortController.signal.aborted) {
          setPreview({ url: imageUrl, src: imageDataStringToSource(data) });
        }
      })
      .catch((error) => {
        if (!abortController.signal.aborted) {
          console.warn("Failed to load artwork preview:", error);
        }
      });

    return () => {
      abortController.abort();
      setPreview(null);
    };
  }, [previewUrl, imageUrl, isSpotifyReady, isImageCached, loadPreview]);

  useEffect(() => {
    if (
      failedImageUrlRef.current &&
      (failedImageUrlRef.current !== imageUrl || isSpotifyReady)
    ) {
      failedImageUrlRef.current = null;
    }
  }, [imageUrl, isSpotifyReady]);

  useEffect(() => {
    if (
      isSpotifyReady &&
      imageUrl &&
      currentSrc === fallbackSrc &&
      !isLoading &&
      !hasImageFailed(imageUrl) &&
      !(skipFetchWhenNowPlaying && isReceivingNowPlayingUpdates)
    ) {
      loadImageData();
    }
  }, [
    isSpotifyReady,
    imageUrl,
    currentSrc,
    fallbackSrc,
    isLoading,
    hasImageFailed,
    loadImageData,
    skipFetchWhenNowPlaying,
    isReceivingNowPlayingUpdates,
  ]);

  const handleImageError = useCallback(() => {
    if (!isMountedRef.current) return;
    if (previewSrc) {
      setPreview(null);
      return;
    }
    if (imageUrl) {
      failedImageUrlRef.current = imageUrl;
      loadedUrlRef.current = imageUrl;
    }
    if (currentSrc !== fallbackSrc) {
      setCurrentSrc(fallbackSrc);
      setHasError(true);

      if (onError) {
        onError(new Error("Image failed to load"));
      }
    }
  }, [currentSrc, fallbackSrc, onError, imageUrl, previewSrc]);

  const handleImageLoad = useCallback(() => {
    if (!isMountedRef.current) return;
    if (onLoad && !hasError && !previewSrc) {
      onLoad();
    }
  }, [onLoad, hasError, previewSrc]);

  return (
    <img
      src={previewSrc ?? currentSrc}
      alt={alt}
      className={`${className} ${isLoading && !previewSrc ? "opacity-75" : ""}`}
      style={style}
      onLoad={handleImageLoad}
      onError={handleImageError}
      {...props}
    />
  );
}
