import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpConfig } from "./config.js";

export type CpRole = "admin" | "member" | "guest";

export interface AuthenticatedProfile {
  profileId: string;
  authUserId: string | null;
  email: string;
  name: string;
  role: CpRole;
}

export interface SignedClientPayload {
  v: 1;
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  iat: number;
}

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
  role: CpRole;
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

export interface AuthorizationCodePayload {
  type: "auth_code";
  jti: string;
  profile_id: string;
  auth_user_id: string;
  email: string;
  name: string;
  role: CpRole;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  scope: string;
  iat: number;
  exp: number;
}

export interface JwtTokenPayload {
  iss: string;
  aud: string;
  sub: string;
  email: string;
  name: string;
  role: CpRole;
  client_id: string;
  scope: string;
  token_use: "access" | "refresh";
  jti: string;
  iat: number;
  exp: number;
}

export function signPayload<T extends object>(payload: T, secret: string): string {
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

export function verifySignedPayload<T extends object>(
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
  const [body, providedSig] = parts;
  if (!body || !providedSig) {
    return { valid: false, error: "Malformed token" };
  }

  const expectedSig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  const a = Buffer.from(providedSig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, error: "Invalid token signature" };
  }

  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T & {
      exp?: unknown;
    };
    if (typeof parsed.exp === "number" && Date.now() > parsed.exp * 1000) {
      return { valid: false, error: "Token expired" };
    }
    return { valid: true, payload: parsed };
  } catch {
    return { valid: false, error: "Corrupt token payload" };
  }
}

export function signJwt(payload: JwtTokenPayload, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
    "base64url"
  );
  const body = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${header}.${body}`;
  const sig = crypto.createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${sig}`;
}

export function verifyJwt(
  token: string,
  secret: string
): { valid: true; payload: JwtTokenPayload } | { valid: false; error: string } {
  if (!token || typeof token !== "string") {
    return { valid: false, error: "Missing bearer token" };
  }
  const parts = token.split(".");
  if (parts.length !== 3) {
    return { valid: false, error: "Malformed JWT" };
  }
  const [header, body, sig] = parts;
  const signingInput = `${header}.${body}`;
  const expectedSig = crypto.createHmac("sha256", secret).update(signingInput).digest("base64url");
  const a = Buffer.from(sig, "utf8");
  const b = Buffer.from(expectedSig, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { valid: false, error: "Invalid bearer signature" };
  }
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as JwtTokenPayload;
    if (!payload.sub || !payload.exp || Date.now() > payload.exp * 1000) {
      return { valid: false, error: "Bearer token expired" };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, error: "Invalid JWT payload" };
  }
}

export function isAllowedRedirectUri(uri: string): boolean {
  try {
    const parsed = new URL(uri);
    if (parsed.protocol === "https:") {
      return true;
    }
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function registerDynamicClient(
  input: { client_name?: unknown; redirect_uris?: unknown },
  secret: string
): {
  ok: true;
  client_id: string;
  client_name: string;
  redirect_uris: string[];
  client_id_issued_at: number;
} | { ok: false; error: string } {
  if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0) {
    return { ok: false, error: "redirect_uris must be a non-empty array" };
  }

  const redirectUris: string[] = [];
  for (const item of input.redirect_uris) {
    if (typeof item !== "string" || !isAllowedRedirectUri(item.trim())) {
      return {
        ok: false,
        error: "All redirect_uris must use https:// (or http://localhost / http://127.0.0.1 for local testing)",
      };
    }
    redirectUris.push(item.trim());
  }

  const clientName =
    typeof input.client_name === "string" && input.client_name.trim()
      ? input.client_name.trim().slice(0, 80)
      : "ChatGPT MCP Client";
  const iat = Math.floor(Date.now() / 1000);
  const rawId = `cp_${crypto.randomBytes(8).toString("hex")}`;

  const clientPayload: SignedClientPayload = {
    v: 1,
    client_id: rawId,
    client_name: clientName,
    redirect_uris: redirectUris,
    iat,
  };

  const signedClientId = `cp_mcp_${signPayload(clientPayload, secret)}`;
  return {
    ok: true,
    client_id: signedClientId,
    client_name: clientName,
    redirect_uris: redirectUris,
    client_id_issued_at: iat,
  };
}

export function resolveRegisteredClient(
  clientId: string,
  secret: string
): SignedClientPayload | null {
  if (!clientId || !clientId.startsWith("cp_mcp_")) {
    return null;
  }
  const token = clientId.slice("cp_mcp_".length);
  const verified = verifySignedPayload<SignedClientPayload>(token, secret);
  if (!verified.valid) {
    return null;
  }
  return verified.payload;
}

export function computePkceS256(codeVerifier: string): string {
  return crypto.createHash("sha256").update(codeVerifier).digest("base64url");
}

export function verifyPkceS256(codeVerifier: string, codeChallenge: string): boolean {
  if (!codeVerifier || !codeChallenge || codeVerifier.length < 43 || codeVerifier.length > 128) {
    return false;
  }
  const computed = computePkceS256(codeVerifier);
  const a = Buffer.from(computed, "utf8");
  const b = Buffer.from(codeChallenge, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Track single-use authorization codes in memory with automatic expiry sweep
const consumedAuthCodes = new Map<string, number>();

export function markAuthCodeConsumed(jti: string, expUnixSec: number): boolean {
  const now = Date.now();
  // Clean expired entries opportunistically
  for (const [key, expiresAtMs] of consumedAuthCodes.entries()) {
    if (expiresAtMs < now) {
      consumedAuthCodes.delete(key);
    }
  }
  if (consumedAuthCodes.has(jti)) {
    return false;
  }
  consumedAuthCodes.set(jti, expUnixSec * 1000);
  return true;
}

export function getProtectedResourceMetadata(config: McpConfig) {
  return {
    resource: config.mcpPublicUrl,
    authorization_servers: [config.mcpPublicUrl],
    bearer_methods_supported: ["header"],
    scopes_supported: ["mcp:tools", "offline_access"],
    resource_name: "Collective Perspectives MCP Server",
  };
}

export function getAuthorizationServerMetadata(config: McpConfig) {
  return {
    issuer: config.mcpPublicUrl,
    authorization_endpoint: `${config.mcpPublicUrl}/oauth/authorize`,
    token_endpoint: `${config.mcpPublicUrl}/oauth/token`,
    registration_endpoint: `${config.mcpPublicUrl}/oauth/register`,
    userinfo_endpoint: `${config.mcpPublicUrl}/oauth/userinfo`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
    code_challenge_methods_supported: ["S256"],
    scopes_supported: ["mcp:tools", "offline_access"],
  };
}

export function issueAccessAndRefreshTokens(
  user: {
    profile_id: string;
    email: string;
    name: string;
    role: CpRole;
    client_id: string;
    scope: string;
  },
  config: McpConfig
) {
  const nowSec = Math.floor(Date.now() / 1000);
  const accessExp = nowSec + 3600; // 1 hour
  const refreshExp = nowSec + 60 * 60 * 24 * 30; // 30 days

  const accessPayload: JwtTokenPayload = {
    iss: config.mcpPublicUrl,
    aud: config.mcpPublicUrl,
    sub: user.profile_id,
    email: user.email,
    name: user.name,
    role: user.role,
    client_id: user.client_id,
    scope: user.scope,
    token_use: "access",
    jti: crypto.randomUUID(),
    iat: nowSec,
    exp: accessExp,
  };

  const refreshPayload: JwtTokenPayload = {
    iss: config.mcpPublicUrl,
    aud: config.mcpPublicUrl,
    sub: user.profile_id,
    email: user.email,
    name: user.name,
    role: user.role,
    client_id: user.client_id,
    scope: user.scope,
    token_use: "refresh",
    jti: crypto.randomUUID(),
    iat: nowSec,
    exp: refreshExp,
  };

  return {
    access_token: signJwt(accessPayload, config.jwtSecret),
    refresh_token: signJwt(refreshPayload, config.jwtSecret),
    token_type: "Bearer" as const,
    expires_in: 3600,
    scope: user.scope,
  };
}

export async function verifyBearerAndLoadProfile(
  authHeader: string | undefined,
  config: McpConfig,
  supabase: SupabaseClient | null
): Promise<
  | { ok: true; authInfo: AuthInfo; profile: AuthenticatedProfile }
  | { ok: false; error: string }
> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return { ok: false, error: "Missing Bearer authorization header" };
  }

  const token = authHeader.slice("Bearer ".length).trim();
  const verified = verifyJwt(token, config.jwtSecret);
  if (!verified.valid) {
    return { ok: false, error: verified.error };
  }

  const claims = verified.payload;
  if (claims.token_use !== "access") {
    return { ok: false, error: "Invalid token type" };
  }

  let role: CpRole = claims.role === "admin" ? "admin" : claims.role === "member" ? "member" : "guest";
  let name = claims.name;
  let email = claims.email;
  let authUserId: string | null = null;

  // Re-verify active profile status in Supabase on live requests so deactivated users are immediately blocked
  if (supabase) {
    const { data: profileRow, error } = await supabase
      .from("profiles")
      .select("id, auth_user_id, email, name, role, is_deleted, deleted_at")
      .eq("id", claims.sub)
      .maybeSingle();

    if (error || !profileRow) {
      return { ok: false, error: "Profile not found" };
    }
    if (profileRow.is_deleted === true || profileRow.deleted_at !== null) {
      return { ok: false, error: "Account deactivated" };
    }

    role =
      profileRow.role === "admin"
        ? "admin"
        : profileRow.role === "member"
        ? "member"
        : "guest";
    name = profileRow.name || name;
    email = profileRow.email || email;
    authUserId = profileRow.auth_user_id || null;
  }

  const profile: AuthenticatedProfile = {
    profileId: claims.sub,
    authUserId,
    email,
    name,
    role,
  };

  const authInfo: AuthInfo = {
    token,
    clientId: claims.client_id,
    scopes: (claims.scope || "mcp:tools").split(/\s+/).filter(Boolean),
    expiresAt: claims.exp,
    extra: {
      profile,
    },
  };

  return { ok: true, authInfo, profile };
}
