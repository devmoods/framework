import { useEffect, useLayoutEffect, useRef, useState } from 'react';

interface UseEventSourceOptions<
  Message extends { type: string; payload: unknown },
> {
  onMessage?: (message: Message) => void;
}

export function useEventSource<
  Message extends { type: string; payload: unknown },
>(url: string, { onMessage }: UseEventSourceOptions<Message>) {
  const [data, setData] = useState<string[]>([]);
  const eventSourceRef = useRef<EventSource | null>(null);
  const [readyState, setReadyState] = useState<EventSource['readyState']>(
    eventSourceRef.current?.readyState ?? 0,
  );
  const [lastEventId, setLastEventId] = useState<string | undefined>(undefined);

  const onMessageRef = useRef(onMessage);
  useLayoutEffect(() => {
    onMessageRef.current = onMessage;
  });

  useEffect(() => {
    const source = new EventSource(url, {
      withCredentials: true,
    });
    eventSourceRef.current = source;

    const onData = (message: MessageEvent) => {
      setLastEventId(message.lastEventId);
      setReadyState(source.readyState);
      setData((prev) => {
        const newData = [...prev, JSON.parse(message.data)];
        return newData.slice(-100);
      });
      onMessageRef.current?.(JSON.parse(message.data));
    };

    const onHeartbeat = () => {
      setReadyState(source.readyState);
    };

    const onError = (error: Event) => {
      console.error(error);
      setReadyState(source.readyState);
    };

    const onOpen = () => {
      setReadyState(source.readyState);
    };

    source.addEventListener('open', onOpen);
    source.addEventListener('data', onData);
    source.addEventListener('heartbeat', onHeartbeat);
    source.addEventListener('error', onError);
    return () => {
      source.removeEventListener('open', onOpen);
      source.removeEventListener('data', onData);
      source.removeEventListener('heartbeat', onHeartbeat);
      source.removeEventListener('error', onError);
      source.close();
    };
  }, [url]);

  return { data, readyState, lastEventId };
}
