/** A booked stay. The guests leave on `checkOut`, so that night is free. */
export interface BookedRange {
  checkIn: string;
  checkOut: string;
}

export function isNightBooked(ranges: BookedRange[], night: string) {
  return ranges.some(
    (range) => range.checkIn <= night && night < range.checkOut,
  );
}

export function isStayAvailable(
  ranges: BookedRange[],
  checkIn: string,
  checkOut: string,
) {
  return ranges.every(
    (range) => checkOut <= range.checkIn || range.checkOut <= checkIn,
  );
}
