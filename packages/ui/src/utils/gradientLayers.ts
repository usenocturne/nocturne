export interface GradientLayer {
  id: number;
  css: string;
  isRevealed: boolean;
}

const MAX_GRADIENT_LAYERS = 6;

/**
 * Every layer is opaque and only ever fades in over the ones below it, so the
 * background never dims or jumps, even if a gradient changes mid-fade.
 */
export const pushGradientLayer = (
  layers: GradientLayer[],
  css: string,
): GradientLayer[] => {
  const newest = layers.at(-1);
  if (newest?.css === css) return layers;
  return [
    ...layers.slice(1 - MAX_GRADIENT_LAYERS),
    { id: (newest?.id ?? 0) + 1, css, isRevealed: false },
  ];
};

export const revealGradientLayers = (
  layers: GradientLayer[],
): GradientLayer[] =>
  layers.map((layer) =>
    layer.isRevealed ? layer : { ...layer, isRevealed: true },
  );

/** Drops the layers hidden behind one that has finished fading in. */
export const removeCoveredLayers = (
  layers: GradientLayer[],
  finishedId: number,
): GradientLayer[] => layers.filter((layer) => layer.id >= finishedId);
