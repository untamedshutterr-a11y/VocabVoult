const http = require("http");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

const PORT = Number(process.env.PORT || 4321);
const ROOT = __dirname;

const CONTENT_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".jsx": "text/babel; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": CONTENT_TYPES[".json"] });
  res.end(JSON.stringify(body));
}

function serveFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const contentType = CONTENT_TYPES[ext] || "application/octet-stream";

  fs.readFile(filePath, (error, data) => {
    if (error) {
      sendJson(res, 404, { error: "not_found" });
      return;
    }

    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function proxyAnthropic(req, res) {
  if (!process.env.ANTHROPIC_API_KEY) {
    sendJson(res, 503, { error: "missing_api_key" });
    return;
  }

  const body = await readBody(req);
  const upstream = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body,
  });

  const text = await upstream.text();
  if (!upstream.ok) {
    let detail = text;
    try {
      const parsed = JSON.parse(text);
      detail = parsed?.error?.message || detail;
    } catch {}
    console.error(`Anthropic API error ${upstream.status}: ${detail}`);
    sendJson(res, upstream.status, { error: "anthropic_request_failed" });
    return;
  }

  res.writeHead(200, { "Content-Type": CONTENT_TYPES[".json"] });
  res.end(text);
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);

  if (req.method === "POST" && pathname === "/api/anthropic") {
    try {
      await proxyAnthropic(req, res);
    } catch (error) {
      console.error(error);
      sendJson(res, 500, { error: "anthropic_request_failed" });
    }
    return;
  }

  if (req.method === "GET" && pathname === "/api/health") {
    sendJson(res, 200, {
      ok: true,
      anthropicConfigured: Boolean(process.env.ANTHROPIC_API_KEY),
    });
    return;
  }

  const filePath = pathname === "/"
    ? path.join(ROOT, "index.html")
    : path.join(ROOT, pathname.slice(1));

  if (!filePath.startsWith(ROOT)) {
    sendJson(res, 403, { error: "forbidden" });
    return;
  }

  serveFile(res, filePath);
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Open http://localhost:${PORT} or stop the other server first.`);
    process.exit(1);
  }

  throw error;
});

server.listen(PORT, () => {
  console.log(`VocabVault running at http://localhost:${PORT}`);
  if (!process.env.ANTHROPIC_API_KEY) {
    console.log("ANTHROPIC_API_KEY is not set. The app will use local fallbacks for search and quizzes.");
  }
});
