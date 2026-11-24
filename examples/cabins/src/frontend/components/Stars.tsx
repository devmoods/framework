export function Stars({
  rating,
  count,
}: {
  rating: number | null;
  count?: number;
}) {
  if (rating == null) {
    return <span className="stars">New</span>;
  }
  const label = `${rating} of 5 stars${count == null ? '' : `, ${count} ${count === 1 ? 'review' : 'reviews'}`}`;
  return (
    <span className="stars">
      <span aria-hidden>
        <span className="stars-icon">★</span> {rating.toFixed(1)}
        {count != null && <span className="dmk-text-muted"> ({count})</span>}
      </span>
      <span className="dmk-visually-hidden">{label}</span>
    </span>
  );
}
