import { useEffect, useState } from "react";
import { useGradientTransition } from "../../hooks/useGradientTransition";
import classNames from "classnames";
import {
  pushGradientLayer,
  removeCoveredLayers,
  revealGradientLayers,
  type GradientLayer,
} from "../../utils/gradientLayers";
import type { GradientState } from "../../types";

interface GradientBackgroundProps {
  gradientState?: GradientState;
  className?: string;
}

const GradientBackground = ({
  gradientState = {
    imageURL: null,
    section: null,
  },
  className = "",
}: GradientBackgroundProps) => {
  const {
    gradientHexColors,
    generateMeshGradient,
    updateGradientColors,
    gradientTransitionDurationMs,
    initialMeshGradient,
  } = useGradientTransition(gradientState.section);

  const [gradientLayers, setGradientLayers] = useState<GradientLayer[]>([
    { id: 0, css: initialMeshGradient, isRevealed: true },
  ]);
  const gradientCss = generateMeshGradient(gradientHexColors);

  useEffect(() => {
    updateGradientColors(gradientState.imageURL, gradientState.section);
  }, [updateGradientColors, gradientState.imageURL, gradientState.section]);

  useEffect(() => {
    setGradientLayers((layers) => pushGradientLayer(layers, gradientCss));

    // The new layer must be painted transparent once before it can fade in.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        setGradientLayers(revealGradientLayers);
      });
    });

    return () => cancelAnimationFrame(frame);
  }, [gradientCss]);

  return (
    <div
      className={classNames(
        "absolute",
        "inset-0",
        "overflow-hidden",
        className,
      )}
    >
      {gradientLayers.map((layer) => (
        <div
          key={layer.id}
          onTransitionEnd={() =>
            setGradientLayers((layers) => removeCoveredLayers(layers, layer.id))
          }
          style={{
            backgroundColor: "#000",
            backgroundImage: layer.css,
            opacity: layer.isRevealed ? 1 : 0,
            transition: `opacity ${gradientTransitionDurationMs / 1000}s linear`,
          }}
          className="absolute inset-0 w-full h-full"
        />
      ))}
    </div>
  );
};

export default GradientBackground;
