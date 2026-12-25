// Loop for OpenCode desktop (Rune): the Team view.
// Loop's server (packages/loop) owns projects, agents and schedules; this plugin draws them on OpenCode's Home
// screen and in the sidebar. Every Loop agent is an ordinary OpenCode session (`ses_loop_<id>`), so clicking one
// opens it in OpenCode's own conversation view, with the full timeline and composer for steering.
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

const LABEL = Object.freeze({ size: 12, color: "text-weak" });
const NAME = Object.freeze({ size: 13, weight: "semibold", color: "text-strong" });
const CARD = Object.freeze({ w: 236, pad: 10, gap: 4, radius: 8, fill: "surface-1", border: "border-weak", hover: "surface-hover", cursor: "pointer" });

module.exports = plugin.defineWindow((ctx) => {
    const Http = ctx.GetService("Http");
    const Tabs = ctx.GetService("Tabs");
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
            await task.wait(POLL_SECONDS);
        }
    });

    function post(path) {
        send("POST", path, {});
    }

    // Sends a request to the Loop server, then refreshes the team. Resolves with the response, or null.
    function send(method, path, json) {
        if (state.kind !== "ready") return Promise.resolve(null);
        const base = state.base;
        return new Promise((resolve) =>
            task.spawn(async () => {
                const res = await Http.FetchAsync({ url: `${base}${path}`, method, json }).catch(() => null);
                set(await fetchState());
                resolve(res);
            }),
        );
    }

    const Sessions = ctx.GetService("Sessions");
    const Composer = ctx.GetService("Composer");

    const openAgent = (agent) => Tabs.Open({ sessionId: `ses_loop_${agent.id}` });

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
        if (state.kind !== "ready" || !sessionId.startsWith("ses_loop_")) return undefined;
        const id = sessionId.slice("ses_loop_".length);
        return state.data.projects.flatMap((project) => project.agents).find((agent) => agent.id === id);
    }

    ctx.AddSlot({
        id: "team",
        at: "home.main",
        order: -10,
        render: (view) => view.Memo("team", changed.Version(), () => teamView(view)),
    });

    ctx.AddSlot({
        id: "team-sidebar",
        at: "sidebar.section",
        render: (view) => view.Memo("team-sidebar", changed.Version(), () => sidebarView(view)),
    });

    // Jumps to the agent that ran most recently (or is running now), the one most likely to need a look.
    ctx.AddCommand({
        id: "open-latest",
        title: "Loop: Open latest agent conversation",
        bind: "mod+shift+l",
        run: () => {
            if (state.kind !== "ready") return;
            const agents = state.data.projects.flatMap((project) => project.agents);
            const latest = agents.toSorted((a, b) => Number(b.running) - Number(a.running) || (b.lastRun ? b.lastRun.startedAt : 0) - (a.lastRun ? a.lastRun.startedAt : 0))[0];
            if (latest) openAgent(latest);
        },
    });

    ctx.AddCommand({
        id: "refresh",
        title: "Loop: Refresh team",
        run: () => task.spawn(async () => set(await fetchState())),
    });

    // The Add agents dialog: one explicit state, so a late answer can't overwrite a newer attempt.
    // editing → submitting → (closed | editing with an error).
    const Dialog = ctx.GetService("Dialog");
    const role = ctx.CreateEditor("");
    const count = ctx.CreateEditor("1");
    const every = ctx.CreateEditor("60");
    const task_ = ctx.CreateEditor("");
    let add = { tag: "closed" };
    let models = [];

    function openAddDialog(project) {
        role.SetText("");
        count.SetText("1");
        every.SetText("60");
        task_.SetText("");
        add = { tag: "editing", project, model: project.defaultModel || "", permissions: "", error: "" };
        changed.Fire();
        Dialog.Open("add-agents");
        loadModels();
    }

    // The model list comes from `opencode models` through the Loop server, once per window; it can take seconds.
    function loadModels() {
        if (models.length || state.kind !== "ready") return;
        const base = state.base;
        task.spawn(async () => {
            const res = await Http.FetchAsync({ url: `${base}/api/models`, timeout: 120 }).catch(() => null);
            models = res && res.ok ? res.json ?? JSON.parse(res.text) : [];
            changed.Fire();
        });
    }

    function modelOptionsFor(current) {
        return [{ value: "", label: "Project default" }, ...[...new Set([current, ...models].filter(Boolean))].map((m) => ({ value: m, label: m }))];
    }

    function submitAdd() {
        if (add.tag !== "editing") return;
        const editing = add;
        add = { ...editing, tag: "submitting", error: "" };
        changed.Fire();
        send("POST", `/api/projects/${editing.project.id}/agents`, {
            role: role.Text().trim(),
            count: Number(count.Text()) || 1,
            intervalMinutes: Number(every.Text()) || 0,
            model: editing.model,
            permissions: editing.permissions,
            task: task_.Text(),
        }).then((res) => {
            if (add.tag !== "submitting") return;
            if (res && res.ok) {
                add = { tag: "closed" };
                Dialog.Close();
            } else {
                const message = res ? (res.json && res.json.error) || res.text || `HTTP ${res.status}` : "Loop server unreachable";
                add = { ...editing, tag: "editing", error: message };
            }
            changed.Fire();
        });
    }

    ctx.AddDialog({
        id: "add-agents",
        title: "Add agents",
        size: "normal",
        onDismiss: () => {
            add = { tag: "closed" };
        },
        render: (view) => view.Memo("add-agents", changed.Version(), () => addDialogView(view)),
    });

    function addDialogView(view) {
        if (add.tag === "closed") return null;
        const busy = add.tag === "submitting";
        const modelOptions = modelOptionsFor(add.model);
        return ui.col({ key: "loop-add", w: "full", fill: "bg-base" }, [
            ui.dialogHeader({ key: "loop-add-header", title: `Add agents to ${add.project.name}`, description: "Each agent gets its own ID, worktree and OpenCode session. Its role file is created from a template if missing." }),
            ui.col({ key: "loop-add-body", w: "full", px: 16, pt: 4, pb: 8, gap: 10 }, [
                ui.col({ gap: 4 }, [ui.text("Role (reads roles/<role>.md)", LABEL), ui.field({ key: "loop-add-role", w: "full", editor: role, placeholder: "quant-dev" })]),
                ui.row({ gap: 10 }, [
                    ui.col({ w: 120, gap: 4 }, [ui.text("How many", LABEL), ui.field({ key: "loop-add-count", w: "full", editor: count })]),
                    ui.col({ w: 200, gap: 4 }, [ui.text("Run every (minutes)", LABEL), ui.field({ key: "loop-add-every", w: "full", editor: every, placeholder: "0 = by hand" })]),
                ]),
                ui.col({ gap: 4 }, [
                    ui.text(models.length ? "Model" : "Model (loading the list…)", LABEL),
                    ui.select({ key: "loop-add-model", value: add.model, options: modelOptions, onChange: view.Handler((event) => {
                        if (add.tag === "editing") add = { ...add, model: event.value ?? "" };
                        changed.Fire();
                    }) }),
                ]),
                ui.col({ gap: 4 }, [
                    ui.text("Permissions", LABEL),
                    ui.select({ key: "loop-add-permissions", value: add.permissions, options: [
                        { value: "", label: "From the role (read-only for CEO, CTO, BD, lawyer…)" },
                        { value: "readonly", label: "Read-only: writes only its output file" },
                        { value: "builder", label: "Builder: edits and runs commands" },
                        { value: "full", label: "Full: OpenCode's defaults" },
                    ], onChange: view.Handler((event) => {
                        if (add.tag === "editing") add = { ...add, permissions: event.value ?? "" };
                        changed.Fire();
                    }) }),
                ]),
                ui.col({ gap: 4 }, [ui.text("What to do each run (empty: follow the role file)", LABEL), ui.field({ key: "loop-add-task", w: "full", editor: task_, multiline: true })]),
                add.error ? ui.text(add.error, { size: 12, color: "status-danger", wrap: true }) : null,
            ]),
            ui.row({ key: "loop-add-footer", w: "full", px: 16, py: 12, gap: 8, justify: "end" }, [
                ui.button({ key: "loop-add-cancel", text: "Cancel", variant: "ghost", onPress: view.Handler(() => Dialog.Close()) }),
                ui.button({ key: "loop-add-submit", text: busy ? "Adding…" : "Add", variant: "primary", disabled: busy, onPress: view.Handler(submitAdd) }),
            ]),
        ]);
    }

    // The agent settings dialog: closed → editing → saving → (closed | editing with an error).
    // The task field comes first so it takes the keyboard when the dialog opens.
    const editTask = ctx.CreateEditor("");
    const editInputs = ctx.CreateEditor("");
    const editOutput = ctx.CreateEditor("");
    const editEvery = ctx.CreateEditor("");
    const editAfter = ctx.CreateEditor("");
    const editRoleFile = ctx.CreateEditor("");
    let edit = { tag: "closed" };

    function openSettings(agent) {
        editTask.SetText(agent.task);
        editInputs.SetText(agent.inputs.join(", "));
        editOutput.SetText(agent.output);
        editEvery.SetText(String(agent.intervalMinutes));
        editAfter.SetText(agent.triggerAfter.join(", "));
        editRoleFile.SetText(agent.roleFile);
        edit = { tag: "editing", agent, model: agent.model, permissions: agent.permissions, error: "" };
        changed.Fire();
        Dialog.Open("agent-settings");
        loadModels();
    }

    function saveSettings() {
        if (edit.tag !== "editing") return;
        const editing = edit;
        edit = { ...editing, tag: "saving", error: "" };
        changed.Fire();
        send("PATCH", `/api/agents/${editing.agent.id}`, {
            task: editTask.Text(),
            inputs: editInputs.Text(),
            output: editOutput.Text().trim(),
            intervalMinutes: Number(editEvery.Text()) || 0,
            triggerAfter: editAfter.Text(),
            roleFile: editRoleFile.Text().trim(),
            model: editing.model,
            permissions: editing.permissions,
        }).then((res) => {
            if (edit.tag !== "saving") return;
            if (res && res.ok) {
                edit = { tag: "closed" };
                Dialog.Close();
            } else {
                edit = { ...editing, tag: "editing", error: res ? (res.json && res.json.error) || res.text || `HTTP ${res.status}` : "Loop server unreachable" };
            }
            changed.Fire();
        });
    }

    ctx.AddDialog({
        id: "agent-settings",
        title: "Agent settings",
        size: "tall",
        onDismiss: () => {
            edit = { tag: "closed" };
        },
        render: (view) => view.Memo("agent-settings", changed.Version(), () => settingsView(view)),
    });

    function settingsView(view) {
        if (edit.tag === "closed") return null;
        const agent = edit.agent;
        const busy = edit.tag === "saving";
        const field = (label, key, editor, extra) => ui.col({ gap: 4 }, [ui.text(label, LABEL), ui.field({ key, w: "full", editor, ...(extra || {}) })]);
        return ui.col({ key: "loop-settings", w: "full", fill: "bg-base" }, [
            ui.dialogHeader({ key: "loop-settings-header", title: `${agent.name} ${agent.shortID}`, description: `Role ${agent.role}. Changes apply from its next run; permissions apply at once.` }),
            ui.col({ key: "loop-settings-body", w: "full", px: 16, pt: 4, pb: 8, gap: 10 }, [
                field("What to do each run (empty: follow the role file)", "loop-settings-task", editTask, { multiline: true }),
                field("Inputs to read (comma separated)", "loop-settings-inputs", editInputs),
                ui.row({ gap: 10 }, [
                    ui.col({ w: 260, gap: 4 }, [ui.text("Output file", LABEL), ui.field({ key: "loop-settings-output", w: "full", editor: editOutput })]),
                    ui.col({ w: 150, gap: 4 }, [ui.text("Run every (minutes)", LABEL), ui.field({ key: "loop-settings-every", w: "full", editor: editEvery, placeholder: "0 = by hand" })]),
                ]),
                field("Also run after new output from (agents or roles)", "loop-settings-after", editAfter, { placeholder: "for example: quant-dev" }),
                field("Role file", "loop-settings-rolefile", editRoleFile),
                ui.col({ gap: 4 }, [
                    ui.text(models.length ? "Model" : "Model (loading the list…)", LABEL),
                    ui.select({ key: "loop-settings-model", value: edit.model, options: modelOptionsFor(edit.model), onChange: view.Handler((event) => {
                        if (edit.tag === "editing") edit = { ...edit, model: event.value ?? "" };
                        changed.Fire();
                    }) }),
                ]),
                ui.col({ gap: 4 }, [
                    ui.text("Permissions", LABEL),
                    ui.select({ key: "loop-settings-permissions", value: edit.permissions, options: PERMISSIONS, onChange: view.Handler((event) => {
                        if (edit.tag === "editing") edit = { ...edit, permissions: event.value ?? "builder" };
                        changed.Fire();
                    }) }),
                ]),
                edit.error ? ui.text(edit.error, { size: 12, color: "status-danger", wrap: true }) : null,
            ]),
            ui.row({ key: "loop-settings-footer", w: "full", px: 16, py: 12, gap: 8, justify: "end" }, [
                ui.button({ key: "loop-settings-cancel", text: "Cancel", variant: "ghost", onPress: view.Handler(() => Dialog.Close()) }),
                ui.button({ key: "loop-settings-save", text: busy ? "Saving…" : "Save", variant: "primary", disabled: busy, onPress: view.Handler(saveSettings) }),
            ]),
        ]);
    }

    // Team or Dashboard on Home, and the dashboard's figures (`/api/metrics`), fetched while it shows.
    let tab = "team";
    let metricsDays = 7;
    let metrics = null;

    function loadMetrics() {
        if (state.kind !== "ready") return;
        const base = state.base;
        task.spawn(async () => {
            const res = await Http.FetchAsync({ url: `${base}/api/metrics?days=${metricsDays}` }).catch(() => null);
            metrics = res && res.ok ? res.json ?? JSON.parse(res.text) : null;
            changed.Fire();
        });
    }

    task.spawn(async () => {
        for (;;) {
            await task.wait(15);
            if (tab === "dashboard") loadMetrics();
        }
    });

    function setTab(next) {
        tab = next;
        if (tab === "dashboard") loadMetrics();
        changed.Fire();
    }

    function tabs(view) {
        const pill = (id, label) =>
            ui.button({ key: `loop-tab-${id}`, text: label, size: "small", variant: tab === id ? "neutral" : "ghost", onPress: view.Handler(() => setTab(id)) });
        return ui.row({ gap: 4 }, [pill("team", "Team"), pill("dashboard", "Dashboard")]);
    }

    function dashboardView(view) {
        const money = (n) => "$" + (n >= 1 ? n.toFixed(2) : n.toFixed(4));
        const compact = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n));
        const rate = (r) => (r.runs - r.running ? Math.round((100 * r.done) / (r.runs - r.running)) + "%" : "–");
        const header = ui.row({ gap: 10, align: "center" }, [
            ui.text("Dashboard", { size: 18, weight: "semibold", color: "text-strong" }),
            tabs(view),
            ui.spacer(),
            ui.select({
                key: "loop-metrics-days",
                value: String(metricsDays),
                options: [1, 7, 30, 90].map((d) => ({ value: String(d), label: `Last ${d} day${d === 1 ? "" : "s"}` })),
                onChange: view.Handler((event) => {
                    metricsDays = Number(event.value) || 7;
                    loadMetrics();
                }),
            }),
        ]);
        if (!metrics) return ui.col({ w: "full", gap: 12, py: 12 }, [header, ui.text("Loading figures…", LABEL)]);
        const t = metrics.totals;
        const tile = (label, value) =>
            ui.col({ w: 150, pad: 10, gap: 2, radius: 8, fill: "surface-1", border: "border-weak" }, [ui.text(label, LABEL), ui.text(value, { size: 20, weight: "semibold", color: "text-strong" })]);
        const COLS = [180, 50, 64, 54, 70, 110, 64];
        const cell = (i, text, strong) => ui.text(text, { w: COLS[i], size: 12, color: strong ? "text-base" : "text-weak", noWrap: true, truncate: true });
        const tableRow = (key, first, r) =>
            ui.row({ key, gap: 8, py: 4, align: "center" }, [cell(0, first, true), cell(1, String(r.runs)), cell(2, rate(r)), cell(3, String(r.failed)), cell(4, money(r.cost)), cell(5, `${compact(r.tokensIn)} / ${compact(r.tokensOut)}`), cell(6, r.avgSeconds == null ? "–" : `${r.avgSeconds}s`)]);
        const table = (title, firstLabel, rows) =>
            ui.col({ gap: 2 }, [
                ui.text(title, { size: 11, color: "text-weaker", pt: 8 }),
                ui.row({ gap: 8, py: 2 }, [firstLabel, "Runs", "Success", "Failed", "Cost", "Tokens in/out", "Avg time"].map((h, i) => cell(i, h))),
                ...rows,
            ]);
        return ui.col({ w: "full", gap: 12, py: 12 }, [
            header,
            ui.row({ gap: 8, wrap: true }, [
                tile("Runs", String(t.runs)),
                tile("Success rate", rate(t)),
                tile("Cost", money(t.cost)),
                tile("Tokens in / out", `${compact(t.tokensIn)} / ${compact(t.tokensOut)}`),
                tile("Average run", t.avgSeconds == null ? "–" : `${t.avgSeconds}s`),
                tile("Failed / stopped", `${t.failed} / ${t.stopped}`),
            ]),
            table("BY AGENT", "Agent", metrics.agents.map((a) => tableRow(`m-a-${a.id}`, `${a.name} · ${a.role}`, a))),
            table("BY MODEL", "Model", metrics.models.map((m) => tableRow(`m-m-${m.model}`, m.model, m))),
        ]);
    }

    function teamView(view) {
        if (state.kind !== "ready") return offlineView();
        if (tab === "dashboard") return dashboardView(view);
        const projects = state.data.projects;
        return ui.col({ w: "full", gap: 18, py: 12 }, [
            ui.row({ gap: 10, align: "center" }, [
                ui.text("Team", { size: 18, weight: "semibold", color: "text-strong" }),
                tabs(view),
                ui.text(`${projects.reduce((n, p) => n + p.agents.length, 0)} agents · ${state.data.running} running`, LABEL),
                ui.spacer(),
                // Only a server started with a scheduler can switch it; it starts paused.
                state.data.scheduler && state.data.scheduler.available
                    ? ui.switch({
                          key: "loop-scheduler",
                          label: state.data.scheduler.enabled ? "Scheduler on" : "Scheduler paused",
                          checked: state.data.scheduler.enabled,
                          onChange: view.Handler((event) => send("PUT", "/api/scheduler", { enabled: event.checked === true })),
                      })
                    : ui.text("No scheduler on this Loop server", LABEL),
            ]),
            ...projects.map((project) => projectView(view, project)),
        ]);
    }

    function projectView(view, project) {
        const roles = [...new Set(project.agents.map((agent) => agent.role))];
        return ui.col({ key: project.id, gap: 8 }, [
            ui.row({ gap: 8, align: "center" }, [
                ui.text(project.name, { size: 14, weight: "semibold", color: "text-strong" }),
                ui.text(`${project.agents.length} agents · base ${project.baseBranch}`, LABEL),
                ui.spacer(),
                ui.button({ key: `${project.id}:add`, text: "Add agents", size: "small", variant: "outline", onPress: view.Handler(() => openAddDialog(project)) }),
            ]),
            ...roles.map((role) =>
                ui.col({ key: `${project.id}:${role}`, gap: 6 }, [
                    ui.text(`${role.toUpperCase()} · ${project.agents.filter((agent) => agent.role === role).length}`, { size: 11, color: "text-weaker" }),
                    ui.row({ gap: 8, wrap: true }, project.agents.filter((agent) => agent.role === role).map((agent) => agentCard(view, agent))),
                ]),
            ),
        ]);
    }

    function agentCard(view, agent) {
        const status = agent.running ? "running" : !agent.enabled ? "paused" : agent.lastRun ? agent.lastRun.status : "idle";
        return ui.col(CARD, { key: agent.id, label: `Open ${agent.name}'s conversation`, onPress: view.Handler(() => openAgent(agent)) }, [
            ui.row({ gap: 6, align: "center" }, [
                ui.box({ w: 8, h: 8, radius: 4, fill: statusColor(status) }),
                ui.text(agent.name, NAME),
                ui.text(agent.shortID, LABEL),
                ui.spacer(),
                ui.text(agent.intervalMinutes ? `every ${agent.intervalMinutes}m` : agent.triggerAfter.length ? "on trigger" : "manual", LABEL),
            ]),
            ui.text(agent.model || "project default model", LABEL, { w: "full", noWrap: true, truncate: true }),
            ui.text(agent.workingOn ? `▸ ${agent.workingOn}` : status, { w: "full", size: 12, color: agent.workingOn ? "text-base" : "text-weak", wrap: true, maxLines: 2, truncate: true }),
            ui.row({ gap: 6, pt: 4 }, [
                agent.running
                    ? ui.button({ key: `${agent.id}:stop`, text: "Stop", size: "small", variant: "danger", onPress: view.Handler(() => post(`/api/agents/${agent.id}/stop`)) })
                    : ui.button({ key: `${agent.id}:run`, text: "Run now", size: "small", variant: "outline", onPress: view.Handler(() => post(`/api/agents/${agent.id}/run`)) }),
                ui.button({ key: `${agent.id}:open`, text: "Open", size: "small", variant: "ghost", onPress: view.Handler(() => openAgent(agent)) }),
                ui.button({ key: `${agent.id}:settings`, text: "Settings", size: "small", variant: "ghost", onPress: view.Handler(() => openSettings(agent)) }),
            ]),
        ]);
    }

    function sidebarView(view) {
        if (state.kind !== "ready") return null;
        const agents = state.data.projects.flatMap((project) => project.agents);
        return ui.col({ gap: 2, px: 8, py: 6 }, [
            ui.text(`Loop team · ${state.data.running} running`, { size: 11, color: "text-weaker" }),
            ...agents.map((agent) =>
                ui.row({ key: agent.id, gap: 6, align: "center", py: 3, px: 4, radius: 6, hover: "surface-hover", cursor: "pointer", onPress: view.Handler(() => openAgent(agent)) }, [
                    ui.box({ w: 6, h: 6, radius: 3, fill: statusColor(agent.running ? "running" : agent.lastRun ? agent.lastRun.status : "idle") }),
                    ui.text(agent.name, { size: 12, color: "text-base" }),
                    ui.text(agent.shortID, { size: 11, color: "text-weaker" }),
                ]),
            ),
        ]);
    }

    function offlineView() {
        return ui.col({ gap: 4, py: 12 }, [
            ui.text("Team", { size: 18, weight: "semibold", color: "text-strong" }),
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
