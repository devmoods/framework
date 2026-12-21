import { useId } from 'react';

/** Mulberry32: the same seed gives the same picture on server and client. */
function createRandom(seed: string) {
  let state = 0;

  for (const char of seed) {
    state = Math.imul(state ^ char.codePointAt(0)!, 2654435761);
  }
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const palettes = [
  // Morning
  {
    sky: ['#f4d9bf', '#f7ebdc'],
    light: '#fff4df',
    ridges: ['#c3c9c6', '#8fa59d', '#557a6c'],
    ground: '#2f5a4b',
    tree: '#1f4337',
  },
  // Day
  {
    sky: ['#a9cbd6', '#e2eeec'],
    light: '#fffbe9',
    ridges: ['#b9cdd0', '#7fa3a1', '#4b7a6d'],
    ground: '#3d6b4f',
    tree: '#24483e',
  },
  // Evening
  {
    sky: ['#7a5a78', '#e6a37c'],
    light: '#ffd9a0',
    ridges: ['#a9778a', '#6b5674', '#403f5c'],
    ground: '#2a3346',
    tree: '#1c2436',
  },
  // Night
  {
    sky: ['#14263a', '#2f5160'],
    light: '#eef2dc',
    ridges: ['#38596a', '#25414f', '#1a303c'],
    ground: '#12242c',
    tree: '#0b181e',
  },
] as const;

const HEIGHT = 300;

function createRidge(
  random: () => number,
  width: number,
  top: number,
  roughness: number,
) {
  const points: string[] = [];
  let isPeak = random() > 0.5;

  for (let x = -30; x < width + 80; x += 28 + random() * 46) {
    const y = top + (isPeak ? -1 : 0.8) * roughness * (0.25 + random() * 0.75);
    points.push(`${x.toFixed(1)},${y.toFixed(1)}`);
    isPeak = !isPeak;
  }
  return `M-30,${HEIGHT} L${points.join(' L')} L${width + 80},${HEIGHT} Z`;
}

/** A picture of the cabin, drawn from its name and how high up it is. */
export function CabinScene({
  seed,
  altitude,
  isWide = false,
  className,
}: {
  seed: string;
  altitude: number;
  isWide?: boolean;
  className?: string;
}) {
  const skyId = useId();
  const width = isWide ? 860 : 480;
  const random = createRandom(seed);
  const palette = palettes[Math.floor(random() * palettes.length)]!;

  const isBySea = altitude < 100;
  const hasTrees = altitude > 100 && altitude < 1100;
  const roughness = 16 + Math.min(altitude, 1700) / 28;

  const light = { x: 60 + random() * (width - 120), y: 44 + random() * 50 };
  const ridges = [
    createRidge(random, width, 140, roughness),
    createRidge(random, width, 178, roughness * 0.7),
    createRidge(random, width, 214, roughness * 0.4),
  ];
  const cabinX = width * (0.24 + random() * 0.4);
  const trees = Array.from({ length: hasTrees ? width / 28 : 0 }, () => ({
    x: random() * width,
    height: 26 + random() * 30,
  })).filter(({ x }) => x < cabinX - 22 || x > cabinX + 84);

  return (
    <svg
      viewBox={`0 0 ${width} ${HEIGHT}`}
      preserveAspectRatio="xMidYMax slice"
      className={className}
      aria-hidden
    >
      <defs>
        <linearGradient id={skyId} x2="0" y2="1">
          <stop offset="0" stopColor={palette.sky[0]} />
          <stop offset="1" stopColor={palette.sky[1]} />
        </linearGradient>
      </defs>
      <rect width={width} height={HEIGHT} fill={`url(#${skyId})`} />
      <circle cx={light.x} cy={light.y} r="19" fill={palette.light} />
      {ridges.map((path, index) => (
        <path key={path} d={path} fill={palette.ridges[index]} />
      ))}
      <path
        d={`M0,${HEIGHT} V252 Q${width / 2},${isBySea ? 250 : 226} ${width},254 V${HEIGHT} Z`}
        fill={isBySea ? palette.ridges[1] : palette.ground}
      />
      {trees.map(({ x, height }) => (
        <path
          key={x}
          d={`M${x - 9},262 L${x},${262 - height} L${x + 9},262 Z`}
          fill={palette.tree}
        />
      ))}
      <g transform={`translate(${cabinX} 206)`}>
        {isBySea && (
          <path
            d="M6,46 V66 M30,46 V66 M54,46 V66"
            stroke="#2b2420"
            strokeWidth="3"
          />
        )}
        <rect x="46" y="-4" width="7" height="18" fill="#4a3a34" />
        <rect x="2" y="18" width="58" height="30" fill="#b23a2e" />
        <path d="M-4,20 L31,-6 L66,20 Z" fill="#31282a" />
        <rect
          x="10"
          y="27"
          width="11"
          height="10"
          fill="#ffd983"
          stroke="#fff6e4"
          strokeWidth="1.5"
        />
        <rect
          x="28"
          y="27"
          width="11"
          height="10"
          fill="#ffd983"
          stroke="#fff6e4"
          strokeWidth="1.5"
        />
        <rect x="46" y="28" width="9" height="20" fill="#6f2219" />
      </g>
    </svg>
  );
}
