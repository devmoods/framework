import { useEffect, useState } from 'react';

export function Updates() {
  const [data, setData] = useState<string[]>([]);
  useEffect(() => {
    const source = new EventSource('/api/updates', {
      withCredentials: true,
    });
    source.addEventListener('open', () => {
      console.log('Open');
    });
    const onData = (message: MessageEvent) => {
      setData((prev) => [...prev, JSON.parse(message.data)]);
    };
    const onHeartbeat = () => {
      console.log('Heartbeat');
    };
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
  }, []);

  return (
    <div>
      <pre>{JSON.stringify(data, null, 2)}</pre>
    </div>
  );
}
