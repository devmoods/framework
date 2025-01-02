import { Stack, useQuery } from '@devmoods/ui';

import { fetch } from './fetch.js';

export function PostsPage() {
  const { data: posts, error } = useQuery((signal) => {
    return fetch<{ id: string; title: string; content: string }[]>('/posts', {
      signal,
    }).then((response) => response.jsonData!);
  }, []);

  if (error) {
    throw error;
  }

  return (
    <Stack spacing="xs">
      {posts?.map((post) => (
        <article key={post.id} className="dmk-padding-m">
          <h2 className="dmk-text-title2">{post.title}</h2>
          {post.content}
        </article>
      ))}
    </Stack>
  );
}
