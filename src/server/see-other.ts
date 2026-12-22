/** Takes a path, never the address a request came to: behind a proxy that is http, which the browser may not reach. */
export function seeOther(
  path: string,
  headers: Readonly<Record<string, string>> = {}
): Response {
  return new Response(null, {
    headers: { ...headers, location: path },
    status: 303,
  });
}
