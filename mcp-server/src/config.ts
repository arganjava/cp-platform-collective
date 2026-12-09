import crypto from "node:crypto";
import dotenv from "dotenv";

dotenv.config();

const ephemeralJwtSecret = crypto.randomBytes(32).toString("hex");

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const val = (raw || fallback).trim().replace(/\/+$/, "");
  return val;
}

export interface McpConfig {
  port: number;
  host: string;
  mcpPublicUrl: string;
  cockpitAppUrl: string;
  oauthSharedSecret: string | null;
  jwtSecret: string;
  supabaseUrl: string | null;
  supabaseServiceRoleKey: string | null;
  corsAllowedOrigins: Set<string>;
}

export function loadConfig(): McpConfig {
  const port = Number(process.env.PORT || 3002) || 3002;
  const host = (process.env.HOST || "0.0.0.0").trim();
  const mcpPublicUrl = normalizeBaseUrl(
    process.env.MCP_PUBLIC_URL,
    `http://localhost:${port}`
  );
  const cockpitAppUrl = normalizeBaseUrl(
    process.env.COCKPIT_APP_URL,
    "https://cockpit-stg.collectivep.com"
  );

  const rawSharedSecret = process.env.MCP_OAUTH_SHARED_SECRET?.trim() || "";
  const oauthSharedSecret = rawSharedSecret.length >= 16 ? rawSharedSecret : null;

  const rawJwtSecret = process.env.MCP_JWT_SECRET?.trim() || "";
  const jwtSecret =
    rawJwtSecret.length >= 16
      ? rawJwtSecret
      : oauthSharedSecret || ephemeralJwtSecret;

  const supabaseUrl =
    process.env.SUPABASE_URL?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ||
    null;
  const supabaseServiceRoleKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() || null;

  const rawCors = process.env.CORS_ALLOWED_ORIGINS?.trim();
  const defaultOrigins = [
    "https://chatgpt.com",
    "https://chat.openai.com",
    "https://platform.openai.com",
    "https://cockpit-stg.collectivep.com",
    "https://cockpit-stg-mcp.collectivep.com",
    "https://cockpit.collectivep.com",
    "https://cockpit-mcp.collectivep.com",
    "http://localhost:3000",
    "http://localhost:3002",
    "http://localhost:5173",
    "http://localhost:6274",
  ];
  const originList = rawCors
    ? rawCors
        .split(",")
        .map((o) => o.trim().replace(/\/+$/, ""))
        .filter(Boolean)
    : defaultOrigins;

  return {
    port,
    host,
    mcpPublicUrl,
    cockpitAppUrl,
    oauthSharedSecret,
    jwtSecret,
    supabaseUrl,
    supabaseServiceRoleKey,
    corsAllowedOrigins: new Set(originList),
  };
}
