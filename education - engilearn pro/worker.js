const compressedAssets = new Map([
  ["/assets/data/repeated-questions.compact.json", "/assets/data/repeated-questions.compact.json.gz"],
  ["/assets/data/repeated-questions.csv", "/assets/data/repeated-questions.csv.gz"]
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const compressedPath = compressedAssets.get(url.pathname);
    if (!compressedPath) return env.ASSETS.fetch(request);

    const assetUrl = new URL(compressedPath + url.search, url);
    const response = await env.ASSETS.fetch(new Request(assetUrl, request));
    if (!response.ok) return response;

    const headers = new Headers(response.headers);
    headers.set(
      "Content-Type",
      url.pathname.endsWith(".json")
        ? "application/json; charset=utf-8"
        : "text/csv; charset=utf-8"
    );
    headers.set("Content-Encoding", "gzip");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers
    });
  }
};
