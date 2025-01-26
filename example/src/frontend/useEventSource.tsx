import { useEffect, useLayoutEffect, useRef, useState } from 'react';

export function useEventSource(
  url: string,
  {
    onMessage,
  }: { onMessage?: (message: { type: string; payload: unknown }) => void },
) {
  const [data, setData] = useState<string[]>([]);

  const onMessageRef = useRef(onMessage);
  useLayoutEffect(() => {
    onMessageRef.current = onMessage;
  });

  useEffect(() => {
    const source = new EventSource(url, {
      withCredentials: true,
    });

    source.addEventListener('open', () => {});

    const onData = (message: MessageEvent) => {
      setData((prev) => {
        const newData = [...prev, JSON.parse(message.data)];
        return newData.slice(-100);
      });
      onMessageRef.current?.(JSON.parse(message.data));
    };

    const onHeartbeat = () => {};

    const onError = (error: Event) => {
      console.error(error);
    };

    source.addEventListener('data', onData);
    source.addEventListener('heartbeat', onHeartbeat);
    source.addEventListener('error', onError);
    return () => {
      source.removeEventListener('data', onData);
      source.removeEventListener('heartbeat', onHeartbeat);
      source.removeEventListener('error', onError);
      source.close();
    };
  }, [url]);

  return data;
}
