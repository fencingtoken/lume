// Static server for the e2e test build (dist-e2e). Serves the bundle with
// byte-range support (media suites) and rewrites the dev source paths suites
// import by URL (/src/... => emitted e2e-modules/*.js via e2e-modules.json).
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".zip": "application/zip",
  ".map": "application/json; charset=utf-8",
};

/**
 * Starts the build's static server on a free (or requested) port.
 * Returns { url, port, stop }.
 */
export async function startDistServer(distDir, { port = 0, host = "127.0.0.1" } = {}) {
  const root = resolve(distDir);
  let manifest = {};
  try {
    manifest = JSON.parse(readFileSync(join(root, "e2e-modules.json"), "utf8"));
  } catch {
    // Build without the module entries: suites that import source paths fail
    // loudly on the 404, which is what we want.
  }
  const server = createServer((request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://" + host);
      const pathname = decodeURIComponent(url.pathname);
      let filePath = null;
      const mapped = manifest[pathname] ?? manifest[pathname.replace(/\.ts$/, ".js")];
      if (pathname.startsWith("/src/") && mapped) {
        // A dev source path a suite imports. Redirect (not rewrite) so the
        // chunk's own relative imports resolve under /e2e-modules/, where the
        // build put its shared chunks.
        response.writeHead(302, { location: mapped, "cache-control": "no-store" }).end();
        return;
      }
      if (mapped) filePath = join(root, mapped);
      if (!filePath) {
        const relative = normalize(pathname).replace(/^([/\\])+/, "");
        filePath = resolve(root, relative);
        if (filePath !== root && !filePath.startsWith(root + sep)) {
          response.writeHead(403).end("forbidden");
          return;
        }
        if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
          // SPA fallback: any extension-less path renders the app.
          if (extname(pathname) === "") filePath = join(root, "index.html");
          else if (pathname.replace(/\.ts$/, ".js") && existsSync(pathname.replace(/\.ts$/, ".js"))) {
            filePath = pathname.replace(/\.ts$/, ".js");
          }
        }
      }
      if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
        response.writeHead(404, { "content-type": "text/plain" }).end("not found: " + pathname);
        return;
      }
      const size = statSync(filePath).size;
      const type = MIME[extname(filePath).toLowerCase()] ?? "application/octet-stream";
      const headers = { "content-type": type, "cache-control": "no-store", "accept-ranges": "bytes" };
      const range = request.headers.range;
      if (range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(range);
        const start = match && match[1] ? Number(match[1]) : 0;
        const end = match && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
        if (start > end || start >= size) {
          response.writeHead(416, { ...headers, "content-range": "bytes */" + size }).end();
          return;
        }
        response.writeHead(206, { ...headers, "content-range": "bytes " + start + "-" + end + "/" + size, "content-length": end - start + 1 });
        createReadStream(filePath, { start, end }).pipe(response);
        return;
      }
      response.writeHead(200, { ...headers, "content-length": size });
      if (request.method === "HEAD") response.end();
      else createReadStream(filePath).pipe(response);
    } catch (error) {
      response.writeHead(500, { "content-type": "text/plain" }).end(String(error));
    }
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(port, host, done);
  });
  const actual = server.address().port;
  return {
    url: "http://" + host + ":" + actual,
    port: actual,
    stop: () => new Promise((done) => server.close(done)),
  };
}
