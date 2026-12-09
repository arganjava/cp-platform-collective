import { NextResponse } from "next/server";
import { getMcpCorsHeaders } from "@/lib/mcp/config";
import { registerDynamicClient } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

export async function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: getMcpCorsHeaders(request) });
}

export async function POST(request: Request) {
  const corsHeaders = getMcpCorsHeaders(request);
  const body = (await request.json().catch(() => ({}))) as {
    client_name?: unknown;
    redirect_uris?: unknown;
  };

  const result = registerDynamicClient(body);
  if (!result.ok) {
    return NextResponse.json(
      {
        error: "invalid_client_metadata",
        error_description: result.error,
      },
      { status: 400, headers: corsHeaders }
    );
  }

  return NextResponse.json(
    {
      client_id: result.client_id,
      client_name: result.client_name,
      redirect_uris: result.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: result.client_id_issued_at,
    },
    { status: 201, headers: corsHeaders }
  );
}
