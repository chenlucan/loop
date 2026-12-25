// Loop for OpenCode desktop (Rune): Dashboard, Projects, Teams and Sessions on Home, and a Loop section in the sidebar.
// Loop's server (packages/loop) owns projects, teams, agents, tickets and schedules; this plugin draws them. Every Loop
// agent is an ordinary OpenCode session (`ses_loop_<id>`), so opening one shows OpenCode's own conversation view, with
// the full timeline and composer for steering.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

// Loop's desktop app listens on 7420; a development server often runs on 7421.
const SERVERS = ["http://127.0.0.1:7420", "http://127.0.0.1:7421"];
const POLL_SECONDS = 3;
const PERMISSIONS = Object.freeze([
    { value: "readonly", label: "Read-only: writes only its output file, no commands" },
    { value: "builder", label: "Builder: edits and runs commands, not OpenCode config" },
    { value: "full", label: "Full: OpenCode's defaults, no Loop rules" },
]);
const SECTIONS = Object.freeze([
    { id: "dashboard", label: "Dashboard" },
    { id: "projects", label: "Projects" },
    { id: "teams", label: "Teams" },
    { id: "sessions", label: "Sessions" },
]);

const LABEL = Object.freeze({ size: 12, color: "text-weak" });
const SMALL = Object.freeze({ size: 11, color: "text-weaker" });
const NAME = Object.freeze({ size: 13, weight: "semibold", color: "text-strong" });
const TITLE = Object.freeze({ size: 18, weight: "semibold", color: "text-strong" });
const CARD = Object.freeze({ w: 236, pad: 10, gap: 4, radius: 8, fill: "surface-1", border: "border-weak", hover: "surface-hover", cursor: "pointer" });
const ROW = Object.freeze({ w: "full", pad: 12, gap: 6, radius: 8, fill: "surface-1", border: "border-weak", hover: "surface-hover", cursor: "pointer" });
// Four ticket columns that fit Home's content width (about 740 points) with their gaps.
const TASK_COL = 176;
const STATUS_LABEL = Object.freeze({ todo: "To do", doing: "In progress", blocked: "Blocked", done: "Done" });
const STATUS_FILL = Object.freeze({ todo: "text-weaker", doing: "status-warning", blocked: "status-danger", done: "status-success" });

module.exports = plugin.defineWindow((ctx) => {
    const Http = ctx.GetService("Http");
    const Tabs = ctx.GetService("Tabs");
    const Dialog = ctx.GetService("Dialog");
    const Commands = ctx.GetService("Commands");
    const Workspace = ctx.GetService("Workspace");
    const Sessions = ctx.GetService("Sessions");
    const Composer = ctx.GetService("Composer");
    const changed = ctx.CreateSignal();
    // What the last poll found: the Loop server's state, or why there is none.
    let state = { kind: "connecting" };

    function set(next) {
        state = next;
        changed.Fire();
    }

    async function fetchState() {
        for (const base of SERVERS) {
            const res = await Http.FetchAsync({ url: `${base}/api/state`, timeout: 2 }).catch(() => null);
            if (res && res.ok) return { kind: "ready", base, data: res.json ?? JSON.parse(res.text) };
        }
        return { kind: "offline" };
    }

    task.spawn(async () => {
        for (;;) {
            const next = await fetchState();
            if (JSON.stringify(next) !== JSON.stringify(state)) set(next);
            loadRoles();
            await task.wait(POLL_SECONDS);
        }
    });

    // Sends a request to the Loop server, then refreshes. Resolves with the response, or null.
    function send(method, path, json) {
        if (state.kind !== "ready") return Promise.resolve(null);
        const base = state.base;
        return new Promise((resolve) =>
            task.spawn(async () => {
                const res = await Http.FetchAsync({ url: `${base}${path}`, method, json }).catch(() => null);
                set(await fetchState());
                loadDetail();
                resolve(res);
            }),
        );
    }

    const post = (path) => send("POST", path, {});
    const errorOf = (res) => (res ? (res.json && res.json.error) || res.text || `HTTP ${res.status}` : "Loop server unreachable");
    const projects = () => (state.kind === "ready" ? state.data.projects : []);
    const allTeams = () => projects().flatMap((p) => p.teams.map((t) => ({ ...t, project: p })));
    const allAgents = () => projects().flatMap((p) => p.agents);
    const findProject = (id) => projects().find((p) => p.id === id);
    const findTeam = (id) => allTeams().find((t) => t.id === id);
    const teamLabel = (team) => `${team.project.name} / ${team.name}`;
    const openAgent = (agent) => Tabs.Open({ sessionId: `ses_loop_${agent.id}` });
    const openAgentId = (id) => Tabs.Open({ sessionId: `ses_loop_${id}` });

    // In an agent's conversation, OpenCode's composer would otherwise use its default agent (Build), so a message
    // typed there would skip the agent's Loop permission profile. Select the agent's own OpenCode agent instead.
    // The catalog for the session's folder may load after the route changes, so retry briefly.
    Sessions.RoutedChanged.Connect((session) => {
        const agent = session && agentForSession(session.id);
        if (!agent || !agent.opencodeAgent) return;
        task.spawn(async () => {
            for (let attempt = 0; attempt < 20; attempt++) {
                if (Composer.Agent() === agent.opencodeAgent || Composer.SetAgent(agent.opencodeAgent)) return;
                await task.wait(0.25);
            }
        });
    });

    function agentForSession(sessionId) {
        if (!sessionId.startsWith("ses_loop_")) return undefined;
        const id = sessionId.slice("ses_loop_".length);
        return allAgents().find((agent) => agent.id === id);
    }

    // ---- Navigation: one section, and inside Projects and Teams either the list or one open item. ----
    let section = "dashboard";
    let openProject = "";
    let openTeam = "";
    // The dashboard's scope: "" (all projects), "p:<project id>" or "t:<team id>".
    let scope = "";
    let sessionFilter = "";

    function go(next, target) {
        section = next;
        if (next === "projects") openProject = target || "";
        if (next === "teams") openTeam = target || "";
        detail = null;
        loadDetail();
        if (next === "dashboard") loadMetrics();
        changed.Fire();
    }

    // From the sidebar: show the section on Home.
    function goHome(next, target) {
        go(next, target);
        Commands.Run("home");
    }

    // ---- Data that only some views need: progress, a project's tickets and activity, and run costs. ----
    let detail = null;
    let metrics = null;
    let metricsDays = 7;

    function scopeIds() {
        if (section === "projects" && openProject) return { project: openProject, team: "" };
        if (section === "teams" && openTeam) {
            const team = findTeam(openTeam);
            return { project: team ? team.projectId : "", team: openTeam };
        }
        if (section === "dashboard" && scope.startsWith("p:")) return { project: scope.slice(2), team: "" };
        if (section === "dashboard" && scope.startsWith("t:")) {
            const team = findTeam(scope.slice(2));
            return { project: team ? team.projectId : "", team: scope.slice(2) };
        }
        return { project: "", team: "" };
    }

    function loadDetail() {
        if (state.kind !== "ready") return;
        if (section === "sessions" || (section === "projects" && !openProject) || (section === "teams" && !openTeam)) return;
        const base = state.base;
        const ids = scopeIds();
        const key = `${section}:${ids.project}:${ids.team}`;
        const json = (res) => (res && res.ok ? res.json ?? JSON.parse(res.text) : null);
        task.spawn(async () => {
            const query = `${ids.project ? `project=${ids.project}&` : ""}${ids.team ? `team=${ids.team}&` : ""}days=7`;
            const progress = json(await Http.FetchAsync({ url: `${base}/api/progress?${query}` }).catch(() => null));
            const board = ids.project ? json(await Http.FetchAsync({ url: `${base}/api/projects/${ids.project}/board` }).catch(() => null)) : null;
            detail = { key, progress, board };
            changed.Fire();
        });
    }

    function loadMetrics() {
        if (state.kind !== "ready") return;
        const base = state.base;
        const ids = scopeIds();
        task.spawn(async () => {
            const res = await Http.FetchAsync({ url: `${base}/api/metrics?days=${metricsDays}${ids.project ? `&project=${ids.project}` : ""}` }).catch(() => null);
            metrics = res && res.ok ? res.json ?? JSON.parse(res.text) : null;
            changed.Fire();
        });
    }

    task.spawn(async () => {
        for (let tick = 1; ; tick++) {
            await task.wait(5);
            loadDetail();
            if (section === "dashboard" && tick % 3 === 0) loadMetrics();
        }
    });

    const detailFor = () => {
        const ids = scopeIds();
        return detail && detail.key === `${section}:${ids.project}:${ids.team}` ? detail : null;
    };

    // ---- Slots and commands ----
    ctx.AddSlot({ id: "home", at: "home.main", order: -10, render: (view) => view.Memo("home", changed.Version(), () => homeView(view)) });
    ctx.AddSlot({ id: "sidebar", at: "sidebar.section", render: (view) => view.Memo("sidebar", changed.Version(), () => sidebarView(view)) });

    // Jumps to the agent that ran most recently (or is running now), the one most likely to need a look.
    ctx.AddCommand({
        id: "open-latest",
        title: "Loop: Open latest agent session",
        bind: "mod+shift+l",
        run: () => {
            const latest = allAgents().toSorted((a, b) => Number(b.running) - Number(a.running) || (b.lastRun ? b.lastRun.startedAt : 0) - (a.lastRun ? a.lastRun.startedAt : 0))[0];
            if (latest) openAgent(latest);
        },
    });
    for (const s of SECTIONS) ctx.AddCommand({ id: `show-${s.id}`, title: `Loop: ${s.label}`, run: () => goHome(s.id) });
    ctx.AddCommand({ id: "refresh", title: "Loop: Refresh", run: () => task.spawn(async () => set(await fetchState())) });

    // ---- Models, shared by the dialogs. The list comes from `opencode models` through the Loop server; it can take seconds. ----
    let models = [];

    function loadModels() {
        if (models.length || state.kind !== "ready") return;
        const base = state.base;
        task.spawn(async () => {
            const res = await Http.FetchAsync({ url: `${base}/api/models`, timeout: 120 }).catch(() => null);
            models = res && res.ok ? res.json ?? JSON.parse(res.text) : [];
            changed.Fire();
        });
    }

    // The predefined roles (`/api/roles`): role, title, description and default interval.
    let roles = [];

    function loadRoles() {
        if (roles.length || state.kind !== "ready") return;
        const base = state.base;
        task.spawn(async () => {
            const res = await Http.FetchAsync({ url: `${base}/api/roles` }).catch(() => null);
            roles = res && res.ok ? res.json ?? JSON.parse(res.text) : [];
            changed.Fire();
        });
    }

    const CUSTOM = "__custom";
    const roleOptions = () => [...roles.map((r) => ({ value: r.role, label: r.title })), { value: CUSTOM, label: "Custom role…" }];
    const roleDescription = (name) => (name === CUSTOM ? "Any role name; its role file starts from a generic template." : (roles.find((r) => r.role === name) || { description: "" }).description);
    const roleEvery = (name) => (roles.find((r) => r.role === name) || { every: 60 }).every;

    function modelOptionsFor(current, emptyLabel) {
        return [{ value: "", label: emptyLabel || "Project default" }, ...[...new Set([current, ...models].filter(Boolean))].map((m) => ({ value: m, label: m }))];
    }

    // ---- Dialogs. Each is one explicit state: closed → editing → submitting → (closed | editing with an error).
    // Dialogs render directly, not through `view.Memo`: a memoized dialog doesn't move the keyboard focus to the field
    // that is clicked, so its fields can't be typed in. ----
    const field = (label, key, editor, extra) => ui.col({ gap: 4 }, [ui.text(label, LABEL), ui.field({ key, w: "full", editor, ...(extra || {}) })]);
    const selectField = (label, key, value, options, onChange) => ui.col({ gap: 4 }, [ui.text(label, LABEL), ui.select({ key, value, options, onChange })]);
    const errorText = (message) => (message ? ui.text(message, { size: 12, color: "status-danger", wrap: true }) : null);
    const footer = (view, prefix, busy, verb, busyVerb, onSubmit) =>
        ui.row({ key: `${prefix}-footer`, w: "full", px: 16, py: 12, gap: 8, justify: "end" }, [
            ui.button({ key: `${prefix}-cancel`, text: "Cancel", variant: "ghost", onPress: view.Handler(() => Dialog.Close()) }),
            ui.button({ key: `${prefix}-submit`, text: busy ? busyVerb : verb, variant: "primary", disabled: busy, onPress: view.Handler(onSubmit) }),
        ]);
    // A dialog's body scrolls when it's taller than the dialog, so the footer's buttons stay in view.
    const body = (key, children) => ui.col({ key, w: "full", px: 16, pt: 4, pb: 8, gap: 10, shrink: true, minH: 0, scrollY: true }, children);

    // Runs a dialog's request: on success closes it and calls `then`, else shows the server's error.
    function submitDialog(get, put, request, then) {
        const editing = get();
        if (editing.tag !== "editing") return;
        put({ ...editing, tag: "submitting", error: "" });
        changed.Fire();
        request(editing).then((res) => {
            if (get().tag !== "submitting") return;
            if (res && res.ok) {
                put({ tag: "closed" });
                Dialog.Close();
                if (then) then(res.json ?? (res.text ? JSON.parse(res.text) : null));
            } else {
                put({ ...editing, tag: "editing", error: errorOf(res) });
            }
            changed.Fire();
        });
    }

    // New project.
    const projName = ctx.CreateEditor("");
    const projDescription = ctx.CreateEditor("");
    const projRepo = ctx.CreateEditor("");
    const projFiles = ctx.CreateEditor("");
    const projBase = ctx.CreateEditor("");
    let newProject = { tag: "closed" };

    function openNewProject() {
        for (const e of [projName, projDescription, projRepo, projFiles, projBase]) e.SetText("");
        newProject = { tag: "editing", model: "", error: "" };
        changed.Fire();
        Dialog.Open("new-project");
        loadModels();
    }

    ctx.AddDialog({
        id: "new-project",
        title: "New project",
        size: "tall",
        onDismiss: () => (newProject = { tag: "closed" }),
        render: (view) => {
            if (newProject.tag === "closed") return null;
            const busy = newProject.tag === "submitting";
            return ui.col({ key: "loop-np", w: "full", fill: "bg-base", shrink: true, minH: 0 }, [
                ui.dialogHeader({ key: "loop-np-header", title: "New project", description: "A project is a folder your agents work in, best a git repository: then each agent works on its own branch." }),
                body("loop-np-body", [
                    field("Name (empty: the folder's name)", "loop-np-name", projName, { placeholder: "trading-bot" }),
                    field("What it is", "loop-np-description", projDescription, { multiline: true, placeholder: "A momentum trading strategy for US equities, from research to paper trading" }),
                    ui.col({ gap: 4 }, [
                        ui.text("Folder (a git repository is best)", LABEL),
                        ui.row({ w: "full", gap: 6, align: "center" }, [
                            ui.field({ key: "loop-np-repo", grow: 1, shrink: true, minW: 0, editor: projRepo, placeholder: "/path/to/folder" }),
                            ui.button({ key: "loop-np-choose", text: "Choose…", size: "small", variant: "outline", onPress: view.Handler(() => task.spawn(async () => {
                                const dir = await Workspace.PickDirectoryAsync({ title: "Choose the project's folder" }).catch(() => null);
                                if (dir) projRepo.SetText(dir);
                                if (dir && !projName.Text().trim()) projName.SetText(dir.split(/[\\/]/).filter(Boolean).pop() || "");
                                changed.Fire();
                            })) }),
                        ]),
                    ]),
                    field("Purpose and design files: files, folders or patterns, comma separated", "loop-np-files", projFiles, { placeholder: "docs/*.md, README.md" }),
                    field("Base branch, for a git repository (empty: its current branch)", "loop-np-base", projBase),
                    selectField(models.length ? "Default model" : "Default model (loading the list…)", "loop-np-model", newProject.model, modelOptionsFor(newProject.model, "OpenCode's default"), view.Handler((event) => {
                        if (newProject.tag === "editing") newProject = { ...newProject, model: event.value ?? "" };
                        changed.Fire();
                    })),
                    errorText(newProject.error),
                ]),
                footer(view, "loop-np", busy, "Create", "Creating…", () =>
                    submitDialog(() => newProject, (v) => (newProject = v), (editing) => send("POST", "/api/projects", {
                        name: projName.Text().trim(),
                        description: projDescription.Text(),
                        repo: projRepo.Text().trim(),
                        contextFiles: projFiles.Text(),
                        baseBranch: projBase.Text().trim(),
                        defaultModel: editing.model,
                    }), (project) => project && go("projects", project.id))),
            ]);
        },
    });

    // Edit project. The name and repository stay as created: worktrees and branches are named after them.
    const editDescription = ctx.CreateEditor("");
    const editFiles = ctx.CreateEditor("");
    const editBase = ctx.CreateEditor("");
    let editProject = { tag: "closed" };

    function openEditProject(project) {
        editDescription.SetText(project.description || "");
        editFiles.SetText(project.contextFiles.join(", "));
        editBase.SetText(project.baseBranch);
        editProject = { tag: "editing", project, model: project.defaultModel || "", error: "" };
        changed.Fire();
        Dialog.Open("edit-project");
        loadModels();
    }

    ctx.AddDialog({
        id: "edit-project",
        title: "Edit project",
        size: "tall",
        onDismiss: () => (editProject = { tag: "closed" }),
        render: (view) => {
            if (editProject.tag === "closed") return null;
            const busy = editProject.tag === "submitting";
            const project = editProject.project;
            return ui.col({ key: "loop-ep", w: "full", fill: "bg-base", shrink: true, minH: 0 }, [
                ui.dialogHeader({ key: "loop-ep-header", title: `Edit ${project.name}`, description: `Folder ${project.repo}. The name and folder can't change: agents' worktrees and branches are named after them.` }),
                body("loop-ep-body", [
                    field("What it is", "loop-ep-description", editDescription, { multiline: true }),
                    field("Purpose and design files: files, folders or patterns, comma separated", "loop-ep-files", editFiles, { placeholder: "docs/*.md, README.md" }),
                    project.git ? field("Base branch", "loop-ep-base", editBase) : null,
                    selectField(models.length ? "Default model" : "Default model (loading the list…)", "loop-ep-model", editProject.model, modelOptionsFor(editProject.model, "OpenCode's default"), view.Handler((event) => {
                        if (editProject.tag === "editing") editProject = { ...editProject, model: event.value ?? "" };
                        changed.Fire();
                    })),
                    errorText(editProject.error),
                ]),
                footer(view, "loop-ep", busy, "Save", "Saving…", () =>
                    submitDialog(() => editProject, (v) => (editProject = v), (editing) => send("PATCH", `/api/projects/${editing.project.id}`, {
                        description: editDescription.Text(),
                        contextFiles: editFiles.Text(),
                        baseBranch: editBase.Text().trim(),
                        defaultModel: editing.model,
                    }))),
            ]);
        },
    });

    // New team: the team, its agents (rows of role, how many and how often) and the tickets it starts with.
    const teamName = ctx.CreateEditor("");
    const teamMission = ctx.CreateEditor("");
    const teamTasks = ctx.CreateEditor("");
    // Up to six role rows, each with its own editors for how many, how often and a custom role name.
    const MAX_ROWS = 6;
    const rowEditors = Array.from({ length: MAX_ROWS }, () => ({ count: ctx.CreateEditor("1"), every: ctx.CreateEditor("30"), custom: ctx.CreateEditor("") }));
    let newTeam = { tag: "closed" };

    function setRow(i, roleName, n) {
        rowEditors[i].count.SetText(String(n));
        rowEditors[i].every.SetText(String(roleEvery(roleName)));
        rowEditors[i].custom.SetText("");
    }

    function openNewTeam(projectId) {
        const project = findProject(projectId) || projects()[0];
        if (!project) return openNewProject();
        teamName.SetText("");
        teamMission.SetText("");
        teamTasks.SetText("");
        const rows = [{ role: "dev", n: 3 }, { role: "reviewer", n: 1 }];
        rows.forEach((r, i) => setRow(i, r.role, r.n));
        newTeam = { tag: "editing", projectId: project.id, model: project.defaultModel || "", rows: rows.map((r) => r.role), error: "" };
        changed.Fire();
        Dialog.Open("new-team");
        loadModels();
        loadRoles();
    }

    function memberRows(view) {
        const rows = newTeam.rows;
        return ui.col({ gap: 6 }, [
            ui.text("Agents: a role, how many, and how often each runs", LABEL),
            ...rows.map((roleName, i) => ui.col({ key: `loop-nt-row-${i}`, gap: 0 }, [ui.row({ gap: 6, align: "center" }, [
                ui.select({ key: `loop-nt-role-${i}`, value: roleName, options: roleOptions(), onChange: view.Handler((event) => {
                    if (newTeam.tag !== "editing") return;
                    const next = event.value ?? roleName;
                    newTeam = { ...newTeam, rows: rows.map((r, j) => (j === i ? next : r)) };
                    if (next !== CUSTOM) rowEditors[i].every.SetText(String(roleEvery(next)));
                    changed.Fire();
                }) }),
                roleName === CUSTOM ? ui.field({ key: `loop-nt-custom-${i}`, w: 120, editor: rowEditors[i].custom, placeholder: "role name" }) : null,
                ui.text("×", LABEL),
                ui.field({ key: `loop-nt-count-${i}`, w: 48, editor: rowEditors[i].count }),
                ui.text("every", LABEL),
                ui.field({ key: `loop-nt-every-${i}`, w: 60, editor: rowEditors[i].every }),
                ui.text("min", LABEL),
                rows.length > 1 ? button(view, `loop-nt-remove-${i}`, "Remove", () => {
                    if (newTeam.tag !== "editing") return;
                    for (let j = i; j < rows.length - 1; j++) {
                        rowEditors[j].count.SetText(rowEditors[j + 1].count.Text());
                        rowEditors[j].every.SetText(rowEditors[j + 1].every.Text());
                        rowEditors[j].custom.SetText(rowEditors[j + 1].custom.Text());
                    }
                    newTeam = { ...newTeam, rows: rows.filter((_, j) => j !== i) };
                    changed.Fire();
                }, "ghost") : null,
            ]), ui.text(roleDescription(roleName), { size: 11, color: "text-weaker", pl: 12 })])),
            rows.length < MAX_ROWS ? ui.row({ gap: 0 }, [button(view, "loop-nt-add-role", "Add a role", () => {
                if (newTeam.tag !== "editing") return;
                setRow(rows.length, "dev", 1);
                newTeam = { ...newTeam, rows: [...rows, "dev"] };
                changed.Fire();
            }, "ghost"), ui.spacer()]) : null,
        ]);
    }

    function members(editing) {
        return editing.rows.map((roleName, i) => ({
            role: roleName === CUSTOM ? rowEditors[i].custom.Text().trim() : roleName,
            count: Number(rowEditors[i].count.Text()) || 1,
            intervalMinutes: Math.max(0, Number(rowEditors[i].every.Text()) || 0),
            model: editing.model,
        }));
    }

    ctx.AddDialog({
        id: "new-team",
        title: "New team",
        size: "tall",
        onDismiss: () => (newTeam = { tag: "closed" }),
        render: (view) => {
            if (newTeam.tag === "closed") return null;
            const busy = newTeam.tag === "submitting";
            return ui.col({ key: "loop-nt", w: "full", fill: "bg-base", shrink: true, minH: 0 }, [
                ui.dialogHeader({ key: "loop-nt-header", title: "New team", description: "A team is a group of agents with a shared mission. Reviewers and planners propose the project's tickets; the others take them one at a time, each in its own session (and branch, in a git project)." }),
                body("loop-nt-body", [
                    selectField("Project", "loop-nt-project", newTeam.projectId, projects().map((p) => ({ value: p.id, label: p.name })), view.Handler((event) => {
                        if (newTeam.tag === "editing") newTeam = { ...newTeam, projectId: event.value ?? newTeam.projectId };
                        changed.Fire();
                    })),
                    field("Team name", "loop-nt-name", teamName, { placeholder: "research" }),
                    field("Mission", "loop-nt-mission", teamMission, { placeholder: "What this team is for, in a sentence" }),
                    memberRows(view),
                    selectField(models.length ? "Model" : "Model (loading the list…)", "loop-nt-model", newTeam.model, modelOptionsFor(newTeam.model), view.Handler((event) => {
                        if (newTeam.tag === "editing") newTeam = { ...newTeam, model: event.value ?? "" };
                        changed.Fire();
                    })),
                    field("Tickets to start with, one per line (\"title :: detail\")", "loop-nt-tickets", teamTasks, { multiline: true }),
                    errorText(newTeam.error),
                ]),
                footer(view, "loop-nt", busy, "Create team", "Creating…", () =>
                    submitDialog(() => newTeam, (v) => (newTeam = v), (editing) => send("POST", `/api/projects/${editing.projectId}/teams`, {
                        name: teamName.Text().trim(),
                        mission: teamMission.Text(),
                        members: members(editing),
                        items: teamTasks.Text(),
                    }), (result) => result && result.team && go("teams", result.team.id))),
            ]);
        },
    });

    // Edit team: its name and mission.
    const editTeamName = ctx.CreateEditor("");
    const editTeamMission = ctx.CreateEditor("");
    let editTeam = { tag: "closed" };

    function openEditTeam(team) {
        editTeamName.SetText(team.name);
        editTeamMission.SetText(team.mission || "");
        editTeam = { tag: "editing", team, error: "" };
        changed.Fire();
        Dialog.Open("edit-team");
    }

    ctx.AddDialog({
        id: "edit-team",
        title: "Edit team",
        size: "normal",
        onDismiss: () => (editTeam = { tag: "closed" }),
        render: (view) => {
            if (editTeam.tag === "closed") return null;
            const busy = editTeam.tag === "submitting";
            return ui.col({ key: "loop-et", w: "full", fill: "bg-base", shrink: true, minH: 0 }, [
                ui.dialogHeader({ key: "loop-et-header", title: `Edit team ${editTeam.team.name}`, description: "Its agents read the mission at the start of every run." }),
                body("loop-et-body", [field("Team name", "loop-et-name", editTeamName), field("Mission", "loop-et-mission", editTeamMission, { multiline: true }), errorText(editTeam.error)]),
                footer(view, "loop-et", busy, "Save", "Saving…", () =>
                    submitDialog(() => editTeam, (v) => (editTeam = v), (editing) => send("PATCH", `/api/teams/${editing.team.id}`, { name: editTeamName.Text().trim(), mission: editTeamMission.Text() }))),
            ]);
        },
    });

    // Add tickets: one per line ("title :: detail"), for one team or any team in the project.
    const tasksText = ctx.CreateEditor("");
    let addTasks = { tag: "closed" };

    function openAddTasks(projectId, teamId) {
        tasksText.SetText("");
        addTasks = { tag: "editing", projectId, teamId: teamId || "", error: "" };
        changed.Fire();
        Dialog.Open("add-tickets");
    }

    ctx.AddDialog({
        id: "add-tickets",
        title: "Add tickets",
        size: "normal",
        onDismiss: () => (addTasks = { tag: "closed" }),
        render: (view) => {
            if (addTasks.tag === "closed") return null;
            const busy = addTasks.tag === "submitting";
            const project = findProject(addTasks.projectId);
            if (!project) return null;
            return ui.col({ key: "loop-at", w: "full", fill: "bg-base", shrink: true, minH: 0 }, [
                ui.dialogHeader({ key: "loop-at-header", title: `Add tickets to ${project.name}`, description: "One ticket per line, details after \" :: \". Agents take tickets in order and report each one done, in progress or blocked." }),
                body("loop-at-body", [
                    field("Tickets", "loop-at-tickets", tasksText, { multiline: true, placeholder: "Signal library :: one module per signal" }),
                    selectField("For", "loop-at-team", addTasks.teamId, [{ value: "", label: "Any team in the project" }, ...project.teams.map((t) => ({ value: t.id, label: `Team ${t.name}` }))], view.Handler((event) => {
                        if (addTasks.tag === "editing") addTasks = { ...addTasks, teamId: event.value ?? "" };
                        changed.Fire();
                    })),
                    errorText(addTasks.error),
                ]),
                footer(view, "loop-at", busy, "Add", "Adding…", () =>
                    submitDialog(() => addTasks, (v) => (addTasks = v), (editing) => send("POST", `/api/projects/${editing.projectId}/items`, { teamId: editing.teamId, items: tasksText.Text() }))),
            ]);
        },
    });

    // Add agents to a team: a predefined role or a custom one.
    const role = ctx.CreateEditor("");
    const count = ctx.CreateEditor("1");
    const every = ctx.CreateEditor("60");
    const instructions = ctx.CreateEditor("");
    let addAgents = { tag: "closed" };

    function openAddAgents(team) {
        const project = findProject(team.projectId);
        role.SetText("");
        count.SetText("1");
        every.SetText(String(roleEvery("dev")));
        instructions.SetText("");
        addAgents = { tag: "editing", team, role: "dev", model: (project && project.defaultModel) || "", permissions: "", error: "" };
        changed.Fire();
        Dialog.Open("add-agents");
        loadModels();
        loadRoles();
    }

    ctx.AddDialog({
        id: "add-agents",
        title: "Add agents",
        size: "normal",
        onDismiss: () => (addAgents = { tag: "closed" }),
        render: (view) => {
            if (addAgents.tag === "closed") return null;
            const busy = addAgents.tag === "submitting";
            return ui.col({ key: "loop-add", w: "full", fill: "bg-base", shrink: true, minH: 0 }, [
                ui.dialogHeader({ key: "loop-add-header", title: `Add agents to ${addAgents.team.name}`, description: "Each agent gets its own ID and OpenCode session, and in a git project its own branch." }),
                body("loop-add-body", [
                    selectField("Role (its instructions are in roles/<role>.md, created from a template)", "loop-add-role-pick", addAgents.role, roleOptions(), view.Handler((event) => {
                        if (addAgents.tag !== "editing") return;
                        addAgents = { ...addAgents, role: event.value ?? addAgents.role };
                        if (addAgents.role !== CUSTOM) every.SetText(String(roleEvery(addAgents.role)));
                        changed.Fire();
                    })),
                    ui.text(roleDescription(addAgents.role), { size: 11, color: "text-weaker" }),
                    addAgents.role === CUSTOM ? field("Custom role name", "loop-add-role", role, { placeholder: "data-engineer" }) : null,
                    ui.row({ gap: 10 }, [
                        ui.col({ w: 120, gap: 4 }, [ui.text("How many", LABEL), ui.field({ key: "loop-add-count", w: "full", editor: count })]),
                        ui.col({ w: 200, gap: 4 }, [ui.text("Run every (minutes)", LABEL), ui.field({ key: "loop-add-every", w: "full", editor: every, placeholder: "0 = by hand" })]),
                    ]),
                    selectField(models.length ? "Model" : "Model (loading the list…)", "loop-add-model", addAgents.model, modelOptionsFor(addAgents.model), view.Handler((event) => {
                        if (addAgents.tag === "editing") addAgents = { ...addAgents, model: event.value ?? "" };
                        changed.Fire();
                    })),
                    selectField("Permissions", "loop-add-permissions", addAgents.permissions, [{ value: "", label: "From the role (read-only for reviewers and traders)" }, ...PERMISSIONS], view.Handler((event) => {
                        if (addAgents.tag === "editing") addAgents = { ...addAgents, permissions: event.value ?? "" };
                        changed.Fire();
                    })),
                    field("Standing instructions (empty: follow the role file and the project's tickets)", "loop-add-instructions", instructions, { multiline: true }),
                    errorText(addAgents.error),
                ]),
                footer(view, "loop-add", busy, "Add", "Adding…", () =>
                    submitDialog(() => addAgents, (v) => (addAgents = v), (editing) => send("POST", `/api/projects/${editing.team.projectId}/agents`, {
                        role: editing.role === CUSTOM ? role.Text().trim() : editing.role,
                        count: Number(count.Text()) || 1,
                        intervalMinutes: Number(every.Text()) || 0,
                        model: editing.model,
                        permissions: editing.permissions,
                        task: instructions.Text(),
                        teamId: editing.team.id,
                    }))),
            ]);
        },
    });

    // Agent settings. The instructions field comes first so it takes the keyboard when the dialog opens.
    const editTask = ctx.CreateEditor("");
    const editInputs = ctx.CreateEditor("");
    const editOutput = ctx.CreateEditor("");
    const editEvery = ctx.CreateEditor("");
    const editAfter = ctx.CreateEditor("");
    const editRoleFile = ctx.CreateEditor("");
    let editAgent = { tag: "closed" };

    function openAgentSettings(agent) {
        editTask.SetText(agent.task);
        editInputs.SetText(agent.inputs.join(", "));
        editOutput.SetText(agent.output);
        editEvery.SetText(String(agent.intervalMinutes));
        editAfter.SetText(agent.triggerAfter.join(", "));
        editRoleFile.SetText(agent.roleFile);
        editAgent = { tag: "editing", agent, model: agent.model, permissions: agent.permissions, teamId: agent.teamId, error: "" };
        changed.Fire();
        Dialog.Open("agent-settings");
        loadModels();
    }

    ctx.AddDialog({
        id: "agent-settings",
        title: "Agent settings",
        size: "tall",
        onDismiss: () => (editAgent = { tag: "closed" }),
        render: (view) => {
            if (editAgent.tag === "closed") return null;
            const agent = editAgent.agent;
            const busy = editAgent.tag === "submitting";
            const project = findProject(agent.projectId);
            return ui.col({ key: "loop-settings", w: "full", fill: "bg-base", shrink: true, minH: 0 }, [
                ui.dialogHeader({ key: "loop-settings-header", title: `${agent.name} ${agent.shortID}`, description: `Role ${agent.role}. Changes apply from its next run; permissions apply at once.` }),
                body("loop-settings-body", [
                    field("Standing instructions (empty: follow the role file and the project's tickets)", "loop-settings-task", editTask, { multiline: true }),
                    field("Inputs to read (comma separated)", "loop-settings-inputs", editInputs),
                    ui.row({ gap: 10 }, [
                        ui.col({ w: 260, gap: 4 }, [ui.text("Output file", LABEL), ui.field({ key: "loop-settings-output", w: "full", editor: editOutput })]),
                        ui.col({ w: 150, gap: 4 }, [ui.text("Run every (minutes)", LABEL), ui.field({ key: "loop-settings-every", w: "full", editor: editEvery, placeholder: "0 = by hand" })]),
                    ]),
                    field("Also run after new output from (agents or roles)", "loop-settings-after", editAfter, { placeholder: "for example: quant-dev" }),
                    field("Role file", "loop-settings-rolefile", editRoleFile),
                    project ? selectField("Team", "loop-settings-team", editAgent.teamId, project.teams.map((t) => ({ value: t.id, label: t.name })), view.Handler((event) => {
                        if (editAgent.tag === "editing") editAgent = { ...editAgent, teamId: event.value ?? editAgent.teamId };
                        changed.Fire();
                    })) : null,
                    selectField(models.length ? "Model" : "Model (loading the list…)", "loop-settings-model", editAgent.model, modelOptionsFor(editAgent.model), view.Handler((event) => {
                        if (editAgent.tag === "editing") editAgent = { ...editAgent, model: event.value ?? "" };
                        changed.Fire();
                    })),
                    selectField("Permissions", "loop-settings-permissions", editAgent.permissions, PERMISSIONS, view.Handler((event) => {
                        if (editAgent.tag === "editing") editAgent = { ...editAgent, permissions: event.value ?? "builder" };
                        changed.Fire();
                    })),
                    errorText(editAgent.error),
                ]),
                footer(view, "loop-settings", busy, "Save", "Saving…", () =>
                    submitDialog(() => editAgent, (v) => (editAgent = v), (editing) => send("PATCH", `/api/agents/${editing.agent.id}`, {
                        task: editTask.Text(),
                        inputs: editInputs.Text(),
                        output: editOutput.Text().trim(),
                        intervalMinutes: Number(editEvery.Text()) || 0,
                        triggerAfter: editAfter.Text(),
                        roleFile: editRoleFile.Text().trim(),
                        model: editing.model,
                        permissions: editing.permissions,
                        teamId: editing.teamId,
                    }))),
            ]);
        },
    });

    // Confirm a delete: idle → confirming → working → (closed | confirming with an error).
    let confirm = { tag: "closed" };

    function askConfirm(title, message, verb, request, then) {
        confirm = { tag: "confirming", title, message, verb, request, then, error: "" };
        changed.Fire();
        Dialog.Open("confirm");
    }

    ctx.AddDialog({
        id: "confirm",
        title: "Confirm",
        size: "small",
        onDismiss: () => (confirm = { tag: "closed" }),
        render: (view) => {
            if (confirm.tag === "closed") return null;
            const busy = confirm.tag === "working";
            return ui.col({ key: "loop-confirm", w: "full", fill: "bg-base", shrink: true, minH: 0 }, [
                ui.dialogHeader({ key: "loop-confirm-header", title: confirm.title, description: confirm.message }),
                body("loop-confirm-body", [errorText(confirm.error)]),
                ui.row({ key: "loop-confirm-footer", w: "full", px: 16, py: 12, gap: 8, justify: "end" }, [
                    ui.button({ key: "loop-confirm-cancel", text: "Cancel", variant: "ghost", onPress: view.Handler(() => Dialog.Close()) }),
                    ui.button({ key: "loop-confirm-ok", text: busy ? "Working…" : confirm.verb, variant: "danger", disabled: busy, onPress: view.Handler(() => {
                        if (confirm.tag !== "confirming") return;
                        const asking = confirm;
                        confirm = { ...asking, tag: "working", error: "" };
                        changed.Fire();
                        asking.request().then((res) => {
                            if (confirm.tag !== "working") return;
                            if (res && res.ok) {
                                confirm = { tag: "closed" };
                                Dialog.Close();
                                if (asking.then) asking.then();
                            } else {
                                confirm = { ...asking, tag: "confirming", error: errorOf(res) };
                            }
                            changed.Fire();
                        });
                    }) }),
                ]),
            ]);
        },
    });

    // ---- Home ----
    function homeView(view) {
        if (state.kind !== "ready") return offlineView();
        const content =
            section === "projects" ? (openProject && findProject(openProject) ? projectPage(view, findProject(openProject)) : projectsList(view))
            : section === "teams" ? (openTeam && findTeam(openTeam) ? teamPage(view, findTeam(openTeam)) : teamsList(view))
            : section === "sessions" ? sessionsList(view)
            : dashboard(view);
        return ui.col({ w: "full", gap: 16, py: 12 }, [header(view), content]);
    }

    function header(view) {
        const tab = (s) => ui.button({ key: `loop-tab-${s.id}`, text: s.label, size: "small", variant: section === s.id ? "neutral" : "ghost", onPress: view.Handler(() => go(s.id)) });
        return ui.row({ gap: 10, align: "center" }, [
            ui.text("Loop", TITLE),
            ui.row({ gap: 4 }, SECTIONS.map(tab)),
            ui.spacer(),
            ui.text(`${allAgents().length} agents · ${state.data.running} running`, LABEL),
            // Only a server started with a scheduler can switch it; it starts paused.
            state.data.scheduler && state.data.scheduler.available
                ? ui.switch({
                      key: "loop-scheduler",
                      label: state.data.scheduler.enabled ? "Scheduler on" : "Scheduler paused",
                      checked: state.data.scheduler.enabled,
                      onChange: view.Handler((event) => send("PUT", "/api/scheduler", { enabled: event.checked === true })),
                  })
                : ui.text("No scheduler on this Loop server", LABEL),
        ]);
    }

    // A page title with a back link and actions on the right.
    function pageTitle(view, back, title, subtitle, actions) {
        return ui.col({ gap: 4 }, [
            back ? ui.row({ gap: 0 }, [ui.button({ key: "loop-back", text: `‹ ${back.label}`, size: "small", variant: "ghost", onPress: view.Handler(back.go) }), ui.spacer()]) : null,
            ui.row({ gap: 8, align: "center" }, [ui.text(title, { size: 16, weight: "semibold", color: "text-strong" }), ui.spacer(), ...actions]),
            subtitle ? ui.text(subtitle, { size: 12, color: "text-weak", wrap: true, w: 720 }) : null,
        ]);
    }

    const button = (view, key, text, onPress, variant) => ui.button({ key, text, size: "small", variant: variant || "outline", onPress: view.Handler(onPress) });
    const money = (n) => "$" + (n >= 1 ? n.toFixed(2) : n.toFixed(4));
    const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const totalOf = (c) => c.todo + c.doing + c.blocked + c.done;

    // A bar split by ticket status, `width` points wide.
    function progressBar(counts, width) {
        const total = totalOf(counts);
        if (!total) return ui.box({ w: width, h: 8, radius: 4, fill: "surface-2" });
        const parts = ["done", "doing", "blocked", "todo"].filter((s) => counts[s] > 0);
        return ui.row({ w: width, h: 8, radius: 4, fill: "surface-2" }, parts.map((s) => ui.box({ key: s, w: Math.max(2, Math.round((width * counts[s]) / total)), h: 8, fill: STATUS_FILL[s] })));
    }

    const countsLine = (c) => `${c.done} of ${plural(totalOf(c), "ticket")} done · ${c.doing} in progress · ${c.blocked} blocked · ${c.todo} to do`;

    function tile(label, value, note) {
        return ui.col({ w: 150, pad: 10, gap: 2, radius: 8, fill: "surface-1", border: "border-weak" }, [
            ui.text(label, LABEL),
            ui.text(value, { size: 20, weight: "semibold", color: "text-strong" }),
            note ? ui.text(note, SMALL) : null,
        ]);
    }

    function empty(text, action) {
        return ui.col({ gap: 8, py: 8 }, [ui.text(text, { size: 13, color: "text-weak", wrap: true, w: 640 }), action || null]);
    }

    // ---- Dashboard: progress for the whole Loop, one project or one team. ----
    function dashboard(view) {
        if (!projects().length) return empty("Loop runs teams of AI agents on your projects. Start with a project: a git repository and the files that describe what it's for.", button(view, "loop-dash-new-project", "New project", openNewProject, "primary"));
        const options = [{ value: "", label: "All projects" }, ...projects().flatMap((p) => [{ value: `p:${p.id}`, label: p.name }, ...p.teams.map((t) => ({ value: `t:${t.id}`, label: `${p.name} / ${t.name}` }))])];
        const picker = ui.select({ key: "loop-scope", value: scope, options, onChange: view.Handler((event) => {
            scope = event.value ?? "";
            detail = null;
            metrics = null;
            loadDetail();
            loadMetrics();
            changed.Fire();
        }) });
        const d = detailFor();
        const ids = scopeIds();
        const content = !d || !d.progress ? ui.text("Loading progress…", LABEL) : ids.project ? scopedProgress(view, d, ids) : overview(view, d);
        return ui.col({ gap: 14 }, [ui.row({ gap: 8, align: "center" }, [ui.text("Progress over the last 7 days for", LABEL), picker]), content, costs(view)]);
    }

    function overview(view, d) {
        return ui.col({ gap: 8 }, d.progress.projects.map((p) => {
            const c = p.progress.counts;
            const finished = p.progress.finished.reduce((n, x) => n + x.done, 0);
            return ui.col({ ...ROW, key: `ov-${p.id}`, onPress: view.Handler(() => { scope = `p:${p.id}`; go("dashboard"); }) }, [
                ui.row({ gap: 8, align: "center" }, [ui.text(p.name, NAME), ui.text(`${finished} finished this week`, LABEL), ui.spacer(), ui.text(`${plural(p.teams.length, "team")} · ${plural(p.agents, "agent")} · ${p.running} running · ${money(p.cost)}`, LABEL)]),
                progressBar(c, 600),
                ui.text(countsLine(c), { size: 12, color: c.blocked ? "status-danger" : "text-weak" }),
            ]);
        }));
    }

    // Progress for one project, or one team in it: totals, blockers, teams and activity.
    function scopedProgress(view, d, ids) {
        const p = d.progress.projects[0];
        if (!p) return ui.text("Not found", LABEL);
        const c = ids.team ? (p.teams[0] ? p.teams[0].progress.counts : p.progress.counts) : p.progress.counts;
        const finished = (ids.team && p.teams[0] ? p.teams[0].progress : p.progress).finished.reduce((n, x) => n + x.done, 0);
        const cost = ids.team && p.teams[0] ? p.teams[0].cost : p.cost;
        const tickets = d.board ? d.board.items.filter((i) => !ids.team || i.teamId === ids.team) : [];
        const blocked = tickets.filter((i) => i.status === "blocked");
        const events = d.board ? d.board.events.filter((e) => !ids.team || tickets.some((i) => i.id === e.itemId)) : [];
        return ui.col({ gap: 14 }, [
            ui.row({ gap: 8, wrap: true }, [
                tile("Done", `${c.done} / ${totalOf(c)}`, totalOf(c) ? `${Math.round((100 * c.done) / totalOf(c))}% of the tickets` : "no tickets yet"),
                tile("In progress", String(c.doing)),
                tile("Blocked", String(c.blocked), c.blocked ? "needs you" : undefined),
                tile("To do", String(c.todo)),
                tile("Finished this week", String(finished)),
                tile("Cost this week", money(cost), finished ? `${money(cost / finished)} per ticket` : undefined),
            ]),
            blocked.length ? ui.col({ gap: 4 }, [ui.text("BLOCKED", { size: 11, color: "status-danger" }), ...blocked.map((item) => ui.row({ key: `bl-${item.id}`, gap: 8, align: "center" }, [
                ui.text(`${item.title}${item.result ? `: ${item.result}` : ""}`, { size: 12, color: "text-base", wrap: true, w: 540 }),
                ui.text(item.agent, LABEL),
                ui.spacer(),
                button(view, `${item.id}-unblock`, "Back to do", () => send("PATCH", `/api/items/${item.id}`, { status: "todo" }), "ghost"),
            ]))]) : null,
            ids.team ? null : ui.col({ gap: 6 }, [ui.text("TEAMS", SMALL), ...p.teams.map((team) => teamProgressRow(view, team))]),
            ui.col({ gap: 3 }, [ui.text("ACTIVITY", SMALL), ...(events.length ? events.slice(0, 20).map(activityRow) : [ui.text("Nothing yet.", LABEL)])]),
        ]);
    }

    function teamProgressRow(view, team) {
        return ui.row({ key: `tp-${team.id}`, gap: 10, align: "center", py: 2, radius: 6, hover: "surface-hover", cursor: "pointer", onPress: view.Handler(() => go("teams", team.id)) }, [
            ui.text(team.name, { w: 120, size: 13, weight: "semibold", color: "text-strong", noWrap: true, truncate: true }),
            progressBar(team.progress.counts, 220),
            ui.text(`${team.progress.counts.done}/${totalOf(team.progress.counts)} done · ${plural(team.agents, "agent")}${team.active < team.agents ? ` (${team.agents - team.active} paused)` : ""} · ${team.running} running · ${money(team.cost)}`, LABEL),
        ]);
    }

    function activityRow(event, n) {
        const verb = event.note === "added" ? "added" : event.status === "done" ? "finished" : event.status === "blocked" ? "flagged a blocker on" : event.status === "doing" ? "started" : "moved back";
        const note = event.note && event.note !== "added" ? ` — ${event.note}` : "";
        return ui.row({ key: `ev-${n}`, gap: 8, align: "center" }, [
            ui.box({ w: 6, h: 6, radius: 3, fill: event.note === "added" ? "text-weaker" : STATUS_FILL[event.status] }),
            ui.text(ago(event.at), { w: 56, size: 11, color: "text-weaker" }),
            ui.text(`${event.agent || "someone"} ${verb} ${event.title}${note}`, { size: 12, color: "text-base", wrap: true, maxLines: 2, truncate: true, w: 640 }),
        ]);
    }

    function ago(at) {
        const s = Math.max(0, Math.round((Date.now() - at) / 1000));
        if (s < 60) return "now";
        if (s < 3600) return `${Math.round(s / 60)}m ago`;
        if (s < 86400) return `${Math.round(s / 3600)}h ago`;
        return `${Math.round(s / 86400)}d ago`;
    }

    function costs(view) {
        const compact = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n));
        const rate = (r) => (r.runs - r.running ? Math.round((100 * r.done) / (r.runs - r.running)) + "%" : "–");
        const period = ui.select({ key: "loop-metrics-days", value: String(metricsDays), options: [1, 7, 30, 90].map((d) => ({ value: String(d), label: `Last ${plural(d, "day")}` })), onChange: view.Handler((event) => {
            metricsDays = Number(event.value) || 7;
            loadMetrics();
        }) });
        const head = ui.row({ gap: 8, align: "center", pt: 8 }, [ui.text("RUNS, MODELS AND COST", SMALL), ui.spacer(), period]);
        if (!metrics) return ui.col({ gap: 8 }, [head, ui.text("Loading figures…", LABEL)]);
        const t = metrics.totals;
        const COLS = [180, 50, 64, 54, 70, 110, 64];
        const cell = (i, text, strong) => ui.text(text, { w: COLS[i], size: 12, color: strong ? "text-base" : "text-weak", noWrap: true, truncate: true });
        const tableRow = (key, first, r) => ui.row({ key, gap: 8, py: 3, align: "center" }, [cell(0, first, true), cell(1, String(r.runs)), cell(2, rate(r)), cell(3, String(r.failed)), cell(4, money(r.cost)), cell(5, `${compact(r.tokensIn)} / ${compact(r.tokensOut)}`), cell(6, r.avgSeconds == null ? "–" : `${r.avgSeconds}s`)]);
        const table = (title, firstLabel, rows) => ui.col({ gap: 2 }, [ui.text(title, { size: 11, color: "text-weaker", pt: 6 }), ui.row({ gap: 8, py: 2 }, [firstLabel, "Runs", "Success", "Failed", "Cost", "Tokens in/out", "Avg time"].map((h, i) => cell(i, h))), ...rows]);
        return ui.col({ gap: 8 }, [
            head,
            ui.text(`${t.runs} runs · ${rate(t)} succeeded · ${money(t.cost)} · ${compact(t.tokensIn)} tokens in, ${compact(t.tokensOut)} out · ${t.failed} failed, ${t.stopped} stopped`, LABEL),
            table("BY AGENT", "Agent", metrics.agents.map((a) => tableRow(`m-a-${a.id}`, `${a.name} · ${a.role}`, a))),
            table("BY MODEL", "Model", metrics.models.map((m) => tableRow(`m-m-${m.model}`, m.model, m))),
        ]);
    }

    // ---- Projects ----
    function projectsList(view) {
        return ui.col({ gap: 10 }, [
            pageTitle(view, null, "Projects", "A project is a folder your agents work in, best a git repository, with the files that describe its purpose and design, and its tickets.", [button(view, "loop-new-project", "New project", openNewProject, "primary")]),
            ...(projects().length ? [] : [empty("No projects yet. A project is a folder your agents work in, best a git repository.", button(view, "loop-first-project", "New project", openNewProject, "primary"))]),
            ...projects().map((p) => ui.col({ ...ROW, key: `pr-${p.id}`, onPress: view.Handler(() => go("projects", p.id)) }, [
                ui.row({ gap: 8, align: "center" }, [ui.text(p.name, NAME), ui.text(p.repo, { size: 11, color: "text-weaker", noWrap: true, truncate: true, w: 380 }), ui.spacer(), ui.text(`${plural(p.teams.length, "team")} · ${plural(p.agents.length, "agent")}`, LABEL)]),
                ui.text(p.description || "No description yet: edit the project to say what it is.", { size: 12, color: p.description ? "text-base" : "text-weaker", wrap: true, maxLines: 2, truncate: true, w: 700 }),
                ui.row({ gap: 10, align: "center" }, [progressBar(p.board, 240), ui.text(countsLine(p.board), LABEL)]),
            ])),
        ]);
    }

    function projectPage(view, project) {
        const d = detailFor();
        const files = project.contextFiles.length ? project.contextFiles.join(", ") : "none yet";
        return ui.col({ gap: 14 }, [
            pageTitle(view, { label: "Projects", go: () => go("projects") }, project.name, project.description || "No description yet.", [
                button(view, `${project.id}-edit`, "Edit", () => openEditProject(project), "ghost"),
                button(view, `${project.id}-delete`, "Delete", () => askConfirm(`Delete ${project.name}?`, `This stops its agents' runs and deletes its ${plural(project.teams.length, "team")}, ${plural(project.agents.length, "agent")} and all its tickets from Loop. The folder, and any branches and worktrees in it, stay.`, "Delete project", () => send("DELETE", `/api/projects/${project.id}`), () => go("projects")), "ghost"),
                button(view, `${project.id}-add-tickets`, "Add tickets", () => openAddTasks(project.id), "outline"),
                button(view, `${project.id}-new-team`, "New team", () => openNewTeam(project.id), "primary"),
            ]),
            ui.text(`${project.git ? `Git repository ${project.repo} · base branch ${project.baseBranch}` : `Folder ${project.repo} (not a git repository: agents share it, without branches of their own)`} · default model ${project.defaultModel || "OpenCode's default"} · purpose and design files: ${files}`, { size: 11, color: "text-weaker", wrap: true, w: 720 }),
            ui.col({ gap: 6 }, [
                ui.text("TEAMS", SMALL),
                ...(project.teams.length ? project.teams.map((team) => {
                    const agents = project.agents.filter((a) => a.teamId === team.id);
                    return ui.row({ key: `pt-${team.id}`, gap: 10, align: "center", py: 3, radius: 6, hover: "surface-hover", cursor: "pointer", onPress: view.Handler(() => go("teams", team.id)) }, [
                        ui.text(team.name, { w: 120, size: 13, weight: "semibold", color: "text-strong", noWrap: true, truncate: true }),
                        progressBar(team.board, 200),
                        ui.text(`${team.board.done}/${totalOf(team.board)} done · ${plural(agents.length, "agent")}${team.mission ? ` · ${team.mission}` : ""}`, { size: 12, color: "text-weak", noWrap: true, truncate: true, w: 380 }),
                    ]);
                }) : [ui.text("No teams yet.", LABEL)]),
            ]),
            ui.col({ gap: 6 }, [
                ui.row({ gap: 8, align: "center" }, [ui.text("TICKETS", SMALL), ui.text(countsLine(project.board), LABEL)]),
                d && d.board ? taskColumns(view, project, d.board.items) : ui.text("Loading tickets…", LABEL),
            ]),
        ]);
    }

    function taskColumns(view, project, items) {
        if (!items.length) return empty("No tickets yet. Add the work you want done, one ticket per line; agents take them in order.", button(view, `${project.id}-add-tickets-empty`, "Add tickets", () => openAddTasks(project.id)));
        const teams = new Map(project.teams.map((t) => [t.id, t.name]));
        const column = (status) => {
            const list = items.filter((i) => i.status === status);
            const shown = status === "done" ? list.toSorted((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0)).slice(0, 30) : list;
            return ui.col({ key: `col-${status}`, w: TASK_COL, gap: 6 }, [
                ui.row({ gap: 6, align: "center" }, [ui.box({ w: 8, h: 8, radius: 4, fill: STATUS_FILL[status] }), ui.text(`${STATUS_LABEL[status]} · ${list.length}`, { size: 12, weight: "semibold", color: "text-strong" })]),
                ...shown.map((item) => taskCard(view, item, teams)),
            ]);
        };
        return ui.row({ gap: 10, align: "start" }, ["doing", "blocked", "todo", "done"].map(column));
    }

    function taskCard(view, item, teams) {
        const action = (id, label, json) => button(view, `${item.id}-${id}`, label, () => send("PATCH", `/api/items/${item.id}`, json), "ghost");
        return ui.col({ key: item.id, w: TASK_COL, pad: 8, gap: 3, radius: 8, fill: "surface-1", border: "border-weak" }, [
            ui.text(item.title, { w: "full", size: 13, color: "text-strong", wrap: true, maxLines: 3, truncate: true }),
            ui.text([item.teamId ? teams.get(item.teamId) : "any team", item.agent].filter(Boolean).join(" · "), { w: "full", size: 11, color: "text-weaker", noWrap: true, truncate: true }),
            item.result ? ui.text(item.result, { w: "full", size: 12, color: item.status === "blocked" ? "status-danger" : "text-weak", wrap: true, maxLines: 3, truncate: true }) : null,
            ui.row({ gap: 2, wrap: true }, [
                item.status === "done" ? action("reopen", "Reopen", { status: "todo" }) : null,
                item.status === "blocked" || item.status === "doing" ? action("todo", "Back to do", { status: "todo" }) : null,
                item.status !== "done" ? action("done", "Done", { status: "done" }) : null,
                item.status === "todo" ? button(view, `${item.id}-delete`, "Delete", () => send("DELETE", `/api/items/${item.id}`), "ghost") : null,
                item.agentId ? button(view, `${item.id}-open`, "Open", () => openAgentId(item.agentId), "ghost") : null,
            ]),
        ]);
    }

    // ---- Teams ----
    function teamsList(view) {
        const teams = allTeams();
        return ui.col({ gap: 10 }, [
            pageTitle(view, null, "Teams", "A team is a group of agents with a shared mission, working on one project's tickets. Leads and reviewers plan; the others take tickets one at a time.", [button(view, "loop-new-team", "New team", () => openNewTeam(projects()[0] && projects()[0].id), "primary")]),
            ...(teams.length ? teams.map((team) => {
                const agents = team.project.agents.filter((a) => a.teamId === team.id);
                const paused = agents.length > 0 && agents.every((a) => !a.enabled);
                const running = agents.filter((a) => a.running).length;
                return ui.col({ ...ROW, key: `tl-${team.id}`, onPress: view.Handler(() => go("teams", team.id)) }, [
                    ui.row({ gap: 8, align: "center" }, [ui.text(teamLabel(team), NAME), ui.spacer(), ui.text(`${plural(agents.length, "agent")} · ${running} running${paused ? " · paused" : ""}`, LABEL)]),
                    team.mission ? ui.text(team.mission, { size: 12, color: "text-base", wrap: true, maxLines: 2, truncate: true, w: 700 }) : null,
                    ui.row({ gap: 10, align: "center" }, [progressBar(team.board, 240), ui.text(countsLine(team.board), LABEL)]),
                ]);
            }) : [empty("No teams yet.")]),
        ]);
    }

    function teamPage(view, team) {
        const project = team.project;
        const agents = project.agents.filter((a) => a.teamId === team.id);
        const paused = agents.length > 0 && agents.every((a) => !a.enabled);
        const d = detailFor();
        const tickets = d && d.board ? d.board.items.filter((i) => i.teamId === team.id) : null;
        return ui.col({ gap: 14 }, [
            pageTitle(view, { label: "Teams", go: () => go("teams") }, teamLabel(team), team.mission || "No mission yet: edit the team to give its agents one.", [
                button(view, `${team.id}-edit`, "Edit", () => openEditTeam(team), "ghost"),
                project.teams.length > 1 ? button(view, `${team.id}-delete`, "Delete", () => askConfirm(`Delete team ${team.name}?`, `This stops its agents' runs and deletes its ${plural(agents.length, "agent")}. Its unfinished tickets go back to the project for any team.`, "Delete team", () => send("DELETE", `/api/teams/${team.id}`), () => go("teams")), "ghost") : null,
                agents.length ? button(view, `${team.id}-pause`, paused ? "Resume team" : "Pause team", () => post(`/api/teams/${team.id}/${paused ? "resume" : "pause"}`), "ghost") : null,
                button(view, `${team.id}-add-tickets`, "Add tickets", () => openAddTasks(project.id, team.id), "outline"),
                button(view, `${team.id}-add-agents`, "Add agents", () => openAddAgents(team), "primary"),
            ]),
            ui.row({ gap: 8, align: "center" }, [ui.text(`In project ${project.name}`, LABEL), button(view, `${team.id}-project`, "Open project", () => go("projects", project.id), "ghost")]),
            ui.row({ gap: 10, align: "center" }, [progressBar(team.board, 260), ui.text(countsLine(team.board), LABEL)]),
            ui.col({ gap: 6 }, [ui.text("AGENTS", SMALL), agents.length ? ui.row({ gap: 8, wrap: true }, agents.map((agent) => agentCard(view, agent))) : empty("No agents yet.", button(view, `${team.id}-add-agents-empty`, "Add agents", () => openAddAgents(team)))]),
            ui.col({ gap: 6 }, [ui.text("TEAM TICKETS", SMALL), tickets ? (tickets.length ? taskColumns(view, project, tickets) : empty("No tickets for this team yet. Its agents also take tickets meant for any team.", button(view, `${team.id}-add-tickets-empty`, "Add tickets", () => openAddTasks(project.id, team.id)))) : ui.text("Loading tickets…", LABEL)]),
        ]);
    }

    function agentCard(view, agent) {
        const status = agentStatus(agent);
        return ui.col(CARD, { key: agent.id, label: `Open ${agent.name}'s session`, onPress: view.Handler(() => openAgent(agent)) }, [
            ui.row({ gap: 6, align: "center" }, [
                ui.box({ w: 8, h: 8, radius: 4, fill: statusColor(status) }),
                ui.text(agent.name, NAME),
                ui.text(agent.shortID, LABEL),
                ui.spacer(),
                ui.text(schedule(agent), LABEL),
            ]),
            ui.text(`${agent.role} · ${agent.itemMode === "plan" ? "plans tickets" : "takes tickets"} · ${agent.model || "project default model"}`, LABEL, { w: "full", noWrap: true, truncate: true }),
            ui.text(agent.workingOn ? `▸ ${agent.workingOn}` : status, { w: "full", size: 12, color: agent.workingOn ? "text-base" : "text-weak", wrap: true, maxLines: 2, truncate: true }),
            ui.row({ gap: 6, pt: 4 }, [
                agent.running
                    ? button(view, `${agent.id}:stop`, "Stop", () => post(`/api/agents/${agent.id}/stop`), "danger")
                    : button(view, `${agent.id}:run`, "Run now", () => post(`/api/agents/${agent.id}/run`)),
                button(view, `${agent.id}:settings`, "Settings", () => openAgentSettings(agent), "ghost"),
                button(view, `${agent.id}:delete`, "Delete", () => askConfirm(`Delete ${agent.name}?`, "This stops its run, if one is in progress. Its ticket goes back to the to-do list; its branch, worktree and OpenCode session stay.", "Delete agent", () => send("DELETE", `/api/agents/${agent.id}`)), "ghost"),
            ]),
        ]);
    }

    const agentStatus = (agent) => (agent.running ? "running" : !agent.enabled ? "paused" : agent.lastRun ? agent.lastRun.status : "idle");
    const schedule = (agent) => (agent.intervalMinutes ? `every ${agent.intervalMinutes}m` : agent.triggerAfter.length ? "on trigger" : "manual");

    // ---- Sessions: every agent's OpenCode session, newest activity first. ----
    function sessionsList(view) {
        const teams = new Map(allTeams().map((t) => [t.id, t]));
        const options = [{ value: "", label: "All" }, ...projects().flatMap((p) => [{ value: `p:${p.id}`, label: p.name }, ...p.teams.map((t) => ({ value: `t:${t.id}`, label: `${p.name} / ${t.name}` }))])];
        const agents = allAgents()
            .filter((a) => !sessionFilter || (sessionFilter.startsWith("p:") ? a.projectId === sessionFilter.slice(2) : a.teamId === sessionFilter.slice(2)))
            .toSorted((a, b) => Number(b.running) - Number(a.running) || (b.lastRun ? b.lastRun.startedAt : 0) - (a.lastRun ? a.lastRun.startedAt : 0));
        const COLS = [180, 160, 70, 250, 70];
        return ui.col({ gap: 8 }, [
            pageTitle(view, null, "Sessions", "Each agent has one OpenCode session that it keeps across runs. Open one to read the conversation and steer the agent.", [
                ui.select({ key: "loop-session-filter", value: sessionFilter, options, onChange: view.Handler((event) => { sessionFilter = event.value ?? ""; changed.Fire(); }) }),
            ]),
            ui.row({ gap: 8, py: 2 }, ["Agent", "Team", "Status", "Working on", "Last run"].map((h, i) => ui.text(h, { w: COLS[i], size: 11, color: "text-weaker" }))),
            ...(agents.length ? agents.map((agent) => {
                const team = teams.get(agent.teamId);
                const status = agentStatus(agent);
                return ui.row({ key: `s-${agent.id}`, gap: 8, py: 5, px: 4, align: "center", radius: 6, hover: "surface-hover", cursor: "pointer", onPress: view.Handler(() => openAgent(agent)) }, [
                    ui.row({ w: COLS[0], gap: 6, align: "center" }, [ui.box({ w: 6, h: 6, radius: 3, fill: statusColor(status) }), ui.text(agent.name, { size: 12, color: "text-strong", noWrap: true, truncate: true }), ui.text(agent.shortID, SMALL)]),
                    ui.text(team ? teamLabel(team) : "", { w: COLS[1], size: 12, color: "text-weak", noWrap: true, truncate: true }),
                    ui.text(status, { w: COLS[2], size: 12, color: "text-weak" }),
                    ui.text(agent.workingOn || "–", { w: COLS[3], size: 12, color: "text-base", noWrap: true, truncate: true }),
                    ui.text(agent.lastRun ? ago(agent.lastRun.startedAt) : "never", { w: COLS[4], size: 12, color: "text-weak" }),
                ]);
            }) : [empty("No agent sessions yet. Create a team to start some.")]),
        ]);
    }

    // ---- Sidebar: the four sections, with the projects and teams listed under theirs. ----
    function sidebarView(view) {
        if (state.kind !== "ready") return null;
        const item = (key, label, active, onPress, extra) =>
            ui.row({ key, gap: 6, align: "center", py: 3, px: 4, radius: 6, hover: "surface-hover", cursor: "pointer", onPress: view.Handler(onPress) }, [
                ui.text(label, { size: 12, color: active ? "text-strong" : "text-base", weight: active ? "semibold" : "regular", noWrap: true, truncate: true }),
                ui.spacer(),
                extra ? ui.text(extra, SMALL) : null,
            ]);
        const sub = (key, label, active, onPress, dot) =>
            ui.row({ key, gap: 6, align: "center", py: 2, pl: 14, pr: 4, radius: 6, hover: "surface-hover", cursor: "pointer", onPress: view.Handler(onPress) }, [
                dot ? ui.box({ w: 6, h: 6, radius: 3, fill: dot }) : null,
                ui.text(label, { size: 12, color: active ? "text-strong" : "text-weak", noWrap: true, truncate: true }),
            ]);
        const teams = allTeams();
        return ui.col({ gap: 1, px: 8, py: 6 }, [
            ui.text(`Loop · ${state.data.running} running`, SMALL),
            item("nav-dashboard", "Dashboard", section === "dashboard", () => goHome("dashboard")),
            item("nav-projects", "Projects", section === "projects" && !openProject, () => goHome("projects"), String(projects().length)),
            ...projects().map((p) => sub(`nav-p-${p.id}`, p.name, section === "projects" && openProject === p.id, () => goHome("projects", p.id))),
            item("nav-teams", "Teams", section === "teams" && !openTeam, () => goHome("teams"), String(teams.length)),
            ...teams.map((t) => {
                const agents = t.project.agents.filter((a) => a.teamId === t.id);
                const dot = agents.some((a) => a.running) ? "status-warning" : agents.length && agents.every((a) => !a.enabled) ? "text-weaker" : null;
                return sub(`nav-t-${t.id}`, teamLabel(t), section === "teams" && openTeam === t.id, () => goHome("teams", t.id), dot);
            }),
            item("nav-sessions", "Sessions", section === "sessions", () => goHome("sessions"), String(allAgents().length)),
        ]);
    }

    function offlineView() {
        return ui.col({ gap: 4, py: 12 }, [
            ui.text("Loop", TITLE),
            ui.text(state.kind === "connecting" ? "Connecting to Loop…" : "Loop isn't running. Start it with: node packages/loop/src/cli.ts serve", LABEL),
        ]);
    }
});

function statusColor(status) {
    if (status === "running") return "status-warning";
    if (status === "done") return "status-success";
    if (status === "failed") return "status-danger";
    return "text-weaker";
}
