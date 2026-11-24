import path from "node:path";
import fs from "node:fs";

const distDir = path.resolve(import.meta.dir, "../packages/app/dist");
const pwFile = path.join(process.env.HOME || "", "Projects/openbio-workspace/.openbio-password");
const password = fs.readFileSync(pwFile, "utf8").trim();
const expectedAuth = "Basic " + Buffer.from(`opencode:${password}`).toString("base64");
const backend = "http://127.0.0.1:4096";

Bun.serve({
  hostname: "127.0.0.1",
  port: 4444,
  idleTimeout: 0,
  async fetch(req) {
    if (req.headers.get("authorization") !== expectedAuth) {
      return new Response("Unauthorized", {
        status: 401,
        headers: { "WWW-Authenticate": 'Basic realm="OpenBio"' },
      });
    }

    const url = new URL(req.url);
    const relPath = url.pathname === "/" ? "/index.html" : url.pathname;
    const safePath = path.resolve(distDir, "." + relPath);

    if (safePath.startsWith(distDir) && (req.method === "GET" || req.method === "HEAD")) {
      const file = Bun.file(safePath);
      if (await file.exists()) {
        return new Response(file);
      }
    }

    const accept = req.headers.get("accept") || "";
    if (
      (req.method === "GET" || req.method === "HEAD") &&
      accept.includes("text/html") &&
      !url.pathname.startsWith("/api/") &&
      url.pathname !== "/doc"
    ) {
      return new Response(Bun.file(path.join(distDir, "index.html")));
    }

    const headers = new Headers(req.headers);
    headers.set("authorization", expectedAuth);
    headers.set("host", "127.0.0.1:4096");
    headers.delete("accept-encoding");

    const res = await fetch(backend + url.pathname + url.search, {
      method: req.method,
      headers,
      body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
    });

    const outHeaders = new Headers(res.headers);
    outHeaders.delete("content-encoding");
    outHeaders.delete("content-length");
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers: outHeaders,
    });
  },
});

console.log("OpenBio UI + proxy listening on http://127.0.0.1:4444");
