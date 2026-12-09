"use client";

import React, { useState, useEffect, Suspense } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { getSupabase, isSupabaseConfigured } from "@/lib/supabase/client";
import { isAllowedWorkspaceEmail, isWorkspaceEmail } from "@/lib/supabase/email-policy";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ThemeToggle } from "@/components/theme-toggle";
import { Loader2, AlertCircle } from "lucide-react";

function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const error = searchParams.get("error");

  const [loading, setLoading] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [errorMessage, setErrorMessage] = useState<string | null>(() => {
    if (error === "deactivated") {
      return "This account has been deactivated. Please contact your administrator.";
    }
    if (error === "not-allowed") {
      return "That account is not registered in the team profiles. Only users registered in the system can sign in. Please contact your administrator.";
    }
    if (error === "oauth-failed" || error === "exchange-failed") {
      return "Google sign-in failed or was cancelled. Please try again.";
    }
    if (error === "no-email") {
      return "No email address was provided by Google. Please try again.";
    }
    return null;
  });

  const rawReturnTo = searchParams.get("returnTo");
  const returnTo =
    rawReturnTo && rawReturnTo.startsWith("/") && !rawReturnTo.startsWith("//") && rawReturnTo !== "/login"
      ? rawReturnTo
      : "/";

  async function checkUserAccountStatus(
    supabase: any,
    user: { id: string; email?: string | null; user_metadata?: any },
    accessToken?: string
  ): Promise<{ allowed: boolean; isDeleted: boolean; errorReason?: string }> {
    if (!user) return { allowed: false, isDeleted: false };
    const normalizedEmail = (user.email || "").trim().toLowerCase();

    // 1. Direct query against profiles table
    try {
      const { data: profile } = await supabase
        .from("profiles")
        .select("id, role, is_deleted, deleted_at")
        .or(`auth_user_id.eq.${user.id},email.ilike.${normalizedEmail}`)
        .maybeSingle();

      if (profile) {
        if (profile.is_deleted === true || profile.deleted_at !== null) {
          return {
            allowed: false,
            isDeleted: true,
            errorReason: "This account has been deactivated. Please contact your administrator.",
          };
        }
        return { allowed: true, isDeleted: false };
      }
    } catch (directErr) {
      console.warn("Direct profile query check failed:", directErr);
    }

    // 2. Server-side check via /api/auth/check-status (admin fallback bypasses any RLS constraints)
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }
      const res = await fetch("/api/auth/check-status", {
        method: "POST",
        headers,
        body: JSON.stringify({ email: normalizedEmail, userId: user.id }),
      });
      if (res.ok) {
        const result = await res.json();
        if (result.is_deleted) {
          return {
            allowed: false,
            isDeleted: true,
            errorReason: result.message || "This account has been deactivated. Please contact your administrator.",
          };
        }
        if (result.allowed) {
          return { allowed: true, isDeleted: false };
        }
        if (result.not_found) {
          return {
            allowed: false,
            isDeleted: false,
            errorReason:
              "That account is not registered in the team profiles. Only users registered in the system can sign in. Please contact your administrator.",
          };
        }
      }
    } catch (apiErr) {
      console.warn("API profile status check failed:", apiErr);
    }

    // 3. Fallback: role metadata / workspace domain check
    const role = user.user_metadata?.role as string | undefined;
    if (role === "admin" || role === "member" || role === "guest" || isWorkspaceEmail(user.email)) {
      return { allowed: true, isDeleted: false };
    }

    return {
      allowed: false,
      isDeleted: false,
      errorReason:
        "That account is not registered in the team profiles. Only users registered in the system can sign in. Please contact your administrator.",
    };
  }

  useEffect(() => {
    if (!isSupabaseConfigured) return;
    try {
      const supabase = getSupabase();

      // Check if the user is already authenticated
      supabase.auth.getSession().then(async ({ data: { session } }) => {
        if (!session?.user) return;
        const status = await checkUserAccountStatus(supabase, session.user, session.access_token);
        if (status.isDeleted) {
          await supabase.auth.signOut();
          setErrorMessage(status.errorReason || "This account has been deactivated. Please contact your administrator.");
          router.replace("/login?error=deactivated");
          return;
        }
        if (status.allowed) {
          window.location.href = returnTo;
        }
      });

      // Listen for auth state changes
      const {
        data: { subscription },
      } = supabase.auth.onAuthStateChange(async (event, session) => {
        if (event === "SIGNED_IN" && session?.user) {
          const status = await checkUserAccountStatus(supabase, session.user, session.access_token);
          if (status.isDeleted) {
            await supabase.auth.signOut();
            setErrorMessage(status.errorReason || "This account has been deactivated. Please contact your administrator.");
            router.replace("/login?error=deactivated");
            return;
          }
          if (status.allowed) {
            window.location.href = returnTo;
          } else {
            await supabase.auth.signOut();
            setErrorMessage(
              status.errorReason ||
                "That account is not registered in the team profiles. Only users registered in the system can sign in. Please contact your administrator."
            );
          }
        }
      });

      return () => {
        subscription.unsubscribe();
      };
    } catch (err) {
      console.warn("Auth initialization error:", err);
    }
  }, [returnTo, router]);

  async function handleGoogleSignIn() {
    setErrorMessage(null);
    setLoading(true);
    try {
      const supabase = getSupabase();
      const callbackUrl = new URL(`${window.location.origin}/auth/callback`);
      if (returnTo && returnTo !== "/") {
        callbackUrl.searchParams.set("next", returnTo);
      }
      const { error } = await supabase.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: callbackUrl.toString(),
        },
      });
      if (error) throw error;
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Google sign-in failed. Please try again."
      );
      setLoading(false);
    }
  }

  async function handleEmailSignIn(e: React.FormEvent) {
    e.preventDefault();
    setErrorMessage(null);
    setSigningIn(true);
    try {
      const supabase = getSupabase();
      const { data, error } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (error) throw error;
      if (!data.user) {
        throw new Error("Sign-in succeeded but user details were not received.");
      }

      // Check profiles.is_deleted after success login
      const status = await checkUserAccountStatus(supabase, data.user, data.session?.access_token);

      if (status.isDeleted) {
        await supabase.auth.signOut();
        setErrorMessage(
          status.errorReason || "This account has been deactivated. Please contact your administrator."
        );
        setSigningIn(false);
        router.replace("/login?error=deactivated");
        return;
      }

      if (!status.allowed) {
        await supabase.auth.signOut();
        setErrorMessage(
          status.errorReason ||
            "That account is not registered in the team profiles. Only users registered in the system can sign in. Please contact your administrator."
        );
        setSigningIn(false);
        return;
      }

      window.location.href = returnTo;
    } catch (err) {
      setErrorMessage(
        err instanceof Error ? err.message : "Sign-in failed. Please check your credentials and try again."
      );
      setSigningIn(false);
    }
  }

  if (!isSupabaseConfigured) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background px-6">
        <div className="fixed right-4 top-4 z-50">
          <ThemeToggle />
        </div>
        <div className="w-full max-w-md">
          <div className="mb-6 flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center bg-brand text-white" aria-hidden="true">
              <span className="font-heading text-lg font-bold">CP</span>
            </div>
            <div>
              <p className="font-heading text-base font-bold leading-tight">CP Platform</p>
              <p className="text-xs leading-tight text-subtle-foreground">Collective Perspectives</p>
            </div>
          </div>
          <div className="border border-border bg-card p-6">
            <div className="flex items-start gap-3">
              <AlertCircle className="mt-0.5 h-5 w-5 flex-shrink-0 text-brand" aria-hidden="true" />
              <div className="space-y-4">
                <h2 className="font-heading text-lg font-bold tracking-tight">Supabase is not configured yet</h2>
                <p className="text-sm leading-6 text-muted-foreground">
                  You can explore the full workspace in interactive demo mode, or connect Supabase with{" "}
                  <code className="rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-xs">NEXT_PUBLIC_SUPABASE_URL</code> and{" "}
                  <code className="rounded-sm bg-secondary px-1.5 py-0.5 font-mono text-xs">NEXT_PUBLIC_SUPABASE_ANON_KEY</code>.
                </p>
                <div className="pt-2">
                  <Button type="button" size="lg" className="w-full" onClick={() => router.push("/")}>
                    Enter Workspace (Demo Mode)
                  </Button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="grid min-h-screen bg-background lg:grid-cols-[1.1fr_1fr]">
      <div className="fixed right-4 top-4 z-50">
        <ThemeToggle />
      </div>
      {/* ── Brand panel ─────────────────────────────────────────── */}
      <div className="relative hidden overflow-hidden bg-sidebar text-white lg:flex lg:flex-col lg:justify-between lg:p-12">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center bg-brand text-white" aria-hidden="true">
            <span className="font-heading text-lg font-bold">CP</span>
          </div>
          <div>
            <p className="font-heading text-base font-bold leading-tight">CP Platform</p>
            <p className="text-xs leading-tight text-sidebar-foreground">Collective Perspectives</p>
          </div>
        </div>

        <div className="max-w-md">
          <p className="mb-4 font-mono text-xs uppercase tracking-[0.2em] text-sidebar-primary">Internal workspace</p>
          <h1 className="font-heading text-4xl font-bold leading-tight tracking-tight">
            Redefining Ability.
            <br />
            <span className="text-brand">Reimagining Possibility.</span>
          </h1>
          <p className="mt-4 text-sm leading-6 text-sidebar-foreground">
            A single operating source of truth: projects, tasks, revenue, delivery, reporting and team coordination all in one place.
          </p>
        </div>

        <div className="flex items-center gap-6 border-t border-white/10 pt-6 text-xs text-sidebar-foreground">
          <span>Projects</span>
          <span className="h-1 w-1 rounded-full bg-sidebar-foreground/40" />
          <span>Tasks</span>
          <span className="h-1 w-1 rounded-full bg-sidebar-foreground/40" />
          <span>Sales</span>
          <span className="h-1 w-1 rounded-full bg-sidebar-foreground/40" />
          <span>Reports</span>
        </div>
      </div>

      {/* ── Sign-in panel ──────────────────────────────────────── */}
      <div className="flex min-h-screen flex-col justify-center px-6 py-12 sm:px-12">
        <div className="mx-auto w-full max-w-sm">
          <div className="mb-8 flex items-center gap-3 lg:hidden">
            <div className="flex h-10 w-10 items-center justify-center bg-brand text-white" aria-hidden="true">
              <span className="font-heading text-lg font-bold">CP</span>
            </div>
            <div>
              <p className="font-heading text-base font-bold leading-tight">CP Platform</p>
              <p className="text-xs leading-tight text-subtle-foreground">Collective Perspectives</p>
            </div>
          </div>

          <div className="mb-6 border-b border-border pb-6">
            <h1 className="font-heading text-2xl font-bold tracking-tight text-foreground">
              Sign in to the workspace
            </h1>
            <p className="mt-1.5 text-sm text-muted-foreground">
              Use your @collectivep.com Google account to continue.
            </p>
          </div>

          {errorMessage && (
            <div className="mb-4 flex items-start gap-2.5 border border-destructive/40 bg-accent px-3 py-2.5" role="alert">
              <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-destructive" aria-hidden="true" />
              <p className="text-sm leading-5 text-accent-foreground">{errorMessage}</p>
            </div>
          )}

          <Button type="button" size="lg" className="w-full" onClick={handleGoogleSignIn} disabled={loading}>
            {loading ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                Redirecting to Google…
              </>
            ) : (
              <>
                <svg className="h-4 w-4" viewBox="0 0 24 24" aria-hidden="true">
                  <path fill="#4285F4" d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.27-4.74 3.27-8.1Z" />
                  <path fill="#34A853" d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23Z" />
                  <path fill="#FBBC05" d="M5.84 14.1c-.22-.66-.35-1.36-.35-2.1s.13-1.44.35-2.1V7.06H2.18A11 11 0 0 0 1 12c0 1.77.43 3.45 1.18 4.94l3.66-2.84Z" />
                  <path fill="#EA4335" d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52Z" />
                </svg>
                Continue with Google
              </>
            )}
          </Button>

          <div className="relative my-6">
            <div className="absolute inset-x-0 top-1/2 h-px bg-border" aria-hidden="true" />
            <span className="relative mx-auto block w-fit bg-background px-3 font-mono text-xs uppercase tracking-[0.2em] text-subtle-foreground">
              or
            </span>
          </div>

          <form onSubmit={handleEmailSignIn} className="space-y-4" aria-label="Sign in with email and password">
            <div>
              <label htmlFor="login-email" className="mb-1.5 block text-sm font-medium text-foreground">
                Workspace email
              </label>
              <Input
                id="login-email"
                type="email"
                autoComplete="username"
                placeholder="you@collectivep.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
              />
            </div>
            <div>
              <label htmlFor="login-password" className="mb-1.5 block text-sm font-medium text-foreground">
                Password
              </label>
              <Input
                id="login-password"
                type="password"
                autoComplete="current-password"
                placeholder="••••••••"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            <Button type="submit" size="lg" className="w-full" disabled={signingIn}>
              {signingIn ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  Signing in…
                </>
              ) : (
                "Sign in with email"
              )}
            </Button>
            <p className="text-xs leading-5 text-subtle-foreground">
              For admin and staff accounts provisioned with a password — no Google sign-in required.
            </p>
          </form>

          <div className="mt-6 border border-border bg-secondary px-4 py-3">
            <p className="text-xs leading-5 text-muted-foreground">
              Workspace access is limited to Collective Perspectives staff and partners with an{" "}
              <span className="font-mono font-medium text-foreground">@collectivep.com</span> email.
            </p>
          </div>

          <p className="mt-8 text-center text-xs leading-5 text-subtle-foreground">
            Internal workspace for Collective Perspectives.
            <br />
            Access is provisioned by your administrator.
          </p>
        </div>
      </div>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-background" />}>
      <LoginForm />
    </Suspense>
  );
}
