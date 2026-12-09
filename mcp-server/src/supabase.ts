import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { McpConfig } from "./config.js";
import type { AuthenticatedProfile } from "./oauth.js";

export function createServiceSupabaseClient(config: McpConfig): SupabaseClient | null {
  if (!config.supabaseUrl || !config.supabaseServiceRoleKey) {
    return null;
  }
  return createClient(config.supabaseUrl, config.supabaseServiceRoleKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

export function requireSupabase(supabase: SupabaseClient | null): SupabaseClient {
  if (!supabase) {
    throw new Error(
      "Workspace database connection is not configured. Please contact your administrator."
    );
  }
  return supabase;
}

/**
 * Returns the set of project IDs visible to a non-admin caller, matching:
 *   project_profiles.profile_id = caller
 *   OR task_profiles.profile_id = caller -> tasks.project_id
 *   OR tasks.assignee_id = caller -> tasks.project_id
 */
export async function getScopedProjectIds(
  supabase: SupabaseClient,
  profileId: string
): Promise<Set<string>> {
  const [{ data: projMembers }, { data: taskMembers }, { data: directTasks }] =
    await Promise.all([
      supabase
        .from("project_profiles")
        .select("project_id")
        .eq("profile_id", profileId),
      supabase
        .from("task_profiles")
        .select("task_id")
        .eq("profile_id", profileId),
      supabase
        .from("tasks")
        .select("id, project_id")
        .eq("assignee_id", profileId),
    ]);

  const projectIds = new Set<string>();
  for (const row of projMembers || []) {
    if (row.project_id) projectIds.add(row.project_id);
  }
  for (const row of directTasks || []) {
    if (row.project_id) projectIds.add(row.project_id);
  }

  const assignedTaskIds = (taskMembers || [])
    .map((r) => r.task_id)
    .filter((id): id is string => Boolean(id));

  if (assignedTaskIds.length > 0) {
    const { data: tasksForProfiles } = await supabase
      .from("tasks")
      .select("project_id")
      .in("id", assignedTaskIds);
    for (const t of tasksForProfiles || []) {
      if (t.project_id) projectIds.add(t.project_id);
    }
  }

  return projectIds;
}

/**
 * Returns the set of task IDs visible to a non-admin caller, matching:
 *   task_profiles.profile_id = caller OR tasks.assignee_id = caller
 */
export async function getScopedTaskIds(
  supabase: SupabaseClient,
  profileId: string
): Promise<Set<string>> {
  const [{ data: taskMembers }, { data: directTasks }] = await Promise.all([
    supabase
      .from("task_profiles")
      .select("task_id")
      .eq("profile_id", profileId),
    supabase.from("tasks").select("id").eq("assignee_id", profileId),
  ]);

  const taskIds = new Set<string>();
  for (const row of taskMembers || []) {
    if (row.task_id) taskIds.add(row.task_id);
  }
  for (const row of directTasks || []) {
    if (row.id) taskIds.add(row.id);
  }
  return taskIds;
}

export async function canAccessProject(
  supabase: SupabaseClient,
  caller: AuthenticatedProfile,
  projectId: string
): Promise<boolean> {
  if (caller.role === "admin") return true;
  const scoped = await getScopedProjectIds(supabase, caller.profileId);
  return scoped.has(projectId);
}

export async function canAccessTask(
  supabase: SupabaseClient,
  caller: AuthenticatedProfile,
  taskId: string
): Promise<boolean> {
  if (caller.role === "admin") return true;
  const scoped = await getScopedTaskIds(supabase, caller.profileId);
  return scoped.has(taskId);
}

export function getTodaySgtDateString(now = new Date()): string {
  // Singapore Standard Time (UTC+8)
  const sgt = new Date(now.getTime() + 8 * 60 * 60 * 1000);
  const yyyy = sgt.getUTCFullYear();
  const mm = String(sgt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(sgt.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function getCurrentSgtMonthString(now = new Date()): string {
  return getTodaySgtDateString(now).slice(0, 7);
}
