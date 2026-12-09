import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { AuthenticatedProfile } from "../oauth";
import {
  canAccessProject,
  canAccessTask,
  getCurrentSgtMonthString,
  getScopedTaskIds,
  getTodaySgtDateString,
  requireSupabase,
} from "../supabase";

type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

export function getCallerFromExtra(extra: ToolExtra): AuthenticatedProfile {
  const profile = extra.authInfo?.extra?.profile as AuthenticatedProfile | undefined;
  if (!profile) {
    throw new Error("Authentication required. Please sign in via Cockpit.");
  }
  return profile;
}

function assertAdmin(caller: AuthenticatedProfile, resourceLabel: string): void {
  if (caller.role !== "admin") {
    throw new Error(
      `Access denied: ${resourceLabel} is restricted to workspace administrators.`
    );
  }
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

function formatErrorResult(message: string) {
  return {
    isError: true,
    content: [{ type: "text" as const, text: message }],
  };
}

export function registerCrmTools(
  server: McpServer,
  getSupabase: () => SupabaseClient | null
): void {
  // 1. get_my_profile
  server.registerTool(
    "get_my_profile",
    {
      title: "Get My Profile",
      description:
        "Returns the authenticated Collective Perspectives user profile, role (admin/member/guest), and whether Google Workspace is linked.",
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const [{ data: profile }, { data: tokenRow }] = await Promise.all([
          supabase
            .from("profiles")
            .select("id, name, email, role, wa_number, created_at")
            .eq("id", caller.profileId)
            .maybeSingle(),
          supabase
            .from("profiles_google_tokens")
            .select("access_token, access_token_expire")
            .eq("profile_id", caller.profileId)
            .maybeSingle(),
        ]);

        const googleReady = Boolean(
          tokenRow?.access_token &&
            tokenRow?.access_token_expire &&
            Date.parse(tokenRow.access_token_expire) > Date.now()
        );

        return jsonText({
          profile: profile || {
            id: caller.profileId,
            name: caller.name,
            email: caller.email,
            role: caller.role,
          },
          googleWorkspaceLinked: Boolean(tokenRow),
          googleWorkspaceReady: googleReady,
          permissions: {
            canDeleteRecords: false,
            canAccessFinancialPipelineAndClients: caller.role === "admin",
            canAccessPwdDirectory: caller.role === "admin",
            projectScope: caller.role === "admin" ? "all" : "assigned_only",
          },
        });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to load profile."
        );
      }
    }
  );

  // 2. list_team_members
  server.registerTool(
    "list_team_members",
    {
      title: "List Active Team Members",
      description:
        "Lists active Collective Perspectives team members (excludes soft-deleted users) for assignee or PIC resolution.",
      inputSchema: {
        search: z.string().optional().describe("Optional partial name or email search"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ search }, extra) => {
      try {
        getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        let query = supabase
          .from("profiles")
          .select("id, name, email, role, wa_number")
          .is("deleted_at", null)
          .or("is_deleted.is.null,is_deleted.eq.false")
          .order("name", { ascending: true });

        if (search && search.trim()) {
          const term = search.trim();
          query = query.or(`name.ilike.%${term}%,email.ilike.%${term}%`);
        }

        const { data, error } = await query;
        if (error) throw new Error(error.message);
        return jsonText({ count: (data || []).length, members: data || [] });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to list team members."
        );
      }
    }
  );

  // 3. list_projects
  server.registerTool(
    "list_projects",
    {
      title: "List Projects",
      description:
        "Lists CP projects with team members. Admins see all projects and can filter by assignee ('all', 'mine', 'unassigned', or a profile UUID); members/guests strictly see only self projects via project_profiles or task_profiles.",
      inputSchema: {
        status: z
          .enum(["active", "on_hold", "completed", "archived"])
          .optional()
          .describe("Filter by project status"),
        assignee: z
          .string()
          .optional()
          .describe("Admin filter: 'all', 'mine', 'unassigned', or specific profile UUID"),
        search: z.string().optional().describe("Search project title or description"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ status, assignee, search }, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());

        const [{ data: projects, error }, { data: projectProfiles }, { data: tasks }, { data: taskProfiles }] =
          await Promise.all([
            supabase.from("projects").select("*").order("created_at", { ascending: false }),
            supabase.from("project_profiles").select("project_id, profile_id"),
            supabase.from("tasks").select("id, project_id, assignee_id"),
            supabase.from("task_profiles").select("task_id, profile_id"),
          ]);

        if (error) throw new Error(error.message);

        const taskProjectMap = new Map<string, string>();
        const projectAssigneesMap = new Map<string, Set<string>>();

        for (const pp of projectProfiles || []) {
          if (!pp.project_id || !pp.profile_id) continue;
          const set = projectAssigneesMap.get(pp.project_id) || new Set<string>();
          set.add(pp.profile_id);
          projectAssigneesMap.set(pp.project_id, set);
        }

        for (const t of tasks || []) {
          if (t.id && t.project_id) {
            taskProjectMap.set(t.id, t.project_id);
            if (t.assignee_id) {
              const set = projectAssigneesMap.get(t.project_id) || new Set<string>();
              set.add(t.assignee_id);
              projectAssigneesMap.set(t.project_id, set);
            }
          }
        }

        for (const tp of taskProfiles || []) {
          const projId = tp.task_id ? taskProjectMap.get(tp.task_id) : undefined;
          if (projId && tp.profile_id) {
            const set = projectAssigneesMap.get(projId) || new Set<string>();
            set.add(tp.profile_id);
            projectAssigneesMap.set(projId, set);
          }
        }

        let visible = (projects || []).map((p) => ({
          ...p,
          assigned_profile_ids: Array.from(projectAssigneesMap.get(p.id) || []),
        }));

        if (caller.role !== "admin") {
          visible = visible.filter((p) => p.assigned_profile_ids.includes(caller.profileId));
        } else if (assignee && assignee.trim() && assignee !== "all") {
          if (assignee === "mine") {
            visible = visible.filter((p) => p.assigned_profile_ids.includes(caller.profileId));
          } else if (assignee === "unassigned") {
            visible = visible.filter((p) => p.assigned_profile_ids.length === 0);
          } else {
            visible = visible.filter((p) => p.assigned_profile_ids.includes(assignee.trim()));
          }
        }

        if (status) {
          visible = visible.filter((p) => p.status === status);
        }

        if (search && search.trim()) {
          const q = search.trim().toLowerCase();
          visible = visible.filter(
            (p) =>
              p.title?.toLowerCase().includes(q) ||
              p.description?.toLowerCase().includes(q)
          );
        }

        return jsonText({ count: visible.length, projects: visible });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to list projects."
        );
      }
    }
  );

  // 4. create_project (Admin Only)
  server.registerTool(
    "create_project",
    {
      title: "Create Project",
      description: "Creates a new project and assigns team members in project_profiles (Admin only).",
      inputSchema: {
        title: z.string().min(1),
        description: z.string().optional(),
        status: z.enum(["active", "on_hold", "completed", "archived"]).optional(),
        start_date: z.string().optional().describe("YYYY-MM-DD"),
        end_date: z.string().optional().describe("YYYY-MM-DD"),
        member_ids: z.array(z.string()).optional().describe("Profile UUIDs for project_profiles"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "Creating projects");
        const supabase = requireSupabase(getSupabase());

        const memberIds = Array.from(new Set(input.member_ids || [caller.profileId]));
        const { data: created, error } = await supabase
          .from("projects")
          .insert({
            title: input.title.trim(),
            description: input.description?.trim() || "",
            status: input.status || "active",
            owner_id: caller.profileId,
            member_ids: memberIds,
            start_date: input.start_date || null,
            end_date: input.end_date || null,
          })
          .select("*")
          .single();

        if (error) throw new Error(error.message);

        if (memberIds.length > 0) {
          await supabase.from("project_profiles").upsert(
            memberIds.map((pid) => ({ project_id: created.id, profile_id: pid })),
            { onConflict: "project_id,profile_id" }
          );
        }

        return jsonText({ created: true, project: created, member_ids: memberIds });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to create project."
        );
      }
    }
  );

  // 5. update_project (Admin Only — no delete)
  server.registerTool(
    "update_project",
    {
      title: "Update Project",
      description:
        "Updates project title, description, status (including archiving), dates, or project_profiles members (Admin only). Never deletes projects.",
      inputSchema: {
        project_id: z.string().min(1),
        title: z.string().optional(),
        description: z.string().optional(),
        status: z.enum(["active", "on_hold", "completed", "archived"]).optional(),
        start_date: z.string().nullable().optional(),
        end_date: z.string().nullable().optional(),
        member_ids: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "Updating projects");
        const supabase = requireSupabase(getSupabase());

        const patch: Record<string, unknown> = {};
        if (input.title !== undefined) patch.title = input.title.trim();
        if (input.description !== undefined) patch.description = input.description.trim();
        if (input.status !== undefined) patch.status = input.status;
        if (input.start_date !== undefined) patch.start_date = input.start_date;
        if (input.end_date !== undefined) patch.end_date = input.end_date;
        if (input.member_ids !== undefined) patch.member_ids = input.member_ids;

        const { data: updated, error } = await supabase
          .from("projects")
          .update(patch)
          .eq("id", input.project_id)
          .select("*")
          .single();

        if (error) throw new Error(error.message);

        if (input.member_ids !== undefined) {
          await supabase
            .from("project_profiles")
            .delete()
            .eq("project_id", input.project_id);
          if (input.member_ids.length > 0) {
            await supabase.from("project_profiles").insert(
              Array.from(new Set(input.member_ids)).map((pid) => ({
                project_id: input.project_id,
                profile_id: pid,
              }))
            );
          }
        }

        return jsonText({ updated: true, project: updated });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to update project."
        );
      }
    }
  );

  // 6. list_tasks
  server.registerTool(
    "list_tasks",
    {
      title: "List Tasks",
      description:
        "Lists tasks including milestone check dates and multiple labeled links. Admins see all tasks; members/guests strictly see only tasks assigned to them.",
      inputSchema: {
        project_id: z.string().optional(),
        status: z.enum(["todo", "in_progress", "review", "done"]).optional(),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
        assignee_id: z.string().optional(),
        only_with_check_date: z.boolean().optional(),
        search: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());

        let scopedIds: Set<string> | null = null;
        if (caller.role !== "admin") {
          scopedIds = await getScopedTaskIds(supabase, caller.profileId);
          if (scopedIds.size === 0) {
            return jsonText({ count: 0, tasks: [] });
          }
        }

        let query = supabase
          .from("tasks")
          .select("*, project:project_id(id, title)")
          .order("due_date", { ascending: true, nullsFirst: false })
          .order("created_at", { ascending: false });

        if (input.project_id) query = query.eq("project_id", input.project_id);
        if (input.status) query = query.eq("status", input.status);
        if (input.priority) query = query.eq("priority", input.priority);
        if (input.only_with_check_date) query = query.not("check_date", "is", null);

        const [{ data: tasks, error }, { data: taskProfiles }] = await Promise.all([
          query,
          supabase.from("task_profiles").select("task_id, profile_id"),
        ]);

        if (error) throw new Error(error.message);

        const assigneesByTask = new Map<string, Set<string>>();
        for (const tp of taskProfiles || []) {
          if (!tp.task_id || !tp.profile_id) continue;
          const set = assigneesByTask.get(tp.task_id) || new Set<string>();
          set.add(tp.profile_id);
          assigneesByTask.set(tp.task_id, set);
        }

        let result = (tasks || []).map((t) => {
          const set = assigneesByTask.get(t.id) || new Set<string>();
          if (t.assignee_id) set.add(t.assignee_id);
          return {
            ...t,
            assignee_ids: Array.from(set),
          };
        });

        if (scopedIds) {
          result = result.filter((t) => scopedIds!.has(t.id));
        }
        if (input.assignee_id) {
          result = result.filter((t) => t.assignee_ids.includes(input.assignee_id!));
        }
        if (input.search && input.search.trim()) {
          const q = input.search.trim().toLowerCase();
          result = result.filter(
            (t) =>
              t.title?.toLowerCase().includes(q) ||
              t.description?.toLowerCase().includes(q)
          );
        }

        return jsonText({ count: result.length, tasks: result });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to list tasks."
        );
      }
    }
  );

  // 7. create_task
  server.registerTool(
    "create_task",
    {
      title: "Create Task",
      description:
        "Creates a task inside a project with optional milestone check date, check times, assignees (task_profiles), and multiple labeled resource links.",
      inputSchema: {
        project_id: z.string().min(1),
        title: z.string().min(1),
        description: z.string().optional(),
        status: z.enum(["todo", "in_progress", "review", "done"]).optional(),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
        assignee_ids: z.array(z.string()).optional(),
        start_date: z.string().optional(),
        due_date: z.string().optional(),
        check_date: z.string().optional().describe("Milestone check date YYYY-MM-DD"),
        check_start_time: z.string().optional(),
        check_end_time: z.string().optional(),
        links: z
          .array(
            z.object({
              id: z.string().optional(),
              label: z.string().min(1),
              url: z.string().url(),
            })
          )
          .optional(),
        tags: z.array(z.string()).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());

        const allowed = await canAccessProject(supabase, caller, input.project_id);
        if (!allowed) {
          throw new Error(
            "Access denied: You can only create tasks inside projects assigned to you."
          );
        }

        const normalizedLinks = (input.links || []).map((l, i) => ({
          id: l.id || `link-${i + 1}`,
          label: l.label.trim(),
          url: l.url.trim(),
        }));
        const assigneeIds = Array.from(
          new Set(
            input.assignee_ids && input.assignee_ids.length > 0
              ? input.assignee_ids
              : caller.role === "admin"
              ? []
              : [caller.profileId]
          )
        );

        const { data: created, error } = await supabase
          .from("tasks")
          .insert({
            project_id: input.project_id,
            title: input.title.trim(),
            description: input.description?.trim() || "",
            status: input.status || "todo",
            priority: input.priority || "medium",
            assignee_id: assigneeIds[0] || null,
            start_date: input.start_date || null,
            due_date: input.due_date || null,
            check_date: input.check_date || null,
            check_start_time: input.check_start_time || null,
            check_end_time: input.check_end_time || null,
            links: normalizedLinks,
            link: normalizedLinks[0]?.url || null,
            tags: input.tags || [],
          })
          .select("*")
          .single();

        if (error) throw new Error(error.message);

        if (assigneeIds.length > 0) {
          await supabase.from("task_profiles").upsert(
            assigneeIds.map((pid) => ({ task_id: created.id, profile_id: pid })),
            { onConflict: "task_id,profile_id" }
          );
        }

        return jsonText({
          created: true,
          task: { ...created, assignee_ids: assigneeIds },
        });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to create task."
        );
      }
    }
  );

  // 8. update_task
  server.registerTool(
    "update_task",
    {
      title: "Update Task",
      description:
        "Updates task status, priority, dates, milestone check date, assignees, or labeled links. Members/guests can only update tasks assigned to them.",
      inputSchema: {
        task_id: z.string().min(1),
        title: z.string().optional(),
        description: z.string().optional(),
        status: z.enum(["todo", "in_progress", "review", "done"]).optional(),
        priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
        due_date: z.string().nullable().optional(),
        check_date: z.string().nullable().optional(),
        check_start_time: z.string().nullable().optional(),
        check_end_time: z.string().nullable().optional(),
        assignee_ids: z.array(z.string()).optional(),
        append_links: z
          .array(
            z.object({
              label: z.string().min(1),
              url: z.string().url(),
            })
          )
          .optional()
          .describe("Append new labeled links without erasing existing links"),
        replace_links: z
          .array(
            z.object({
              id: z.string().optional(),
              label: z.string().min(1),
              url: z.string().url(),
            })
          )
          .optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());

        const allowed = await canAccessTask(supabase, caller, input.task_id);
        if (!allowed) {
          throw new Error(
            "Access denied: You can only update tasks assigned to you."
          );
        }

        const { data: existing, error: fetchErr } = await supabase
          .from("tasks")
          .select("*")
          .eq("id", input.task_id)
          .maybeSingle();

        if (fetchErr || !existing) {
          throw new Error("Task not found.");
        }

        const patch: Record<string, unknown> = {};
        if (input.title !== undefined) patch.title = input.title.trim();
        if (input.description !== undefined) patch.description = input.description.trim();
        if (input.status !== undefined) patch.status = input.status;
        if (input.priority !== undefined) patch.priority = input.priority;
        if (input.due_date !== undefined) patch.due_date = input.due_date;
        if (input.check_date !== undefined) patch.check_date = input.check_date;
        if (input.check_start_time !== undefined)
          patch.check_start_time = input.check_start_time;
        if (input.check_end_time !== undefined) patch.check_end_time = input.check_end_time;

        if (input.replace_links !== undefined) {
          const nextLinks = input.replace_links.map((l, i) => ({
            id: l.id || `link-${i + 1}`,
            label: l.label.trim(),
            url: l.url.trim(),
          }));
          patch.links = nextLinks;
          patch.link = nextLinks[0]?.url || null;
        } else if (input.append_links && input.append_links.length > 0) {
          const current = Array.isArray(existing.links)
            ? (existing.links as Array<{ id?: string; label?: string; url?: string }>)
            : [];
          const nextLinks = [
            ...current,
            ...input.append_links.map((l, i) => ({
              id: `link-${current.length + i + 1}`,
              label: l.label.trim(),
              url: l.url.trim(),
            })),
          ];
          patch.links = nextLinks;
          patch.link = (nextLinks[0] as { url?: string } | undefined)?.url || null;
        }

        if (input.assignee_ids !== undefined) {
          patch.assignee_id = input.assignee_ids[0] || null;
        }

        const { data: updated, error: updateErr } = await supabase
          .from("tasks")
          .update(patch)
          .eq("id", input.task_id)
          .select("*")
          .single();

        if (updateErr) throw new Error(updateErr.message);

        if (input.assignee_ids !== undefined) {
          await supabase.from("task_profiles").delete().eq("task_id", input.task_id);
          if (input.assignee_ids.length > 0) {
            await supabase.from("task_profiles").insert(
              Array.from(new Set(input.assignee_ids)).map((pid) => ({
                task_id: input.task_id,
                profile_id: pid,
              }))
            );
          }
        }

        return jsonText({ updated: true, task: updated });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to update task."
        );
      }
    }
  );

  // 9. get_morning_briefing
  server.registerTool(
    "get_morning_briefing",
    {
      title: "Get Daily Operational Briefing",
      description:
        "Returns overdue tasks, milestone check dates due today/this week, and tasks due today or upcoming (SGT timezone, role-scoped).",
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async (extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        const supabase = requireSupabase(getSupabase());
        const todaySgt = getTodaySgtDateString();
        const weekAheadSgt = getTodaySgtDateString(
          new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
        );

        let scopedIds: Set<string> | null = null;
        if (caller.role !== "admin") {
          scopedIds = await getScopedTaskIds(supabase, caller.profileId);
        }

        const { data: tasks, error } = await supabase
          .from("tasks")
          .select("id, title, status, priority, due_date, check_date, project:project_id(title)")
          .neq("status", "done")
          .order("due_date", { ascending: true, nullsFirst: false });

        if (error) throw new Error(error.message);

        const visible = (tasks || []).filter((t) =>
          scopedIds ? scopedIds.has(t.id) : true
        );

        const overdue = visible.filter((t) => t.due_date && t.due_date < todaySgt);
        const dueToday = visible.filter((t) => t.due_date === todaySgt);
        const checkDatesToday = visible.filter((t) => t.check_date === todaySgt);
        const checkDatesThisWeek = visible.filter(
          (t) => t.check_date && t.check_date > todaySgt && t.check_date <= weekAheadSgt
        );
        const upcomingDueThisWeek = visible.filter(
          (t) => t.due_date && t.due_date > todaySgt && t.due_date <= weekAheadSgt
        );

        return jsonText({
          dateSgt: todaySgt,
          role: caller.role,
          summary: {
            openTasksCount: visible.length,
            overdueCount: overdue.length,
            dueTodayCount: dueToday.length,
            checkDatesTodayCount: checkDatesToday.length,
          },
          overdue,
          checkDatesToday,
          checkDatesThisWeek,
          dueToday,
          upcomingDueThisWeek,
        });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to load briefing."
        );
      }
    }
  );

  // 10. list_clients (Admin Only)
  server.registerTool(
    "list_clients",
    {
      title: "List Clients",
      description:
        "Lists corporate clients and partners along with deals count and total Pipeline volume in SGD (Admin only).",
      inputSchema: {
        search: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ search }, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "Client directory");
        const supabase = requireSupabase(getSupabase());

        const [{ data: clients, error }, { data: sales }] = await Promise.all([
          supabase.from("clients").select("*").order("name", { ascending: true }),
          supabase.from("sales").select("id, client_id, amount"),
        ]);
        if (error) throw new Error(error.message);

        const agg = new Map<string, { dealsCount: number; pipeline: number }>();
        for (const s of sales || []) {
          if (!s.client_id) continue;
          const prev = agg.get(s.client_id) || { dealsCount: 0, pipeline: 0 };
          prev.dealsCount += 1;
          prev.pipeline += Number(s.amount) || 0;
          agg.set(s.client_id, prev);
        }

        let rows = (clients || []).map((c) => ({
          ...c,
          deals_count: agg.get(c.id)?.dealsCount || 0,
          pipeline_sgd: agg.get(c.id)?.pipeline || 0,
        }));

        if (search && search.trim()) {
          const q = search.trim().toLowerCase();
          rows = rows.filter((c) => c.name?.toLowerCase().includes(q));
        }

        return jsonText({ count: rows.length, clients: rows });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to list clients."
        );
      }
    }
  );

  // 11. upsert_client (Admin Only)
  server.registerTool(
    "upsert_client",
    {
      title: "Create or Update Client",
      description: "Finds an existing client by name or creates a new client record (Admin only).",
      inputSchema: {
        name: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ name }, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "Client directory");
        const supabase = requireSupabase(getSupabase());

        const cleanName = name.trim();
        const { data: existing } = await supabase
          .from("clients")
          .select("*")
          .ilike("name", cleanName)
          .maybeSingle();

        if (existing) {
          const { data: updated } = await supabase
            .from("clients")
            .update({ updated_by: caller.profileId, updated_at: new Date().toISOString() })
            .eq("id", existing.id)
            .select("*")
            .single();
          return jsonText({ created: false, client: updated || existing });
        }

        const { data: created, error } = await supabase
          .from("clients")
          .insert({
            name: cleanName,
            created_by: caller.profileId,
            updated_by: caller.profileId,
          })
          .select("*")
          .single();

        if (error) throw new Error(error.message);
        return jsonText({ created: true, client: created });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to upsert client."
        );
      }
    }
  );

  // 12. list_sales_pipeline (Admin Only)
  server.registerTool(
    "list_sales_pipeline",
    {
      title: "List Sales Pipeline",
      description:
        "Lists sales deals with their latest pipeline stage (Opportunity, Discussion, Closed, Lost), PIC, and total Pipeline vs Closed SGD metrics (Admin only).",
      inputSchema: {
        stage_status: z
          .enum(["Opportunity", "Discussion", "Closed", "Lost"])
          .optional()
          .describe("Optional latest stage filter"),
        project_id: z.string().optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ stage_status, project_id }, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "Sales pipeline");
        const supabase = requireSupabase(getSupabase());

        const [{ data: sales, error }, { data: stages }] = await Promise.all([
          supabase
            .from("sales")
            .select("*, client:client_id(id, name), project:project_id(id, title)")
            .order("created_at", { ascending: false }),
          supabase
            .from("sale_stages")
            .select("*, pic:pic_profile_id(id, name)")
            .order("created_at", { ascending: false }),
        ]);

        if (error) throw new Error(error.message);

        const latestStageMap = new Map<string, Record<string, unknown>>();
        for (const st of stages || []) {
          if (st.sale_id && !latestStageMap.has(st.sale_id)) {
            latestStageMap.set(st.sale_id, st);
          }
        }

        let deals = (sales || []).map((s) => {
          const latest = latestStageMap.get(s.id) as
            | { status?: string; value?: number; date?: string; pic?: { name?: string } }
            | undefined;
          return {
            ...s,
            latest_stage: latest?.status || "Opportunity",
            latest_stage_value: Number(latest?.value ?? s.amount) || 0,
            latest_stage_date: latest?.date || s.date || s.created_at,
            pic_name: latest?.pic?.name || null,
          };
        });

        if (project_id) {
          deals = deals.filter((d) => d.project_id === project_id);
        }
        if (stage_status) {
          deals = deals.filter((d) => d.latest_stage === stage_status);
        }

        const totalPipelineSgd = deals.reduce((acc, d) => acc + (Number(d.amount) || 0), 0);
        const closedDeals = deals.filter((d) => d.latest_stage === "Closed");
        const totalClosedSgd = closedDeals.reduce(
          (acc, d) => acc + (Number(d.amount) || 0),
          0
        );

        return jsonText({
          metricLabel: stage_status === "Closed" ? "Closed" : "Pipeline",
          totalPipelineSgd,
          totalClosedSgd,
          dealsCount: deals.length,
          deals,
        });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to load sales pipeline."
        );
      }
    }
  );

  // 13. get_closed_sales_summary (Admin Only)
  server.registerTool(
    "get_closed_sales_summary",
    {
      title: "Get Dashboard Closed Sales Summary",
      description:
        "Calculates confirmed Closed sales ONLY (deals whose latest stage status is 'Closed') with a monthly filter defaulting to the current SGT month (or 'all') (Admin only).",
      inputSchema: {
        month: z
          .string()
          .optional()
          .describe("Month filter in YYYY-MM (defaults to current SGT month) or 'all'"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ month }, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "Closed sales summary");
        const supabase = requireSupabase(getSupabase());

        const targetMonth = month?.trim() || getCurrentSgtMonthString();

        const [{ data: sales, error }, { data: stages }] = await Promise.all([
          supabase
            .from("sales")
            .select("*, client:client_id(id, name), project:project_id(id, title)")
            .order("created_at", { ascending: false }),
          supabase
            .from("sale_stages")
            .select("*, pic:pic_profile_id(id, name)")
            .order("created_at", { ascending: false }),
        ]);

        if (error) throw new Error(error.message);

        const latestStageMap = new Map<string, Record<string, unknown>>();
        for (const st of stages || []) {
          if (st.sale_id && !latestStageMap.has(st.sale_id)) {
            latestStageMap.set(st.sale_id, st);
          }
        }

        const allClosed = (sales || [])
          .map((s) => {
            const latest = latestStageMap.get(s.id) as
              | {
                  status?: string;
                  value?: number | string;
                  date?: string;
                  created_at?: string;
                  pic?: { name?: string };
                }
              | undefined;
            if (!latest || latest.status !== "Closed") return null;
            const stageTimestamp = latest.date || latest.created_at || s.date || s.created_at;
            const sgtMonth = stageTimestamp
              ? getCurrentSgtMonthString(new Date(stageTimestamp))
              : null;
            return {
              id: s.id,
              amount: Number(s.amount ?? latest.value) || 0,
              type: s.type,
              client_name: (s.client as { name?: string } | null)?.name || null,
              project_title: (s.project as { title?: string } | null)?.title || null,
              pic_name: latest.pic?.name || null,
              closed_date: stageTimestamp,
              closed_month_sgt: sgtMonth,
            };
          })
          .filter((x): x is NonNullable<typeof x> => Boolean(x));

        const totalClosedAllTimeSgd = allClosed.reduce((sum, d) => sum + d.amount, 0);
        const filtered =
          targetMonth === "all"
            ? allClosed
            : allClosed.filter((d) => d.closed_month_sgt === targetMonth);
        const periodClosedSgd = filtered.reduce((sum, d) => sum + d.amount, 0);

        return jsonText({
          monthFilter: targetMonth,
          totalClosedAllTimeSgd,
          periodClosedSgd,
          closedDealsCount: filtered.length,
          deals: filtered,
        });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to calculate closed sales."
        );
      }
    }
  );

  // 14. create_sales_deal (Admin Only)
  server.registerTool(
    "create_sales_deal",
    {
      title: "Create Sales Deal & Initial Stage",
      description:
        "Logs a new commercial opportunity in SGD, auto-resolving/creating the client and creating the initial sale_stages record (Admin only).",
      inputSchema: {
        client_name: z.string().min(1),
        amount: z.number().nonnegative(),
        project_id: z.string().optional(),
        type: z
          .enum(["commission", "artwork", "workshop", "sponsorship", "grant"])
          .optional(),
        stage_status: z.enum(["Opportunity", "Discussion", "Closed", "Lost"]).optional(),
        pic_profile_id: z.string().optional(),
        date: z.string().optional().describe("YYYY-MM-DD"),
        notes: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "Sales pipeline");
        const supabase = requireSupabase(getSupabase());

        const cleanClient = input.client_name.trim();
        let { data: client } = await supabase
          .from("clients")
          .select("*")
          .ilike("name", cleanClient)
          .maybeSingle();

        if (!client) {
          const { data: createdClient, error: cErr } = await supabase
            .from("clients")
            .insert({
              name: cleanClient,
              created_by: caller.profileId,
              updated_by: caller.profileId,
            })
            .select("*")
            .single();
          if (cErr) throw new Error(cErr.message);
          client = createdClient;
        }

        const { data: sale, error: sErr } = await supabase
          .from("sales")
          .insert({
            project_id: input.project_id || null,
            amount: input.amount,
            client_id: client.id,
            type: input.type || "commission",
            date: input.date || getTodaySgtDateString(),
            notes: input.notes?.trim() || "",
          })
          .select("*")
          .single();

        if (sErr) throw new Error(sErr.message);

        const { data: stage, error: stErr } = await supabase
          .from("sale_stages")
          .insert({
            sale_id: sale.id,
            status: input.stage_status || "Opportunity",
            value: input.amount,
            pic_profile_id: input.pic_profile_id || caller.profileId,
            date: new Date().toISOString(),
            created_by: caller.profileId,
            updated_by: caller.profileId,
          })
          .select("*")
          .single();

        if (stErr) throw new Error(stErr.message);

        return jsonText({ created: true, client, sale, initial_stage: stage });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to create sales deal."
        );
      }
    }
  );

  // 15. advance_sales_stage (Admin Only)
  server.registerTool(
    "advance_sales_stage",
    {
      title: "Advance Pipeline Stage",
      description:
        "Appends a new progression stage (Opportunity, Discussion, Closed, or Lost) to a sales deal (Admin only).",
      inputSchema: {
        sale_id: z.string().min(1),
        status: z.enum(["Opportunity", "Discussion", "Closed", "Lost"]),
        value: z.number().nonnegative().optional(),
        pic_profile_id: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "Sales pipeline");
        const supabase = requireSupabase(getSupabase());

        const { data: sale, error: saleErr } = await supabase
          .from("sales")
          .select("id, amount")
          .eq("id", input.sale_id)
          .maybeSingle();

        if (saleErr || !sale) {
          throw new Error("Sales deal not found.");
        }

        const stageValue = input.value !== undefined ? input.value : Number(sale.amount) || 0;
        if (input.value !== undefined) {
          await supabase.from("sales").update({ amount: stageValue }).eq("id", sale.id);
        }

        const { data: stage, error } = await supabase
          .from("sale_stages")
          .insert({
            sale_id: sale.id,
            status: input.status,
            value: stageValue,
            pic_profile_id: input.pic_profile_id || caller.profileId,
            date: new Date().toISOString(),
            created_by: caller.profileId,
            updated_by: caller.profileId,
          })
          .select("*")
          .single();

        if (error) throw new Error(error.message);
        return jsonText({ updated: true, stage });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to advance pipeline stage."
        );
      }
    }
  );

  // 16. list_pwds (Admin Only)
  server.registerTool(
    "list_pwds",
    {
      title: "List PWD Artists & Talents",
      description:
        "Searches and lists Persons with Disabilities (PWD) artist/talent records including talents, rates, accessibility requirements, collaborations, and created_by/updated_by audit trail (Admin only).",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe("Search name, talent, secondary role, disability type, or notes"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false },
    },
    async ({ search }, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "PWD Directory");
        const supabase = requireSupabase(getSupabase());

        let query = supabase
          .from("pwds")
          .select("*, creator:created_by(id, name), updater:updated_by(id, name)")
          .order("name", { ascending: true });

        if (search && search.trim()) {
          const term = search.trim();
          query = query.or(
            `name.ilike.%${term}%,primary_talent.ilike.%${term}%,secondary_role.ilike.%${term}%,disability_type.ilike.%${term}%,notes.ilike.%${term}%`
          );
        }

        const { data, error } = await query;
        if (error) throw new Error(error.message);
        return jsonText({ count: (data || []).length, pwds: data || [] });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to list PWD records."
        );
      }
    }
  );

  // 17. create_pwd (Admin Only — NO DELETE)
  server.registerTool(
    "create_pwd",
    {
      title: "Create PWD Artist Record",
      description:
        "Creates a new PWD artist/talent record in public.pwds, automatically setting created_by and updated_by to the caller profile (Admin only).",
      inputSchema: {
        name: z.string().min(1),
        serial_no: z.number().int().optional(),
        email: z.string().optional(),
        mobile_phone: z.string().optional(),
        primary_talent: z.string().optional(),
        secondary_role: z.string().optional(),
        disability_type: z.string().optional(),
        age: z.number().int().min(0).max(150).optional(),
        gender: z.string().optional(),
        standard_rate: z.number().nonnegative().optional(),
        currency: z.string().optional(),
        accessibility_requirements: z.string().optional(),
        previous_collaborations: z.string().optional(),
        portfolio_link: z.string().optional(),
        notes: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "PWD Directory");
        const supabase = requireSupabase(getSupabase());

        const { data: created, error } = await supabase
          .from("pwds")
          .insert({
            serial_no: input.serial_no ?? null,
            name: input.name.trim(),
            email: input.email?.trim() || null,
            mobile_phone: input.mobile_phone?.trim() || null,
            primary_talent: input.primary_talent?.trim() || null,
            secondary_role: input.secondary_role?.trim() || null,
            disability_type: input.disability_type?.trim() || null,
            age: input.age ?? null,
            gender: input.gender?.trim() || null,
            standard_rate: input.standard_rate ?? null,
            currency: input.currency?.trim() || "SGD",
            accessibility_requirements: input.accessibility_requirements?.trim() || null,
            previous_collaborations: input.previous_collaborations?.trim() || null,
            portfolio_link: input.portfolio_link?.trim() || null,
            notes: input.notes?.trim() || null,
            created_by: caller.profileId,
            updated_by: caller.profileId,
          })
          .select("*")
          .single();

        if (error) throw new Error(error.message);
        return jsonText({ created: true, pwd: created });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to create PWD record."
        );
      }
    }
  );

  // 18. update_pwd (Admin Only — NO DELETE)
  server.registerTool(
    "update_pwd",
    {
      title: "Update PWD Artist Record",
      description:
        "Updates an existing PWD artist/talent record by id or exact name, automatically setting updated_by to the caller profile (Admin only). Deletion is strictly disabled.",
      inputSchema: {
        id: z.string().optional().describe("PWD record UUID"),
        match_name: z.string().optional().describe("Exact artist name if id is not provided"),
        name: z.string().optional(),
        serial_no: z.number().int().nullable().optional(),
        email: z.string().nullable().optional(),
        mobile_phone: z.string().nullable().optional(),
        primary_talent: z.string().nullable().optional(),
        secondary_role: z.string().nullable().optional(),
        disability_type: z.string().nullable().optional(),
        age: z.number().int().min(0).max(150).nullable().optional(),
        gender: z.string().nullable().optional(),
        standard_rate: z.number().nonnegative().nullable().optional(),
        currency: z.string().optional(),
        accessibility_requirements: z.string().nullable().optional(),
        previous_collaborations: z.string().nullable().optional(),
        portfolio_link: z.string().nullable().optional(),
        notes: z.string().nullable().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (input, extra) => {
      try {
        const caller = getCallerFromExtra(extra);
        assertAdmin(caller, "PWD Directory");
        const supabase = requireSupabase(getSupabase());

        let targetId = input.id?.trim();
        if (!targetId && input.match_name?.trim()) {
          const { data: matched } = await supabase
            .from("pwds")
            .select("id")
            .ilike("name", input.match_name.trim())
            .maybeSingle();
          targetId = matched?.id;
        }
        if (!targetId) {
          throw new Error("Provide either id or matching match_name to update a PWD record.");
        }

        const patch: Record<string, unknown> = {
          updated_by: caller.profileId,
          updated_at: new Date().toISOString(),
        };

        if (input.name !== undefined) patch.name = input.name.trim();
        if (input.serial_no !== undefined) patch.serial_no = input.serial_no;
        if (input.email !== undefined) patch.email = input.email;
        if (input.mobile_phone !== undefined) patch.mobile_phone = input.mobile_phone;
        if (input.primary_talent !== undefined) patch.primary_talent = input.primary_talent;
        if (input.secondary_role !== undefined) patch.secondary_role = input.secondary_role;
        if (input.disability_type !== undefined) patch.disability_type = input.disability_type;
        if (input.age !== undefined) patch.age = input.age;
        if (input.gender !== undefined) patch.gender = input.gender;
        if (input.standard_rate !== undefined) patch.standard_rate = input.standard_rate;
        if (input.currency !== undefined) patch.currency = input.currency;
        if (input.accessibility_requirements !== undefined)
          patch.accessibility_requirements = input.accessibility_requirements;
        if (input.previous_collaborations !== undefined)
          patch.previous_collaborations = input.previous_collaborations;
        if (input.portfolio_link !== undefined) patch.portfolio_link = input.portfolio_link;
        if (input.notes !== undefined) patch.notes = input.notes;

        const { data: updated, error } = await supabase
          .from("pwds")
          .update(patch)
          .eq("id", targetId)
          .select("*")
          .single();

        if (error) throw new Error(error.message);
        return jsonText({ updated: true, pwd: updated });
      } catch (err) {
        return formatErrorResult(
          err instanceof Error ? err.message : "Unable to update PWD record."
        );
      }
    }
  );
}
