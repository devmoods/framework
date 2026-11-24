import { useEffect, useLayoutEffect, useRef } from 'react';

const useSafeLayoutEffect = import.meta.env.SSR ? useEffect : useLayoutEffect;

/** Calls `onMessage` with every message from a server-sent event stream. */
export function useEventSource<Message>(
  url: string,
  onMessage: (message: Message) => void,
): void {
  const onMessageRef = useRef(onMessage);

  useSafeLayoutEffect(() => {
    onMessageRef.current = onMessage;
  });

  useEffect(() => {
    const source = new EventSource(url, { withCredentials: true });

    const handleData = (event: MessageEvent<string>) => {
      onMessageRef.current(JSON.parse(event.data) as Message);
    };

    source.addEventListener('data', handleData);
    return () => {
      source.removeEventListener('data', handleData);
      source.close();
    };
  }, [url]);
}
