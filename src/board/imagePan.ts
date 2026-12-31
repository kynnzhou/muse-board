// The image is object-fit: contain. Letterboxed space is not draggable content.
export function panLimits(width: number, height: number, ratio: number, scale: number) {
  if (!ratio || !width || !height || scale <= 1) return { x: 0, y: 0 };
  const fittedWidth = Math.min(width, height * ratio);
  const fittedHeight = Math.min(height, width / ratio);
  return {
    x: Math.max(0, (fittedWidth * scale - width) / 2),
    y: Math.max(0, (fittedHeight * scale - height) / 2),
  };
}

export function panFraction(offset: number, limit: number) {
  return limit ? Math.min(1, Math.max(-1, offset / limit)) : 0;
}
