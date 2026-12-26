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
]);

const LABEL = Object.freeze({ size: 12, color: "text-weak" });
const SMALL = Object.freeze({ size: 11, color: "text-weaker" });
const NAME = Object.freeze({ size: 13, weight: "semibold", color: "text-strong" });
const TITLE = Object.freeze({ size: 18, weight: "semibold", color: "text-strong" });
const CARD = Object.freeze({ w: 236, pad: 10, gap: 4, radius: 8, fill: "surface-1", border: "border-weak", hover: "surface-hover", cursor: "pointer" });
const ROW = Object.freeze({ w: "full", pad: 12, gap: 6, radius: 8, fill: "surface-1", border: "border-weak", hover: "surface-hover", cursor: "pointer" });
const STATUS_FILL = Object.freeze({ todo: "text-weaker", doing: "status-warning", review: "status-info", blocked: "status-danger", done: "status-success" });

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
            if (section === "dashboard" && !metrics) loadMetrics();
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
    const errorOf = (res) => (res ? (res.json && res.json.error) || res.text || (res.status ? `HTTP ${res.status}` : "The Loop server didn't answer in time") : "Loop server unreachable");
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
        return { project: "", team: "" };
    }

    function loadDetail() {
        if (state.kind !== "ready") return;
        if (section === "sessions" || section === "dashboard" || (section === "projects" && !openProject) || (section === "teams" && !openTeam)) return;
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

    // Teams the New team dialog can start from (`/api/templates`): a mission and roles with how many of each.
    let templates = [];

    function loadTemplates() {
        if (templates.length || state.kind !== "ready") return;
        const base = state.base;
        task.spawn(async () => {
            const res = await Http.FetchAsync({ url: `${base}/api/templates` }).catch(() => null);
            templates = res && res.ok ? res.json ?? JSON.parse(res.text) : [];
            changed.Fire();
        });
    }

    const CUSTOM = "__custom";
    const roleOptions = () => [...roles.map((r) => ({ value: r.role, label: r.title })), { value: CUSTOM, label: "Custom role…" }];
    const roleDescription = (name) => (name === CUSTOM ? "Any role name; its role file starts from a generic template." : (roles.find((r) => r.role === name) || { description: "" }).description);
    const roleEvery = (name) => (roles.find((r) => r.role === name) || { every: 60 }).every;


    // ---- Dialogs. Each is one explicit state: closed → editing → submitting → (closed | editing with an error).
    // Dialogs render directly, not through `view.Memo`: a memoized dialog doesn't move the keyboard focus to the field
    // that is clicked, so its fields can't be typed in. ----
    const field = (label, key, editor, extra) => ui.col({ gap: 4 }, [ui.text(label, LABEL), ui.field({ key, w: "full", editor, ...(extra || {}) })]);
    // A model list can hold hundreds of models, so a search box narrows the dropdown: every word must appear.
    const modelSearch = ctx.CreateEditor("");
    let modelSearchFor = "";
    function modelField(label, key, value, emptyLabel, onChange) {
        if (modelSearchFor !== key) {
            modelSearchFor = key;
            modelSearch.SetText("");
        }
        const words = modelSearch.Text().trim().toLowerCase().split(/\s+/).filter(Boolean);
        const matches = models.filter((m) => words.every((w) => m.toLowerCase().includes(w)));
        const options = [{ value: "", label: emptyLabel }, ...[...new Set([value, ...matches.slice(0, 80)].filter(Boolean))].map((m) => ({ value: m, label: m }))];
        const hint = !models.length ? " (loading the list…)" : words.length ? ` (${matches.length} of ${models.length} match${matches.length > 80 ? ", first 80 shown" : ""})` : ` (${models.length})`;
        return ui.col({ gap: 4 }, [
            ui.text(label + hint, LABEL),
            ui.row({ gap: 8, align: "center", w: "full" }, [
                ui.field({ key: `${key}-search`, w: 220, editor: modelSearch, placeholder: "Search models, e.g. claude opus" }),
                ui.select({ key, value, options, onChange, grow: 1, shrink: true, minW: 0 }),
            ]),
        ]);
    }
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
                    modelField("Default model", "loop-np-model", newProject.model, "OpenCode's default", view.Handler((event) => {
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
                    modelField("Default model", "loop-ep-model", editProject.model, "OpenCode's default", view.Handler((event) => {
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
    const teamBudget = ctx.CreateEditor("");
    const BUDGET_LABEL = "Daily budget in dollars (agents stop starting once the team has spent it; empty for no limit)";
    // The budget field as sent: "$5" and "5" are 5, empty is 0 (no limit); anything else is sent as typed and refused by the server.
    const dollars = (text) => text.trim().replace(/^\$/, "") || "0";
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
        teamBudget.SetText("");
        teamTasks.SetText("");
        const rows = [{ role: "dev", n: 3 }, { role: "reviewer", n: 1 }];
        rows.forEach((r, i) => setRow(i, r.role, r.n));
        newTeam = { tag: "editing", projectId: project.id, model: project.defaultModel || "", rows: rows.map((r) => r.role), template: "", error: "" };
        changed.Fire();
        Dialog.Open("new-team");
        loadModels();
        loadRoles();
        loadTemplates();
    }

    // Starting from a template fills in the roles and, where they are still empty, the name and mission.
    function applyTemplate(id) {
        if (newTeam.tag !== "editing") return;
        const template = templates.find((t) => t.id === id);
        if (!template) return (newTeam = { ...newTeam, template: "" });
        const rows = template.members.slice(0, MAX_ROWS);
        rows.forEach((m, i) => setRow(i, m.role, m.count));
        if (!teamName.Text().trim()) teamName.SetText(template.name);
        if (!teamMission.Text().trim()) teamMission.SetText(template.mission);
        newTeam = { ...newTeam, rows: rows.map((m) => m.role), template: id };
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
                    selectField("Start from", "loop-nt-template", newTeam.template, [{ value: "", label: "Choose roles yourself" }, ...templates.map((t) => ({ value: t.id, label: t.title }))], view.Handler((event) => {
                        applyTemplate(event.value ?? "");
                        changed.Fire();
                    })),
                    field("Team name", "loop-nt-name", teamName, { placeholder: "research" }),
                    field("Mission", "loop-nt-mission", teamMission, { placeholder: "What this team is for, in a sentence" }),
                    memberRows(view),
                    field(BUDGET_LABEL, "loop-nt-budget", teamBudget, { placeholder: "No limit" }),
                    modelField("Model", "loop-nt-model", newTeam.model, "Project default", view.Handler((event) => {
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
                        budget: dollars(teamBudget.Text()),
                        members: members(editing),
                        items: teamTasks.Text(),
                    }), (result) => result && result.team && go("teams", result.team.id))),
            ]);
        },
    });

    // Edit team: its name, mission and daily budget.
    const editTeamName = ctx.CreateEditor("");
    const editTeamMission = ctx.CreateEditor("");
    const editTeamBudget = ctx.CreateEditor("");
    let editTeam = { tag: "closed" };

    function openEditTeam(team) {
        editTeamName.SetText(team.name);
        editTeamMission.SetText(team.mission || "");
        editTeamBudget.SetText(team.budget ? String(team.budget) : "");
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
                body("loop-et-body", [field("Team name", "loop-et-name", editTeamName), field("Mission", "loop-et-mission", editTeamMission, { multiline: true }), field(BUDGET_LABEL, "loop-et-budget", editTeamBudget, { placeholder: "No limit" }), errorText(editTeam.error)]),
                footer(view, "loop-et", busy, "Save", "Saving…", () =>
                    submitDialog(() => editTeam, (v) => (editTeam = v), (editing) => send("PATCH", `/api/teams/${editing.team.id}`, { name: editTeamName.Text().trim(), mission: editTeamMission.Text(), budget: dollars(editTeamBudget.Text()) }))),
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
                    modelField("Model", "loop-add-model", addAgents.model, "Project default", view.Handler((event) => {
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
                    modelField("Model", "loop-settings-model", editAgent.model, "Project default", view.Handler((event) => {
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
    const Menu = ctx.GetService("Menu");
    const System = ctx.GetService("System");
    const HEALTH = Object.freeze({
        working: { label: "Working", variant: "success", fill: "status-success", icon: "status-active" },
        "on track": { label: "On track", variant: "success", fill: "status-success", icon: "circle-check" },
        attention: { label: "Needs attention", variant: "warning", fill: "status-warning", icon: "warning" },
        blocked: { label: "Blocked", variant: "danger", fill: "status-danger", icon: "circle-exclamation" },
        paused: { label: "Paused", variant: "neutral", fill: "text-weaker", icon: "stop" },
        "out of budget": { label: "Out of budget", variant: "warning", fill: "status-warning", icon: "circle-ban-sign" },
        idle: { label: "Idle", variant: "subtle", fill: "text-weaker", icon: "clock" },
    });
    const ROLE_ICON = Object.freeze({ dev: "code", reviewer: "review", ci: "checklist", "quant-researcher": "flask", "quant-dev": "code-slash", trader: "window-analytics", "pnl-reporter": "file-document", devops: "server" });
    const roleIcon = (role) => ROLE_ICON[role] || "cube";
    const TICKET = Object.freeze({
        doing: { label: "In progress", variant: "warning" },
        review: { label: "In review", variant: "accent" },
        blocked: { label: "Blocked", variant: "danger" },
        todo: { label: "To do", variant: "subtle" },
        done: { label: "Done", variant: "success" },
    });

    function homeView(view) {
        if (state.kind !== "ready") return offlineView();
        const content =
            section === "projects" ? (openProject && findProject(openProject) ? projectPage(view, findProject(openProject)) : projectsList(view))
            : section === "teams" && openTeam && findTeam(openTeam) ? teamPage(view, findTeam(openTeam))
            : dashboard(view);
        return ui.col({ w: "full", gap: 16, py: 12 }, [content]);
    }

    const button = (view, key, text, onPress, variant) => ui.button({ key, text, size: "small", variant: variant || "outline", onPress: view.Handler(onPress) });
    // A "⋯" button that opens a menu of `items` ({ id, title }) and runs `onPick` with the chosen id.
    const moreButton = (view, key, items, onPick) =>
        ui.button({ key, text: "⋯", size: "small", variant: "ghost", label: "More actions", onPress: view.Handler(() => task.spawn(async () => {
            const picked = await Menu.OpenAsync({ anchorKey: key, items: items.filter(Boolean), align: "end" });
            if (picked) onPick(picked);
        })) });
    const usd = (n) => "$" + n.toFixed(2);
    const money = (n) => "$" + (n >= 1 ? n.toFixed(2) : n.toFixed(4));
    const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    const totalOf = (c) => c.todo + c.doing + (c.review || 0) + c.blocked + c.done;
    const healthBadge = (key, health) => ui.badge({ key, text: HEALTH[health].label, variant: HEALTH[health].variant, icon: HEALTH[health].icon });

    // A page's top row: an optional back link, the title with a badge, and actions on the right (one primary, the rest in ⋯).
    function pageHead(view, opts) {
        return ui.col({ gap: 4 }, [
            opts.back ? ui.row({ gap: 0 }, [ui.button({ key: "loop-back", text: `‹ ${opts.back.label}`, size: "small", variant: "ghost", onPress: view.Handler(opts.back.go) }), ui.spacer()]) : null,
            ui.row({ gap: 8, align: "center" }, [
                ui.text(opts.title, TITLE),
                opts.badge || null,
                ui.spacer(),
                ...(opts.actions || []),
            ]),
            opts.subtitle ? ui.text(opts.subtitle, { size: 13, color: "text-weak", wrap: true, w: 720 }) : null,
        ]);
    }

    function schedulerSwitch(view) {
        return state.data.scheduler && state.data.scheduler.available
            ? ui.switch({ key: "loop-scheduler", label: state.data.scheduler.enabled ? "Agents run on schedule" : "Schedules paused", checked: state.data.scheduler.enabled, onChange: view.Handler((event) => send("PUT", "/api/scheduler", { enabled: event.checked === true })) })
            : ui.text("No scheduler on this Loop server", LABEL);
    }

    // A bar split by ticket status, `width` points wide.
    function progressBar(counts, width) {
        const total = totalOf(counts);
        if (!total) return ui.box({ w: width, h: 6, radius: 3, fill: "surface-2" });
        const parts = ["done", "review", "doing", "blocked", "todo"].filter((s) => counts[s] > 0);
        return ui.row({ w: width, h: 6, radius: 3, fill: "surface-2" }, parts.map((s) => ui.box({ key: s, w: Math.max(2, Math.round((width * counts[s]) / total)), h: 6, fill: STATUS_FILL[s] })));
    }

    function empty(text, action) {
        return ui.col({ gap: 8, py: 8 }, [ui.text(text, { size: 13, color: "text-weak", wrap: true, w: 640 }), action || null]);
    }

    function ago(at) {
        const s = Math.max(0, Math.round((Date.now() - at) / 1000));
        if (s < 60) return "just now";
        if (s < 3600) return `${Math.round(s / 60)}m ago`;
        if (s < 86400) return `${Math.round(s / 3600)}h ago`;
        return `${Math.round(s / 86400)}d ago`;
    }

    // ---- Team card: how the team is doing at a glance. ----
    function teamCard(view, team) {
        const st = team.status;
        const h = HEALTH[st.health];
        const agents = team.project.agents.filter((a) => a.teamId === team.id);
        const roles = [...new Set(agents.map((a) => a.role))];
        const news = st.blockedOn.length
            ? ui.text(`Blocked on ${st.blockedOn[0].title}${st.blockedOn[0].why ? `: ${st.blockedOn[0].why}` : ""}`, { w: "full", size: 12, color: "status-danger", wrap: true, maxLines: 2, truncate: true })
            : st.latest
              ? ui.text(`${st.latest.text} · ${ago(st.latest.at)}`, { w: "full", size: 12, color: "text-weak", wrap: true, maxLines: 2, truncate: true })
              : ui.text(agents.length ? "Nothing done yet." : "No agents yet.", { size: 12, color: "text-weaker" });
        return ui.col({ key: `tc-${team.id}`, w: 236, radius: 10, fill: "surface-1", border: "border-weak", hover: "surface-hover", cursor: "pointer", label: `Open team ${team.name}`, onPress: view.Handler(() => go("teams", team.id)) }, [
            ui.box({ w: "full", h: 3, fill: h.fill }),
            ui.col({ w: "full", px: 12, pt: 10, pb: 12, gap: 6 }, [
                ui.row({ gap: 6, align: "center" }, [ui.text(team.name, { size: 14, weight: "semibold", color: "text-strong", noWrap: true, truncate: true }), ui.spacer(), healthBadge(`tb-${team.id}`, st.health)]),
                ui.text(team.project.name, SMALL),
                ui.row({ gap: 8, align: "center", wrap: true }, roles.length ? roles.map((r) => ui.row({ key: r, gap: 3, align: "center" }, [ui.icon(roleIcon(r), { size: 13, color: "icon-weak" }), ui.text(`${agents.filter((a) => a.role === r).length} ${r}`, SMALL)])) : [ui.text("–", SMALL)]),
                progressBar(st.tickets, 212),
                ui.text(`${st.running ? `${st.running} running · ` : ""}${st.tickets.doing} in progress · ${st.tickets.review ? `${st.tickets.review} in review · ` : ""}${st.tickets.todo} to do · ${st.doneThisWeek} done this week`, { size: 12, color: "text-weak", wrap: true }),
                ui.text(spendText(st), { size: 12, color: st.health === "out of budget" ? "status-warning" : "text-weaker", wrap: true }),
                news,
            ]),
        ]);
    }

    // "$1.20 of $5.00 today · 2 quiet": what the team spent since midnight, against its budget if it has one.
    const spendText = (st) => [st.budget ? `${usd(st.spentToday)} of ${usd(st.budget)} today` : `${usd(st.spentToday)} today, no budget`, st.quiet ? `${st.quiet} quiet` : null].filter(Boolean).join(" · ");

    const teamGrid = (view, teams) => ui.row({ gap: 10, wrap: true }, teams.map((t) => teamCard(view, t)));

    // ---- Dashboard: every team's card, then what needs you, then costs. ----
    function dashboard(view) {
        if (!projects().length) return ui.col({ gap: 12 }, [pageHead(view, { title: "Dashboard", actions: [schedulerSwitch(view)] }), empty("Loop runs teams of AI agents on your projects. Start with a project: a folder your agents work in, best a git repository.", button(view, "loop-dash-new-project", "New project", openNewProject, "primary"))]);
        const teams = allTeams();
        const count = (h) => teams.filter((t) => t.status.health === h).length;
        const summary = [`${plural(teams.length, "team")}`, `${allAgents().length} agents`, `${state.data.running} running`, count("blocked") ? `${count("blocked")} blocked` : null, count("attention") ? `${count("attention")} need attention` : null].filter(Boolean).join(" · ");
        const needs = teams.flatMap((t) => t.status.blockedOn.map((b, n) => ({ key: `${t.id}-${n}`, team: t, ...b })));
        const merges = teams.filter((t) => t.project.mergePolicy !== "agents").flatMap((t) => (t.status.toMerge || []).map((m) => ({ key: `${t.id}-pr-${m.pr}`, team: t, ...m })));
        const pauses = state.data.pauses || [];
        const broke = teams.filter((t) => t.status.health === "out of budget");
        return ui.col({ gap: 16 }, [
            pageHead(view, { title: "Dashboard", subtitle: summary, actions: [schedulerSwitch(view)] }),
            teams.length ? teamGrid(view, teams) : empty("No teams yet.", button(view, "loop-dash-new-team", "New team", () => openNewTeam(projects()[0].id), "primary")),
            needs.length || merges.length || pauses.length || broke.length ? ui.col({ gap: 4 }, [
                ui.text("NEEDS YOU", { size: 11, color: "status-danger" }),
                ...pauses.map((p) => ui.row({ key: `pause-${p.provider}`, gap: 8, align: "center", py: 3, px: 6, radius: 6 }, [
                    ui.icon("circle-ban-sign", { size: 14, color: "status-warning" }),
                    ui.col({ gap: 1, w: 560 }, [
                        ui.text(`${p.text} (${plural(p.agents.length, "agent")})`, { size: 12, color: "text-base", wrap: true }),
                        ui.text(`${p.agent}: ${p.error}`, { size: 11, color: "text-weaker", wrap: true, maxLines: 2, truncate: true }),
                    ]),
                    ui.spacer(),
                    button(view, `pause-${p.provider}-resume`, "Resume", () => post(`/api/providers/${encodeURIComponent(p.provider)}/resume`)),
                ])),
                ...broke.map((t) => ui.row({ key: `broke-${t.id}`, gap: 8, align: "center", py: 3, px: 6, radius: 6 }, [
                    ui.icon("circle-ban-sign", { size: 14, color: "status-warning" }),
                    ui.text(`${t.name} is out of budget: ${spendText(t.status)}. Its agents start again tomorrow.`, { size: 12, color: "text-base", wrap: true, w: 560 }),
                    ui.spacer(),
                    button(view, `broke-${t.id}-edit`, "Change budget", () => openEditTeam(t)),
                ])),
                ...merges.map((m) => ui.row({ key: `merge-${m.key}`, gap: 8, align: "center", py: 3, px: 6, radius: 6, hover: "surface-hover", cursor: "pointer", label: `Open pull request #${m.pr}`, onPress: view.Handler(() => System.OpenExternal(m.url)) }, [
                    ui.icon("branch", { size: 14, color: "status-info" }),
                    ui.text(`Approved, ready to merge: PR #${m.pr} ${m.title}`, { size: 12, color: "text-base", wrap: true, w: 560 }),
                    ui.spacer(),
                    ui.text(`${m.team.project.name} / ${m.team.name}`, SMALL),
                ])),
                ...needs.map((n) => ui.row({ key: `need-${n.key}`, gap: 8, align: "center", py: 3, px: 6, radius: 6, hover: "surface-hover", cursor: "pointer", onPress: view.Handler(() => go("teams", n.team.id)) }, [
                    ui.icon("circle-exclamation", { size: 14, color: "status-danger" }),
                    ui.text(`${n.title}${n.why ? `: ${n.why}` : ""}`, { size: 12, color: "text-base", wrap: true, w: 560 }),
                    ui.spacer(),
                    ui.text(`${n.team.project.name} / ${n.team.name}`, SMALL),
                ])),
            ]) : null,
            costs(view),
        ]);
    }

    function costs(view) {
        const compact = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n));
        const rate = (r) => (r.runs - r.running ? Math.round((100 * r.done) / (r.runs - r.running)) + "%" : "–");
        const period = ui.select({ key: "loop-metrics-days", value: String(metricsDays), options: [1, 7, 30, 90].map((d) => ({ value: String(d), label: `Last ${plural(d, "day")}` })), onChange: view.Handler((event) => {
            metricsDays = Number(event.value) || 7;
            loadMetrics();
        }) });
        const head = ui.row({ gap: 8, align: "center", pt: 8 }, [ui.text("RUNS AND COST", SMALL), ui.spacer(), period]);
        if (!metrics) return ui.col({ gap: 8 }, [head, ui.text("Loading figures…", LABEL)]);
        const t = metrics.totals;
        const COLS = [200, 50, 64, 70, 110];
        const cell = (i, text, strong) => ui.text(text, { w: COLS[i], size: 12, color: strong ? "text-base" : "text-weak", noWrap: true, truncate: true });
        const tableRow = (key, first, r) => ui.row({ key, gap: 8, py: 3, align: "center" }, [cell(0, first, true), cell(1, String(r.runs)), cell(2, rate(r)), cell(3, money(r.cost)), cell(4, `${compact(r.tokensIn)} / ${compact(r.tokensOut)}`)]);
        return ui.col({ gap: 6 }, [
            head,
            ui.text(`${t.runs} runs · ${rate(t)} succeeded · ${money(t.cost)} · ${t.failed} failed`, LABEL),
            ui.row({ gap: 8, py: 2 }, ["Model", "Runs", "Success", "Cost", "Tokens in/out"].map((h, i) => cell(i, h))),
            ...metrics.models.map((m) => tableRow(`m-m-${m.model}`, m.model, m)),
        ]);
    }

    // ---- Ticket list: open tickets first, then the latest done. ----
    function ticketList(view, project, items, teamId) {
        if (!items.length) return empty("No tickets yet. Add the work you want done; agents take tickets in order.", button(view, `${teamId || project.id}-add-tickets-empty`, "Add tickets", () => openAddTasks(project.id, teamId)));
        const order = { doing: 0, review: 1, blocked: 2, todo: 3 };
        const open = items.filter((i) => i.status !== "done").toSorted((a, b) => order[a.status] - order[b.status] || a.priority - b.priority);
        const done = items.filter((i) => i.status === "done").toSorted((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0));
        const teams = new Map(project.teams.map((t) => [t.id, t.name]));
        const row = (item) => ui.row({ key: `tk-${item.id}`, gap: 8, align: "center", py: 5, px: 6, radius: 6, hover: "surface-hover" }, [
            item.status === "review" && item.review === "approved"
                ? ui.badge({ key: `tkb-${item.id}`, text: "Approved", variant: "success" })
                : ui.badge({ key: `tkb-${item.id}`, text: TICKET[item.status].label, variant: TICKET[item.status].variant }),
            ui.col({ w: 430, gap: 1 }, [
                ui.text(item.title, { size: 13, color: item.status === "done" ? "text-weak" : "text-strong", noWrap: true, truncate: true, w: 430 }),
                item.result ? ui.text(item.result, { size: 11, color: item.status === "blocked" ? "status-danger" : "text-weaker", noWrap: true, truncate: true, w: 430 }) : null,
            ]),
            ui.text(item.agent || (item.teamId ? teams.get(item.teamId) : "any team") || "", { w: 130, size: 11, color: "text-weaker", noWrap: true, truncate: true }),
            item.issue ? ui.row({ gap: 3, align: "center" }, [ui.icon("github", { size: 12, color: "icon-weak" }), ui.text(`#${item.issue}`, SMALL)]) : null,
            item.pr ? ui.row({ key: `tkpr-${item.id}`, gap: 3, align: "center", px: 4, radius: 4, hover: "surface-hover", cursor: "pointer", label: `Open pull request #${item.pr}`, onPress: view.Handler(() => System.OpenExternal(item.prUrl)) }, [ui.icon("branch", { size: 12, color: "status-info" }), ui.text(`PR #${item.pr}`, { size: 11, color: "status-info" })]) : null,
            ui.spacer(),
            moreButton(view, `tkm-${item.id}`, [
                item.status !== "done" ? { id: "done", title: "Mark done" } : { id: "todo", title: "Reopen" },
                item.status === "doing" || item.status === "blocked" ? { id: "todo", title: "Back to to-do" } : null,
                item.agentId ? { id: "open", title: "Open the agent's session" } : null,
                item.prUrl ? { id: "pr", title: `Open pull request #${item.pr}` } : null,
                item.url ? { id: "github", title: "Open on GitHub" } : null,
                item.status === "todo" ? { id: "delete", title: "Delete" } : null,
            ], (id) => {
                if (id === "done" || id === "todo") send("PATCH", `/api/items/${item.id}`, { status: id });
                if (id === "open") openAgentId(item.agentId);
                if (id === "github") System.OpenExternal(item.url);
                if (id === "pr") System.OpenExternal(item.prUrl);
                if (id === "delete") send("DELETE", `/api/items/${item.id}`);
            }),
        ]);
        return ui.col({ gap: 1 }, [
            ...open.map(row),
            done.length ? ui.text(`DONE · ${done.length}`, { size: 11, color: "text-weaker", pt: 8, pb: 2 }) : null,
            ...done.slice(0, 5).map(row),
            done.length > 5 ? ui.text(`and ${done.length - 5} more done`, { size: 11, color: "text-weaker", px: 6 }) : null,
        ]);
    }

    // ---- Projects ----
    function projectsList(view) {
        return ui.col({ gap: 12 }, [
            pageHead(view, { title: "Projects", subtitle: "A project is a folder your agents work in, best a git repository.", actions: [button(view, "loop-new-project", "New project", openNewProject, "primary")] }),
            ...(projects().length ? projects().map((p) => ui.col({ ...ROW, key: `pr-${p.id}`, onPress: view.Handler(() => go("projects", p.id)) }, [
                ui.row({ gap: 8, align: "center" }, [
                    ui.icon(p.git ? "branch" : "folder", { size: 14, color: "icon-weak" }),
                    ui.text(p.name, NAME),
                    p.github ? ui.row({ gap: 3, align: "center" }, [ui.icon("github", { size: 12, color: "icon-weak" }), ui.text(p.github, SMALL)]) : null,
                    ui.spacer(),
                    ui.text(`${plural(p.teams.length, "team")} · ${plural(p.agents.length, "agent")}`, LABEL),
                ]),
                ui.text(p.description || "No description yet.", { size: 12, color: p.description ? "text-base" : "text-weaker", wrap: true, maxLines: 2, truncate: true, w: 700 }),
                ui.row({ gap: 10, align: "center" }, [progressBar(p.board, 240), ui.text(`${p.board.done} of ${plural(totalOf(p.board), "ticket")} done${p.board.blocked ? ` · ${p.board.blocked} blocked` : ""}`, LABEL)]),
            ])) : [empty("No projects yet.", button(view, "loop-first-project", "New project", openNewProject, "primary"))]),
        ]);
    }

    function projectPage(view, project) {
        const d = detailFor();
        const teams = allTeams().filter((t) => t.projectId === project.id);
        const githubLine = project.github
            ? ui.col({ gap: 6 }, [
                  ui.row({ gap: 6, align: "center" }, [ui.icon("github", { size: 14, color: "icon-base" }), ui.text(`Tickets are GitHub issues labeled "loop" in ${project.github}.`, LABEL), syncText(project.githubSync)]),
                  project.git ? pullRequestSwitch(view, project) : null,
                  project.pullRequests ? ui.row({ gap: 8, align: "center" }, [
                      ui.text("Merging", LABEL),
                      ui.select({ key: `${project.id}-merge`, value: project.mergePolicy, options: [{ value: "person", label: "A person merges approved pull requests" }, { value: "agents", label: "Loop merges once a reviewer approved and CI passed" }], onChange: view.Handler((event) => send("PATCH", `/api/projects/${project.id}`, { mergePolicy: event.value })) }),
                  ]) : null,
              ])
            : project.githubRemote
              ? ui.row({ gap: 8, align: "center", pad: 10, radius: 8, fill: "surface-1", border: "border-weak" }, [
                    ui.icon("github", { size: 14, color: "icon-base" }),
                    ui.text(`Tickets are kept in Loop. Make them GitHub issues in ${project.githubRemote}?`, { size: 12, color: "text-base", wrap: true, w: 500 }),
                    ui.spacer(),
                    button(view, `${project.id}-github`, "Use GitHub issues", () => connectGitHub(project)),
                ])
              : null;
        return ui.col({ gap: 14 }, [
            pageHead(view, {
                back: { label: "Home", go: () => go("dashboard") },
                title: project.name,
                subtitle: project.description || "No description yet: use ⋯ › Edit project to say what it is.",
                actions: [
                    button(view, `${project.id}-new-team`, "New team", () => openNewTeam(project.id), "primary"),
                    moreButton(view, `${project.id}-more`, [
                        { id: "edit", title: "Edit project" },
                        { id: "tickets", title: "Add tickets" },
                        project.github ? { id: "unlink", title: "Stop using GitHub issues" } : null,
                        { id: "delete", title: "Delete project" },
                    ], (id) => {
                        if (id === "edit") openEditProject(project);
                        if (id === "tickets") openAddTasks(project.id);
                        if (id === "unlink") send("POST", `/api/projects/${project.id}/github`, { enabled: false });
                        if (id === "delete") askConfirm(`Delete ${project.name}?`, `This stops its agents' runs and deletes its ${plural(project.teams.length, "team")}, ${plural(project.agents.length, "agent")} and tickets from Loop. The folder, its branches${project.github ? " and its GitHub issues" : ""} stay.`, "Delete project", () => send("DELETE", `/api/projects/${project.id}`), () => go("projects"));
                    }),
                ],
            }),
            ui.text(`${project.git ? `${project.repo} · branch ${project.baseBranch}` : `${project.repo} · not a git repository: agents share the folder`} · ${project.defaultModel || "OpenCode's default model"}${project.contextFiles.length ? ` · reads ${project.contextFiles.join(", ")}` : ""}`, { size: 11, color: "text-weaker", wrap: true, w: 720 }),
            project.missingFiles && project.missingFiles.length ? ui.text(`Nothing in the folder matches ${project.missingFiles.join(", ")} yet; agents are told so.`, { size: 12, color: "status-warning", wrap: true, w: 720 }) : null,
            githubLine,
            ui.switch({ key: `${project.id}-quiet`, label: "Skip runs when an agent has nothing to do (no ticket for it, nothing new since its last run)", checked: project.quietRuns !== false, onChange: view.Handler((event) => send("PATCH", `/api/projects/${project.id}`, { quietRuns: event.checked === true })) }),
            ui.col({ gap: 8 }, [ui.text("TEAMS", SMALL), teams.length ? teamGrid(view, teams) : empty("No teams yet.", button(view, `${project.id}-new-team-empty`, "New team", () => openNewTeam(project.id)))]),
            ui.col({ gap: 6 }, [
                ui.row({ gap: 8, align: "center" }, [ui.text("TICKETS", SMALL), ui.spacer(), button(view, `${project.id}-add-tickets`, "Add tickets", () => openAddTasks(project.id), "ghost")]),
                d && d.board ? ticketList(view, project, d.board.items) : ui.text("Loading tickets…", LABEL),
            ]),
        ]);
    }

    // Turning pull requests on lets Loop push branches and open pull requests as the gh account, so it asks first.
    function pullRequestSwitch(view, project) {
        return ui.row({ gap: 8, align: "center" }, [
            ui.switch({ key: `${project.id}-prs`, label: project.pullRequests ? "Finished tickets become pull requests" : "Agents keep their work on their own branches", checked: project.pullRequests, onChange: view.Handler((event) => {
                if (event.checked !== true) return send("PATCH", `/api/projects/${project.id}`, { pullRequests: false });
                askConfirm(
                    "Ship finished tickets as pull requests?",
                    `Each ticket gets its own branch from ${project.github}'s base branch. When an agent reports a ticket done, Loop pushes the branch to ${project.github} and opens a pull request that closes the ticket's issue, as the account gh is signed in with. The ticket stays "In review" until someone merges the pull request; Loop never merges.`,
                    "Turn on pull requests",
                    () => send("PATCH", `/api/projects/${project.id}`, { pullRequests: true }),
                );
            }) }),
        ]);
    }

    // Live sync state: connecting with progress, the last check, or what went wrong.
    function syncText(sync) {
        if (!sync) return null;
        if (sync.state === "connecting") return ui.text(sync.total ? `Connecting: filed ${sync.filed} of ${sync.total} tickets…` : "Connecting…", { size: 12, color: "status-warning" });
        if (sync.state === "error") return ui.text(`Sync failed: ${sync.error}`, { size: 12, color: "status-danger", wrap: true, w: 420 });
        return sync.at ? ui.text(`· synced ${ago(sync.at)}`, { size: 12, color: "text-weaker" }) : null;
    }

    // Connecting posts to GitHub as the account gh is signed in with, so say so first.
    function connectGitHub(project) {
        if (state.kind !== "ready") return;
        const base = state.base;
        task.spawn(async () => {
            const res = await Http.FetchAsync({ url: `${base}/api/projects/${project.id}/github`, timeout: 30 }).catch(() => null);
            const info = res && res.ok ? res.json ?? JSON.parse(res.text) : {};
            askConfirm(
                `Use GitHub issues for ${project.name}?`,
                `Loop will create the labels loop, loop:doing, loop:blocked and team labels in ${project.githubRemote}, import its issues labeled "loop", and file this project's tickets there. Agents' notes become issue comments, posted as ${info.account ? `@${info.account}` : "the account gh is signed in with"}; anyone who can see the repository can read them.`,
                "Use GitHub issues",
                () => send("POST", `/api/projects/${project.id}/github`, { enabled: true }),
            );
        });
    }


    function teamPage(view, team) {
        const project = team.project;
        const agents = project.agents.filter((a) => a.teamId === team.id);
        const paused = agents.length > 0 && agents.every((a) => !a.enabled);
        const d = detailFor();
        const tickets = d && d.board ? d.board.items.filter((i) => i.teamId === team.id || (!i.teamId && agents.some((a) => a.id === i.agentId))) : null;
        return ui.col({ gap: 14 }, [
            pageHead(view, {
                back: { label: team.project.name, go: () => go("projects", team.projectId) },
                title: teamLabel(team),
                badge: healthBadge(`th-${team.id}`, team.status.health),
                subtitle: team.mission || "No mission yet: use ⋯ › Edit team to give its agents one.",
                actions: [
                    button(view, `${team.id}-add-agents`, "Add agents", () => openAddAgents(team), "primary"),
                    moreButton(view, `${team.id}-more`, [
                        { id: "tickets", title: "Add tickets" },
                        { id: "edit", title: "Edit team" },
                        agents.length ? { id: "pause", title: paused ? "Resume team" : "Pause team" } : null,
                        { id: "project", title: `Open project ${project.name}` },
                        project.teams.length > 1 ? { id: "delete", title: "Delete team" } : null,
                    ], (id) => {
                        if (id === "tickets") openAddTasks(project.id, team.id);
                        if (id === "edit") openEditTeam(team);
                        if (id === "pause") post(`/api/teams/${team.id}/${paused ? "resume" : "pause"}`);
                        if (id === "project") go("projects", project.id);
                        if (id === "delete") askConfirm(`Delete team ${team.name}?`, `This stops its agents' runs and deletes its ${plural(agents.length, "agent")}. Its unfinished tickets go back to the project for any team.`, "Delete team", () => send("DELETE", `/api/teams/${team.id}`), () => go("projects", team.projectId));
                    }),
                ],
            }),
            ui.row({ gap: 10, align: "center" }, [progressBar(team.status.tickets, 260), ui.text(`${team.status.tickets.done} of ${plural(totalOf(team.status.tickets), "ticket")} done · ${team.status.doneThisWeek} this week · ${spendText(team.status)}`, LABEL)]),
            ui.col({ gap: 8 }, [ui.text("AGENTS", SMALL), agents.length ? ui.row({ gap: 14, wrap: true }, agents.map((agent) => agentCard(view, agent))) : empty("No agents yet.", button(view, `${team.id}-add-agents-empty`, "Add agents", () => openAddAgents(team)))]),
            ui.col({ gap: 6 }, [ui.text("TICKETS", SMALL), tickets ? ticketList(view, project, tickets, team.id) : ui.text("Loading tickets…", LABEL)]),
        ]);
    }

    // ---- Agent card: its role, state and current work; the card opens its session, ⋯ has the rest. ----
    // Each status has a tone: working cards glow green with a pulsing dot, failed ones are tinted red, paused ones dim.
    const AGENT = Object.freeze({
        running: { label: "Working", tone: "status-success", tint: "status-success-bg", glow: true },
        failed: { label: "Failed", tone: "status-danger", tint: "status-danger-bg" },
        paused: { label: "Paused", tone: "text-weaker", dim: true },
        stopped: { label: "Stopped", tone: "text-weaker" },
        done: { label: "Idle", tone: "status-info" },
        idle: { label: "New", tone: "text-weaker" },
        // Held by the scheduler (agent.held): nothing to do, the team's budget is spent, or its provider is paused.
        quiet: { label: "Quiet", tone: "text-weaker" },
        budget: { label: "Out of budget", tone: "status-warning", tint: "status-warning-bg" },
        provider: { label: "Provider paused", tone: "status-warning", tint: "status-warning-bg" },
    });

    function agentCard(view, agent) {
        const a = AGENT[agentStatus(agent)] || AGENT.idle;
        const ticket = agentTicket(agent);
        const now = agent.workingOn || (ticket ? ticket.title : "");
        const line = now || (agent.lastRun ? `Last ran ${ago(agent.lastRun.startedAt)}` : "Hasn't run yet");
        const lineStyle = { w: "full", size: 13, color: now ? (a.dim ? "text-weak" : "text-strong") : "text-weaker", wrap: true, maxLines: 3, truncate: true };
        return ui.col({
            key: agent.id, w: 268, radius: 12, cursor: "pointer", hover: "surface-hover",
            fill: a.tint || "surface-1", border: a.glow || a.tint ? a.tone : "border-weak",
            ...(a.glow ? { outline: a.tone, outlineWidth: 2, shadow: "floating" } : { shadow: "raised" }),
            label: `Open ${agent.name}'s session`, onPress: view.Handler(() => openAgent(agent)),
        }, [
            ui.box({ w: "full", h: 3, fill: a.tone }),
            ui.col({ w: "full", px: 14, pt: 12, pb: 12, gap: 10 }, [
                ui.row({ gap: 10, align: "center" }, [
                    ui.box({ w: 32, h: 32, radius: 16, fill: "surface-2", align: "center", justify: "center" }, [ui.icon(roleIcon(agent.role), { size: 16, color: a.dim ? "icon-weak" : "icon-base" })]),
                    ui.col({ gap: 1, grow: 1, shrink: true, minW: 0 }, [
                        ui.text(agent.name, { size: 14, weight: "semibold", color: a.dim ? "text-weak" : "text-strong", noWrap: true, truncate: true }),
                        ui.text(`${agent.role} · ${agent.shortID}`, { size: 11, color: "text-weaker", noWrap: true, truncate: true }),
                    ]),
                    ui.row({ gap: 5, align: "center", px: 8, py: 3, radius: 10, fill: "surface-2" }, [
                        ui.box({ w: 8, h: 8, radius: 4, fill: a.tone, ...(a.glow ? { loop: "blink:1.4:0.25" } : {}) }),
                        ui.text(a.label, { size: 11, weight: "semibold", color: a.dim ? "text-weak" : "text-base" }),
                    ]),
                ]),
                agent.running && now ? ui.shimmer(line, lineStyle) : ui.text(line, lineStyle),
                agent.held && !agent.running && agent.enabled ? ui.text(agent.held.text, { size: 11, color: a.tone, wrap: true, maxLines: 2, truncate: true }) : null,
                ticket && ticket.pr ? ui.row({ gap: 4, align: "center" }, [ui.icon("branch", { size: 12, color: "status-info" }), ui.text(`PR #${ticket.pr} ${ticket.review === "approved" ? "approved" : ticket.review === "changes" ? "needs changes" : "in review"}`, { size: 11, color: "status-info" })]) : null,
                ui.row({ gap: 6, align: "center" }, [
                    ui.icon("clock", { size: 12, color: "icon-weak" }),
                    ui.text(`${schedule(agent)} · ${(agent.model || "default model").split("/").pop()}`, { size: 11, color: "text-weaker", noWrap: true, truncate: true, grow: 1, shrink: true, minW: 0 }),
                    moreButton(view, `${agent.id}:more`, [
                        agent.running ? { id: "stop", title: "Stop the run" } : { id: "run", title: "Run now" },
                        { id: "open", title: "Open session" },
                        { id: "settings", title: "Settings" },
                        { id: "delete", title: "Delete agent" },
                    ], (id) => {
                        if (id === "run") post(`/api/agents/${agent.id}/run`);
                        if (id === "stop") post(`/api/agents/${agent.id}/stop`);
                        if (id === "open") openAgent(agent);
                        if (id === "settings") openAgentSettings(agent);
                        if (id === "delete") askConfirm(`Delete ${agent.name}?`, "This stops its run, if one is in progress. Its ticket goes back to the to-do list; its branch, worktree and OpenCode session stay.", "Delete agent", () => send("DELETE", `/api/agents/${agent.id}`));
                    }),
                ]),
            ]),
        ]);
    }

    // The ticket an agent holds (in progress, else in review), from the open project's board when it's loaded.
    function agentTicket(agent) {
        const d = detailFor();
        const items = d && d.board ? d.board.items.filter((i) => i.agentId === agent.id) : [];
        return items.find((i) => i.status === "doing") || items.find((i) => i.status === "review");
    }

    const agentStatus = (agent) => (agent.running ? "running" : !agent.enabled ? "paused" : agent.held ? agent.held.kind : agent.lastRun ? agent.lastRun.status : "idle");
    const schedule = (agent) => (agent.intervalMinutes ? `every ${agent.intervalMinutes >= 60 && agent.intervalMinutes % 60 === 0 ? `${agent.intervalMinutes / 60}h` : `${agent.intervalMinutes}m`}` : agent.triggerAfter.length ? "on trigger" : "manual");


    // ---- Sidebar: the four sections, with the projects and teams listed under theirs. ----
    // The sidebar: Projects, each with its teams nested under it. Home is Loop's Dashboard, and OpenCode's own
    // Sessions list below already lists every agent's session, so neither is repeated here.
    const collapsed = new Set();
    function sidebarView(view) {
        if (state.kind !== "ready") return null;
        const row = (key, opts, children) => ui.row({ key, gap: 8, align: "center", py: 4, radius: 6, fill: opts.active ? "surface-selected" : undefined, hover: "surface-hover", cursor: "pointer", onPress: view.Handler(opts.onPress), ...opts.layout }, children);
        const label = (text, active, weak) => ui.text(text, { size: 13, color: active ? "text-strong" : weak ? "text-weak" : "text-base", weight: active ? "semibold" : "regular", noWrap: true, truncate: true, grow: 1, shrink: true, minW: 0 });
        const running = state.data.running;
        return ui.col({ gap: 1, px: 6, py: 6 }, [
            ui.row({ gap: 6, align: "center", px: 8, pb: 4 }, [
                ui.button({ key: "nav-projects", text: `PROJECTS · ${projects().length}`, size: "small", variant: "ghost", label: "All projects", onPress: view.Handler(() => goHome("projects")) }),
                running ? ui.row({ gap: 4, align: "center" }, [ui.box({ w: 6, h: 6, radius: 3, fill: "status-success", loop: "blink:1.4:0.25" }), ui.text(`${running} running`, SMALL)]) : null,
                ui.spacer(),
                ui.button({ key: "nav-projects-add", text: "+", size: "small", variant: "ghost", label: "New project", onPress: view.Handler(openNewProject) }),
            ]),
            ...(projects().length ? projects().flatMap((p) => {
                const open = !collapsed.has(p.id);
                const busy = p.agents.filter((a) => a.running).length;
                const teams = allTeams().filter((t) => t.projectId === p.id);
                return [
                    row(`nav-p-${p.id}`, { active: section === "projects" && openProject === p.id, onPress: () => goHome("projects", p.id), layout: { pl: 2, pr: 8 } }, [
                        ui.button({ key: `nav-p-${p.id}-fold`, text: open ? "▾" : "▸", size: "small", variant: "ghost", label: open ? `Hide ${p.name}'s teams` : `Show ${p.name}'s teams`, onPress: view.Handler(() => { if (open) collapsed.add(p.id); else collapsed.delete(p.id); changed.Fire(); }) }),
                        label(p.name, section === "projects" && openProject === p.id),
                        ui.text(busy ? `${busy} running` : plural(teams.length, "team"), SMALL),
                    ]),
                    ...(open ? [
                        ...teams.map((t) => row(`nav-t-${t.id}`, { active: section === "teams" && openTeam === t.id, onPress: () => goHome("teams", t.id), layout: { pl: 30, pr: 8 } }, [
                            ui.box({ w: 7, h: 7, radius: 4, fill: HEALTH[t.status.health].fill, ...(t.project.agents.some((a) => a.teamId === t.id && a.running) ? { loop: "blink:1.4:0.25" } : {}) }),
                            label(t.name, section === "teams" && openTeam === t.id),
                            ui.text(HEALTH[t.status.health].label.toLowerCase(), SMALL),
                        ])),
                        row(`nav-p-${p.id}-new-team`, { onPress: () => openNewTeam(p.id), layout: { pl: 30, pr: 8 } }, [ui.text("+ New team", { size: 12, color: "text-weaker" })]),
                    ] : []),
                ];
            }) : [ui.text("No projects yet: press + to add a folder.", { size: 12, color: "text-weaker", px: 8, wrap: true })]),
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
