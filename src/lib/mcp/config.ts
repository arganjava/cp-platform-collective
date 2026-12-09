import crypto from "node:crypto";

const ephemeralSigningSecret = crypto.randomBytes(32).toString("hex");

export function getMcpSigningSecret(): string {
  const fromEnv =
    process.env.MCP_OAUTH_SHARED_SECRET?.trim() ||
    process.env.MCP_JWT_SECRET?.trim() ||
    "";
  return fromEnv.length >= 16 ? fromEnv : ephemeralSigningSecret;
}

export function getPublicOrigin(request: Request): string {
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const forwardedProto =
    request.headers.get("x-forwarded-proto")?.split(",")[0]?.trim() || "https";
  if (forwardedHost) {
    return `${forwardedProto}://${forwardedHost}`.replace(/\/+$/, "");
  }

  const host = request.headers.get("host")?.trim();
  if (host && !host.startsWith("localhost") && !host.startsWith("127.0.0.1")) {
    return `https://${host}`.replace(/\/+$/, "");
  }

  if (process.env.NEXT_PUBLIC_APP_URL) {
    return process.env.NEXT_PUBLIC_APP_URL.trim().replace(/\/+$/, "");
  }

  return new URL(request.url).origin.replace(/\/+$/, "");
}

const DEFAULT_CORS_ORIGINS = [
  "https://chatgpt.com",
  "https://chat.openai.com",
  "https://platform.openai.com",
  "https://cockpit-stg.collectivep.com",
  "https://cockpit.collectivep.com",
  "http://localhost:3000",
  "http://localhost:5173",
  "http://localhost:6274",
];

export function getAllowedCorsOrigins(request?: Request): Set<string> {
  const set = new Set(DEFAULT_CORS_ORIGINS);
  if (process.env.NEXT_PUBLIC_APP_URL) {
    set.add(process.env.NEXT_PUBLIC_APP_URL.trim().replace(/\/+$/, ""));
  }
  if (request) {
    set.add(getPublicOrigin(request));
  }
  const extra = process.env.MCP_CORS_ALLOWED_ORIGINS?.trim();
  if (extra) {
    for (const origin of extra.split(",")) {
      const clean = origin.trim().replace(/\/+$/, "");
      if (clean) set.add(clean);
    }
  }
  return set;
}

export function getMcpCorsHeaders(request: Request): Record<string, string> {
  const origin = request.headers.get("origin")?.trim().replace(/\/+$/, "");
  const headers: Record<string, string> = {
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, Accept, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID",
    "Access-Control-Expose-Headers": "Mcp-Session-Id, WWW-Authenticate",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };

  if (origin && getAllowedCorsOrigins(request).has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }

  return headers;
}
