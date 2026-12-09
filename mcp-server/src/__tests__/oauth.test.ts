import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { createApp } from "../index.js";
import type { McpConfig } from "../config.js";
import { computePkceS256, signPayload } from "../oauth.js";

function makeTestConfig(): McpConfig {
  return {
    port: 3002,
    host: "127.0.0.1",
    mcpPublicUrl: "https://cockpit-stg-mcp.collectivep.com",
    cockpitAppUrl: "https://cockpit-stg.collectivep.com",
    oauthSharedSecret: "test-shared-secret-32-chars-minimum-key",
    jwtSecret: "test-jwt-secret-32-chars-minimum-key",
    supabaseUrl: null,
    supabaseServiceRoleKey: null,
    corsAllowedOrigins: new Set([
      "https://chatgpt.com",
      "https://cockpit-stg.collectivep.com",
    ]),
  };
}

async function withTestServer(
  fn: (baseUrl: string, config: McpConfig) => Promise<void>
) {
  const config = makeTestConfig();
  const app = createApp(config);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Expected numeric port");
  }
  const baseUrl = `http://127.0.0.1:${address.port}`;
  try {
    await fn(baseUrl, config);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("MCP OAuth 2.1 + PKCE + Cockpit Login Flow", () => {
  it("returns 401 with RFC 9728 WWW-Authenticate on unauthenticated /mcp", async () => {
    await withTestServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      });

      expect(res.status).toBe(401);
      const wwwAuth = res.headers.get("www-authenticate");
      expect(wwwAuth).toContain("Bearer");
      expect(wwwAuth).toContain(
        "https://cockpit-stg-mcp.collectivep.com/.well-known/oauth-protected-resource"
      );
    });
  });

  it("exposes protected resource and authorization server metadata", async () => {
    await withTestServer(async (baseUrl) => {
      const pr = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
      expect(pr.status).toBe(200);
      const prJson = (await pr.json()) as Record<string, unknown>;
      expect(prJson.resource).toBe("https://cockpit-stg-mcp.collectivep.com");
      expect(prJson.authorization_servers).toEqual([
        "https://cockpit-stg-mcp.collectivep.com",
      ]);

      const asMeta = await fetch(`${baseUrl}/.well-known/oauth-authorization-server`);
      expect(asMeta.status).toBe(200);
      const asJson = (await asMeta.json()) as Record<string, unknown>;
      expect(asJson.authorization_endpoint).toBe(
        "https://cockpit-stg-mcp.collectivep.com/oauth/authorize"
      );
      expect(asJson.token_endpoint).toBe(
        "https://cockpit-stg-mcp.collectivep.com/oauth/token"
      );
      expect(asJson.registration_endpoint).toBe(
        "https://cockpit-stg-mcp.collectivep.com/oauth/register"
      );
      expect(asJson.code_challenge_methods_supported).toEqual(["S256"]);
    });
  });

  it("rejects unsafe redirect URIs during dynamic client registration", async () => {
    await withTestServer(async (baseUrl) => {
      const res = await fetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Evil Client",
          redirect_uris: ["javascript:alert(1)"],
        }),
      });
      expect(res.status).toBe(400);
    });
  });

  it("completes full DCR -> Cockpit authorize -> callback -> PKCE token -> /mcp tools/list", async () => {
    await withTestServer(async (baseUrl, config) => {
      // 1. Dynamic client registration
      const regRes = await fetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT",
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
        }),
      });
      expect(regRes.status).toBe(201);
      const client = (await regRes.json()) as { client_id: string };
      expect(client.client_id.startsWith("cp_mcp_")).toBe(true);

      // 2. PKCE challenge
      const codeVerifier = crypto.randomBytes(32).toString("base64url");
      const codeChallenge = computePkceS256(codeVerifier);

      // 3. /oauth/authorize redirects to Cockpit /oauth/authorize?mcp_req=...
      const authUrl = new URL(`${baseUrl}/oauth/authorize`);
      authUrl.searchParams.set("response_type", "code");
      authUrl.searchParams.set("client_id", client.client_id);
      authUrl.searchParams.set(
        "redirect_uri",
        "https://chatgpt.com/connector_platform_oauth_redirect"
      );
      authUrl.searchParams.set("code_challenge", codeChallenge);
      authUrl.searchParams.set("code_challenge_method", "S256");
      authUrl.searchParams.set("state", "xyz-state-123");

      const authRes = await fetch(authUrl, { redirect: "manual" });
      expect(authRes.status).toBe(302);
      const cockpitRedirect = new URL(authRes.headers.get("location")!);
      expect(cockpitRedirect.origin).toBe("https://cockpit-stg.collectivep.com");
      expect(cockpitRedirect.pathname).toBe("/oauth/authorize");
      expect(cockpitRedirect.searchParams.get("mcp_req")).toBeTruthy();

      // 4. Simulate Cockpit /api/oauth/consent issuing signed mcp_grant
      const nowSec = Math.floor(Date.now() / 1000);
      const mcpGrant = signPayload(
        {
          profile_id: "11111111-1111-4111-8111-111111111111",
          auth_user_id: "22222222-2222-4222-8222-222222222222",
          email: "sarah@collectivep.com",
          name: "Sarah Lee",
          role: "admin",
          client_id: client.client_id.split(".")[0].replace("cp_mcp_", ""),
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          code_challenge: codeChallenge,
          code_challenge_method: "S256",
          state: "xyz-state-123",
          scope: "mcp:tools offline_access",
          nonce: "n1",
          iat: nowSec,
          exp: nowSec + 180,
        },
        config.oauthSharedSecret!
      );

      const cbRes = await fetch(
        `${baseUrl}/oauth/cockpit-callback?mcp_grant=${encodeURIComponent(mcpGrant)}`,
        { redirect: "manual" }
      );
      expect(cbRes.status).toBe(302);
      const chatgptRedirect = new URL(cbRes.headers.get("location")!);
      expect(chatgptRedirect.origin).toBe("https://chatgpt.com");
      const code = chatgptRedirect.searchParams.get("code");
      expect(code).toBeTruthy();
      expect(chatgptRedirect.searchParams.get("state")).toBe("xyz-state-123");

      // 5. Reject wrong PKCE verifier
      const badTokenRes = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code!,
          code_verifier: "wrong-verifier-that-is-over-43-characters-long-123456",
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        }),
      });
      expect(badTokenRes.status).toBe(400);

      // 6. Exchange with valid PKCE verifier
      const tokenRes = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code!,
          code_verifier: codeVerifier,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
        }),
      });
      expect(tokenRes.status).toBe(200);
      const tokens = (await tokenRes.json()) as {
        access_token: string;
        refresh_token: string;
        token_type: string;
      };
      expect(tokens.token_type).toBe("Bearer");
      expect(tokens.access_token).toBeTruthy();

      // 7. Code cannot be replayed
      const replayRes = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code!,
          code_verifier: codeVerifier,
        }),
      });
      expect(replayRes.status).toBe(400);

      // 8. Refresh token works
      const refreshRes = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
        }),
      });
      expect(refreshRes.status).toBe(200);

      // 9. Call /mcp tools/list with Bearer token and verify NO DELETE tools exist
      const mcpRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {},
        }),
      });
      expect(mcpRes.status).toBe(200);
      const bodyText = await mcpRes.text();
      expect(bodyText).toContain("list_pwds");
      expect(bodyText).toContain("get_closed_sales_summary");
      expect(bodyText).toContain("google_calendar_create_event");
      expect(bodyText).not.toContain("delete_pwd");
      expect(bodyText).not.toContain("delete_task");
      expect(bodyText).not.toContain("delete_project");
    });
  });
});
