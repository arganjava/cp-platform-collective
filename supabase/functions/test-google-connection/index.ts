// Supabase Edge Function: test-google-connection
// Location: supabase/functions/test-google-connection/index.ts
//
// Manual diagnostic endpoint to test Google Workspace connectivity for one or all profiles:
// 1. Reads public.profiles_google_tokens (does NOT mutate or refresh tokens via bash/client).
// 2. Evaluates access_token_expire strictly in UTC time (timestamptz).
// 3. Verifies live Google account connection (Drive About + OAuth2 UserInfo).
// 4. Fetches the latest modified Google Spreadsheet from Google Drive and inspects its metadata via Sheets API v4.

import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.39.8";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function jsonResponse(data: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

interface ProfileInfo {
  id: string;
  name: string;
  email: string;
  wa_number: string | null;
}

interface TokenRow {
  id: string;
  profile_id: string;
  google_client_id: string | null;
  google_refresh_token: string | null;
  access_token: string | null;
  access_token_expire: string | null;
  created_at: string;
}

function toUtcIso(value: string | null | undefined): string | null {
  if (!value) return null;
  const parsed = new Date(value);
  return isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

async function testSingleProfile(
  profile: ProfileInfo,
  tokenRow: TokenRow | null,
  spreadsheetLimit: number
): Promise<Record<string, unknown>> {
  const nowUtcMs = Date.now();
  const nowUtcIso = new Date(nowUtcMs).toISOString();

  if (!tokenRow) {
    return {
      success: false,
      profile,
      token_status: {
        registered: false,
        has_access_token: false,
        has_refresh_token: false,
        access_token_expire_utc: null,
        checked_at_utc: nowUtcIso,
        is_expired_utc: true,
        seconds_until_expire: null,
      },
      google_account: {
        connected: false,
        error: "No record found in public.profiles_google_tokens for this profile_id.",
      },
      latest_spreadsheet: {
        found: false,
        error: "Cannot check spreadsheets without an access_token.",
      },
    };
  }

  const expireUtcIso = toUtcIso(tokenRow.access_token_expire);
  const expireMs = expireUtcIso ? new Date(expireUtcIso).getTime() : null;
  const secondsUntilExpire = expireMs !== null ? Math.floor((expireMs - nowUtcMs) / 1000) : null;
  const isExpiredUtc = expireMs === null ? true : expireMs <= nowUtcMs;
  const hasAccessToken = Boolean(tokenRow.access_token && tokenRow.access_token.trim().length > 0);

  const tokenStatus = {
    registered: true,
    has_access_token: hasAccessToken,
    has_refresh_token: Boolean(tokenRow.google_refresh_token && tokenRow.google_refresh_token.trim().length > 0),
    access_token_expire_utc: expireUtcIso,
    checked_at_utc: nowUtcIso,
    is_expired_utc: isExpiredUtc,
    seconds_until_expire: secondsUntilExpire,
  };

  if (!hasAccessToken) {
    return {
      success: false,
      profile,
      token_status: tokenStatus,
      google_account: {
        connected: false,
        error: "profiles_google_tokens.access_token is NULL or empty.",
      },
      latest_spreadsheet: {
        found: false,
        error: "Cannot query Google Drive because access_token is NULL.",
      },
    };
  }

  const accessToken = tokenRow.access_token!.trim();
  const authHeaders = {
    Authorization: `Bearer ${accessToken}`,
  };

  // 1. Test Google account connection via Drive About & OAuth2 UserInfo
  let accountConnected = false;
  let accountEmail: string | null = null;
  let accountName: string | null = null;
  let accountSource: string | null = null;
  let accountError: string | null = null;

  try {
    const driveAboutRes = await fetch(
      "https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,permissionId)",
      { headers: authHeaders }
    );
    const driveAboutBody = await driveAboutRes.json().catch(() => ({}));

    if (driveAboutRes.ok && driveAboutBody?.user) {
      accountConnected = true;
      accountEmail = driveAboutBody.user.emailAddress || null;
      accountName = driveAboutBody.user.displayName || null;
      accountSource = "drive.about";
    } else {
      // Fallback check against OAuth2 userinfo endpoint
      const userInfoRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: authHeaders,
      });
      const userInfoBody = await userInfoRes.json().catch(() => ({}));

      if (userInfoRes.ok && (userInfoBody?.email || userInfoBody?.sub)) {
        accountConnected = true;
        accountEmail = userInfoBody.email || null;
        accountName = userInfoBody.name || null;
        accountSource = "oauth2.userinfo";
      } else {
        accountError =
          driveAboutBody?.error?.message ||
          userInfoBody?.error_description ||
          userInfoBody?.error ||
          `HTTP ${driveAboutRes.status}`;
      }
    }
  } catch (err) {
    accountError = err instanceof Error ? err.message : String(err);
  }

  // 2. Check latest Google Spreadsheet(s) in Google Drive
  let latestSpreadsheet: Record<string, unknown> = { found: false };
  let spreadsheets: Array<Record<string, unknown>> = [];

  try {
    const driveQuery = "mimeType='application/vnd.google-apps.spreadsheet' and trashed=false";
    const driveParams = new URLSearchParams({
      q: driveQuery,
      orderBy: "modifiedTime desc",
      pageSize: String(spreadsheetLimit),
      fields: "files(id,name,mimeType,modifiedTime,createdTime,webViewLink,owners(displayName,emailAddress))",
      supportsAllDrives: "true",
      includeItemsFromAllDrives: "true",
    });

    const filesRes = await fetch(
      `https://www.googleapis.com/drive/v3/files?${driveParams.toString()}`,
      { headers: authHeaders }
    );
    const filesBody = await filesRes.json().catch(() => ({}));

    if (!filesRes.ok) {
      latestSpreadsheet = {
        found: false,
        error: filesBody?.error?.message || `Google Drive API HTTP ${filesRes.status}`,
      };
    } else {
      const files = Array.isArray(filesBody.files) ? filesBody.files : [];
      spreadsheets = files.map((f: Record<string, unknown>) => ({
        id: f.id,
        name: f.name,
        modified_time_utc: toUtcIso(f.modifiedTime as string | undefined),
        created_time_utc: toUtcIso(f.createdTime as string | undefined),
        web_view_link: f.webViewLink || null,
        owners: f.owners || [],
      }));

      if (spreadsheets.length > 0) {
        const latest = spreadsheets[0];
        const latestId = String(latest.id);

        // Fetch sheet tab details from Google Sheets API v4
        let sheetTabs: Array<Record<string, unknown>> | undefined;
        let sheetsApiError: string | undefined;
        let spreadsheetLocale: string | null = null;
        let spreadsheetTimeZone: string | null = null;

        try {
          const sheetMetaRes = await fetch(
            `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(latestId)}?fields=${encodeURIComponent(
              "spreadsheetId,properties(title,locale,timeZone),spreadsheetUrl,sheets(properties(sheetId,title,gridProperties(rowCount,columnCount)))"
            )}`,
            { headers: authHeaders }
          );
          const sheetMetaBody = await sheetMetaRes.json().catch(() => ({}));

          if (sheetMetaRes.ok) {
            spreadsheetLocale = sheetMetaBody?.properties?.locale || null;
            spreadsheetTimeZone = sheetMetaBody?.properties?.timeZone || null;
            const rawSheets = Array.isArray(sheetMetaBody.sheets) ? sheetMetaBody.sheets : [];
            sheetTabs = rawSheets.map((s: { properties?: Record<string, unknown> }) => ({
              sheet_id: s.properties?.sheetId ?? null,
              title: s.properties?.title ?? null,
              grid_properties: s.properties?.gridProperties ?? null,
            }));
          } else {
            sheetsApiError =
              sheetMetaBody?.error?.message || `Google Sheets API HTTP ${sheetMetaRes.status}`;
          }
        } catch (sheetErr) {
          sheetsApiError = sheetErr instanceof Error ? sheetErr.message : String(sheetErr);
        }

        latestSpreadsheet = {
          found: true,
          ...latest,
          locale: spreadsheetLocale,
          time_zone: spreadsheetTimeZone,
          ...(sheetTabs ? { sheet_tabs: sheetTabs } : {}),
          ...(sheetsApiError ? { sheets_api_warning: sheetsApiError } : {}),
        };
      } else {
        latestSpreadsheet = {
          found: false,
          message: "Connected successfully, but no non-trashed Google Spreadsheets were found in Drive.",
        };
      }
    }
  } catch (err) {
    latestSpreadsheet = {
      found: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  return {
    success: accountConnected && !latestSpreadsheet.error,
    profile,
    token_status: tokenStatus,
    google_account: {
      connected: accountConnected,
      email: accountEmail,
      name: accountName,
      source: accountSource,
      ...(accountError ? { error: accountError } : {}),
    },
    latest_spreadsheet: latestSpreadsheet,
    ...(spreadsheetLimit > 1 ? { recent_spreadsheets: spreadsheets } : {}),
  };
}

serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL") || Deno.env.get("NEXT_PUBLIC_SUPABASE_URL");
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !supabaseServiceKey) {
    return jsonResponse({ error: "Missing Supabase server configuration" }, 500);
  }

  const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  try {
    let profileId: string | null = null;
    let waNumber: string | null = null;
    let email: string | null = null;
    let spreadsheetLimit = 1;

    if (req.method === "POST") {
      const body = await req.json().catch(() => ({}));
      profileId = body.profile_id || body.profileId || null;
      waNumber = body.wa_number || body.waNumber || body.phone || null;
      email = body.email || null;
      const parsedLimit = Number(body.limit);
      if (Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 20) {
        spreadsheetLimit = parsedLimit;
      }
    } else if (req.method === "GET") {
      const url = new URL(req.url);
      profileId = url.searchParams.get("profile_id") || url.searchParams.get("profileId");
      waNumber = url.searchParams.get("wa_number") || url.searchParams.get("phone");
      email = url.searchParams.get("email");
      const parsedLimit = Number(url.searchParams.get("limit"));
      if (Number.isInteger(parsedLimit) && parsedLimit >= 1 && parsedLimit <= 20) {
        spreadsheetLimit = parsedLimit;
      }
    }

    // Targeted test if profile_id, wa_number, or email is provided
    if (profileId || waNumber || email) {
      let profile: ProfileInfo | null = null;

      if (profileId) {
        const { data, error } = await supabaseAdmin
          .from("profiles")
          .select("id, name, email, wa_number")
          .eq("id", profileId)
          .maybeSingle();
        if (error) return jsonResponse({ error: error.message }, 500);
        profile = data;
      } else if (waNumber) {
        const cleanNumber = String(waNumber).replace(/[^0-9+]/g, "");
        const altNumber = cleanNumber.startsWith("+") ? cleanNumber.slice(1) : `+${cleanNumber}`;
        const { data, error } = await supabaseAdmin
          .from("profiles")
          .select("id, name, email, wa_number")
          .in("wa_number", [cleanNumber, altNumber])
          .limit(1)
          .maybeSingle();
        if (error) return jsonResponse({ error: error.message }, 500);
        profile = data;
      } else if (email) {
        const { data, error } = await supabaseAdmin
          .from("profiles")
          .select("id, name, email, wa_number")
          .ilike("email", email.trim())
          .maybeSingle();
        if (error) return jsonResponse({ error: error.message }, 500);
        profile = data;
      }

      if (!profile) {
        return jsonResponse(
          {
            success: false,
            error: "profile_not_found",
            message: "No matching profile found for the provided identifier.",
          },
          404
        );
      }

      const { data: tokenRow, error: tokenErr } = await supabaseAdmin
        .from("profiles_google_tokens")
        .select("id, profile_id, google_client_id, google_refresh_token, access_token, access_token_expire, created_at")
        .eq("profile_id", profile.id)
        .maybeSingle();

      if (tokenErr) {
        return jsonResponse({ error: tokenErr.message }, 500);
      }

      const result = await testSingleProfile(profile, tokenRow, spreadsheetLimit);
      return jsonResponse(result, 200);
    }

    // Batch manual test across all rows in public.profiles_google_tokens when no filter is supplied
    const { data: tokenRows, error: listErr } = await supabaseAdmin
      .from("profiles_google_tokens")
      .select("id, profile_id, google_client_id, google_refresh_token, access_token, access_token_expire, created_at")
      .order("created_at", { ascending: false });

    if (listErr) {
      return jsonResponse({ error: listErr.message }, 500);
    }

    const rows = (tokenRows || []) as TokenRow[];
    const profileIds = rows.map((r) => r.profile_id);

    const profileMap = new Map<string, ProfileInfo>();
    if (profileIds.length > 0) {
      const { data: profilesData } = await supabaseAdmin
        .from("profiles")
        .select("id, name, email, wa_number")
        .in("id", profileIds);

      for (const p of (profilesData || []) as ProfileInfo[]) {
        profileMap.set(p.id, p);
      }
    }

    const results = [];
    for (const row of rows) {
      const profile = profileMap.get(row.profile_id) || {
        id: row.profile_id,
        name: "Unknown Profile",
        email: "",
        wa_number: null,
      };
      results.push(await testSingleProfile(profile, row, spreadsheetLimit));
    }

    return jsonResponse(
      {
        success: results.length > 0 && results.every((r) => Boolean(r.success)),
        tested_at_utc: new Date().toISOString(),
        total_accounts: results.length,
        results,
      },
      200
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("test-google-connection error:", message);
    return jsonResponse({ success: false, error: message }, 500);
  }
});
