"use client";

import React, { useState } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CheckCircle2, ShieldAlert, Loader2, AlertCircle, Lock } from "lucide-react";

interface AuthorizeClientProps {
  oauthTxToken: string;
  clientName: string;
  scope: string;
  userName: string;
  userEmail: string;
  userRole: "admin" | "member" | "guest";
}

export function AuthorizeClient({
  oauthTxToken,
  clientName,
  scope,
  userName,
  userEmail,
  userRole,
}: AuthorizeClientProps) {
  const [submitting, setSubmitting] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function handleDecision(decision: "approve" | "deny") {
    setError(null);
    setSubmitting(decision);
    try {
      const res = await fetch("/api/oauth/consent", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ oauth_tx: oauthTxToken, decision }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        redirectUrl?: string;
        error?: string;
      };

      if (!res.ok || !data.redirectUrl) {
        setError(data.error || "Authorization failed. Please try again.");
        setSubmitting(null);
        return;
      }

      window.location.href = data.redirectUrl;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Network error during authorization.");
      setSubmitting(null);
    }
  }

  const scopeList = scope
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  return (
    <div className="border border-border bg-card p-6 sm:p-8">
      <div className="mb-6 border-b border-border pb-5">
        <p className="mb-1.5 font-mono text-xs uppercase tracking-[0.2em] text-subtle-foreground">
          MCP OAuth Connection
        </p>
        <h1 className="font-heading text-2xl font-bold tracking-tight text-foreground">
          Authorize {clientName}
        </h1>
        <p className="mt-1.5 text-sm text-muted-foreground">
          Connect your Collective Perspectives workspace account to{" "}
          <span className="font-medium text-foreground">{clientName}</span>.
        </p>
      </div>

      {/* Signed-in user identity */}
      <div className="mb-5 border border-border bg-secondary p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-mono uppercase tracking-[0.15em] text-subtle-foreground">
              Signed in as
            </p>
            <p className="mt-1 truncate font-medium text-foreground">{userName}</p>
            <p className="truncate text-xs text-muted-foreground">{userEmail}</p>
          </div>
          <Badge variant={userRole === "admin" ? "accent" : "outline"} className="uppercase">
            {userRole}
          </Badge>
        </div>
      </div>

      {/* Permissions summary */}
      <div className="mb-5 space-y-3">
        <p className="text-xs font-mono uppercase tracking-[0.15em] text-subtle-foreground">
          Access granted under your role
        </p>

        <ul className="space-y-2.5 text-sm text-foreground">
          <li className="flex items-start gap-2.5">
            <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-600" />
            <span>
              <strong>Projects & Tasks:</strong>{" "}
              {userRole === "admin"
                ? "Read, create, update, and manage all workspace projects and tasks."
                : "Read, create, and update only projects and tasks assigned to you."}
            </span>
          </li>
          {userRole === "admin" ? (
            <li className="flex items-start gap-2.5">
              <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-600" />
              <span>
                <strong>Sales, Clients & PWD Directory:</strong> Read, create, and update clients, pipeline deals/stages, and PWD artist records.
              </span>
            </li>
          ) : (
            <li className="flex items-start gap-2.5">
              <Lock className="mt-0.5 h-4 w-4 flex-shrink-0 text-muted-foreground" />
              <span className="text-muted-foreground">
                Sales pipeline, client revenue, and PWD directory remain restricted to admins.
              </span>
            </li>
          )}
          <li className="flex items-start gap-2.5">
            <CheckCircle2 className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-600" />
            <span>
              <strong>Google Workspace (Calendar, Sheets, Docs, Drive):</strong> Runs under your personal connected Google account when linked.
            </span>
          </li>
          <li className="flex items-start gap-2.5">
            <ShieldAlert className="mt-0.5 h-4 w-4 flex-shrink-0 text-brand" />
            <span>
              <strong>No Deletion Guarantee:</strong> Permanent delete actions are disabled across all tables.
            </span>
          </li>
        </ul>

        {scopeList.length > 0 && (
          <div className="pt-2">
            <p className="mb-1.5 text-xs text-subtle-foreground">Requested scopes:</p>
            <div className="flex flex-wrap gap-1.5">
              {scopeList.map((s) => (
                <code
                  key={s}
                  className="border border-border bg-secondary px-2 py-0.5 font-mono text-xs text-foreground"
                >
                  {s}
                </code>
              ))}
            </div>
          </div>
        )}
      </div>

      {error && (
        <div
          className="mb-5 flex items-start gap-2.5 border border-destructive/40 bg-accent px-3 py-2.5"
          role="alert"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0 text-destructive" />
          <p className="text-sm text-accent-foreground">{error}</p>
        </div>
      )}

      <div className="flex flex-col gap-3 sm:flex-row">
        <Button
          type="button"
          size="lg"
          className="flex-1"
          disabled={submitting !== null}
          onClick={() => handleDecision("approve")}
        >
          {submitting === "approve" ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              Authorizing…
            </>
          ) : (
            "Authorize & Connect"
          )}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="lg"
          disabled={submitting !== null}
          onClick={() => handleDecision("deny")}
        >
          {submitting === "deny" ? "Cancelling…" : "Cancel"}
        </Button>
      </div>
    </div>
  );
}
