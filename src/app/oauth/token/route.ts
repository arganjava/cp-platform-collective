import { NextResponse } from "next/server";
import { getMcpCorsHeaders, getPublicOrigin } from "@/lib/mcp/config";
import {
  issueAccessAndRefreshTokens,
  markAuthCodeConsumed,
  resolveRegisteredClient,
  verifyClientSecret,
  verifyJwt,
  verifyPkceS256,
  verifySignedPayload,
  type AuthorizationCodePayload,
  type CpRole,
} from "@/lib/mcp/oauth";
import { createServiceSupabaseClient } from "@/lib/mcp/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function parseTokenBody(request: Request): Promise<Record<string, string>> {
  const contentType = (request.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("application/json")) {
    const json = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(json)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }

  const rawText = await request.text();
  const params = new URLSearchParams(rawText);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

function parseBasicClientCredentials(
  authHeader: string | null
): { clientId: string; clientSecret: string } | null {
  if (!authHeader || !authHeader.startsWith("Basic ")) {
    return null;
  }
  try {
    const decoded = Buffer.from(authHeader.slice("Basic ".length).trim(), "base64").toString(
      "utf8"
    );
    const sep = decoded.indexOf(":");
    if (sep <= 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, sep)),
      clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
    };
  } catch {
    return null;
  }
}

export async function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: getMcpCorsHeaders(request) });
}

export async function POST(request: Request) {
  const origin = getPublicOrigin(request);
  const headers = {
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    ...getMcpCorsHeaders(request),
  };

  const body = await parseTokenBody(request);
  const basicCreds = parseBasicClientCredentials(request.headers.get("authorization"));
  const grantType = body.grant_type || "";
  const effectiveClientId = body.client_id || basicCreds?.clientId || "";
  const effectiveClientSecret = body.client_secret || basicCreds?.clientSecret || "";

  if (grantType === "authorization_code") {
    const code = body.code || "";
    const codeVerifier = body.code_verifier || "";
    const redirectUri = body.redirect_uri || "";

    const verified = verifySignedPayload<AuthorizationCodePayload>(code);
    if (!verified.valid || verified.payload.type !== "auth_code") {
      return NextResponse.json(
        {
          error: "invalid_grant",
          error_description: "Authorization code is invalid or expired.",
        },
        { status: 400, headers }
      );
    }

    const payload = verified.payload;
    if (redirectUri && redirectUri !== payload.redirect_uri) {
      return NextResponse.json(
        { error: "invalid_grant", error_description: "redirect_uri mismatch." },
        { status: 400, headers }
      );
    }

    if (effectiveClientId) {
      const resolved = resolveRegisteredClient(effectiveClientId);
      const expectedShortId =
        resolveRegisteredClient(payload.client_id)?.client_id || payload.client_id;
      if (!resolved || resolved.client_id !== expectedShortId) {
        return NextResponse.json(
          { error: "invalid_client", error_description: "client_id mismatch." },
          { status: 400, headers }
        );
      }

      if (
        (resolved.token_endpoint_auth_method === "client_secret_post" ||
          resolved.token_endpoint_auth_method === "client_secret_basic") &&
        (!effectiveClientSecret ||
          !verifyClientSecret(effectiveClientId, effectiveClientSecret))
      ) {
        return NextResponse.json(
          { error: "invalid_client", error_description: "Invalid client_secret." },
          { status: 401, headers }
        );
      }
    }

    if (!verifyPkceS256(codeVerifier, payload.code_challenge)) {
      return NextResponse.json(
        {
          error: "invalid_grant",
          error_description: "PKCE code_verifier verification failed.",
        },
        { status: 400, headers }
      );
    }

    if (!markAuthCodeConsumed(payload.jti, payload.exp)) {
      return NextResponse.json(
        {
          error: "invalid_grant",
          error_description: "Authorization code has already been used.",
        },
        { status: 400, headers }
      );
    }

    const tokens = issueAccessAndRefreshTokens(
      {
        profile_id: payload.profile_id,
        email: payload.email,
        name: payload.name,
        role: payload.role,
        client_id: payload.client_id,
        scope: payload.scope,
      },
      origin
    );
    return NextResponse.json(tokens, { headers });
  }

  if (grantType === "refresh_token") {
    const refreshToken = body.refresh_token || "";
    const verified = verifyJwt(refreshToken);
    if (!verified.valid || verified.payload.token_use !== "refresh") {
      return NextResponse.json(
        {
          error: "invalid_grant",
          error_description: "Refresh token is invalid or expired.",
        },
        { status: 400, headers }
      );
    }

    const claims = verified.payload;
    if (effectiveClientId && effectiveClientSecret) {
      if (!verifyClientSecret(effectiveClientId, effectiveClientSecret)) {
        return NextResponse.json(
          { error: "invalid_client", error_description: "Invalid client_secret." },
          { status: 401, headers }
        );
      }
    }

    let role: CpRole = claims.role;
    let name = claims.name;
    let email = claims.email;

    const supabase = createServiceSupabaseClient();
    if (supabase) {
      const { data: profileRow, error } = await supabase
        .from("profiles")
        .select("id, email, name, role, is_deleted, deleted_at")
        .eq("id", claims.sub)
        .maybeSingle();

      if (
        error ||
        !profileRow ||
        profileRow.is_deleted === true ||
        profileRow.deleted_at !== null
      ) {
        return NextResponse.json(
          { error: "invalid_grant", error_description: "Account is no longer active." },
          { status: 400, headers }
        );
      }
      role =
        profileRow.role === "admin"
          ? "admin"
          : profileRow.role === "member"
          ? "member"
          : "guest";
      name = profileRow.name || name;
      email = profileRow.email || email;
    }

    const tokens = issueAccessAndRefreshTokens(
      {
        profile_id: claims.sub,
        email,
        name,
        role,
        client_id: claims.client_id,
        scope: claims.scope,
      },
      origin
    );
    return NextResponse.json(tokens, { headers });
  }

  return NextResponse.json(
    {
      error: "unsupported_grant_type",
      error_description: "Supported grant_types: authorization_code, refresh_token",
    },
    { status: 400, headers }
  );
}
