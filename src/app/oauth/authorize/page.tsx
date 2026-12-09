import React from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createClient as createSupabaseJs } from "@supabase/supabase-js";
import {
  getMcpSharedSecret,
  isAllowedMcpCallbackUrl,
  verifyHmacToken,
  type McpOAuthRequestPayload,
} from "@/lib/mcp-oauth";
import { AuthorizeClient } from "./authorize-client";
import { AlertCircle } from "lucide-react";

interface PageProps {
  searchParams: Promise<{ mcp_req?: string }>;
}

export default async function OAuthAuthorizePage({ searchParams }: PageProps) {
  const params = await searchParams;
  const mcpReqToken = params.mcp_req?.trim() || "";

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user || !user.email) {
    const target = mcpReqToken
      ? `/oauth/authorize?mcp_req=${encodeURIComponent(mcpReqToken)}`
      : "/oauth/authorize";
    redirect(`/login?returnTo=${encodeURIComponent(target)}`);
  }

  const secret = getMcpSharedSecret();
  let errorMessage: string | null = null;
  let oauthReq: McpOAuthRequestPayload | null = null;

  if (!secret) {
    errorMessage =
      "MCP OAuth bridge is not configured on this Cockpit server (missing MCP_OAUTH_SHARED_SECRET).";
  } else if (!mcpReqToken) {
    errorMessage = "Missing authorization request token (mcp_req). Please start the connection from ChatGPT.";
  } else {
    const verified = verifyHmacToken<McpOAuthRequestPayload>(mcpReqToken, secret);
    if (!verified.valid) {
      errorMessage = `Authorization request is invalid or expired (${verified.error}). Please restart the login flow from ChatGPT.`;
    } else if (!isAllowedMcpCallbackUrl(verified.payload.callback_url)) {
      errorMessage = "The requesting MCP callback URL is not permitted by this workspace.";
    } else {
      oauthReq = verified.payload;
    }
  }

  // Resolve active team profile
  const normalizedEmail = user.email.trim().toLowerCase();
  let profile: { id: string; name: string | null; email: string; role: string; is_deleted?: boolean | null; deleted_at?: string | null } | null = null;

  const { data: directProfile } = await supabase
    .from("profiles")
    .select("id, name, email, role, is_deleted, deleted_at")
    .or(`auth_user_id.eq.${user.id},email.ilike.${normalizedEmail}`)
    .maybeSingle();

  if (directProfile) {
    profile = directProfile;
  } else {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (supabaseUrl && serviceRoleKey) {
      const adminClient = createSupabaseJs(supabaseUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      const { data: adminProfile } = await adminClient
        .from("profiles")
        .select("id, name, email, role, is_deleted, deleted_at")
        .or(`auth_user_id.eq.${user.id},email.ilike.${normalizedEmail}`)
        .maybeSingle();
      if (adminProfile) profile = adminProfile;
    }
  }

  if (!profile || profile.is_deleted === true || profile.deleted_at !== null) {
    errorMessage =
      "Your account is not active in Collective Perspectives team profiles. Please contact your administrator.";
  }

  const role: "admin" | "member" | "guest" =
    profile?.role === "admin" ? "admin" : profile?.role === "member" ? "member" : "guest";

  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-background px-6 py-12">
      <div className="w-full max-w-lg">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center bg-brand text-white" aria-hidden="true">
            <span className="font-heading text-lg font-bold">CP</span>
          </div>
          <div>
            <p className="font-heading text-base font-bold leading-tight">CP Platform</p>
            <p className="text-xs leading-tight text-subtle-foreground">Collective Perspectives</p>
          </div>
        </div>

        {errorMessage || !oauthReq || !profile ? (
          <div className="border border-destructive/40 bg-card p-6">
            <div className="flex items-start gap-3">
              <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0 text-destructive" />
              <div>
                <h1 className="font-heading text-lg font-bold text-foreground">
                  Unable to Authorize Connection
                </h1>
                <p className="mt-2 text-sm leading-6 text-muted-foreground">
                  {errorMessage || "Invalid authorization state."}
                </p>
              </div>
            </div>
          </div>
        ) : (
          <AuthorizeClient
            mcpReqToken={mcpReqToken}
            clientName={oauthReq.client_name || "ChatGPT MCP Client"}
            scope={oauthReq.scope || "mcp:tools"}
            userName={profile.name || user.user_metadata?.full_name || normalizedEmail}
            userEmail={profile.email || normalizedEmail}
            userRole={role}
          />
        )}
      </div>
    </div>
  );
}
