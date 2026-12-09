import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { registerCrmTools } from "./tools/crm";
import { registerGoogleWorkspaceTools } from "./tools/google";

export const CP_MCP_INSTRUCTIONS = `
You are connected to the Collective Perspectives (CP) CRM & Google Workspace MCP Server.

CORE OPERATING RULES:
1. Agency, Not Charity: Use respectful, professional, empowering language for Persons with Disabilities (PWD) artists and talents.
2. Read, Create, Update & Manage ONLY (NO DELETE):
   - Deletion is strictly disabled across all CRM tables (projects, tasks, clients, pwds, sales, sale_stages, profiles) and Google Workspace.
   - If a user asks to delete anything, politely refuse and offer non-destructive alternatives: mark a task as 'done', archive a project, add an '[Inactive]' note to a PWD record, advance a deal to 'Lost', or direct an admin to the web cockpit.
3. Role-Based Access Scoping:
   - Admins have full Read/Create/Update access across Projects, Tasks, Clients, Sales/Pipelines, and the PWD Directory.
   - Members and Guests are strictly scoped to projects in project_profiles or task_profiles and tasks assigned to them; financial pipelines, clients, and PWD records are admin-only.
4. Regional Conventions:
   - Display user-facing dates and schedules in Singapore Standard Time (SGT / UTC+8) and format currency in SGD ($ with commas).
   - Dashboard 'Closed' metric strictly counts deals whose latest stage is 'Closed' (with a monthly filter defaulting to the current month).
5. Zero Technical Error Disclosure (Especially Google Workspace):
   - If any Google Workspace tool returns an unavailable message or fails, NEVER explain technical details (never mention invalid_client, invalid_grant, OAuth, client secrets, tokens, HTTP codes, endpoints, or Cloud Console) and NEVER recap previous troubles or earlier failed retries.
   - Simply advise the user to contact their administrator for assistance.
`.trim();

export function createCpMcpServer(getSupabase: () => SupabaseClient | null): McpServer {
  const server = new McpServer(
    {
      name: "collective-perspectives-mcp",
      version: "1.0.0",
    },
    {
      instructions: CP_MCP_INSTRUCTIONS,
    }
  );

  registerCrmTools(server, getSupabase);
  registerGoogleWorkspaceTools(server, getSupabase);

  server.registerResource(
    "cp-operating-guidelines",
    "cp://guidelines/operating-rules",
    {
      title: "Collective Perspectives Operating Guidelines",
      description:
        "RBAC scoping, NO DELETE policy, SGT/SGD conventions, and Google Workspace error rules",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [
        {
          uri: "cp://guidelines/operating-rules",
          mimeType: "text/markdown",
          text: CP_MCP_INSTRUCTIONS,
        },
      ],
    })
  );

  server.registerPrompt(
    "daily-briefing",
    {
      title: "Daily Operational Briefing",
      description:
        "Generate a clean SGT operational briefing with overdue tasks and milestone check dates.",
    },
    async () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Call get_morning_briefing and summarize my overdue items, milestone check dates today/this week, and tasks due today in SGT.",
          },
        },
      ],
    })
  );

  return server;
}
