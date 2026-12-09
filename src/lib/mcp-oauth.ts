import crypto from "node:crypto";

export interface McpOAuthRequestPayload {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  state: string;
  scope: string;
  callback_url: string;
  nonce: string;
  iat: number;
  exp: number;
}

export interface McpOAuthGrantPayload {
  profile_id: string;
  auth_user_id: string;
  email: string;
  name: string;
  role: "admin" | "member" | "guest";
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  state: string;
  scope: string;
  nonce: string;
  iat: number;
  exp: number;
}

const DEFAULT_ALLOWED_MCP_ORIGINS = [
  "https://cockpit-stg-mcp.collectivep.com",
  "https://cockpit-mcp.collectivep.com",
  "http://localhost:3002",
  "http://127.0.0.1:3002",
];

export function getMcpSharedSecret(): string | null {
  const secret = process.env.MCP_OAUTH_SHARED_SECRET?.trim();
  return secret && secret.length >= 16 ? secret : null;
}

export function getAllowedMcpOrigins(): Set<string> {
  const raw = process.env.MCP_ALLOWED_ORIGINS?.trim();
  const list = raw
    ? raw
        .split(",")
        .map((s) => s.trim().replace(/\/$/, ""))
        .filter(Boolean)
    : DEFAULT_ALLOWED_MCP_ORIGINS;
  return new Set(list);
}

export function isAllowedMcpCallbackUrl(callbackUrl: string): boolean {
  try {
    const parsed = new URL(callbackUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return false;
    }
    if (
      parsed.protocol === "http:" &&
      parsed.hostname !== "localhost" &&
      parsed.hostname !== "127.0.0.1"
    ) {
      return false;
    }
    const allowed = getAllowedMcpOrigins();
    return allowed.has(parsed.origin) && parsed.pathname === "/oauth/cockpit-callback";
  } catch {
    return false;
  }
}

export function signHmacToken<T extends object>(payload: T, secret: string): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  return `${encoded}.${sig}`;
}

export function verifyHmacToken<T extends { exp?: number }>(
  token: string,
  secret: string
): { valid: true; payload: T } | { valid: false; error: string } {
  if (!token || typeof token !== "string") {
    return { valid: false, error: "Missing token" };
  }
  const parts = token.split(".");
  if (parts.length !== 2) {
    return { valid: false, error: "Malformed token" };
  }
  const [encoded, providedSig] = parts;
  if (!encoded || !providedSig) {
    return { valid: false, error: "Malformed token" };
  }

  const expectedSig = crypto.createHmac("sha256", secret).update(encoded).digest("base64url");
  const providedBuf = Buffer.from(providedSig, "utf8");
  const expectedBuf = Buffer.from(expectedSig, "utf8");

  if (
    providedBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(providedBuf, expectedBuf)
  ) {
    return { valid: false, error: "Invalid signature" };
  }

  try {
    const json = Buffer.from(encoded, "base64url").toString("utf8");
    const payload = JSON.parse(json) as T;
    if (typeof payload.exp === "number" && Date.now() > payload.exp * 1000) {
      return { valid: false, error: "Authorization request expired" };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, error: "Invalid payload" };
  }
}
