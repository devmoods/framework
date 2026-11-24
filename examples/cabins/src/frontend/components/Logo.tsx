import { Link } from 'react-router';

/** Stones on top of each other, like the cairns (varder) that mark a trail. */
export function LogoMark() {
  return (
    <svg viewBox="0 0 32 32" width="30" height="30" aria-hidden>
      <path d="M4 27c0-3 3-5 12-5s12 2 12 5-24 3-24 0Z" fill="#8fa89b" />
      <path d="M7 20c0-3 3-4 9-4s9 1 9 4-18 3-18 0Z" fill="#c9b458" />
      <path
        d="M10 13c0-2.5 2-3.5 6-3.5s6 1 6 3.5-12 2.5-12 0Z"
        fill="#8fa89b"
      />
      <path d="M13 7c0-2 1-3 3-3s3 1 3 3-6 2-6 0Z" fill="#b23a2e" />
    </svg>
  );
}

export function Logo() {
  return (
    <Link to="/" className="logo" aria-label="Varde, front page">
      <LogoMark />
      <span>Varde</span>
    </Link>
  );
}
