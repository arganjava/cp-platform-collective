import { NextRequest, NextResponse } from "next/server";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { createClient } from "@supabase/supabase-js";
import {
  getMcpSharedSecret,
  isAllowedMcpCallbackUrl,
  signHmacToken,
  verifyHmacToken,
  type McpOAuthGrantPayload,
  type McpOAuthRequestPayload,
} from "@/lib/mcp-oauth";

interface ConsentBody {
  mcp_req?: string;
  decision?: "approve" | "deny";
}

export async function POST(req: NextRequest) {
  try {
    const secret = getMcpSharedSecret();
    if (!secret) {
      return NextResponse.json(
        { error: "MCP OAuth bridge is not configured on this server (missing MCP_OAUTH_SHARED_SECRET)." },
        { status: 500 }
      );
    }

    const body = (await req.json().catch(() => ({}))) as ConsentBody;
    const mcpReqToken = body.mcp_req?.trim() || "";
    const decision = body.decision === "deny" ? "deny" : "approve";

    const verified = verifyHmacToken<McpOAuthRequestPayload>(mcpReqToken, secret);
    if (!verified.valid) {
      return NextResponse.json({ error: verified.error }, { status: 400 });
    }

    const oauthReq = verified.payload;
    if (!isAllowedMcpCallbackUrl(oauthReq.callback_url)) {
      return NextResponse.json(
        { error: "Callback URL is not in the allowed MCP server origins." },
        { status: 403 }
      );
    }

    const supabase = await createServerClient();
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user || !user.email) {
      return NextResponse.json(
        { error: "You must be signed in to Collective Perspectives to authorize MCP access." },
        { status: 401 }
      );
    }

    if (decision === "deny") {
      const denyUrl = new URL(oauthReq.callback_url);
      denyUrl.searchParams.set("error", "access_denied");
      denyUrl.searchParams.set("redirect_uri", oauthReq.redirect_uri);
      denyUrl.searchParams.set("state", oauthReq.state || "");
      return NextResponse.json({ redirectUrl: denyUrl.toString() });
    }

    const normalizedEmail = user.email.trim().toLowerCase();

    // Look up active profile via user's session client first, then service role if needed
    let profile: {
      id: string;
      auth_user_id: string | null;
      email: string;
      name: string | null;
      role: string;
      is_deleted?: boolean | null;
      deleted_at?: string | null;
    } | null = null;

    const { data: userProfile } = await supabase
      .from("profiles")
      .select("id, auth_user_id, email, name, role, is_deleted, deleted_at")
      .or(`auth_user_id.eq.${user.id},email.ilike.${normalizedEmail}`)
      .maybeSingle();

    if (userProfile) {
      profile = userProfile;
    } else {
      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
      const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (supabaseUrl && serviceRoleKey) {
        const adminClient = createClient(supabaseUrl, serviceRoleKey, {
          auth: { autoRefreshToken: false, persistSession: false },
        });
        const { data: adminProfile } = await adminClient
          .from("profiles")
          .select("id, auth_user_id, email, name, role, is_deleted, deleted_at")
          .or(`auth_user_id.eq.${user.id},email.ilike.${normalizedEmail}`)
          .maybeSingle();
        if (adminProfile) {
          profile = adminProfile;
        }
      }
    }

    if (!profile) {
      return NextResponse.json(
        { error: "Your account is not registered in Collective Perspectives team profiles." },
        { status: 403 }
      );
    }

    if (profile.is_deleted === true || profile.deleted_at !== null) {
      return NextResponse.json(
        { error: "This account has been deactivated. Please contact your administrator." },
        { status: 403 }
      );
    }

    const normalizedRole: "admin" | "member" | "guest" =
      profile.role === "admin" ? "admin" : profile.role === "member" ? "member" : "guest";

    const nowSec = Math.floor(Date.now() / 1000);
    const grantPayload: McpOAuthGrantPayload = {
      profile_id: profile.id,
      auth_user_id: user.id,
      email: profile.email || normalizedEmail,
      name: profile.name || user.user_metadata?.full_name || normalizedEmail,
      role: normalizedRole,
      client_id: oauthReq.client_id,
      redirect_uri: oauthReq.redirect_uri,
      code_challenge: oauthReq.code_challenge,
      code_challenge_method: "S256",
      state: oauthReq.state,
      scope: oauthReq.scope,
      nonce: oauthReq.nonce,
      iat: nowSec,
      exp: nowSec + 180, // 3-minute short-lived grant assertion
    };

    const mcpGrantToken = signHmacToken(grantPayload, secret);
    const callbackRedirect = new URL(oauthReq.callback_url);
    callbackRedirect.searchParams.set("mcp_grant", mcpGrantToken);

    return NextResponse.json({ redirectUrl: callbackRedirect.toString() });
  } catch (err) {
    console.error("Unexpected error in /api/oauth/consent:", err);
    return NextResponse.json(
      { error: "Unable to complete authorization request." },
      { status: 500 }
    );
  }
}
