import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { createClient as createServerClient } from "@/lib/supabase/server";
import { createClient } from "@supabase/supabase-js";
import {
  resolveRegisteredClient,
  signPayload,
  verifySignedPayload,
  type AuthorizationCodePayload,
  type CpRole,
} from "@/lib/mcp/oauth";

export interface OAuthAuthorizeTransaction {
  type: "oauth_tx";
  client_id: string;
  client_name: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: "S256";
  state: string;
  scope: string;
  iat: number;
  exp: number;
}

interface ConsentBody {
  oauth_tx?: string;
  decision?: "approve" | "deny";
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as ConsentBody;
    const txToken = body.oauth_tx?.trim() || "";
    const decision = body.decision === "deny" ? "deny" : "approve";

    const verified = verifySignedPayload<OAuthAuthorizeTransaction>(txToken);
    if (!verified.valid || verified.payload.type !== "oauth_tx") {
      return NextResponse.json(
        { error: "Authorization request is invalid or expired." },
        { status: 400 }
      );
    }

    const tx = verified.payload;

    // Re-verify client_id and redirect_uri integrity
    const registered = resolveRegisteredClient(tx.client_id);
    if (!registered || !registered.redirect_uris.includes(tx.redirect_uri)) {
      return NextResponse.json(
        { error: "Invalid OAuth client or redirect URI." },
        { status: 400 }
      );
    }

    const supabase = await createServerClient();
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user || !user.email) {
      return NextResponse.json(
        { error: "You must be signed in to Collective Perspectives to authorize access." },
        { status: 401 }
      );
    }

    if (decision === "deny") {
      const denyUrl = new URL(tx.redirect_uri);
      denyUrl.searchParams.set("error", "access_denied");
      if (tx.state) denyUrl.searchParams.set("state", tx.state);
      return NextResponse.json({ redirectUrl: denyUrl.toString() });
    }

    const normalizedEmail = user.email.trim().toLowerCase();

    let profile: {
      id: string;
      auth_user_id: string | null;
      email: string;
      name: string | null;
      role: string;
      is_deleted?: boolean | null;
      deleted_at?: string | null;
    } | null = null;

    const lookupProfile = async (client: { from: typeof supabase.from }) => {
      const { data: byAuth } = await client
        .from("profiles")
        .select("id, auth_user_id, email, name, role, is_deleted, deleted_at")
        .eq("auth_user_id", user.id)
        .maybeSingle();
      if (byAuth) return byAuth;

      const { data: byEmail } = await client
        .from("profiles")
        .select("id, auth_user_id, email, name, role, is_deleted, deleted_at")
        .ilike("email", normalizedEmail)
        .maybeSingle();
      return byEmail || null;
    };

    profile = await lookupProfile(supabase);

    if (!profile) {
      const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
      const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (supabaseUrl && serviceRoleKey) {
        const adminClient = createClient(supabaseUrl, serviceRoleKey, {
          auth: { autoRefreshToken: false, persistSession: false },
        });
        profile = await lookupProfile(adminClient);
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

    const normalizedRole: CpRole =
      profile.role === "admin"
        ? "admin"
        : profile.role === "member"
        ? "member"
        : "guest";

    const nowSec = Math.floor(Date.now() / 1000);
    const codePayload: AuthorizationCodePayload = {
      type: "auth_code",
      jti: crypto.randomUUID(),
      profile_id: profile.id,
      auth_user_id: user.id,
      email: profile.email || normalizedEmail,
      name: profile.name || user.user_metadata?.full_name || normalizedEmail,
      role: normalizedRole,
      client_id: registered.client_id,
      redirect_uri: tx.redirect_uri,
      code_challenge: tx.code_challenge,
      code_challenge_method: "S256",
      state: tx.state,
      scope: tx.scope,
      iat: nowSec,
      exp: nowSec + 300,
    };

    const code = signPayload(codePayload);
    const redirectBack = new URL(tx.redirect_uri);
    redirectBack.searchParams.set("code", code);
    if (tx.state) {
      redirectBack.searchParams.set("state", tx.state);
    }

    return NextResponse.json({ redirectUrl: redirectBack.toString() });
  } catch (err) {
    console.error("Unexpected error in /api/oauth/consent:", err);
    return NextResponse.json(
      { error: "Unable to complete authorization request." },
      { status: 500 }
    );
  }
}
