import { NextResponse } from "next/server";
import { getMcpCorsHeaders } from "@/lib/mcp/config";
import { registerDynamicClient } from "@/lib/mcp/oauth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: getMcpCorsHeaders(request) });
}

export async function POST(request: Request) {
  const corsHeaders = getMcpCorsHeaders(request);
  const body = (await request.json().catch(() => ({}))) as {
    client_name?: unknown;
    redirect_uris?: unknown;
    token_endpoint_auth_method?: unknown;
    grant_types?: unknown;
    response_types?: unknown;
    scope?: unknown;
  };

  const result = registerDynamicClient(body);
  if (!result.ok) {
    console.warn("[/oauth/register] Rejected client registration:", result.error);
    return NextResponse.json(
      {
        error: "invalid_client_metadata",
        error_description: result.error,
      },
      { status: 400, headers: corsHeaders }
    );
  }

  const responsePayload: Record<string, unknown> = {
    client_id: result.client_id,
    client_name: result.client_name,
    redirect_uris: result.redirect_uris,
    grant_types: result.grant_types,
    response_types: result.response_types,
    token_endpoint_auth_method: result.token_endpoint_auth_method,
    scope: result.scope,
    client_id_issued_at: result.client_id_issued_at,
  };

  if (result.client_secret) {
    responsePayload.client_secret = result.client_secret;
    responsePayload.client_secret_expires_at = result.client_secret_expires_at ?? 0;
  }

  return NextResponse.json(responsePayload, { status: 201, headers: corsHeaders });
}
