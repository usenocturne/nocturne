import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import { extractColorsFromImageUrl } from "../utils/colorExtractor";
import {
  normalizeInlineImageSource,
  toPreviewImageUrl,
} from "../utils/imageSource";
import { useImageLoader } from "./useImageLoader";

const DEFAULT_HEX_COLORS = ["#191414", "#191414", "#191414", "#191414"];
const MAX_BRIGHTNESS_THRESHOLD = 200;

const hexToRgb = (hex: string) => {
  const bigint = parseInt(hex.slice(1), 16);
  const r = (bigint >> 16) & 255;
  const g = (bigint >> 8) & 255;
  const b = bigint & 255;
  return { r, g, b };
};

const rgbToHex = ({ r, g, b }: { r: number; g: number; b: number }) => {
  const toHex = (n: number) =>
    Math.max(0, Math.min(255, Math.round(n)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
};

const calculateBrightness = (hex: string) => {
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return 0.299 * r + 0.587 * g + 0.114 * b;
};

const limitColorBrightness = (hexColor: string) => {
  const rgb = hexToRgb(hexColor);
  const brightness = 0.299 * rgb.r + 0.587 * rgb.g + 0.114 * rgb.b;

  if (brightness <= MAX_BRIGHTNESS_THRESHOLD) {
    return hexColor;
  }

  const reduction = brightness / MAX_BRIGHTNESS_THRESHOLD;

  return rgbToHex({
    r: Math.round(rgb.r / reduction),
    g: Math.round(rgb.g / reduction),
    b: Math.round(rgb.b / reduction),
  });
};

const calculateHue = (hex: string) => {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;

  if (max === min) {
    h = 0;
  } else {
    const d = max - min;
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      case b:
        h = (r - g) / d + 4;
        break;
    }
    h /= 6;
  }
  return h * 360;
};

const generateMeshGradient = (colors: string[]) => {
  if (!colors || colors.length === 0) {
    return `radial-gradient(at 0% 25%, ${DEFAULT_HEX_COLORS[0]} 0%, transparent 80%), radial-gradient(at 25% 0%, ${DEFAULT_HEX_COLORS[1]} 0%, transparent 80%), radial-gradient(at 100% 75%, ${DEFAULT_HEX_COLORS[2]} 0%, transparent 80%), radial-gradient(at 75% 100%, ${DEFAULT_HEX_COLORS[3]} 0%, transparent 80%)`;
  }

  const positions = ["at 0% 25%", "at 25% 0%", "at 100% 75%", "at 75% 100%"];
  const radialGradients = positions.map((position, index) => {
    const color = colors[index % colors.length];
    return `radial-gradient(${position}, ${color} 0%, transparent 80%)`;
  });

  return radialGradients.join(", ");
};

const needsDarkGradientEnhancement = (colors: string[]) => {
  if (!colors || colors.length < 2) return true;

  let darkColorCount = 0;
  let totalBrightness = 0;

  for (const color of colors) {
    const brightness = calculateBrightness(color);
    totalBrightness += brightness;

    if (brightness < 30) {
      darkColorCount++;
    }
  }

  const avgBrightness = totalBrightness / colors.length;

  return (
    darkColorCount >= Math.ceil(colors.length * 0.75) || avgBrightness < 25
  );
};

const createEnhancedDarkGradient = (
  colors: string[],
  accentColor: string | null = null,
) => {
  let accent = accentColor;

  if (!accent) {
    for (const color of colors) {
      const rgb = hexToRgb(color);
      const isNotBlack = rgb.r > 30 || rgb.g > 30 || rgb.b > 30;

      if (isNotBlack) {
        accent = color;
        break;
      }
    }

    if (!accent) {
      const baseColor = colors[0] || "#191414";
      const baseRgb = hexToRgb(baseColor);

      if (baseRgb.r >= baseRgb.g && baseRgb.r >= baseRgb.b) {
        accent = "#3D2828";
      } else if (baseRgb.g >= baseRgb.r && baseRgb.g >= baseRgb.b) {
        accent = "#283D28";
      } else {
        accent = "#28283D";
      }
    }
  }

  const accentRgb = hexToRgb(accent);

  return [
    rgbToHex({
      r: Math.min(255, Math.round(accentRgb.r * 0.3)),
      g: Math.min(255, Math.round(accentRgb.g * 0.3)),
      b: Math.min(255, Math.round(accentRgb.b * 0.3)),
    }),
    rgbToHex({
      r: Math.min(255, Math.round(accentRgb.r * 0.2)),
      g: Math.min(255, Math.round(accentRgb.g * 0.2)),
      b: Math.min(255, Math.round(accentRgb.b * 0.2)),
    }),
    accent,
    rgbToHex({
      r: Math.max(1, Math.round(accentRgb.r * 0.1)),
      g: Math.max(1, Math.round(accentRgb.g * 0.1)),
      b: Math.max(1, Math.round(accentRgb.b * 0.1)),
    }),
  ];
};

const filterColors = (colors: string[]) => {
  if (!colors || colors.length === 0) return colors;

  const brightnessLimitedColors = colors.map((color) =>
    limitColorBrightness(color),
  );

  if (needsDarkGradientEnhancement(brightnessLimitedColors)) {
    let accentColor = null;
    for (const color of brightnessLimitedColors) {
      const brightness = calculateBrightness(color);
      if (brightness > 30) {
        accentColor = color;
        break;
      }
    }

    return createEnhancedDarkGradient(brightnessLimitedColors, accentColor);
  }

  const withBrightness = brightnessLimitedColors.map((color) => ({
    color,
    brightness: calculateBrightness(color),
    hue: calculateHue(color),
  }));

  withBrightness.sort((a, b) => b.brightness - a.brightness);

  const brightColors = withBrightness.filter((c) => c.brightness > 120);
  const darkColors = withBrightness.filter((c) => c.brightness < 60);
  const midColors = withBrightness.filter(
    (c) => c.brightness >= 60 && c.brightness <= 120,
  );

  const result = [];

  if (brightColors.length > 0) {
    result.push(brightColors[0].color);
  }

  if (midColors.length > 0) {
    result.push(midColors[0].color);
    if (midColors.length > 1) {
      result.push(midColors[midColors.length - 1].color);
    }
  }

  if (darkColors.length > 0) {
    result.push(darkColors[0].color);
  }

  while (result.length < 4 && withBrightness.length > 0) {
    const next = withBrightness.shift();
    if (!next) break;
    const nextColor = next.color;
    if (!result.includes(nextColor)) {
      result.push(nextColor);
    }
  }

  while (result.length < 4) {
    const baseColor = result[0];
    const r = parseInt(baseColor.slice(1, 3), 16);
    const g = parseInt(baseColor.slice(3, 5), 16);
    const b = parseInt(baseColor.slice(5, 7), 16);

    const variations = [
      `#${Math.max(0, r - 30)
        .toString(16)
        .padStart(2, "0")}${Math.max(0, g - 10)
        .toString(16)
        .padStart(2, "0")}${Math.min(255, b + 20)
        .toString(16)
        .padStart(2, "0")}`,
      `#${Math.min(255, r + 20)
        .toString(16)
        .padStart(2, "0")}${Math.max(0, g - 20)
        .toString(16)
        .padStart(2, "0")}${Math.max(0, b - 30)
        .toString(16)
        .padStart(2, "0")}`,
      `#${Math.max(0, r - 15)
        .toString(16)
        .padStart(2, "0")}${Math.min(255, g + 25)
        .toString(16)
        .padStart(2, "0")}${Math.max(0, b - 15)
        .toString(16)
        .padStart(2, "0")}`,
    ];

    result.push(variations[result.length - 1]);
  }

  return result.slice(0, 4);
};

const initialMeshGradient = generateMeshGradient(DEFAULT_HEX_COLORS);

const _colorCache = new Map<
  string,
  { filteredColors: string[]; timestamp: number }
>();
const MAX_COLOR_CACHE_SIZE = 64;
const COLOR_CACHE_TTL = 5 * 60 * 1000;

export const createGradientRequestTracker = () => {
  const sequences = new Map<string, number>();
  return {
    begin(section: string | null) {
      const key = section || "global";
      const sequence = (sequences.get(key) || 0) + 1;
      sequences.set(key, sequence);
      return { key, sequence };
    },
    isCurrent(request: { key: string; sequence: number }) {
      return sequences.get(request.key) === request.sequence;
    },
  };
};

const coverSetsBackground = (
  imageSection: string | null,
  activeSection: string | null,
) =>
  !imageSection ||
  imageSection === activeSection ||
  imageSection === "nowPlaying" ||
  activeSection === "nowPlaying" ||
  ["album", "playlist", "artist", "mix", "liked-songs"].includes(imageSection);

type LoadCover = (
  url: string,
  priority: number,
  extractColors: boolean,
) => Promise<{ colors?: string[] | null }>;

/**
 * Resolves with the full cover's colors. Until they arrive, the 64 px album
 * cover's colors go to `onPreviewColors`, and they are kept if the full fails.
 */
export const loadCoverColors = async ({
  url,
  loadCover,
  isCached,
  onPreviewColors,
}: {
  url: string;
  loadCover: LoadCover;
  isCached: (url: string) => boolean;
  onPreviewColors: (colors: string[]) => void;
}): Promise<string[] | null> => {
  const previewUrl = isCached(url) ? null : toPreviewImageUrl(url);
  if (!previewUrl) return (await loadCover(url, 1, true)).colors ?? null;

  let hasFullColors = false;
  const previewColors = loadCover(previewUrl, 1, true).then(
    ({ colors }) => {
      if (colors && !hasFullColors) onPreviewColors(colors);
      return colors ?? null;
    },
    (error) => {
      console.warn("Failed to load gradient preview:", error);
      return null;
    },
  );

  try {
    const { colors } = await loadCover(url, 1, true);
    hasFullColors = Boolean(colors);
    return colors ?? (await previewColors);
  } catch (error) {
    const colors = await previewColors;
    if (colors) return colors;
    throw error;
  }
};

export function useGradientTransition(activeSection: string | null) {
  const { loadImage, isImageCached } = useImageLoader();
  const [currentGradientHexColors, setCurrentGradientHexColors] =
    useState(DEFAULT_HEX_COLORS);
  const [sectionGradients, setSectionGradients] = useState<
    Record<string, string[] | null>
  >({
    recents: null,
    library: null,
    artists: null,
    radio: null,
    podcasts: null,
    nowPlaying: null,
  });
  const [gradientTransitionDurationMs] = useState(3000);

  const lastProcessedUrlRef = useRef<string | null>(null);
  const lastProcessedSectionRef = useRef<string | null>(null);
  const requestTrackerRef = useRef(createGradientRequestTracker());

  const updateGradientColors = useCallback(
    async (
      imageUrlOrColors: string | string[] | null,
      imageSection: string | null = null,
    ) => {
      const skipCacheCheck =
        imageSection === "nowPlaying" || imageSection === "recents";

      const isColorArray = Array.isArray(imageUrlOrColors);
      const cacheKey = isColorArray
        ? `colors-${JSON.stringify(imageUrlOrColors)}`
        : imageUrlOrColors || "none";
      const urlSectionKey = `${cacheKey}-${imageSection || "none"}`;

      if (
        !skipCacheCheck &&
        urlSectionKey ===
          `${lastProcessedUrlRef.current || "none"}-${
            lastProcessedSectionRef.current || "none"
          }`
      ) {
        return;
      }

      lastProcessedUrlRef.current = cacheKey;
      lastProcessedSectionRef.current = imageSection || "none";
      const gradientRequest = requestTrackerRef.current.begin(imageSection);

      let newColorsForImageSection;
      let isError = false;

      if (!imageUrlOrColors) {
        if (imageSection === "radio")
          newColorsForImageSection = [
            "#3B518B",
            "#202F57",
            "#142045",
            "#151231",
          ];
        else if (imageSection === "settings")
          newColorsForImageSection = [
            "#3B518B",
            "#202F57",
            "#142045",
            "#151231",
          ];
        else if (imageSection === "library")
          newColorsForImageSection = [
            "#7662e9",
            "#a9c1de",
            "#8f90e3",
            "#5b30ef",
          ];
        else if (imageSection === "auth")
          newColorsForImageSection = [
            "#3B518B",
            "#202F57",
            "#142045",
            "#151231",
          ];
        else
          newColorsForImageSection = [
            "#191414",
            "#191414",
            "#191414",
            "#191414",
          ];
      } else if (isColorArray) {
        try {
          newColorsForImageSection = filterColors(imageUrlOrColors);
        } catch (error) {
          console.error("Error filtering provided colors:", error);
          newColorsForImageSection = [
            "#191414",
            "#191414",
            "#191414",
            "#191414",
          ];
          isError = true;
        }
      } else {
        try {
          const normalizedImageUrl =
            normalizeInlineImageSource(imageUrlOrColors);
          if (!normalizedImageUrl) throw new Error("Image URL is empty");
          const cached = _colorCache.get(normalizedImageUrl);
          if (cached && Date.now() - cached.timestamp < COLOR_CACHE_TTL) {
            newColorsForImageSection = cached.filteredColors;
          } else {
            const isLocalUrl =
              normalizedImageUrl.startsWith("/") ||
              normalizedImageUrl.startsWith("./") ||
              normalizedImageUrl.startsWith("../") ||
              normalizedImageUrl.startsWith("blob:") ||
              normalizedImageUrl.startsWith("data:") ||
              (!normalizedImageUrl.startsWith("http://") &&
                !normalizedImageUrl.startsWith("https://"));

            let extracted;
            if (isLocalUrl) {
              extracted = await extractColorsFromImageUrl(normalizedImageUrl);
            } else {
              extracted = await loadCoverColors({
                url: normalizedImageUrl,
                loadCover: loadImage,
                isCached: (url) => Boolean(cached) || isImageCached(url),
                onPreviewColors: (colors) => {
                  if (!requestTrackerRef.current.isCurrent(gradientRequest)) {
                    return;
                  }
                  const previewColors = filterColors(colors);
                  if (imageSection) {
                    setSectionGradients((prev) => ({
                      ...prev,
                      [imageSection]: previewColors,
                    }));
                  }
                  if (coverSetsBackground(imageSection, activeSection)) {
                    setCurrentGradientHexColors(previewColors);
                  }
                },
              });
            }

            if (!extracted) {
              throw new Error("No colors extracted from image");
            }

            newColorsForImageSection = filterColors(extracted);
            const now = Date.now();
            _colorCache.delete(normalizedImageUrl);
            for (const [key, entry] of _colorCache) {
              if (
                now - entry.timestamp >= COLOR_CACHE_TTL ||
                _colorCache.size >= MAX_COLOR_CACHE_SIZE
              ) {
                _colorCache.delete(key);
              }
            }
            _colorCache.set(normalizedImageUrl, {
              filteredColors: newColorsForImageSection,
              timestamp: now,
            });
          }
        } catch (error) {
          console.error("Error updating gradient colors:", error);
          newColorsForImageSection = [
            "#191414",
            "#191414",
            "#191414",
            "#191414",
          ];
          isError = true;
        }
      }

      if (!requestTrackerRef.current.isCurrent(gradientRequest)) {
        return;
      }

      if (imageSection) {
        setSectionGradients((prev) => ({
          ...prev,
          [imageSection]: newColorsForImageSection,
        }));
      }

      let shouldUpdateGlobalGradient = false;
      if (isError) {
        if (activeSection && sectionGradients[activeSection]) {
          setCurrentGradientHexColors(sectionGradients[activeSection]);
        } else {
          setCurrentGradientHexColors([
            "#191414",
            "#191414",
            "#191414",
            "#191414",
          ]);
        }
        return;
      }

      if (!imageUrlOrColors) {
        if (imageSection === "auth") shouldUpdateGlobalGradient = true;
        else if (imageSection === "settings" && activeSection === "settings")
          shouldUpdateGlobalGradient = true;
        else if (
          imageSection === "radio" &&
          (activeSection === "radio" || activeSection === "nowPlaying")
        )
          shouldUpdateGlobalGradient = true;
        else if (imageSection === "library" && activeSection === "library")
          shouldUpdateGlobalGradient = true;
        else if (!imageSection) shouldUpdateGlobalGradient = true;
      } else {
        shouldUpdateGlobalGradient = coverSetsBackground(
          imageSection,
          activeSection,
        );
      }

      if (shouldUpdateGlobalGradient) {
        setCurrentGradientHexColors(newColorsForImageSection);
      } else if (activeSection && sectionGradients[activeSection]) {
        if (
          JSON.stringify(currentGradientHexColors) !==
          JSON.stringify(sectionGradients[activeSection])
        ) {
          setCurrentGradientHexColors(sectionGradients[activeSection]);
        }
      } else if (
        JSON.stringify(currentGradientHexColors) !==
        JSON.stringify(["#191414", "#191414", "#191414", "#191414"])
      ) {
      }
    },
    [activeSection, loadImage, isImageCached],
  );

  return {
    gradientHexColors: currentGradientHexColors,
    updateGradientColors,
    generateMeshGradient,
    gradientTransitionDurationMs,
    initialMeshGradient,
  };
}
