/**
 * Start a high resolution timer
 *
 */
export function startTimer() {
  const start = process.hrtime();
  return {
    getDuration() {
      const elapsed = process.hrtime(start);
      return (elapsed[0] * 1e9 + elapsed[1]) / 1e9;
    },
  };
}
