import { NextResponse } from "next/server";
import { getMcpCorsHeaders, getPublicOrigin } from "@/lib/mcp/config";
import { verifyBearerAndLoadProfile } from "@/lib/mcp/oauth";
import { createServiceSupabaseClient } from "@/lib/mcp/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: getMcpCorsHeaders(request) });
}

export async function GET(request: Request) {
  const origin = getPublicOrigin(request);
  const corsHeaders = getMcpCorsHeaders(request);
  const supabase = createServiceSupabaseClient();

  const authRes = await verifyBearerAndLoadProfile(
    request.headers.get("authorization"),
    supabase
  );

  if (!authRes.ok) {
    return NextResponse.json(
      { error: "unauthorized", error_description: authRes.error },
      {
        status: 401,
        headers: {
          "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`,
          ...corsHeaders,
        },
      }
    );
  }

  return NextResponse.json(
    {
      sub: authRes.profile.profileId,
      email: authRes.profile.email,
      name: authRes.profile.name,
      role: authRes.profile.role,
    },
    { headers: corsHeaders }
  );
}
