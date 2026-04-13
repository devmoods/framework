/**
 * Start a high resolution timer
 */
export function startTimer() {
  let start = process.hrtime();
  return {
    /**
     * Reset the timer
     */
    reset() {
      start = process.hrtime();
    },
    /**
     * Get duration in seconds
     */
    getDuration() {
      const elapsed = process.hrtime(start);
      return (elapsed[0] * 1e9 + elapsed[1]) / 1e9;
    },
  };
}

export interface LoggerAdapter {
  captureError(error: Error | null, attributes?: Record<string, any>): void;
  write(chunk: Record<string, any>): boolean;
}
