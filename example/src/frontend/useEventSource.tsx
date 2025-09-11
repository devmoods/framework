import { useEffect, useLayoutEffect, useRef } from 'react';

interface UseEventSourceOptions<
  ParsedMessageT extends { type: string; payload: unknown },
> {
  enabled?: boolean;
  withCredentials?: boolean;
  onMessage?: (message: ParsedMessageT) => void;
  onError?: (error: Event) => void;
  onReadyStateChange?: (readyState: EventSource['readyState']) => void;
}

export function useEventSource<
  ParsedMessageT extends { type: string; payload: unknown },
>(
  url: string,
  {
    enabled = true,
    withCredentials = true,
    onMessage,
    onError,
    onReadyStateChange,
  }: UseEventSourceOptions<ParsedMessageT>,
): void {
  const eventSourceRef = useRef<EventSource | null>(null);
  const onMessageRef = useRef(onMessage);
  const onErrorRef = useRef(onError);
  const onReadyStateChangeRef = useRef(onReadyStateChange);
  const lastHeartbeatRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    onMessageRef.current = onMessage;
  });
  useLayoutEffect(() => {
    onErrorRef.current = onError;
  });
  useLayoutEffect(() => {
    onReadyStateChangeRef.current = onReadyStateChange;
  });

  useEffect(() => {
    if (!enabled) {
      return;
    }

    const source = new EventSource(url, {
      withCredentials,
    });
    eventSourceRef.current = source;

    const handleOpen = () => {
      onReadyStateChangeRef.current?.(source.readyState);
    };

    const handleData = (message: MessageEvent) => {
      onReadyStateChangeRef.current?.(source.readyState);

      let parsedMessage: ParsedMessageT | undefined;
      try {
        parsedMessage = JSON.parse(message.data);
      } catch (error: any) {
        onErrorRef.current?.(error);
      }

      if (parsedMessage) {
        onMessageRef.current?.(parsedMessage);
      }
    };

    const handleHeartbeat = () => {
      onReadyStateChangeRef.current?.(source.readyState);
      lastHeartbeatRef.current = Date.now();
    };

    const handleError = (error: Event) => {
      onErrorRef.current?.(error);
      onReadyStateChangeRef.current?.(source.readyState);
    };

    source.addEventListener('open', handleOpen);
    source.addEventListener('data', handleData);
    source.addEventListener('heartbeat', handleHeartbeat);
    source.addEventListener('error', handleError);
    return () => {
      source.removeEventListener('open', handleOpen);
      source.removeEventListener('data', handleData);
      source.removeEventListener('heartbeat', handleHeartbeat);
      source.removeEventListener('error', handleError);
      source.close();
    };
  }, [url, withCredentials, enabled]);
}
