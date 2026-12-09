import crypto from "node:crypto";
import express, { type Request, type Response, type NextFunction } from "express";
import cors from "cors";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { loadConfig, type McpConfig } from "./config.js";
import { createServiceSupabaseClient } from "./supabase.js";
import { createCpMcpServer } from "./mcp.js";
import {
  getAuthorizationServerMetadata,
  getProtectedResourceMetadata,
  issueAccessAndRefreshTokens,
  markAuthCodeConsumed,
  registerDynamicClient,
  resolveRegisteredClient,
  signPayload,
  verifyBearerAndLoadProfile,
  verifyJwt,
  verifyPkceS256,
  verifySignedPayload,
  type AuthorizationCodePayload,
  type CpRole,
  type McpOAuthGrantPayload,
  type McpOAuthRequestPayload,
} from "./oauth.js";

type AuthedRequest = Request & { auth?: AuthInfo };

export function createApp(config: McpConfig = loadConfig()) {
  const app = express();
  app.set("trust proxy", 1);

  const supabase = createServiceSupabaseClient(config);

  app.use(
    cors({
      origin(origin, callback) {
        // Allow server-to-server requests (ChatGPT backend) or explicitly allowlisted origins
        if (!origin) {
          callback(null, true);
          return;
        }
        const normalized = origin.replace(/\/+$/, "");
        if (config.corsAllowedOrigins.has(normalized)) {
          callback(null, true);
          return;
        }
        callback(null, false);
      },
      methods: ["GET", "POST", "DELETE", "OPTIONS"],
      allowedHeaders: [
        "Content-Type",
        "Authorization",
        "Accept",
        "Mcp-Session-Id",
        "MCP-Protocol-Version",
        "Last-Event-ID",
      ],
      exposedHeaders: ["Mcp-Session-Id", "WWW-Authenticate"],
      maxAge: 86400,
    })
  );

  app.use(express.json({ limit: "2mb" }));
  app.use(express.urlencoded({ extended: false }));

  // ── Health check ────────────────────────────────────────────────────────────
  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      service: "cp-mcp-server",
      port: config.port,
      publicUrl: config.mcpPublicUrl,
      cockpitUrl: config.cockpitAppUrl,
      supabaseConfigured: Boolean(supabase),
      oauthBridgeConfigured: Boolean(config.oauthSharedSecret),
    });
  });

  // ── RFC 9728 Protected Resource Metadata ────────────────────────────────────
  const protectedResourceHandler = (_req: Request, res: Response) => {
    res.json(getProtectedResourceMetadata(config));
  };
  app.get("/.well-known/oauth-protected-resource", protectedResourceHandler);
  app.get("/.well-known/oauth-protected-resource/mcp", protectedResourceHandler);

  // ── RFC 8414 Authorization Server Metadata ──────────────────────────────────
  const authServerMetadataHandler = (_req: Request, res: Response) => {
    res.json(getAuthorizationServerMetadata(config));
  };
  app.get("/.well-known/oauth-authorization-server", authServerMetadataHandler);
  app.get("/.well-known/openid-configuration", authServerMetadataHandler);

  // ── RFC 7591 Dynamic Client Registration ────────────────────────────────────
  app.post("/oauth/register", (req, res) => {
    if (!config.oauthSharedSecret) {
      res.status(500).json({
        error: "server_error",
        error_description: "MCP_OAUTH_SHARED_SECRET is not configured on the MCP server.",
      });
      return;
    }

    const result = registerDynamicClient(req.body || {}, config.oauthSharedSecret);
    if (!result.ok) {
      res.status(400).json({
        error: "invalid_client_metadata",
        error_description: result.error,
      });
      return;
    }

    res.status(201).json({
      client_id: result.client_id,
      client_name: result.client_name,
      redirect_uris: result.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_id_issued_at: result.client_id_issued_at,
    });
  });

  // ── OAuth 2.1 Authorization Endpoint (delegates login to Cockpit) ───────────
  app.get("/oauth/authorize", (req, res) => {
    if (!config.oauthSharedSecret) {
      res.status(500).send("MCP_OAUTH_SHARED_SECRET is not configured on this server.");
      return;
    }

    const responseType = String(req.query.response_type || "");
    const clientId = String(req.query.client_id || "");
    const redirectUri = String(req.query.redirect_uri || "");
    const codeChallenge = String(req.query.code_challenge || "");
    const codeChallengeMethod = String(req.query.code_challenge_method || "S256");
    const state = String(req.query.state || "");
    const scope = String(req.query.scope || "mcp:tools offline_access");

    if (responseType !== "code") {
      res.status(400).json({ error: "unsupported_response_type" });
      return;
    }

    const client = resolveRegisteredClient(clientId, config.oauthSharedSecret);
    if (!client) {
      res.status(400).json({ error: "invalid_client", error_description: "Unknown or invalid client_id" });
      return;
    }

    if (!redirectUri || !client.redirect_uris.includes(redirectUri)) {
      res.status(400).json({
        error: "invalid_request",
        error_description: "redirect_uri does not match registered client redirect_uris",
      });
      return;
    }

    if (!codeChallenge || codeChallengeMethod !== "S256") {
      res.status(400).json({
        error: "invalid_request",
        error_description: "PKCE code_challenge with S256 is required",
      });
      return;
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const requestPayload: McpOAuthRequestPayload = {
      client_id: client.client_id,
      client_name: client.client_name,
      redirect_uri: redirectUri,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      state,
      scope,
      callback_url: `${config.mcpPublicUrl}/oauth/cockpit-callback`,
      nonce: crypto.randomBytes(16).toString("hex"),
      iat: nowSec,
      exp: nowSec + 600, // 10 minutes to finish Cockpit login & consent
    };

    const mcpReqToken = signPayload(requestPayload, config.oauthSharedSecret);
    const cockpitAuthorizeUrl = new URL(`${config.cockpitAppUrl}/oauth/authorize`);
    cockpitAuthorizeUrl.searchParams.set("mcp_req", mcpReqToken);

    res.redirect(302, cockpitAuthorizeUrl.toString());
  });

  // ── Cockpit Login Callback -> Issues OAuth Authorization Code to ChatGPT ────
  app.get("/oauth/cockpit-callback", (req, res) => {
    if (!config.oauthSharedSecret) {
      res.status(500).send("MCP_OAUTH_SHARED_SECRET is not configured on this server.");
      return;
    }

    const oauthError = typeof req.query.error === "string" ? req.query.error : "";
    if (oauthError) {
      const redirectUri = typeof req.query.redirect_uri === "string" ? req.query.redirect_uri : "";
      const state = typeof req.query.state === "string" ? req.query.state : "";
      if (redirectUri) {
        const back = new URL(redirectUri);
        back.searchParams.set("error", oauthError);
        if (state) back.searchParams.set("state", state);
        res.redirect(302, back.toString());
        return;
      }
      res.status(400).json({ error: oauthError });
      return;
    }

    const mcpGrant = typeof req.query.mcp_grant === "string" ? req.query.mcp_grant : "";
    const verified = verifySignedPayload<McpOAuthGrantPayload>(
      mcpGrant,
      config.oauthSharedSecret
    );
    if (!verified.valid) {
      res.status(400).json({
        error: "invalid_grant",
        error_description: verified.error,
      });
      return;
    }

    const grant = verified.payload;
    const nowSec = Math.floor(Date.now() / 1000);
    const codePayload: AuthorizationCodePayload = {
      type: "auth_code",
      jti: crypto.randomUUID(),
      profile_id: grant.profile_id,
      auth_user_id: grant.auth_user_id,
      email: grant.email,
      name: grant.name,
      role: grant.role,
      client_id: grant.client_id,
      redirect_uri: grant.redirect_uri,
      code_challenge: grant.code_challenge,
      code_challenge_method: "S256",
      scope: grant.scope,
      iat: nowSec,
      exp: nowSec + 300, // 5-minute code lifetime
    };

    const code = signPayload(codePayload, config.oauthSharedSecret);
    const target = new URL(grant.redirect_uri);
    target.searchParams.set("code", code);
    if (grant.state) {
      target.searchParams.set("state", grant.state);
    }

    res.redirect(302, target.toString());
  });

  // ── OAuth 2.1 Token Endpoint ────────────────────────────────────────────────
  app.post("/oauth/token", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Pragma", "no-cache");

    const grantType = String(req.body?.grant_type || "");

    if (grantType === "authorization_code") {
      if (!config.oauthSharedSecret) {
        res.status(500).json({ error: "server_error" });
        return;
      }
      const code = String(req.body?.code || "");
      const codeVerifier = String(req.body?.code_verifier || "");
      const redirectUri = String(req.body?.redirect_uri || "");
      const clientId = String(req.body?.client_id || "");

      const verified = verifySignedPayload<AuthorizationCodePayload>(
        code,
        config.oauthSharedSecret
      );
      if (!verified.valid || verified.payload.type !== "auth_code") {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Authorization code is invalid or expired.",
        });
        return;
      }

      const payload = verified.payload;
      if (redirectUri && redirectUri !== payload.redirect_uri) {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "redirect_uri mismatch.",
        });
        return;
      }

      if (clientId) {
        const resolved = resolveRegisteredClient(clientId, config.oauthSharedSecret);
        if (!resolved || resolved.client_id !== payload.client_id) {
          res.status(400).json({
            error: "invalid_client",
            error_description: "client_id mismatch.",
          });
          return;
        }
      }

      if (!verifyPkceS256(codeVerifier, payload.code_challenge)) {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "PKCE code_verifier verification failed.",
        });
        return;
      }

      if (!markAuthCodeConsumed(payload.jti, payload.exp)) {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Authorization code has already been used.",
        });
        return;
      }

      const tokens = issueAccessAndRefreshTokens(
        {
          profile_id: payload.profile_id,
          email: payload.email,
          name: payload.name,
          role: payload.role,
          client_id: payload.client_id,
          scope: payload.scope,
        },
        config
      );
      res.json(tokens);
      return;
    }

    if (grantType === "refresh_token") {
      const refreshToken = String(req.body?.refresh_token || "");
      const verified = verifyJwt(refreshToken, config.jwtSecret);
      if (!verified.valid || verified.payload.token_use !== "refresh") {
        res.status(400).json({
          error: "invalid_grant",
          error_description: "Refresh token is invalid or expired.",
        });
        return;
      }

      const claims = verified.payload;
      let role: CpRole = claims.role;
      let name = claims.name;
      let email = claims.email;

      if (supabase) {
        const { data: profileRow, error } = await supabase
          .from("profiles")
          .select("id, email, name, role, is_deleted, deleted_at")
          .eq("id", claims.sub)
          .maybeSingle();

        if (
          error ||
          !profileRow ||
          profileRow.is_deleted === true ||
          profileRow.deleted_at !== null
        ) {
          res.status(400).json({
            error: "invalid_grant",
            error_description: "Account is no longer active.",
          });
          return;
        }
        role =
          profileRow.role === "admin"
            ? "admin"
            : profileRow.role === "member"
            ? "member"
            : "guest";
        name = profileRow.name || name;
        email = profileRow.email || email;
      }

      const tokens = issueAccessAndRefreshTokens(
        {
          profile_id: claims.sub,
          email,
          name,
          role,
          client_id: claims.client_id,
          scope: claims.scope,
        },
        config
      );
      res.json(tokens);
      return;
    }

    res.status(400).json({
      error: "unsupported_grant_type",
      error_description: "Supported grant_types: authorization_code, refresh_token",
    });
  });

  // ── Bearer Auth Middleware ──────────────────────────────────────────────────
  async function requireBearerAuth(
    req: AuthedRequest,
    res: Response,
    next: NextFunction
  ): Promise<void> {
    const authRes = await verifyBearerAndLoadProfile(
      req.headers.authorization,
      config,
      supabase
    );
    if (!authRes.ok) {
      res.setHeader(
        "WWW-Authenticate",
        `Bearer resource_metadata="${config.mcpPublicUrl}/.well-known/oauth-protected-resource", scope="mcp:tools"`
      );
      res.status(401).json({
        error: "unauthorized",
        error_description: authRes.error,
      });
      return;
    }
    req.auth = authRes.authInfo;
    next();
  }

  app.get("/oauth/userinfo", requireBearerAuth, (req: AuthedRequest, res) => {
    const profile = req.auth?.extra?.profile as
      | { profileId: string; email: string; name: string; role: string }
      | undefined;
    res.json({
      sub: profile?.profileId,
      email: profile?.email,
      name: profile?.name,
      role: profile?.role,
    });
  });

  // ── MCP Streamable HTTP Endpoint (/mcp) ─────────────────────────────────────
  const handleMcp = async (req: AuthedRequest, res: Response) => {
    const server = createCpMcpServer(() => supabase);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void server.close();
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error("[MCP] Error handling /mcp request:", err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error",
          },
          id: null,
        });
      }
    }
  };

  app.post("/mcp", requireBearerAuth, handleMcp);
  app.get("/mcp", requireBearerAuth, handleMcp);
  app.delete("/mcp", requireBearerAuth, handleMcp);

  return app;
}

const isMain =
  typeof process !== "undefined" &&
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"));

if (isMain || process.env.START_MCP_SERVER === "true") {
  const config = loadConfig();
  const app = createApp(config);
  app.listen(config.port, config.host, () => {
    console.log(
      `[cp-mcp-server] Listening on http://${config.host}:${config.port} (public: ${config.mcpPublicUrl}, cockpit: ${config.cockpitAppUrl})`
    );
  });
}
