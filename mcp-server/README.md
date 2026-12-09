# Collective Perspectives MCP Server (`cp-mcp-server`)

Standalone **Model Context Protocol (MCP)** Streamable HTTP server for **ChatGPT**, mirroring all capabilities and guardrails from `openclaw-rabbit-agent/*.md` and authenticating users through the **CP Cockpit** (`https://cockpit-stg.collectivep.com`).

---

## 1. How ChatGPT OAuth Login Works with Cockpit (`https://cockpit-stg.collectivep.com`)

ChatGPT's MCP Connector uses **OAuth 2.1 Authorization Code + PKCE (`S256`)**, **Protected Resource Metadata (`RFC 9728`)**, **Authorization Server Metadata (`RFC 8414`)**, and **Dynamic Client Registration (`RFC 7591`)**.

```
ChatGPT ──▶ POST https://cockpit-stg-mcp.collectivep.com/mcp (no token)
        ◀── 401 + WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource"

ChatGPT ──▶ GET  /.well-known/oauth-protected-resource
        ──▶ GET  /.well-known/oauth-authorization-server
        ──▶ POST /oauth/register  (receives signed client_id)

User Browser:
  ChatGPT opens https://cockpit-stg-mcp.collectivep.com/oauth/authorize?...&code_challenge=...
        ──▶ MCP Server creates short-lived signed `mcp_req`
        ──▶ Redirects to https://cockpit-stg.collectivep.com/oauth/authorize?mcp_req=...
        ──▶ Cockpit middleware ensures user signs in via Google (@collectivep.com) or Email/Password
        ──▶ User approves access on Cockpit Consent screen -> POST /api/oauth/consent
        ──▶ Cockpit verifies Supabase session + active `profiles` row -> redirects with signed `mcp_grant`
        ──▶ MCP Server `/oauth/cockpit-callback` issues PKCE-bound OAuth `code` -> redirects to ChatGPT

ChatGPT ──▶ POST /oauth/token (code + code_verifier)
        ◀── Bearer access_token (JWT, 1h) + refresh_token (30d)
```

### Why this architecture works cleanly in staging & production
- **Zero password duplication**: Users sign in via Cockpit's existing Google Workspace / Supabase Auth login and `profiles.is_deleted` deactivation checks.
- **Role-exact enforcement**: Every MCP Bearer token carries the user's `profile_id` and `role` (`admin`, `member`, `guest`), and `/mcp` re-verifies the active `public.profiles` row on live requests.
- **Restart-safe**: Dynamic client IDs, handoff tokens, and JWTs are HMAC-SHA256 signed (`MCP_OAUTH_SHARED_SECRET`), so restarting or scaling the MCP container never invalidates ChatGPT connections.

---

## 2. Environment Setup

Generate a shared 32-byte hex secret used by **both** Cockpit and the MCP server:
```bash
openssl rand -hex 32
```

### A. Cockpit App (`https://cockpit-stg.collectivep.com`) `.env`
```env
MCP_OAUTH_SHARED_SECRET=<same-64-char-hex-secret>
MCP_ALLOWED_ORIGINS=https://cockpit-stg-mcp.collectivep.com,http://localhost:3002
```

### B. MCP Server (`mcp-server/.env`)
```env
PORT=3002
HOST=0.0.0.0
MCP_PUBLIC_URL=https://cockpit-stg-mcp.collectivep.com
COCKPIT_APP_URL=https://cockpit-stg.collectivep.com
MCP_OAUTH_SHARED_SECRET=<same-64-char-hex-secret>
SUPABASE_URL=https://<your-project>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<your-service-role-key>
```

---

## 3. Running Locally or on Staging (Port `3002`)

```bash
cd mcp-server
npm install
npm run build
npm start        # Listens on 0.0.0.0:3002
```

Or with Docker:
```bash
cd mcp-server
docker compose up -d --build
```

Or with PM2:
```bash
cd mcp-server
npm run build
npx pm2 start ecosystem.config.js
```

### Nginx Reverse Proxy Example (`cockpit-stg-mcp.collectivep.com`)
```nginx
server {
    listen 443 ssl http2;
    server_name cockpit-stg-mcp.collectivep.com;

    location / {
        proxy_pass http://127.0.0.1:3002;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_buffering off;
        proxy_read_timeout 300s;
    }
}
```

---

## 4. Connecting in ChatGPT

1. Open **ChatGPT** → **Settings → Apps / Connectors → Create Connector** (Developer Mode).
2. Set **MCP Server URL**: `https://cockpit-stg-mcp.collectivep.com/mcp`
3. Set **Authentication**: **OAuth** (leave Client ID / Secret blank so ChatGPT uses Dynamic Client Registration + PKCE automatically).
4. Click **Create / Connect** → ChatGPT opens `https://cockpit-stg.collectivep.com/oauth/authorize`, you sign in to Cockpit and click **Authorize & Connect**.

---

## 5. Available MCP Capabilities

| Category | Tools | Access & Rules |
| :--- | :--- | :--- |
| **Identity & Team** | `get_my_profile`, `list_team_members` | Active profiles only |
| **Projects** | `list_projects`, `create_project`, `update_project` | Admins see all + Assignee filter; Members/Guests strictly see assigned projects (`project_profiles` / `task_profiles`) |
| **Tasks & Briefing** | `list_tasks`, `create_task`, `update_task`, `get_morning_briefing` | Milestone `check_date`, labeled `links` JSONB, `task_profiles`, SGT daily briefing |
| **Sales & Clients** | `list_clients`, `upsert_client`, `list_sales_pipeline`, `get_closed_sales_summary`, `create_sales_deal`, `advance_sales_stage` | **Admin only**; Dashboard `Closed` strictly filters latest stage `Closed` with monthly filter |
| **PWD Directory** | `list_pwds`, `create_pwd`, `update_pwd` | **Admin only**; Read/Create/Update/Manage with `created_by` & `updated_by` (**NO DELETE**) |
| **Google Workspace** | `google_calendar_create_event`, `google_calendar_list_events`, `google_sheets_create_spreadsheet`, `google_sheets_append_or_update`, `google_sheets_read`, `google_docs_create`, `google_drive_list_files`, `google_drive_create_folder` | Read-only UTC check on `profiles_google_tokens.access_token`; never refreshes via bash; sanitized error response asking to contact administrator |
