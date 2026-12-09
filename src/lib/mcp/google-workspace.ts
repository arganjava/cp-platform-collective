import type { SupabaseClient } from "@supabase/supabase-js";

export const GOOGLE_UNAVAILABLE_USER_MESSAGE =
  "⚠️ Unable to access Google Workspace right now. Please contact your administrator for assistance.";

export interface ValidGoogleTokenResult {
  ok: true;
  accessToken: string;
  accessTokenExpireUtc: string;
}

export interface InvalidGoogleTokenResult {
  ok: false;
  userMessage: string;
  internalReason: "not_linked" | "token_missing" | "token_expired" | "db_error";
}

export function isAccessTokenValidUtc(
  accessToken: string | null | undefined,
  accessTokenExpire: string | null | undefined,
  nowMs = Date.now()
): boolean {
  if (!accessToken || !accessToken.trim() || !accessTokenExpire) {
    return false;
  }
  const expireMs = Date.parse(accessTokenExpire);
  if (Number.isNaN(expireMs)) {
    return false;
  }
  return expireMs > nowMs;
}

export async function getCallerGoogleAccessToken(
  supabase: SupabaseClient,
  profileId: string
): Promise<ValidGoogleTokenResult | InvalidGoogleTokenResult> {
  try {
    const { data, error } = await supabase
      .from("profiles_google_tokens")
      .select("access_token, access_token_expire")
      .eq("profile_id", profileId)
      .maybeSingle();

    if (error) {
      return {
        ok: false,
        internalReason: "db_error",
        userMessage: GOOGLE_UNAVAILABLE_USER_MESSAGE,
      };
    }

    if (!data) {
      return {
        ok: false,
        internalReason: "not_linked",
        userMessage: GOOGLE_UNAVAILABLE_USER_MESSAGE,
      };
    }

    if (!data.access_token || !data.access_token_expire) {
      return {
        ok: false,
        internalReason: "token_missing",
        userMessage: GOOGLE_UNAVAILABLE_USER_MESSAGE,
      };
    }

    if (!isAccessTokenValidUtc(data.access_token, data.access_token_expire)) {
      return {
        ok: false,
        internalReason: "token_expired",
        userMessage: GOOGLE_UNAVAILABLE_USER_MESSAGE,
      };
    }

    return {
      ok: true,
      accessToken: data.access_token,
      accessTokenExpireUtc: new Date(Date.parse(data.access_token_expire)).toISOString(),
    };
  } catch {
    return {
      ok: false,
      internalReason: "db_error",
      userMessage: GOOGLE_UNAVAILABLE_USER_MESSAGE,
    };
  }
}

export class GoogleWorkspaceUnavailableError extends Error {
  constructor() {
    super(GOOGLE_UNAVAILABLE_USER_MESSAGE);
    this.name = "GoogleWorkspaceUnavailableError";
  }
}

export async function googleApiFetch<T = unknown>(
  accessToken: string,
  url: string,
  init: RequestInit = {}
): Promise<T> {
  try {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${accessToken}`);
    if (init.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const res = await fetch(url, {
      ...init,
      headers,
    });

    if (!res.ok) {
      const parsedUrl = new URL(url);
      console.warn(
        `[GoogleWorkspace] Request failed (${res.status}) on ${parsedUrl.hostname}${parsedUrl.pathname}`
      );
      throw new GoogleWorkspaceUnavailableError();
    }

    const text = await res.text();
    if (!text) {
      return {} as T;
    }
    return JSON.parse(text) as T;
  } catch (err) {
    if (err instanceof GoogleWorkspaceUnavailableError) {
      throw err;
    }
    console.warn("[GoogleWorkspace] Request error:", err instanceof Error ? err.message : "unknown");
    throw new GoogleWorkspaceUnavailableError();
  }
}

export function formatSgtOffsetDatetime(dateStr: string, timeStr: string): string {
  const cleanDate = dateStr.trim();
  const cleanTime = timeStr.trim();
  const hhmmss = cleanTime.length === 5 ? `${cleanTime}:00` : cleanTime;
  return `${cleanDate}T${hhmmss}+08:00`;
}
