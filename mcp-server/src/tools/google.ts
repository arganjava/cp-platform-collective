import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requireSupabase } from "../supabase.js";
import { getCallerFromExtra } from "./crm.js";
import {
  formatSgtOffsetDatetime,
  getCallerGoogleAccessToken,
  googleApiFetch,
  GOOGLE_UNAVAILABLE_USER_MESSAGE,
} from "../google-workspace.js";

function googleErrorResult() {
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: GOOGLE_UNAVAILABLE_USER_MESSAGE,
      },
    ],
  };
}

function jsonText(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

export function registerGoogleWorkspaceTools(
  server: McpServer,
  getSupabase: () => SupabaseClient | null
): void {
  // 1. google_calendar_create_event
  server.registerTool(
    "google_calendar_create_event",
    {
      title: "Create Google Calendar Event",
      description:
        "Creates a Google Calendar event under the signed-in user's personal Google account using their active cached access_token (SGT timezone, optional Google Meet link).",
      inputSchema: {
        summary: z.string().min(1),
        description: z.string().optional(),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
        start_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, "Use HH:MM in SGT"),
        end_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, "Use HH:MM in SGT"),
        attendee_emails: z.array(z.string().email()).optional(),
        add_google_meet: z.boolean().optional().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const tokenRes = await getCallerGoogleAccessToken(supabase, caller.profileId);
        if (!tokenRes.ok) {
          return googleErrorResult();
        }

        const payload: Record<string, unknown> = {
          summary: input.summary.trim(),
          description: input.description?.trim() || "",
          start: {
            dateTime: formatSgtOffsetDatetime(input.date, input.start_time),
            timeZone: "Asia/Singapore",
          },
          end: {
            dateTime: formatSgtOffsetDatetime(input.date, input.end_time),
            timeZone: "Asia/Singapore",
          },
        };

        if (input.attendee_emails && input.attendee_emails.length > 0) {
          payload.attendees = input.attendee_emails.map((email) => ({ email }));
        }

        if (input.add_google_meet) {
          payload.conferenceData = {
            createRequest: {
              requestId: `cp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              conferenceSolutionKey: { type: "hangoutsMeet" },
            },
          };
        }

        const query = new URLSearchParams({
          sendUpdates: "all",
          conferenceDataVersion: input.add_google_meet ? "1" : "0",
        });

        const created = await googleApiFetch<Record<string, unknown>>(
          tokenRes.accessToken,
          `https://www.googleapis.com/calendar/v3/calendars/primary/events?${query.toString()}`,
          {
            method: "POST",
            body: JSON.stringify(payload),
          }
        );

        return jsonText({
          created: true,
          id: created.id,
          summary: created.summary,
          htmlLink: created.htmlLink,
          hangoutLink: created.hangoutLink || null,
          start: created.start,
          end: created.end,
        });
      } catch {
        return googleErrorResult();
      }
    }
  );

  // 2. google_calendar_list_events
  server.registerTool(
    "google_calendar_list_events",
    {
      title: "List Google Calendar Events",
      description:
        "Lists upcoming events on the signed-in user's personal Google Calendar.",
      inputSchema: {
        max_results: z.number().int().min(1).max(50).optional().default(15),
        time_min_iso: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const tokenRes = await getCallerGoogleAccessToken(supabase, caller.profileId);
        if (!tokenRes.ok) {
          return googleErrorResult();
        }

        const params = new URLSearchParams({
          singleEvents: "true",
          orderBy: "startTime",
          maxResults: String(input.max_results ?? 15),
          timeMin: input.time_min_iso || new Date().toISOString(),
        });

        const res = await googleApiFetch<{ items?: unknown[] }>(
          tokenRes.accessToken,
          `https://www.googleapis.com/calendar/v3/calendars/primary/events?${params.toString()}`
        );

        return jsonText({
          count: (res.items || []).length,
          events: res.items || [],
        });
      } catch {
        return googleErrorResult();
      }
    }
  );

  // 3. google_sheets_create_spreadsheet
  server.registerTool(
    "google_sheets_create_spreadsheet",
    {
      title: "Create Google Spreadsheet",
      description:
        "Creates a new Google Sheet in the signed-in user's personal Google Drive and optionally writes initial rows.",
      inputSchema: {
        title: z.string().min(1),
        sheet_title: z.string().optional().default("Sheet1"),
        rows: z
          .array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])))
          .optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const tokenRes = await getCallerGoogleAccessToken(supabase, caller.profileId);
        if (!tokenRes.ok) {
          return googleErrorResult();
        }

        const sheetTitle = input.sheet_title || "Sheet1";
        const created = await googleApiFetch<{
          spreadsheetId: string;
          spreadsheetUrl: string;
          properties?: { title?: string };
        }>(tokenRes.accessToken, "https://sheets.googleapis.com/v4/spreadsheets", {
          method: "POST",
          body: JSON.stringify({
            properties: { title: input.title.trim() },
            sheets: [{ properties: { title: sheetTitle } }],
          }),
        });

        if (input.rows && input.rows.length > 0) {
          const range = encodeURIComponent(`${sheetTitle}!A1`);
          await googleApiFetch(
            tokenRes.accessToken,
            `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(created.spreadsheetId)}/values/${range}?valueInputOption=USER_ENTERED`,
            {
              method: "PUT",
              body: JSON.stringify({ values: input.rows }),
            }
          );
        }

        return jsonText({
          created: true,
          spreadsheetId: created.spreadsheetId,
          spreadsheetUrl: created.spreadsheetUrl,
          title: created.properties?.title || input.title,
          rowsWritten: input.rows?.length || 0,
        });
      } catch {
        return googleErrorResult();
      }
    }
  );

  // 4. google_sheets_append_or_update
  server.registerTool(
    "google_sheets_append_or_update",
    {
      title: "Append or Update Google Sheet Rows",
      description:
        "Appends rows to or updates a range in an existing Google Sheet using the signed-in user's personal Google account.",
      inputSchema: {
        spreadsheet_id: z.string().min(1),
        range: z.string().min(1).describe("e.g. Sheet1!A1"),
        mode: z.enum(["append", "update"]).optional().default("append"),
        rows: z
          .array(z.array(z.union([z.string(), z.number(), z.boolean(), z.null()])))
          .min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const tokenRes = await getCallerGoogleAccessToken(supabase, caller.profileId);
        if (!tokenRes.ok) {
          return googleErrorResult();
        }

        const id = encodeURIComponent(input.spreadsheet_id.trim());
        const range = encodeURIComponent(input.range.trim());

        if (input.mode === "update") {
          const res = await googleApiFetch<Record<string, unknown>>(
            tokenRes.accessToken,
            `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${range}?valueInputOption=USER_ENTERED`,
            {
              method: "PUT",
              body: JSON.stringify({ values: input.rows }),
            }
          );
          return jsonText({ mode: "update", result: res });
        }

        const res = await googleApiFetch<Record<string, unknown>>(
          tokenRes.accessToken,
          `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`,
          {
            method: "POST",
            body: JSON.stringify({ values: input.rows }),
          }
        );
        return jsonText({ mode: "append", result: res });
      } catch {
        return googleErrorResult();
      }
    }
  );

  // 5. google_sheets_read
  server.registerTool(
    "google_sheets_read",
    {
      title: "Read Google Sheet",
      description:
        "Reads spreadsheet tab metadata and optionally cell values for a given range from the signed-in user's Google Sheet.",
      inputSchema: {
        spreadsheet_id: z.string().min(1),
        range: z.string().optional().describe("Optional A1 range, e.g. Sheet1!A1:Z50"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const tokenRes = await getCallerGoogleAccessToken(supabase, caller.profileId);
        if (!tokenRes.ok) {
          return googleErrorResult();
        }

        const id = encodeURIComponent(input.spreadsheet_id.trim());
        const meta = await googleApiFetch<{
          spreadsheetId: string;
          spreadsheetUrl: string;
          properties?: { title?: string };
          sheets?: Array<{ properties?: { title?: string } }>;
        }>(
          tokenRes.accessToken,
          `https://sheets.googleapis.com/v4/spreadsheets/${id}?fields=spreadsheetId,spreadsheetUrl,properties.title,sheets.properties.title`
        );

        let values: unknown[][] | null = null;
        if (input.range && input.range.trim()) {
          const data = await googleApiFetch<{ values?: unknown[][] }>(
            tokenRes.accessToken,
            `https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(input.range.trim())}`
          );
          values = data.values || [];
        }

        return jsonText({
          spreadsheetId: meta.spreadsheetId,
          spreadsheetUrl: meta.spreadsheetUrl,
          title: meta.properties?.title,
          tabs: (meta.sheets || []).map((s) => s.properties?.title).filter(Boolean),
          values,
        });
      } catch {
        return googleErrorResult();
      }
    }
  );

  // 6. google_docs_create
  server.registerTool(
    "google_docs_create",
    {
      title: "Create Google Doc",
      description:
        "Creates a Google Doc under the signed-in user's personal Google Drive with optional initial body content.",
      inputSchema: {
        title: z.string().min(1),
        content: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const tokenRes = await getCallerGoogleAccessToken(supabase, caller.profileId);
        if (!tokenRes.ok) {
          return googleErrorResult();
        }

        const doc = await googleApiFetch<{ documentId: string; title: string }>(
          tokenRes.accessToken,
          "https://docs.googleapis.com/v1/documents",
          {
            method: "POST",
            body: JSON.stringify({ title: input.title.trim() }),
          }
        );

        if (input.content && input.content.trim()) {
          await googleApiFetch(
            tokenRes.accessToken,
            `https://docs.googleapis.com/v1/documents/${encodeURIComponent(doc.documentId)}:batchUpdate`,
            {
              method: "POST",
              body: JSON.stringify({
                requests: [
                  {
                    insertText: {
                      location: { index: 1 },
                      text: input.content,
                    },
                  },
                ],
              }),
            }
          );
        }

        return jsonText({
          created: true,
          documentId: doc.documentId,
          title: doc.title,
          documentUrl: `https://docs.google.com/document/d/${doc.documentId}/edit`,
        });
      } catch {
        return googleErrorResult();
      }
    }
  );

  // 7. google_drive_list_files
  server.registerTool(
    "google_drive_list_files",
    {
      title: "List Google Drive Files",
      description:
        "Lists recent Google Drive files (spreadsheets, docs, folders) accessible to the signed-in user's personal Google account.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional name substring filter"),
        mime_type: z
          .enum(["spreadsheet", "document", "folder", "all"])
          .optional()
          .default("all"),
        page_size: z.number().int().min(1).max(50).optional().default(15),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const tokenRes = await getCallerGoogleAccessToken(supabase, caller.profileId);
        if (!tokenRes.ok) {
          return googleErrorResult();
        }

        const filters = ["trashed = false"];
        if (input.mime_type === "spreadsheet") {
          filters.push("mimeType = 'application/vnd.google-apps.spreadsheet'");
        } else if (input.mime_type === "document") {
          filters.push("mimeType = 'application/vnd.google-apps.document'");
        } else if (input.mime_type === "folder") {
          filters.push("mimeType = 'application/vnd.google-apps.folder'");
        }
        if (input.query && input.query.trim()) {
          const escaped = input.query
            .trim()
            .replace(/\\/g, "\\\\")
            .replace(/'/g, "\\'");
          filters.push(`name contains '${escaped}'`);
        }

        const params = new URLSearchParams({
          q: filters.join(" and "),
          orderBy: "modifiedTime desc",
          pageSize: String(input.page_size ?? 15),
          fields: "files(id,name,mimeType,modifiedTime,webViewLink)",
        });

        const res = await googleApiFetch<{ files?: unknown[] }>(
          tokenRes.accessToken,
          `https://www.googleapis.com/drive/v3/files?${params.toString()}`
        );

        return jsonText({
          count: (res.files || []).length,
          files: res.files || [],
        });
      } catch {
        return googleErrorResult();
      }
    }
  );

  // 8. google_drive_create_folder
  server.registerTool(
    "google_drive_create_folder",
    {
      title: "Create Google Drive Folder",
      description:
        "Creates a folder in the signed-in user's personal Google Drive.",
      inputSchema: {
        name: z.string().min(1),
        parent_folder_id: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const tokenRes = await getCallerGoogleAccessToken(supabase, caller.profileId);
        if (!tokenRes.ok) {
          return googleErrorResult();
        }

        const body: Record<string, unknown> = {
          name: input.name.trim(),
          mimeType: "application/vnd.google-apps.folder",
        };
        if (input.parent_folder_id?.trim()) {
          body.parents = [input.parent_folder_id.trim()];
        }

        const created = await googleApiFetch<{
          id: string;
          name: string;
          webViewLink?: string;
        }>(
          tokenRes.accessToken,
          "https://www.googleapis.com/drive/v3/files?fields=id,name,webViewLink",
          {
            method: "POST",
            body: JSON.stringify(body),
          }
        );

        return jsonText({
          created: true,
          id: created.id,
          name: created.name,
          webViewLink:
            created.webViewLink || `https://drive.google.com/drive/folders/${created.id}`,
        });
      } catch {
        return googleErrorResult();
      }
    }
  );
}
