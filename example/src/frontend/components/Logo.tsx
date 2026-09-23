import { Link } from 'react-router';

export function Logo() {
  return (
    <Link to="/" className="brand" aria-label="express-extras home">
      <span className="brand-wordmark">
        <span>express</span>
        <span className="brand-plus" aria-hidden="true">
          +
        </span>
        <span>extras</span>
      </span>
    </Link>
  );
}
