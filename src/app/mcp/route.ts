import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { getMcpCorsHeaders, getPublicOrigin } from "@/lib/mcp/config";
import { verifyBearerAndLoadProfile } from "@/lib/mcp/oauth";
import { createCpMcpServer } from "@/lib/mcp/server";
import { createServiceSupabaseClient } from "@/lib/mcp/supabase";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function withCors(res: Response, request: Request): Response {
  const headers = new Headers(res.headers);
  const corsHeaders = getMcpCorsHeaders(request);
  for (const [key, value] of Object.entries(corsHeaders)) {
    headers.set(key, value);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

async function handleMcpRequest(request: Request): Promise<Response> {
  const origin = getPublicOrigin(request);
  const corsHeaders = getMcpCorsHeaders(request);
  const supabase = createServiceSupabaseClient();

  const authRes = await verifyBearerAndLoadProfile(
    request.headers.get("authorization"),
    supabase
  );

  if (!authRes.ok) {
    return new Response(
      JSON.stringify({
        error: "unauthorized",
        error_description: authRes.error,
      }),
      {
        status: 401,
        headers: {
          "Content-Type": "application/json",
          "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`,
          ...corsHeaders,
        },
      }
    );
  }

  const server = createCpMcpServer(() => supabase);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  try {
    await server.connect(transport);
    const mcpResponse = await transport.handleRequest(request, {
      authInfo: authRes.authInfo,
    });
    return withCors(mcpResponse, request);
  } catch (err) {
    console.error("[/mcp] Error handling MCP request:", err);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal server error",
        },
        id: null,
      }),
      {
        status: 500,
        headers: {
          "Content-Type": "application/json",
          ...corsHeaders,
        },
      }
    );
  }
}

export async function OPTIONS(request: Request): Promise<Response> {
  return new Response(null, {
    status: 204,
    headers: getMcpCorsHeaders(request),
  });
}

export async function POST(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}

export async function GET(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}

export async function DELETE(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}
