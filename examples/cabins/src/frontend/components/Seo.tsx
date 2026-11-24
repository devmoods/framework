import { Helmet } from '@devmoods/ui/helmet';

/** Rendered on the server, so search engines and link previews see it. */
export function Seo({
  title,
  description,
  noIndex = false,
}: {
  title: string;
  description?: string;
  noIndex?: boolean;
}) {
  return (
    <Helmet>
      <title>{title}</title>
      <meta property="og:title" content={title} />
      <meta property="og:site_name" content="Varde" />
      {description && <meta name="description" content={description} />}
      {description && <meta property="og:description" content={description} />}
      {noIndex && <meta name="robots" content="noindex" />}
    </Helmet>
  );
}
