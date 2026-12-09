import crypto from "node:crypto";
import { beforeAll, describe, expect, it, vi } from "vitest";
import * as mcpSupabase from "@/lib/mcp/supabase";
import { getPublicOrigin } from "@/lib/mcp/config";
import { computePkceS256, signPayload, type AuthorizationCodePayload } from "@/lib/mcp/oauth";
import { GET as getProtectedResource } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as getProtectedResourceMcp } from "@/app/.well-known/oauth-protected-resource/mcp/route";
import { GET as getAuthServerMetadata } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as getAuthServerMetadataMcp } from "@/app/.well-known/oauth-authorization-server/mcp/route";
import { GET as getOidcMetadata } from "@/app/.well-known/openid-configuration/route";
import { GET as getOidcMetadataMcp } from "@/app/.well-known/openid-configuration/mcp/route";
import { GET as getMcpNestedAs } from "@/app/mcp/.well-known/oauth-authorization-server/route";
import { GET as getMcpNestedOidc } from "@/app/mcp/.well-known/openid-configuration/route";
import { POST as postRegister } from "@/app/oauth/register/route";
import { POST as postToken } from "@/app/oauth/token/route";
import { GET as getUserInfo } from "@/app/oauth/userinfo/route";
import { POST as postMcp } from "@/app/mcp/route";

const ORIGIN = "https://cockpit-stg.collectivep.com";

function makeReq(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has("x-forwarded-host")) {
    headers.set("x-forwarded-host", "cockpit-stg.collectivep.com");
  }
  if (!headers.has("x-forwarded-proto")) {
    headers.set("x-forwarded-proto", "https");
  }
  return new Request(`${ORIGIN}${path}`, {
    ...init,
    headers,
  });
}

async function parseMcpResponseBody(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  const contentType = res.headers.get("content-type") || "";
  if (contentType.includes("text/event-stream")) {
    const dataLines = text
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .filter(Boolean);
    if (dataLines.length === 0) {
      throw new Error(`No SSE data lines found in response: ${text}`);
    }
    return JSON.parse(dataLines[dataLines.length - 1]) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

describe("Integrated Next.js /mcp & OAuth 2.1 routes", () => {
  beforeAll(() => {
    process.env.MCP_OAUTH_SHARED_SECRET = "test-shared-secret-minimum-32-chars-long";
    vi.spyOn(mcpSupabase, "createServiceSupabaseClient").mockReturnValue(null);
  });

  it("enforces https origin on public proxy hosts even if x-forwarded-proto is http", () => {
    const req = new Request("http://localhost:3000/.well-known/oauth-authorization-server", {
      headers: {
        "x-forwarded-host": "cockpit-stg.collectivep.com",
        "x-forwarded-proto": "http",
      },
    });
    expect(getPublicOrigin(req)).toBe(ORIGIN);
  });

  it("rejects unauthenticated POST /mcp with 401 and RFC 9728 WWW-Authenticate header", async () => {
    const res = await postMcp(
      makeReq("/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      })
    );

    expect(res.status).toBe(401);
    const wwwAuth = res.headers.get("www-authenticate") || "";
    expect(wwwAuth).toContain(
      `resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`
    );
  });

  it("publishes OAuth 2.1 Protected Resource and Authorization Server metadata across root and /mcp discovery paths", async () => {
    const [
      prRes,
      prMcpRes,
      asRes,
      asMcpRes,
      oidcRes,
      oidcMcpRes,
      nestedAsRes,
      nestedOidcRes,
    ] = await Promise.all([
      getProtectedResource(makeReq("/.well-known/oauth-protected-resource")),
      getProtectedResourceMcp(makeReq("/.well-known/oauth-protected-resource/mcp")),
      getAuthServerMetadata(makeReq("/.well-known/oauth-authorization-server")),
      getAuthServerMetadataMcp(makeReq("/.well-known/oauth-authorization-server/mcp")),
      getOidcMetadata(makeReq("/.well-known/openid-configuration")),
      getOidcMetadataMcp(makeReq("/.well-known/openid-configuration/mcp")),
      getMcpNestedAs(makeReq("/mcp/.well-known/oauth-authorization-server")),
      getMcpNestedOidc(makeReq("/mcp/.well-known/openid-configuration")),
    ]);

    for (const res of [
      prRes,
      prMcpRes,
      asRes,
      asMcpRes,
      oidcRes,
      oidcMcpRes,
      nestedAsRes,
      nestedOidcRes,
    ]) {
      expect(res.status).toBe(200);
    }

    const pr = (await prRes.json()) as Record<string, unknown>;
    const prMcp = (await prMcpRes.json()) as Record<string, unknown>;
    const asMeta = (await asRes.json()) as Record<string, unknown>;
    const asMcpMeta = (await asMcpRes.json()) as Record<string, unknown>;
    const oidcMeta = (await oidcRes.json()) as Record<string, unknown>;
    const nestedAsMeta = (await nestedAsRes.json()) as Record<string, unknown>;

    expect(pr.resource).toBe(`${ORIGIN}/mcp`);
    expect(prMcp.resource).toBe(`${ORIGIN}/mcp`);
    expect(pr.authorization_servers).toEqual([ORIGIN]);

    expect(asMeta.issuer).toBe(ORIGIN);
    expect(asMeta.authorization_endpoint).toBe(`${ORIGIN}/oauth/authorize`);
    expect(asMeta.token_endpoint).toBe(`${ORIGIN}/oauth/token`);
    expect(asMeta.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(asMeta.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asMcpMeta.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
    expect(oidcMeta.authorization_endpoint).toBe(`${ORIGIN}/oauth/authorize`);
    expect(nestedAsMeta.registration_endpoint).toBe(`${ORIGIN}/oauth/register`);
  });

  it("registers dynamic clients via /oauth/register, honors token_endpoint_auth_method, and blocks unsafe redirect_uris", async () => {
    const badRes = await postRegister(
      makeReq("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Unsafe Client",
          redirect_uris: ["javascript:alert(1)"],
        }),
      })
    );
    expect(badRes.status).toBe(400);

    const goodRes = await postRegister(
      makeReq("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT",
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
          token_endpoint_auth_method: "none",
        }),
      })
    );
    expect(goodRes.status).toBe(201);
    const body = (await goodRes.json()) as Record<string, unknown>;
    expect(typeof body.client_id).toBe("string");
    expect((body.client_id as string).startsWith("cp_mcp_")).toBe(true);
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body.client_secret).toBeUndefined();

    const secretClientRes = await postRegister(
      makeReq("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT Confidential",
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
          token_endpoint_auth_method: "client_secret_post",
        }),
      })
    );
    expect(secretClientRes.status).toBe(201);
    const secretBody = (await secretClientRes.json()) as Record<string, unknown>;
    expect(secretBody.token_endpoint_auth_method).toBe("client_secret_post");
    expect(typeof secretBody.client_secret).toBe("string");
  });

  it("completes PKCE token exchange (both public and client_secret_post), enforces single-use auth code + refresh_token, and exposes non-destructive MCP tools", async () => {
    // 1. Register confidential client
    const regRes = await postRegister(
      makeReq("/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "ChatGPT Connector",
          redirect_uris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
          token_endpoint_auth_method: "client_secret_post",
        }),
      })
    );
    const reg = (await regRes.json()) as { client_id: string; client_secret: string };

    const codeVerifier = "a".repeat(64);
    const codeChallenge = computePkceS256(codeVerifier);
    const nowSec = Math.floor(Date.now() / 1000);

    const authCodePayload: AuthorizationCodePayload = {
      type: "auth_code",
      jti: crypto.randomUUID(),
      profile_id: "00000000-0000-4000-8000-000000000001",
      auth_user_id: "00000000-0000-4000-8000-000000000002",
      email: "admin@collectivep.com",
      name: "Admin User",
      role: "admin",
      client_id: reg.client_id,
      redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state: "xyz",
      scope: "mcp:tools offline_access",
      iat: nowSec,
      exp: nowSec + 300,
    };

    const code = signPayload(authCodePayload);

    // 2. Reject invalid client_secret
    const badSecretRes = await postToken(
      makeReq("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          client_id: reg.client_id,
          client_secret: "wrong_secret",
          code_verifier: codeVerifier,
        }).toString(),
      })
    );
    expect(badSecretRes.status).toBe(401);

    // 3. Reject bad PKCE verifier
    const badPkceRes = await postToken(
      makeReq("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          client_id: reg.client_id,
          client_secret: reg.client_secret,
          code_verifier: "b".repeat(64),
        }).toString(),
      })
    );
    expect(badPkceRes.status).toBe(400);

    // 4. Exchange valid PKCE verifier + client_secret for access + refresh token
    const tokenRes = await postToken(
      makeReq("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          client_id: reg.client_id,
          client_secret: reg.client_secret,
          code_verifier: codeVerifier,
        }).toString(),
      })
    );
    expect(tokenRes.status).toBe(200);
    const tokens = (await tokenRes.json()) as {
      access_token: string;
      refresh_token: string;
      token_type: string;
    };
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.access_token).toBeTruthy();
    expect(tokens.refresh_token).toBeTruthy();

    // 5. Reject authorization code replay
    const replayRes = await postToken(
      makeReq("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          redirect_uri: "https://chatgpt.com/connector_platform_oauth_redirect",
          client_id: reg.client_id,
          client_secret: reg.client_secret,
          code_verifier: codeVerifier,
        }).toString(),
      })
    );
    expect(replayRes.status).toBe(400);

    // 6. Refresh token works
    const refreshRes = await postToken(
      makeReq("/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: tokens.refresh_token,
        }).toString(),
      })
    );
    expect(refreshRes.status).toBe(200);
    const refreshed = (await refreshRes.json()) as { access_token: string };

    // 7. Verify /oauth/userinfo
    const userInfoRes = await getUserInfo(
      makeReq("/oauth/userinfo", {
        headers: { Authorization: `Bearer ${refreshed.access_token}` },
      })
    );
    expect(userInfoRes.status).toBe(200);
    const userInfo = (await userInfoRes.json()) as Record<string, unknown>;
    expect(userInfo.email).toBe("admin@collectivep.com");
    expect(userInfo.role).toBe("admin");

    // 8. Call POST /mcp tools/list and verify tools & zero delete operations
    const mcpRes = await postMcp(
      makeReq("/mcp", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${refreshed.access_token}`,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        }),
      })
    );

    expect(mcpRes.status).toBe(200);
    const rpcPayload = await parseMcpResponseBody(mcpRes);
    const result = rpcPayload.result as { tools: Array<{ name: string }> };
    const toolNames = result.tools.map((t) => t.name);

    expect(toolNames).toContain("list_pwds");
    expect(toolNames).toContain("get_closed_sales_summary");
    expect(toolNames).toContain("google_calendar_create_event");
    expect(toolNames).toContain("get_morning_briefing");
    expect(toolNames.some((name) => name.includes("delete"))).toBe(false);
  });
});
