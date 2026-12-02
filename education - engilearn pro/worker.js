const htmlRoutes = new Map([["/admin","/admin.html"],["/dashboard","/dashboard.html"],["/forgot-password","/forgot-password.html"],["/login","/login.html"],["/login-otp","/login-otp.html"],["/otp-verification","/otp-verification.html"],["/payment-test-report","/payment-test-report.html"],["/reset-password","/reset-password.html"],["/signup","/signup.html"],["/verify-otp","/verify-otp.html"],["/pages/about","/pages/about.html"],["/pages/admin","/pages/admin.html"],["/pages/assignments","/pages/assignments.html"],["/pages/branch","/pages/branch.html"],["/pages/contact","/pages/contact.html"],["/pages/courses","/pages/courses.html"],["/pages/dashboard","/pages/dashboard.html"],["/pages/lecture","/pages/lecture.html"],["/pages/notifications","/pages/notifications.html"],["/pages/profile","/pages/profile.html"],["/pages/pyq","/pages/pyq.html"],["/pages/repeated-questions","/pages/repeated-questions.html"],["/pages/subscriber-videos","/pages/subscriber-videos.html"],["/pages/teacher","/pages/teacher.html"]]);
const compressedAssets = new Map([
  ["/assets/data/repeated-questions.compact.json", "/assets/data/repeated-questions.compact.json.gz"],
  ["/assets/data/repeated-questions.csv", "/assets/data/repeated-questions.csv.gz"]
]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const htmlPath = htmlRoutes.get(url.pathname);
    if (htmlPath) {
      return env.ASSETS.fetch(new Request(new URL(htmlPath + url.search, url), request));
    }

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
