import { describe, expect, it } from "bun:test";
import {
  imageDataStringToSource,
  normalizeInlineImageSource,
  toDisplaySizedImageUrl,
  toPreviewImageUrl,
} from "./imageSource";

describe("image source normalization", () => {
  it("turns raw JPEG artwork into a data URL instead of an HTTP path", () => {
    const rawArtwork = "/9j/4AAQSkZJRgABAQEAYABgAAD/2Q==";

    expect(normalizeInlineImageSource(rawArtwork)).toBe(
      `data:image/jpeg;base64,${rawArtwork}`,
    );
    expect(imageDataStringToSource(rawArtwork)).toBe(
      `data:image/jpeg;base64,${rawArtwork}`,
    );
  });

  it("recognizes other common pushed artwork formats", () => {
    expect(normalizeInlineImageSource("iVBORw0KGgoAAAANSUhEUg==")).toBe(
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
    );
    expect(normalizeInlineImageSource("R0lGODlhAQABAIAAAA==")).toBe(
      "data:image/gif;base64,R0lGODlhAQABAIAAAA==",
    );
    expect(normalizeInlineImageSource("UklGRiIAAABXRUJQVlA=")).toBe(
      "data:image/webp;base64,UklGRiIAAABXRUJQVlA=",
    );
  });

  it("leaves app assets and remote URLs unchanged", () => {
    expect(imageDataStringToSource("/images/not-playing.webp")).toBe(
      "/images/not-playing.webp",
    );
    expect(imageDataStringToSource("https://i.scdn.co/image/cover")).toBe(
      "https://i.scdn.co/image/cover",
    );
  });
});

describe("display-sized Spotify covers", () => {
  it("requests the 300 px album cover instead of the 640 px one", () => {
    expect(
      toDisplaySizedImageUrl(
        "https://i.scdn.co/image/ab67616d0000b273db3c4c37735a6bd7fcadbc33",
      ),
    ).toBe("https://i.scdn.co/image/ab67616d00001e02db3c4c37735a6bd7fcadbc33");
  });

  it("leaves smaller covers and other artwork unchanged", () => {
    for (const url of [
      "https://i.scdn.co/image/ab67616d00001e02db3c4c37735a6bd7fcadbc33",
      "https://i.scdn.co/image/ab6765630000ba8a81f07e1ead0317ee3c285bfa",
      "https://mosaic.scdn.co/640/ab67616d0000b273db3c4c37735a6bd7fcadbc33",
    ]) {
      expect(toDisplaySizedImageUrl(url)).toBe(url);
    }
  });
});

describe("Spotify cover previews", () => {
  it("maps every album cover size to the 64 px one", () => {
    for (const size of ["ab67616d0000b273", "ab67616d00001e02"]) {
      expect(
        toPreviewImageUrl(
          `https://i.scdn.co/image/${size}db3c4c37735a6bd7fcadbc33`,
        ),
      ).toBe(
        "https://i.scdn.co/image/ab67616d00004851db3c4c37735a6bd7fcadbc33",
      );
    }
  });

  it("has no preview for other artwork", () => {
    for (const url of [
      null,
      "https://i.scdn.co/image/ab67616d00004851db3c4c37735a6bd7fcadbc33",
      "https://i.scdn.co/image/ab6765630000ba8a81f07e1ead0317ee3c285bfa",
      "data:image/jpeg;base64,/9j/",
    ]) {
      expect(toPreviewImageUrl(url)).toBeNull();
    }
  });
});
