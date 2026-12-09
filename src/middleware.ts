import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";
import { isWorkspaceEmail } from "@/lib/supabase/email-policy";

function isLocalHost(host: string): boolean {
  const lower = host.toLowerCase();
  return (
    lower.startsWith("localhost") ||
    lower.startsWith("127.0.0.1") ||
    lower.startsWith("0.0.0.0") ||
    lower.startsWith("[::1]")
  );
}

function getPublicOrigin(request: NextRequest): string {
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  if (forwardedHost && !isLocalHost(forwardedHost)) {
    return `https://${forwardedHost}`;
  }

  const host = request.headers.get("host")?.trim();
  if (host && !isLocalHost(host)) {
    return `https://${host}`;
  }

  if (process.env.NEXT_PUBLIC_APP_URL) {
    return process.env.NEXT_PUBLIC_APP_URL.replace(/\/$/, "");
  }

  return request.nextUrl.origin;
}

export async function middleware(request: NextRequest) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  // Not configured yet — pass through so the app can render a setup notice.
  if (!url || !anonKey) {
    return NextResponse.next({ request });
  }

  const { pathname } = request.nextUrl;
  const isAuthRoute = pathname === "/login" || pathname.startsWith("/auth");
  const isApiRoute = pathname.startsWith("/api");
  const isMcpOrOAuthProtocolRoute =
    pathname === "/mcp" ||
    pathname.startsWith("/mcp/") ||
    pathname.startsWith("/.well-known/") ||
    pathname === "/oauth/register" ||
    pathname === "/oauth/token" ||
    pathname === "/oauth/userinfo";
  const origin = getPublicOrigin(request);

  // API, MCP, and machine-to-machine OAuth endpoints handle their own Bearer/OAuth auth
  if (isApiRoute || isMcpOrOAuthProtocolRoute) {
    return NextResponse.next({ request });
  }

  let supabaseResponse = NextResponse.next({ request });

  const supabase = createServerClient(url, anonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        supabaseResponse = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options)
        );
      },
    },
  });

  // Refreshing the session is important: it keeps the auth cookie valid even
  // when the access token expires.
  const {
    data: { user },
  } = await supabase.auth.getUser();

  // Workspace policy: Accounts must have an active profile in public.profiles.
  // Deactivated accounts (is_deleted === true or deleted_at !== null) are forced to sign out.
  let userRole = user?.user_metadata?.role as string | undefined;
  if (user && user.email) {
    const normalizedEmail = user.email.trim().toLowerCase();

    // Query profiles for the current user
    const { data: profile } = await supabase
      .from("profiles")
      .select("id, role, is_deleted, deleted_at")
      .or(`auth_user_id.eq.${user.id},email.ilike.${normalizedEmail}`)
      .maybeSingle();

    if (profile) {
      // If profile is soft-deleted / deactivated, force logout immediately
      if (profile.is_deleted === true || profile.deleted_at !== null) {
        try {
          await supabase.auth.signOut();
        } catch {
          // Proceed with the redirect even if the revocation call fails.
        }
        const loginUrl = new URL("/login?error=deactivated", origin);
        const redirect = NextResponse.redirect(loginUrl);
        for (const cookie of supabaseResponse.cookies.getAll()) {
          redirect.cookies.set(cookie);
        }
        return redirect;
      }

      userRole = profile.role;
    } else {
      // Profile not found in database profiles table — verify workspace domain / role
      const isWorkspace = isWorkspaceEmail(user.email);
      const hasValidRole = userRole === "admin" || userRole === "member" || userRole === "guest";

      if (!isWorkspace && !hasValidRole) {
        try {
          await supabase.auth.signOut();
        } catch {
          // Proceed with the redirect even if the revocation call fails.
        }
        const loginUrl = new URL("/login?error=not-allowed", origin);
        const redirect = NextResponse.redirect(loginUrl);
        for (const cookie of supabaseResponse.cookies.getAll()) {
          redirect.cookies.set(cookie);
        }
        return redirect;
      }
    }
  }

  // Admin-only route guard: /users, /reports, /sales, /pipelines are restricted from members & guests
  const isAdminOnlyRoute =
    pathname === "/users" ||
    pathname.startsWith("/users/") ||
    pathname === "/reports" ||
    pathname.startsWith("/reports/") ||
    pathname === "/sales" ||
    pathname.startsWith("/sales/") ||
    pathname === "/pipelines" ||
    pathname.startsWith("/pipelines/");

  if (user && isAdminOnlyRoute && userRole && userRole !== "admin") {
    return NextResponse.redirect(new URL("/", origin));
  }

  // Signed out users can only reach auth routes.
  if (!user && !isAuthRoute) {
    const loginUrl = new URL("/login", origin);
    const fullPath = `${pathname}${request.nextUrl.search}`;
    if (fullPath !== "/") {
      loginUrl.searchParams.set("returnTo", fullPath);
    }
    return NextResponse.redirect(loginUrl);
  }

  // Signed in users are bounced away from the login page.
  if (user && isAuthRoute) {
    return NextResponse.redirect(new URL("/", origin));
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    // Run on everything except Next internals and static assets.
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
