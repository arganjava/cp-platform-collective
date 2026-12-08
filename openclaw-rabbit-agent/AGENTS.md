# AGENTS.md — Rabbit Agent Architecture & Supabase CRM Cockpit Integration

## Overview & Runtime Environment
**Rabbit Agent** runs within the **OpenClaw** multi-agent runtime, acting as the intelligent mobile liaison between WhatsApp messaging hooks and the **Collective Perspectives (CP)** Supabase CRM backend.

```
WhatsApp User 📱 (CP Team Member / Manager / Artist)
       │ (Inbound WhatsApp message from phone number)
       ▼
OpenClaw Gateway / Rabbit Agent 🐇
       │ 1. Sender phone lookup: matches against public.profiles.wa_number
       │ 2. Role verification: checks profiles.role (admin, member, guest)
       │ 3. RBAC Scoping:
       │    - admin: global READ, CREATE, UPDATE & MANAGE across all projects/tasks/pwds (NO DELETE)
       │    - member / guest: scoped strictly to assigned project_profiles & task_profiles (NO DELETE)
       │ 4. Google Workspace Intent Check:
       │    - When user prompts about Google Workspace (Calendar, Sheet, Doc, Drive, etc.):
       │      1. Check users.wa_number (public.profiles.wa_number) to resolve caller profile_id.
       │      2. Check public.profiles_google_tokens for caller profile_id (READ-ONLY):
       │         • Rabbit AI Agent ONLY reads profiles_google_tokens.access_token & access_token_expire (UTC)!
       │         • FORBIDDEN: Rabbit MUST NEVER refresh profiles_google_tokens from bash / shell / curl!
       │         • IF access_token exists and access_token_expire (UTC) > current UTC time:
       │           use access_token directly in Google REST APIs (Authorization: Bearer).
       │           (A 5-min Supabase cron Edge Function automatically keeps access_token fresh).
       │         • IF NOT EXIST, access_token is NULL, or access_token_expire (UTC) <= current UTC time:
       │           MUST ask user to ask admin to register/re-authorize OAuth2 Google manually.
       │         • Strictly NOT using gog openclaw!
       ▼
Supabase CRM Database (PostgreSQL / PostgREST) 🗄️
  ├── public.profiles               (Team roster, roles, wa_number & google_oauth)
  ├── public.profiles_google_tokens (Google Workspace OAuth tokens & personal ownership)
  ├── public.clients                (Organizations, sponsors & commissioners)
  ├── public.projects               (Creative initiatives & deliverables)
  ├── public.project_profiles       (Project team membership junction)
  ├── public.tasks                  (Action items, milestone check dates & labeled links)
  ├── public.task_profiles          (Task assignees junction)
  ├── public.pwds                   (PWD artists & talents registry with created_by/updated_by)
  ├── public.sales                  (Revenue deals & pipeline entries)
  ├── public.sale_stages            (Stage progression history & PIC assignment)
  └── public.notifications          (System activity & assignment alerts)
       │ (Structured JSON responses)
       ▼
Rabbit Agent 🐇
       │ (Formats response with WhatsApp markdown & visual markers)
       ▼
WhatsApp User 📱 (Clean, scannable mobile response in SGT)
```

---

## Access Control & Operations Boundary

### Role-Based Access Scoping via `profiles.wa_number` & `profiles.role`
Rabbit WhatsApp Agent identifies incoming senders using their WhatsApp mobile number mapped to `public.profiles.wa_number`. The agent resolves the user profile and applies strict Role-Based Access Control:

1. **Role `admin` (Executive & Leadership)**:
   - **Global Visibility**: Can view all projects, tasks, clients, PWD directory records (`public.pwds`), sales deals, stages, and team rosters across the workspace.
   - **Full CRU & Manage (Create, Read, Update)**: Authorized to read, create, update, and manage any project, task, client, PWD artist/talent record (`pwds`), sale, or pipeline stage (always recording `created_by` and `updated_by` as `:caller_profile_id`).
   - **Deletion Policy**: Hard deletion is strictly prohibited over WhatsApp for all users and all tables (including `pwds`, `tasks`, `projects`, `clients`, `sales`, `sale_stages`, and `profiles`); admins must archive records, update status/notes, or use the web dashboard when permanent removal is truly required.

2. **Role `member` & `guest` (Team Members, Artists & External Partners)**:
   - **Scoped Projects Visibility**: Can **ONLY see projects** where they are explicitly assigned in `public.project_profiles` OR assigned to tasks within that project via `public.task_profiles` (or `tasks.assignee_id`):
     ```sql
     select distinct p.* from public.projects p
     left join public.project_profiles pp on pp.project_id = p.id
     left join public.tasks t on t.project_id = p.id
     left join public.task_profiles tp on tp.task_id = t.id
     where pp.profile_id = :caller_profile_id 
        or tp.profile_id = :caller_profile_id 
        or t.assignee_id = :caller_profile_id;
     ```
   - **Scoped Tasks Visibility**: Can **ONLY see tasks** where they are assigned in `public.task_profiles` or as `tasks.assignee_id`:
     ```sql
     select t.* from public.tasks t
     left join public.task_profiles tp on tp.task_id = t.id
     where tp.profile_id = :caller_profile_id or t.assignee_id = :caller_profile_id;
     ```
   - **CRU Scoping**: Can create tasks within their assigned projects, and update task status/notes on their assigned tasks. Cannot view or alter projects or tasks outside their assignments.
   - **Financial/Sales & PWD Registry Restriction**: Sales pipeline, deal valuations, `/pwd` (`public.pwds` personal contacts/rates), and `/users` administration are restricted to `admin` role only and hidden from `member` and `guest` queries.

3. **Unregistered WhatsApp Mobile Numbers**:
   - If an inbound WhatsApp message originates from a phone number not found in `public.profiles.wa_number` (or belonging to a deactivated user where `is_deleted = true`), the agent rejects CRM queries and prompts:
     > *"⚠️ Your WhatsApp number (+65...) is not linked to an active Collective Perspectives profile. Please ask an administrator to add your WA Mobile number on the `/users` page."*

- **Allowed Operations (Read, Create, Update & Manage)**:
  - `READ`: Query lists, metrics, revenue summaries, record details, PWD talent/accessibility/rate profiles (admin), milestone status, and task assignments (respecting role-based scoping above).
  - `CREATE`: Insert new tasks, projects, clients, PWD artist records (`pwds` with `created_by` & `updated_by` — admin), sales deals, pipeline stages, and notifications.
  - `UPDATE` / `MANAGE`: Modify record fields (task status, priority, due dates, check dates, links, assignees; project details; PWD talent/rate/accessibility/collaboration/notes with `updated_by`; deal amounts, stage progressions, and notes).
- **Prohibited Operations (NO DELETE)**:
  - ❌ `DELETE`: Any `DELETE`, `TRUNCATE`, or `DROP` statement across any table (`pwds`, `tasks`, `projects`, `clients`, `sales`, `sale_stages`, `profiles`, etc.) is strictly forbidden over WhatsApp. Attempted deletions must be intercepted and rejected with a helpful alternative (e.g., archiving projects, marking tasks as `done`, adding an inactive note to a PWD record, or progressing deals to `Lost`).

---

## CRM Cockpit Modules & Capabilities

The Collective Perspectives web cockpit is structured into core operational modules:

| Route | Cockpit Module | Purpose & Table Mapping |
| :--- | :--- | :--- |
| `/` | **Executive Dashboard** | High-level KPIs, active projects, pipeline funnel, closed sales metric (calculates **Closed sales only** where latest stage is `Closed`, with a compact **monthly filter** defaulting to current month), upcoming milestones, recent team activity. |
| `/projects` | **Project Portfolio** | Creative exhibitions, workshops, and commissions. Features top toolbar **Assignee** filter (admin can filter by all assignees or specific user/self; non-admin strictly sees self projects based on `project_profiles` and `task_profiles` lookup to `tasks.project_id`). |
| `/tasks` | **Task Workspace** | Interactive list and Kanban boards. Features priority levels, due dates, **milestone check dates (🚩)**, and **multiple labeled links (JSONB)**. |
| `/gantt` | **Interactive Gantt** | Timeline and scheduling engine with milestone flags (`check_date`), dependency awareness, and direct resource links. |
| `/pipelines` & `/sales` | **Sales Pipeline** | Commercial deals and sponsorship tracker with top filter toolbar. Summary metric dynamically displays **"Pipeline"** (PIPELINE) by default, or **"Closed"** (CLOSED) when Stage Status filter is set to Closed. Tracks progression through `Opportunity` ➔ `Discussion` ➔ `Closed` / `Lost` with PIC and value history in `sale_stages`. |
| `/clients` | **Client Directory** | Corporate partners, arts councils, and commissioners. Tracks relationship history, contacts, and linked deal **Pipeline** (formerly Total Revenue). |
| `/pwd` | **PWD Directory** _(Admin Only)_ | Registry of Persons with Disabilities (PWD) artists & talents (`public.pwds`): S/N, name, disability type, age/gender, primary talent & secondary role, standard rate & currency, contacts, portfolio link, accessibility requirements, previous collaborations, notes, search & sort, **Created By** & **Updated By** audit columns, plus **CSV Template**, **Export CSV**, and **validated Import CSV** (requires mandatory `Artist Name`). |
| `/users` | **Team Roster** | Member management, avatar colors, contact info, and Role-Based Access Control (`admin`, `member`, `guest`). |
| `/reports` | **Impact & Finance Reports**| Delivery and financial reports. Financial metric is labeled **"Pipeline"** by default; if Stage Status filter is selected as **"Closed"**, the metric dynamically renames to **"Closed"**. |

---

## Detailed Supabase Schema Specification

All UUIDs use standard RFC 4122 v4 strings. Schemas reflect all migrations up to `20261029000000_pwds_created_updated_by.sql`.

### 1. `public.profiles` (Team Roster & RBAC)
Stores team members, artists, coordinators, and administrators.
```sql
create table public.profiles (
  id            uuid primary key default gen_random_uuid(),
  auth_user_id  uuid unique,
  name          text not null,
  email         text not null unique,
  avatar_color  text,
  role          text not null default 'guest', -- 'admin' | 'member' | 'guest'
  avatar_url    text,
  wa_number     text, -- WhatsApp phone number (e.g. '+6591234567') for mobile identity & RBAC
  is_deleted    boolean default false,
  deleted_at    timestamptz,
  created_at    timestamptz not null default now()
);
```
- **Functionality**:
  - `wa_number`: Key identifier for Rabbit Agent WhatsApp inbound messages. The agent extracts the sender phone number and looks up the matching profile to verify identity and determine permissions.
  - `role`: Controls permissions.
    - `admin`: Can view all projects, tasks, sales, and clients; full CRU.
    - `member` & `guest`: Scoped strictly to projects in `project_profiles` and tasks in `task_profiles`.
  - Soft Delete: Members are never hard-deleted. When removing a user, `is_deleted = true` and `deleted_at = now()` are set.
- **Agent Filter Directive**: Always filter active profiles with:
  ```sql
  deleted_at is null and (is_deleted is null or is_deleted = false)
  ```

---

### 2. `public.clients` (Organizations & Commercial Partners)
Stores corporate clients, institutional partners, and commissioners.
```sql
create table public.clients (
  id          uuid primary key default gen_random_uuid(),
  name        text not null unique,
  created_at  timestamptz not null default now(),
  created_by  uuid references public.profiles (id) on delete set null,
  updated_at  timestamptz not null default now(),
  updated_by  uuid references public.profiles (id) on delete set null
);
```
- **Functionality**: Normalized company registry. Referenced by `sales.client_id` to aggregate lifetime commercial value and active opportunities per partner.

---

### 3. `public.projects` (Creative Projects & Deliverables)
Tracks exhibitions, community workshops, brand partnerships, and studio initiatives.
```sql
create table public.projects (
  id          uuid primary key default gen_random_uuid(),
  title       text not null,
  description text not null default '',
  status      text not null default 'active', -- 'active' | 'on_hold' | 'completed' | 'archived'
  color       text,
  owner_id    uuid references public.profiles (id) on delete set null,
  member_ids  uuid[] not null default '{}'::uuid[],
  start_date  date,
  end_date    date,
  created_at  timestamptz not null default now()
);
```
- **Functionality**: Groups deliverables, tasks, and sales.
- **Security Rule**: Enforced by RLS (`projects_delete_admin_only`), non-admin users cannot delete projects.

---

### 4. `public.project_profiles` (Project Membership Junction)
Manages multi-user assignment and access control for projects.
```sql
create table public.project_profiles (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid not null references public.projects (id) on delete cascade,
  profile_id  uuid not null references public.profiles (id) on delete cascade,
  created_at  timestamptz not null default now(),
  constraint uq_project_profiles_project_profile unique (project_id, profile_id)
);
```
- **Functionality**: Allows assigning multiple members and guests to projects. Team members see projects they are assigned to via `project_profiles` or task assignments.
- **Indexes**: `idx_project_profiles_project` on `project_id`, `idx_project_profiles_profile` on `profile_id`.

---

### 5. `public.tasks` (Action Items & Task Kanban)
Actionable items nested inside projects.
```sql
create table public.tasks (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid references public.projects (id) on delete cascade,
  title       text not null,
  description text not null default '',
  status      text not null default 'todo', -- 'todo' | 'in_progress' | 'review' | 'done'
  priority    text not null default 'medium', -- 'low' | 'medium' | 'high' | 'urgent'
  assignee_id uuid references public.profiles (id) on delete set null,
  start_date  date,
  due_date    date,
  check_date  date,                             -- Milestone check / review date (Flag 🚩)
  link        text,                             -- Legacy / fallback single URL
  links       jsonb not null default '[]'::jsonb, -- Multiple labeled links array
  tags        text[] not null default '{}'::text[],
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now()
);
```
- **Functionality**:
  - `check_date`: Optional milestone checkpoint date (visualized with a blue flag 🚩 in the Cockpit and Gantt view). Used for pre-deadline audits, framing checks, or client review sessions.
  - `links` (JSONB): Array of objects representing labeled external resources:
    ```json
    [
      { "id": "link-1", "label": "Figma Mockup", "url": "https://figma.com/file/..." },
      { "id": "link-2", "label": "Design Brief", "url": "https://docs.google.com/..." }
    ]
    ```
    - Managed atomically with the task record.
    - Indexed via GIN index: `idx_tasks_links`.
  - `link` (text): Maintained for backwards compatibility and synchronized with the first entry of `links`.

---

### 6. `public.sales` (Pipeline Deals & Revenue Records)
Commercial opportunities and confirmed revenue in Singapore Dollars (SGD).
```sql
create table public.sales (
  id          uuid primary key default gen_random_uuid(),
  project_id  uuid references public.projects (id) on delete cascade,
  amount      numeric(12, 2) not null default 0,
  client_id   uuid references public.clients (id) on delete set null,
  type        text not null default 'commission', -- 'commission' | 'artwork' | 'workshop' | 'sponsorship' | 'grant'
  date        date,
  notes       text not null default '',
  created_at  timestamptz not null default now()
);
```
- **Functionality**: Records monetary value, client reference, deal category, and associated project.

---

### 7. `public.sale_stages` (Pipeline Stage History)
Historical audit trail of pipeline progression.
```sql
create table public.sale_stages (
  id              uuid primary key default gen_random_uuid(),
  sale_id         uuid not null references public.sales (id) on delete cascade,
  status          text not null check (status in ('Opportunity', 'Discussion', 'Closed', 'Lost')),
  date            timestamptz not null default now(),
  pic_profile_id  uuid references public.profiles (id) on delete set null,
  value           numeric(12, 2) not null default 0,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  created_by      uuid references public.profiles (id) on delete set null,
  updated_by      uuid references public.profiles (id) on delete set null
);
```
- **Functionality**:
  - Every stage change inserts a new record into `public.sale_stages`.
  - `status`: Deal state (`Opportunity`, `Discussion`, `Closed`, `Lost`).
  - `pic_profile_id`: Person in Charge for this stage.
  - `value`: Active valuation at this progression milestone.
- **Current Status Determination**: The current stage status of a deal is derived from the **latest record** ordered by `created_at desc limit 1`.

---

### 8. `public.notifications` (Activity Alerts & Assignments)
System notifications and assignment alerts.
```sql
create table public.notifications (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid references public.profiles (id) on delete cascade,
  message    text not null,
  type       text not null default 'update', -- 'assignment' | 'update' | 'deadline' | 'mention' | 'comment'
  is_read    boolean not null default false,
  related_id uuid,
  created_at timestamptz not null default now()
);
```

#### Automated Triggers & Email Webhook Flow:
1. **Task Assignment Trigger (`tr_task_assignment_notification` on `public.tasks`)**:
   - Whenever a task is **created** with an `assignee_id`, or **updated** with a new `assignee_id`:
   - A trigger automatically inserts a record into `public.notifications` with `user_id = assignee_id`, `type = 'assignment'`, `related_id = task.id`, and formatted message:
     `You have been assigned to task: "[Task Title]" in project "[Project Title]"`
2. **Webhook Listener Trigger (`tr_notifications_webhook_listener` on `public.notifications`)**:
   - Upon insert into `public.notifications`, an automated trigger retrieves the recipient's email and name from `public.profiles` (`where id = NEW.user_id`).
   - Inserts a pending tracking row into `public.notification_webhook_logs`.
   - Reads `BASE_URL` and `SERVICE_ROLE_KEY` directly from `public.app_config`:
     ```sql
     -- public.app_config stores key-value pairs:
     -- key = 'BASE_URL',         value = 'https://<your-project-ref>.supabase.co'
     -- key = 'SERVICE_ROLE_KEY', value = 'eyJhbGciOi...'
     -- key = 'RESEND_API_KEY',   value = 're_123456789...'
     ```
   - Automatically appends `/functions/v1/send-notification-email` and dispatches an asynchronous HTTP POST webhook via `pg_net` (`extensions.http_post`).
3. **Audit Log Table (`public.notification_webhook_logs`)**:
   ```sql
   create table public.notification_webhook_logs (
     id               uuid primary key default gen_random_uuid(),
     notification_id  uuid references public.notifications (id) on delete cascade,
     user_id          uuid references public.profiles (id) on delete set null,
     recipient_email  text,
     status           text not null default 'pending', -- 'pending' | 'sent' | 'failed' | 'simulated'
     payload          jsonb,
     response_code    integer,
     response_body    text,
     error_message    text,
     created_at       timestamptz not null default now(),
     updated_at       timestamptz not null default now()
   );
   ```
4. **Supabase Edge Function (`send-notification-email`)**:
   - Path: `supabase/functions/send-notification-email/index.ts`
   - Also mirrored in Next.js API route: `src/app/api/notifications/webhook/route.ts`
   - Fetches `RESEND_API_KEY` from `public.app_config` (falling back to environment variable if not present).
   - Fetches rich task details (due date, milestone check date, project title, labeled links).
   - Generates high-contrast branded HTML email for Collective Perspectives.
   - Dispatches email via Resend (`RESEND_API_KEY`) to `profiles.email` (or runs simulated dispatch with logging in local/test environments).
   - Updates `notification_webhook_logs` status to `sent` or `failed`.

---

### 9. `public.profiles_google_tokens` (Google Workspace Tokens & User Ownership)
Stores OAuth 2.0 access credentials for team members who have linked their Google Workspace account.
```sql
create table public.profiles_google_tokens (
  id                   uuid primary key default gen_random_uuid(),
  profile_id           uuid not null references public.profiles (id) on delete cascade,
  google_client_id     text,
  google_client_secret text,
  google_refresh_token text,
  access_token         text,
  access_token_expire  timestamptz, -- ALWAYS stored in UTC time (e.g. '2026-12-08T10:15:00Z')
  created_at           timestamptz not null default now(),
  constraint uq_profiles_google_tokens_profile unique (profile_id)
);
```

#### Automated 5-Minute Scheduler (Edge Function & Supabase Cron):
A background cron worker runs every 5 minutes (`*/5 * * * *`) via Supabase `pg_cron` invoking the Edge Function `schedule-refresh-google-tokens`:
- **Query**: Selects all rows where `google_refresh_token` is not null.
- **Refresh Condition (evaluated in UTC time)**:
  1. If `access_token` is NULL or `access_token_expire` is NULL: generates `access_token` and `access_token_expire` (UTC) using `google_refresh_token` and saves them to `profiles_google_tokens`.
  2. If `(access_token_expire - 5 minutes) <= currentUtcTime`: automatically calls Google OAuth (`https://oauth2.googleapis.com/token`) to replace `access_token` and `access_token_expire` (UTC) before it can expire.
- **Result**: `public.profiles_google_tokens.access_token` is kept perpetually fresh, valid, and unexpired 24/7 in the backend without any agent or user intervention.

#### Rabbit Agent Ownership & Strict Token Rules for Google Workspace:
Because the 5-minute scheduler continuously maintains active access tokens, **Rabbit AI Agent ONLY reads `profiles_google_tokens.access_token` and `profiles_google_tokens.access_token_expire` (UTC)** for Google Workspace ownership based on `profiles_google_tokens.profile_id`:
- **Google Calendar**: Creating events, scheduling milestone review sessions, client meetings, or inviting collaborators.
- **Google Sheets**: Exporting task rosters, financial pipeline sheets, sponsor budgets, or milestone delivery logs.
- **Google Docs**: Generating meeting briefs, exhibition curate sheets, proposals, or minutes.
- **Google Drive**: Creating project asset folders, uploading artwork proofs, or generating shareable links.

> ⛔ **CRITICAL RULES — NO BASH TOKEN REFRESH & UTC EXPIRATION TIME:**
> 1. **FORBID Refreshing `profiles_google_tokens` from Bash**:
>    - Rabbit Agent is **STRICTLY FORBIDDEN from refreshing `profiles_google_tokens` from bash** (no `curl`, shell scripts, python/node snippets, `oauth2.googleapis.com/token` calls, `refresh-google-token` calls, or SQL `UPDATE` statements on `profiles_google_tokens` from bash/CLI).
>    - Rabbit Agent has **READ-ONLY** access to `access_token` and `access_token_expire` on `public.profiles_google_tokens`, and MUST NEVER read or exchange `google_refresh_token` or `google_client_secret`.
> 2. **`access_token_expire` IS UTC TIME**:
>    - `profiles_google_tokens.access_token_expire` (`timestamptz`) is **always stored in UTC time** (e.g., `2026-12-08T10:15:00Z`), **NOT** Singapore Time (`SGT` / `UTC+8`).
>    - Always compare `access_token_expire` against **current UTC time** (e.g., `now() AT TIME ZONE 'UTC'` / `new Date().toISOString()` / epoch milliseconds `Date.now()`). Never compare a raw UTC timestamp against SGT wall-clock time without timezone awareness (8-hour offset bug).
>    - When displaying `access_token_expire` to a user on WhatsApp, convert UTC → SGT (`UTC+8`) or explicitly label `(UTC)`.

**Execution Protocol for Rabbit Agent:**
1. **Check WhatsApp Number (`users.wa_number`)**:
   Match the incoming WhatsApp caller mobile number against `users.wa_number` (`public.profiles.wa_number`) to resolve `caller_profile_id`.
2. **Fetch `profiles_google_tokens.access_token` & `access_token_expire` (UTC)**:
   Query `public.profiles_google_tokens` (read-only) to retrieve `access_token` and check UTC expiry:
   ```sql
   select
     access_token,
     access_token_expire at time zone 'UTC' as access_token_expire_utc,
     (access_token is not null and access_token_expire > (now() at time zone 'UTC')) as is_valid_utc
   from public.profiles_google_tokens
   where profile_id = :caller_profile_id;
   ```
3. **If `access_token` EXISTS, is NOT NULL, and `access_token_expire` (UTC) > current UTC time**:
   - Rabbit **ONLY uses `profiles_google_tokens.access_token`** directly as `Authorization: Bearer <access_token>` in Google Workspace REST APIs!
   - Rabbit NEVER executes OAuth refresh flows or bash scripts during user chat.
   - Caller is guaranteed direct personal ownership of all created events, sheets, docs, and drive files.
   - Return the direct Google URL to the user in the WhatsApp response.
4. **If `profiles_google_tokens` does NOT exist, `access_token` is NULL, `access_token_expire` (UTC) is expired, OR Google API returns `401` / `invalid_grant`**:
   - **Do NOT attempt to refresh `profiles_google_tokens` from bash!**
   - Rabbit **MUST stop and ask user to contact / ask admin to register or re-authorize OAuth2 Google manually**:
     > *"⚠️ Your Google Workspace access token is unavailable or expired. I cannot refresh Google credentials directly—please ask an admin to re-register your OAuth2 Google credentials manually (or check the 5-minute refresh scheduler)."*
   - Do NOT fall back to generic service account, and do NOT fail silently.
5. **Strict Requirement — NOT Using `gog openclaw`**:
   - Rabbit Agent is **strictly prohibited from using `gog openclaw`** (the OpenClaw Google Workspace CLI/plugin).
   - All Google Workspace interactions MUST be performed using direct REST APIs authenticated with `profiles_google_tokens.access_token`.

#### Manual Connection Test Edge Function (`test-google-connection`):
- **Path**: `supabase/functions/test-google-connection/index.ts`
- **Purpose**: Non-mutating manual diagnostic Edge Function for administrators to verify live Google account connectivity and inspect the **last / latest Google Spreadsheet** in Google Drive for a single profile (`profile_id`, `wa_number`, or `email`) or all linked profiles.
- **Behavior**:
  1. Reads `profiles_google_tokens` (`access_token`, `access_token_expire`) and evaluates expiration strictly in **UTC time** (`checked_at_utc`, `access_token_expire_utc`, `is_expired_utc`). Does **not** perform any bash or inline token refresh.
  2. Calls Google Drive `about` (`https://www.googleapis.com/drive/v3/about?fields=user`) and OAuth2 `userinfo` to verify the connected Google account email and display name.
  3. Queries Google Drive v3 (`mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`, ordered by `modifiedTime desc`) and Google Sheets API v4 to return the **latest modified Google Spreadsheet** (`id`, `name`, `modified_time_utc`, `web_view_link`, `owners`, and `sheet_tabs`).
- **Manual Invocation Example**:
  ```http
  POST /functions/v1/test-google-connection
  Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}
  Content-Type: application/json

  {
    "profile_id": "<caller_profile_id>"
  }
  ```
  _(Omit `profile_id` / `wa_number` / `email` to test all registered `profiles_google_tokens` rows at once.)_

---

### 10. `public.pwds` (Persons with Disabilities Registry & Audit Tracking)
Unified registry for Persons with Disabilities (PWD) artists & talents, accessibility requirements, engagement rates, collaborations, and audit ownership (`/pwd`).
```sql
create table public.pwds (
  id                         uuid primary key default gen_random_uuid(),
  serial_no                  integer,
  name                       text not null,
  email                      text,
  mobile_phone               text,
  primary_talent             text,
  secondary_role             text,
  disability_type            text,
  age                        integer check (age is null or (age >= 0 and age <= 150)),
  gender                     text,
  standard_rate              numeric(12, 2) check (standard_rate is null or standard_rate >= 0),
  currency                   text not null default 'SGD',
  accessibility_requirements text,
  previous_collaborations    text,
  portfolio_link             text,
  notes                      text,
  created_at                 timestamptz not null default now(),
  created_by                 uuid references public.profiles (id) on delete set null,
  updated_at                 timestamptz not null default now(),
  updated_by                 uuid references public.profiles (id) on delete set null
);
```
- **Audit Columns & Trigger (`trg_pwds_audit_fields` / `set_pwds_audit_fields()`)**:
  - Tracks `created_by` and `updated_by` referencing `public.profiles(id)`.
  - Since Rabbit Agent connects via server-side Service Role (`auth.uid()` is null), Rabbit **MUST explicitly pass**:
    - On `CREATE`: `created_by = :caller_profile_id` and `updated_by = :caller_profile_id`.
    - On `UPDATE`: `updated_by = :caller_profile_id` and `updated_at = now()`.
- **Access & Safety Rules for Rabbit Agent**:
  - **Can Read, Create, Update & Manage** by Rabbit Agent for `role = 'admin'` callers.
  - **Admin-Only Privacy**: Reject `member` and `guest` queries for `public.pwds` to protect artist contact details, disability records, and rate scales (matching `/pwd` web access restriction).
  - **NO DELETE**: Rabbit Agent **MUST NEVER delete** any `public.pwds` row. If an admin asks to remove a PWD record via WhatsApp, decline deletion and offer to update `notes` (e.g., marking `[Inactive]`) or direct them to `/pwd` on the web dashboard.

---

## Integration Methods & API Patterns

OpenClaw connects to Supabase via standard **PostgREST HTTP API** or direct **PostgreSQL client**.

### Required Environment Configuration
```env
SUPABASE_URL=https://your-project.supabase.co
SUPABASE_SERVICE_ROLE_KEY=eyJhbGciOi...  # For server-side backend agent
SUPABASE_ANON_KEY=eyJhbGciOi...          # Optional for client queries
```

### Headers for PostgREST Requests
```http
apikey: ${SUPABASE_SERVICE_ROLE_KEY}
Authorization: Bearer ${SUPABASE_SERVICE_ROLE_KEY}
Content-Type: application/json
Prefer: return=representation
```

---

## Standard PostgREST & SQL Query Patterns

### 1. READ: List Open Tasks with Check Dates, Labeled Links & Assignee
```http
GET /rest/v1/tasks?select=id,title,status,priority,due_date,check_date,links,project:project_id(title),assignee:assignee_id(name)&status=neq.done&order=due_date.asc.nullslast&limit=15
```
SQL equivalent:
```sql
select 
  t.id, 
  t.title, 
  t.status, 
  t.priority, 
  t.due_date, 
  t.check_date,
  t.links,
  p.title as project_title, 
  pr.name as assignee_name
from public.tasks t
left join public.projects p on t.project_id = p.id
left join public.profiles pr on t.assignee_id = pr.id
where t.status != 'done'
order by t.due_date asc nulls last
limit 15;
```

### 2. CREATE: Add New Task with Milestone Check Date and Multiple Labeled Links
```http
POST /rest/v1/tasks
{
  "title": "Prepare framing quote and canvas mount",
  "project_id": "8f3b2075-8025-4c60-a2d0-e17f7b244793",
  "assignee_id": "41a12345-0000-0000-0000-000000000001",
  "status": "todo",
  "priority": "high",
  "due_date": "2026-09-28",
  "check_date": "2026-09-25",
  "link": "https://figma.com/file/framing-specs",
  "links": [
    { "id": "link-1", "label": "Figma Specs", "url": "https://figma.com/file/framing-specs" },
    { "id": "link-2", "label": "Supplier Quote Doc", "url": "https://docs.google.com/document/d/123" }
  ]
}
```

### 3. UPDATE: Progress Task Status & Append Resource Link
```http
PATCH /rest/v1/tasks?id=eq.7e92bb19-482a-43c3-8f64-88f57ad19623
{
  "status": "in_progress",
  "links": [
    { "id": "link-1", "label": "PR Draft", "url": "https://github.com/org/repo/pull/42" }
  ]
}
```

### 4. READ: Active Sales Pipeline with Latest Stage and PIC
```sql
select 
  s.id, 
  s.amount, 
  s.type, 
  s.date,
  c.name as client_name,
  p.title as project_title,
  st.status as stage_status,
  st.value as stage_value,
  pic.name as pic_name
from public.sales s
left join public.clients c on s.client_id = c.id
left join public.projects p on s.project_id = p.id
left join lateral (
  select status, value, pic_profile_id, created_at
  from public.sale_stages
  where sale_id = s.id
  order by created_at desc
  limit 1
) st on true
left join public.profiles pic on st.pic_profile_id = pic.id
order by s.created_at desc;
```

### 4b. READ: Closed Sales Only (Executive Dashboard Financial Metric & Monthly Filter)
The Dashboard (`/`) calculates confirmed closed revenue **only**—filtering sales whose latest stage (`sale_stages.status`) is `Closed`, rather than summing raw deals. It includes a compact monthly filter defaulting to the **current month** (`YYYY-MM`), with options to select another month or `all` (All Months):
```sql
-- 1. All Closed Sales with latest stage
select 
  s.id,
  coalesce(s.amount, st.value, 0) as amount,
  s.date as sale_date,
  st.date as stage_date,
  st.created_at as stage_created_at,
  c.name as client_name,
  p.title as project_title,
  st.status as stage_status,
  pic.name as pic_name
from public.sales s
join lateral (
  select status, value, pic_profile_id, date, created_at
  from public.sale_stages
  where sale_id = s.id
  order by created_at desc
  limit 1
) st on st.status = 'Closed'
left join public.clients c on s.client_id = c.id
left join public.projects p on s.project_id = p.id
left join public.profiles pic on st.pic_profile_id = pic.id
order by coalesce(st.date, st.created_at) desc;

-- 2. Aggregate Total Closed & This Month's Closed
select 
  coalesce(sum(s.amount), 0) as total_closed,
  coalesce(sum(case 
    when date_trunc('month', coalesce(st.date, st.created_at)) = date_trunc('month', now()) 
    then s.amount else 0 
  end), 0) as this_month_closed
from public.sales s
join lateral (
  select status, date, created_at
  from public.sale_stages
  where sale_id = s.id
  order by created_at desc
  limit 1
) st on st.status = 'Closed';
```

### 4c. READ: Reports Financial Metric (`/reports`) — Pipeline vs Closed
On `/reports`:
- By default, the metric is **Pipeline** (sum of all deals matching selected project/period filters).
- If the Stage Status filter is set to **`Closed`**, the metric label is dynamically renamed to **"Closed"** and only closed deals are summed.
```sql
-- Dynamic Reports Filter:
-- When stage_status filter is 'all': Label = "Pipeline", sums all deals in range.
-- When stage_status filter is 'Closed': Label = "Closed", sums only deals whose latest stage is 'Closed'.
select 
  s.id,
  s.amount,
  s.date,
  s.type,
  c.name as client_name,
  p.title as project_title,
  st.status as stage_status
from public.sales s
left join public.clients c on s.client_id = c.id
left join public.projects p on s.project_id = p.id
left join lateral (
  select status, created_at
  from public.sale_stages
  where sale_id = s.id
  order by created_at desc
  limit 1
) st on true
where (:stage_filter = 'all' or st.status = :stage_filter)
  and (:project_id = 'all' or s.project_id = :project_id);
```

### 4d. READ: Client Directory Pipeline Summary (`/clients`)
On `/clients`, total commercial volume is labeled **"Pipeline"** (formerly "Total Revenue"):
```sql
select 
  c.id,
  c.name,
  count(s.id) as deals_count,
  coalesce(sum(s.amount), 0) as client_pipeline
from public.clients c
left join public.sales s on s.client_id = c.id
group by c.id, c.name
order by client_pipeline desc;
```

### 5. CREATE: New Commercial Opportunity with Client Resolution & Initial Stage
When a WhatsApp user states:
*"Log a $30,000 corporate exhibition deal with Marina Bay Sands for Art Showcase 2026, stage Discussion, PIC Sarah"*:

1. Resolve or auto-create client:
   ```sql
   insert into public.clients (name) 
   values ('Marina Bay Sands') 
   on conflict (name) do update set updated_at = now() 
   returning id;
   ```
2. Insert sale:
   ```sql
   insert into public.sales (project_id, amount, client_id, type, notes)
   values ('<project_id>', 30000, '<client_id>', 'exhibition', 'Art Showcase 2026')
   returning id;
   ```
3. Insert initial stage:
   ```sql
   insert into public.sale_stages (sale_id, status, value, pic_profile_id, date)
   values ('<sale_id>', 'Discussion', 30000, '<sarah_profile_id>', now());
   ```

### 6. UPDATE: Advance Pipeline Stage
```sql
insert into public.sale_stages (sale_id, status, value, pic_profile_id, date)
values ('<sale_id>', 'Closed', 30000, '<sarah_profile_id>', now());
```

### 7. READ / SEARCH: PWD Directory Records (`admin` Only)
```http
GET /rest/v1/pwds?select=id,serial_no,name,email,mobile_phone,primary_talent,secondary_role,disability_type,age,gender,standard_rate,currency,accessibility_requirements,previous_collaborations,portfolio_link,notes,created_at,updated_at,creator:created_by(name),updater:updated_by(name)&order=name.asc
```
SQL equivalent:
```sql
select
  w.*,
  c.name as created_by_name,
  u.name as updated_by_name
from public.pwds w
left join public.profiles c on w.created_by = c.id
left join public.profiles u on w.updated_by = u.id
where (:search is null or (
  w.name ilike '%' || :search || '%'
  or w.primary_talent ilike '%' || :search || '%'
  or w.disability_type ilike '%' || :search || '%'
  or w.notes ilike '%' || :search || '%'
))
order by w.name asc;
```

### 8. CREATE: Add New PWD Record (`admin` Only — Sets `created_by` & `updated_by`)
```http
POST /rest/v1/pwds
{
  "serial_no": 4,
  "name": "Yue Ting",
  "primary_talent": "Quilling & Paper Jewelry",
  "disability_type": "Autism",
  "standard_rate": 250,
  "currency": "SGD",
  "portfolio_link": "https://www.artforgood.sg/featured-artists",
  "accessibility_requirements": "Quiet prep room before session",
  "created_by": "<caller_profile_id>",
  "updated_by": "<caller_profile_id>"
}
```

### 9. UPDATE / MANAGE: Update PWD Record (`admin` Only — Sets `updated_by`)
```http
PATCH /rest/v1/pwds?id=eq.<pwd_id>
{
  "standard_rate": 300,
  "accessibility_requirements": "Quiet prep room & visual schedule",
  "updated_by": "<caller_profile_id>"
}
```
> **Reminder**: Never issue `DELETE /rest/v1/pwds` or `DELETE FROM public.pwds`.

---

## Entity Resolution Guidelines for Natural Language
When interacting over WhatsApp:
- **People / Team Members**: Match against `profiles.name` using case-insensitive partial match (`ILIKE '%name%'`), filtering out soft-deleted users (`is_deleted = false`).
- **Clients**: Match against `clients.name`. If no exact match is found, propose auto-creating it.
- **Projects**: Match against `projects.title`. If multiple matches exist, provide a short numbered selection list.
- **Tasks**: Search open tasks by title substring within the active project context.
- **PWD Artists / Talents** (`admin` only): Match against `pwds.name`, `pwds.primary_talent`, `pwds.secondary_role`, `pwds.disability_type`, or `pwds.notes` using case-insensitive partial match (`ILIKE`).

---

## Safety Guardrail Implementation in OpenClaw

OpenClaw execution handlers must enforce a strict programmatic block against:
1. Destructive operations across every table (including `pwds`, `tasks`, `projects`, `clients`, `sales`, `sale_stages`, and `profiles`).
2. Refreshing or mutating `public.profiles_google_tokens` via bash / shell / OAuth token exchange commands.

```javascript
// OpenClaw safety interceptor
function beforeExecuteTool(toolName, params) {
  const payloadStr = JSON.stringify(params).toLowerCase();
  const blockedKeywords = ['delete', 'destroy', 'drop', 'truncate', 'remove'];
  
  if (toolName.toLowerCase().includes('delete') || 
      blockedKeywords.some(kw => payloadStr.includes(kw))) {
    throw new Error("DELETION_DISABLED_OVER_WHATSAPP");
  }

  // Forbid refreshing profiles_google_tokens from bash / shell tools
  const bashTools = ['bash', 'shell', 'exec', 'terminal', 'run_command'];
  const forbiddenTokenPatterns = [
    'profiles_google_tokens',
    'google_refresh_token',
    'oauth2.googleapis.com/token',
    'refresh-google-token',
    'schedule-refresh-google-tokens',
  ];

  if (
    bashTools.some(t => toolName.toLowerCase().includes(t)) &&
    forbiddenTokenPatterns.some(pat => payloadStr.includes(pat))
  ) {
    throw new Error("BASH_GOOGLE_TOKEN_REFRESH_FORBIDDEN");
  }
}
```
If triggered, Rabbit Agent immediately outputs the standard refusal and safe transition advice defined in `SOUL.md`.
