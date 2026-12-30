// Prints the nginx site for the built dashboard: node apps/dashboard/nginx.mjs <dist> <api url>
// The security headers are worked out from the build itself: index.html has one inline script (the
// theme, before first paint), and its hash goes into script-src instead of 'unsafe-inline'.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const [dist, apiUrl] = process.argv.slice(2);
if (!dist || !apiUrl) throw new Error("usage: node apps/dashboard/nginx.mjs <dist> <api url>");
const api = new URL(apiUrl).origin;

const html = readFileSync(path.join(dist, "index.html"), "utf8");
const inline = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => `'sha256-${createHash("sha256").update(m[1]).digest("base64")}'`);

// Privy's list for react-auth with email sign-in and embedded wallets:
// https://docs.privy.io/security/implementation-guide/content-security-policy
const csp = Object.entries({
  "default-src": ["'self'"],
  "script-src": ["'self'", ...inline, "https://challenges.cloudflare.com"],
  "style-src": ["'self'", "'unsafe-inline'"],
  "img-src": ["'self'", "data:", "blob:"],
  "font-src": ["'self'"],
  "object-src": ["'none'"],
  "base-uri": ["'self'"],
  "form-action": ["'self'"],
  "frame-ancestors": ["'none'"],
  "child-src": ["https://auth.privy.io", "https://verify.walletconnect.com", "https://verify.walletconnect.org"],
  "frame-src": ["https://auth.privy.io", "https://verify.walletconnect.com", "https://verify.walletconnect.org", "https://challenges.cloudflare.com"],
  "connect-src": ["'self'", api, "https://auth.privy.io", "wss://relay.walletconnect.com", "wss://relay.walletconnect.org", "wss://www.walletlink.org", "https://*.rpc.privy.systems", "https://explorer-api.walletconnect.com"],
  "worker-src": ["'self'"],
  "manifest-src": ["'self'"],
})
  .map(([k, v]) => `${k} ${v.join(" ")}`)
  .join("; ");

// nginx drops inherited add_header lines in any block that has its own, so every location repeats them
const headers = [
  ["Content-Security-Policy", csp],
  ["Strict-Transport-Security", "max-age=31536000"],
  ["X-Content-Type-Options", "nosniff"],
  ["Referrer-Policy", "strict-origin-when-cross-origin"],
  ["Permissions-Policy", "camera=(), microphone=(), geolocation=()"],
];
const add = (cache, pad = "    ") => [...headers, ["Cache-Control", cache]].map(([k, v]) => `${pad}add_header ${k} "${v}" always;`).join("\n");

process.stdout.write(`server {
  listen 80;
  server_name _;
  root /usr/share/nginx/html;
  server_tokens off;
  gzip on;
  gzip_vary on;
  gzip_min_length 1024;
  gzip_types text/css application/javascript application/json image/svg+xml;

  # file names carry a hash of their content
  location /assets/ {
    try_files $uri =404;
${add("public, max-age=31536000, immutable")}
  }
  location / {
    try_files $uri /index.html;
${add("no-cache")}
  }
}
`);
