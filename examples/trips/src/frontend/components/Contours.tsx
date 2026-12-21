import { useMemo } from 'react';

const RINGS = 7;
const POINTS = 40;

/** Height curves like on a map. The same trip always has the same hill. */
function createContours(seed: string) {
  let hash = 0;

  for (const char of seed) {
    hash = (Math.imul(hash, 31) + char.charCodeAt(0)) >>> 0;
  }
  const part = (shift: number) => ((hash >>> shift) % 100) / 100;
  const center = { x: 250 + part(3) * 110, y: 40 + part(7) * 60 };

  return Array.from({ length: RINGS }, (_, ring) => {
    const radius = 14 + ring * 24;
    const points = Array.from({ length: POINTS }, (__, index) => {
      const angle = (index / POINTS) * Math.PI * 2;
      const wobble =
        1 +
        0.16 * Math.sin(angle * 2 + part(1) * 6 + ring * 0.2) +
        0.1 * Math.sin(angle * 3 + part(5) * 6) +
        0.04 * Math.sin(angle * 5 + part(9) * 6 - ring * 0.3);
      const x = center.x + Math.cos(angle) * radius * wobble * 1.5;
      const y = center.y + Math.sin(angle) * radius * wobble;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    return `M${points.join('L')}Z`;
  });
}

export function Contours({ seed }: { seed: string }) {
  const paths = useMemo(() => createContours(seed), [seed]);
  return (
    <svg
      className="contours"
      viewBox="0 0 400 140"
      preserveAspectRatio="xMaxYMid slice"
      aria-hidden
    >
      {paths.map((path, index) => (
        <path key={path} d={path} strokeWidth={index % 3 === 2 ? 1.6 : 0.8} />
      ))}
    </svg>
  );
}
