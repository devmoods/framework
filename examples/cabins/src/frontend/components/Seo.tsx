/**
 * Rendered on the server, so search engines and link previews see it. React
 * puts the tags in `<head>`.
 */
export function Seo({
  title,
  description,
  noIndex = false,
}: {
  title: string;
  description?: string;
  noIndex?: boolean;
}) {
  const fullTitle = `${title} | Varde`;
  return (
    <>
      <title>{fullTitle}</title>
      <meta property="og:title" content={title} />
      <meta property="og:site_name" content="Varde" />
      {description && <meta name="description" content={description} />}
      {description && <meta property="og:description" content={description} />}
      {noIndex && <meta name="robots" content="noindex" />}
    </>
  );
}
