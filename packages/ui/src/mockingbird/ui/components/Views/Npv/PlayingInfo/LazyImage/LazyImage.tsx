import type { MouseEventHandler, ReactNode } from "react";
import classNames from "classnames";
import Placeholder from "./Placeholder/Placeholder";
import { observer } from "mobx-react-lite";
import { useState, useEffect } from "react";
import styles from "./LazyImage.module.scss";
import {
  resolveImageUrl,
  resolvePreviewImageUrl,
  getCachedImageUrl,
} from "../../../../../utils/imageProxy";

export const getImageBorderRadius = (uri: string, size: number) => {
  const podcastSize = size >= 240 ? "16px" : "8px";

  if (uri.includes("artist")) {
    return "50%";
  }
  if (uri.includes("show") || uri.includes("episode")) {
    return podcastSize;
  }
  return "";
};

const getOuterBorderRadius = (uri: string, size: number) => {
  const podcastSize = size === 240 ? "24px" : "16px";

  if (uri.includes("artist")) {
    return "50%";
  }
  if (uri.includes("show") || uri.includes("episode")) {
    return podcastSize;
  }
  return "12px";
};

const LazyImage = ({
  imageId,
  size,
  scale = 5,
  uri,
  shouldLoad = true,
  onClick,
  dataTestId,
  longPressing,
  innerBorder,
  isActive: outerBorder,
  showPreview = false,
}: LazyImageProps) => {
  const [resolvedSrc, setResolvedSrc] = useState(() =>
    getCachedImageUrl(imageId),
  );

  useEffect(() => {
    if (!imageId || !shouldLoad) {
      setResolvedSrc(null);
      return;
    }

    const cached = getCachedImageUrl(imageId);
    if (cached) {
      setResolvedSrc(cached);
      return;
    }

    let cancelled = false;
    let hasFullImage = false;

    setResolvedSrc(null);
    if (showPreview) {
      resolvePreviewImageUrl(imageId).then((src) => {
        if (src && !cancelled && !hasFullImage) {
          setResolvedSrc(src);
        }
      });
    }
    resolveImageUrl(imageId).then((src) => {
      hasFullImage = Boolean(src);
      if (!cancelled) {
        setResolvedSrc((current) => src ?? current);
      }
    });

    return () => {
      cancelled = true;
    };
  }, [imageId, shouldLoad, showPreview]);

  const getClassName = () => {
    if (uri.includes("track")) {
      return styles.track;
    }
    if (uri.includes("show")) {
      return styles.show;
    }
    if (uri.includes("episode")) {
      return styles.episode;
    }
    if (uri.includes("artist")) {
      return styles.artist;
    }
    return "";
  };

  const getImageTag = (image: string, imgSize: number) => {
    const imageBorderRadius = getImageBorderRadius(uri, size);
    return (
      <img
        style={{
          width: `${imgSize}px`,
          height: `${imgSize}px`,
          borderRadius: imageBorderRadius,
        }}
        data-testid={dataTestId}
        className={classNames(getClassName(), {
          [styles.image]: true,
          [styles.shaded]: longPressing,
        })}
        src={image || imageId || undefined}
        alt=""
      />
    );
  };

  const getImageTemplate = (image: string) => {
    const showInnerBorder =
      innerBorder && (uri.includes("track") || uri.includes("episode"));
    const innerBorderColor = showInnerBorder ? "black" : undefined;

    return (
      <div
        className={classNames(getClassName(), {
          [styles.innerBorder]: innerBorderColor,
        })}
        style={{
          width: `${size}px`,
          height: `${size}px`,
          borderColor: innerBorderColor,
          backgroundColor: innerBorderColor,
        }}
        onClick={(e) => {
          if (onClick) {
            onClick(e);
          }
        }}
      >
        {getImageTag(image, size)}
      </div>
    );
  };

  const wrapComponent = (component: ReactNode) => {
    const outerBorderRadius = getOuterBorderRadius(uri, size);
    return (
      <div className={styles.imageCenter} style={{ height: `${size}px` }}>
        <div
          className={classNames(styles.outerBorder, getClassName(), {
            [styles.outerBorderActive]: outerBorder,
          })}
          style={{
            width: `${size}px`,
            height: `${size}px`,
            borderRadius: outerBorderRadius,
          }}
        >
          {component}
        </div>
      </div>
    );
  };

  if (resolvedSrc && shouldLoad) {
    return wrapComponent(getImageTemplate(resolvedSrc));
  }

  return wrapComponent(
    <Placeholder
      uri={uri}
      size={size}
      onClick={onClick}
      scale={scale}
      isActive={outerBorder}
    />,
  );
};

export default observer(LazyImage);

export interface LazyImageProps {
  imageId?: string | null;
  uri: string;
  size: number;
  scale?: number;
  shouldLoad?: boolean;
  onClick?: MouseEventHandler<HTMLDivElement>;
  dataTestId?: string;
  longPressing?: boolean;
  innerBorder?: boolean;
  isActive?: boolean;
  showPreview?: boolean;
}
