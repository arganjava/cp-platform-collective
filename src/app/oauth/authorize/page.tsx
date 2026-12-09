import React from "react";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { createClient as createSupabaseJs } from "@supabase/supabase-js";
import { resolveRegisteredClient, signPayload } from "@/lib/mcp/oauth";
import type { OAuthAuthorizeTransaction } from "@/app/api/oauth/consent/route";
import { AuthorizeClient } from "./authorize-client";
import { AlertCircle } from "lucide-react";

interface PageProps {
  searchParams: Promise<{
    response_type?: string;
    client_id?: string;
    redirect_uri?: string;
    code_challenge?: string;
    code_challenge_method?: string;
    state?: string;
    scope?: string;
  }>;
}

export default async function OAuthAuthorizePage({ searchParams }: PageProps) {
  const params = await searchParams;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const query = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string" && v.length > 0) {
      query.set(k, v);
    }
  }

  if (!user || !user.email) {
    const returnTo = query.toString()
      ? `/oauth/authorize?${query.toString()}`
      : "/oauth/authorize";
    redirect(`/login?returnTo=${encodeURIComponent(returnTo)}`);
  }

  const responseType = (params.response_type || "").trim();
  const clientId = (params.client_id || "").trim();
  const redirectUri = (params.redirect_uri || "").trim();
  const codeChallenge = (params.code_challenge || "").trim();
  const codeChallengeMethod = (params.code_challenge_method || "S256").trim();
  const state = (params.state || "").trim();
  const scope = (params.scope || "mcp:tools offline_access").trim();

  let errorMessage: string | null = null;
  let oauthTxToken: string | null = null;
  let clientName = "ChatGPT MCP Client";

  if (responseType !== "code") {
    errorMessage = "Unsupported OAuth response_type. Expected 'code'.";
  } else {
    const client = resolveRegisteredClient(clientId);
    if (!client) {
      errorMessage =
        "Unknown or invalid client_id. Please reconnect this MCP app from ChatGPT so it can re-register cleanly.";
    } else if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      errorMessage = "Invalid redirect_uri for the requesting MCP client.";
    } else if (!codeChallenge || codeChallengeMethod !== "S256") {
      errorMessage = "PKCE S256 code_challenge is required.";
    } else {
      clientName = client.client_name || "ChatGPT MCP Client";
      const nowSec = Math.floor(Date.now() / 1000);
      const txPayload: OAuthAuthorizeTransaction = {
        type: "oauth_tx",
        client_id: clientId,
        client_name: clientName,
        redirect_uri: redirectUri,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
        state,
        scope,
        iat: nowSec,
        exp: nowSec + 600,
      };
      oauthTxToken = signPayload(txPayload);
    }
  }

  const normalizedEmail = user.email.trim().toLowerCase();
  let profile: {
    id: string;
    name: string | null;
    email: string;
    role: string;
    is_deleted?: boolean | null;
    deleted_at?: string | null;
  } | null = null;

  const lookupProfile = async (client: { from: typeof supabase.from }) => {
    const { data: byAuth } = await client
      .from("profiles")
      .select("id, name, email, role, is_deleted, deleted_at")
      .eq("auth_user_id", user.id)
      .maybeSingle();
    if (byAuth) return byAuth;

    const { data: byEmail } = await client
      .from("profiles")
      .select("id, name, email, role, is_deleted, deleted_at")
      .ilike("email", normalizedEmail)
      .maybeSingle();
    return byEmail || null;
  };

  profile = await lookupProfile(supabase);

  if (!profile) {
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (supabaseUrl && serviceRoleKey) {
      const adminClient = createSupabaseJs(supabaseUrl, serviceRoleKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      });
      profile = await lookupProfile(adminClient);
    }
  }

  if (!errorMessage && (!profile || profile.is_deleted === true || profile.deleted_at !== null)) {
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

        {errorMessage || !oauthTxToken || !profile ? (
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
            oauthTxToken={oauthTxToken}
            clientName={clientName}
            scope={scope}
            userName={profile.name || user.user_metadata?.full_name || normalizedEmail}
            userEmail={profile.email || normalizedEmail}
            userRole={role}
          />
        )}
      </div>
    </div>
  );
}
