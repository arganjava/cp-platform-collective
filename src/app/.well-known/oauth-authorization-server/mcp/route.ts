import { NextResponse } from "next/server";
import { getMcpCorsHeaders, getPublicOrigin } from "@/lib/mcp/config";
import { getAuthorizationServerMetadata } from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";

export async function OPTIONS(request: Request) {
  return new Response(null, { status: 204, headers: getMcpCorsHeaders(request) });
}

export async function GET(request: Request) {
  const origin = getPublicOrigin(request);
  return NextResponse.json(getAuthorizationServerMetadata(origin), {
    headers: getMcpCorsHeaders(request),
  });
}
