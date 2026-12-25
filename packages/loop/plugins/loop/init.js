// Loop for OpenCode desktop (Rune): progress, the board, teams and costs on Home.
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

    function openAddDialog(project, team) {
        role.SetText("");
        count.SetText("1");
        every.SetText("60");
        task_.SetText("");
        add = { tag: "editing", project, team: team || project.teams[0], model: project.defaultModel || "", permissions: "", error: "" };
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
            teamId: editing.team ? editing.team.id : "",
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
            ui.dialogHeader({ key: "loop-add-header", title: `Add agents to ${add.team ? add.team.name : add.project.name}`, description: "Each agent gets its own ID, worktree and OpenCode session. Its role file is created from a template if missing." }),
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

    // Add work: items for the board, one per line ("title :: detail"), for one team or any.
    // closed → editing → submitting → (closed | editing with an error).
    const workItems = ctx.CreateEditor("");
    let work = { tag: "closed" };

    function openWorkDialog(project) {
        workItems.SetText("");
        work = { tag: "editing", project, teamId: "", error: "" };
        changed.Fire();
        Dialog.Open("add-work");
    }

    function submitWork() {
        if (work.tag !== "editing") return;
        const editing = work;
        work = { ...editing, tag: "submitting", error: "" };
        changed.Fire();
        send("POST", `/api/projects/${editing.project.id}/items`, { teamId: editing.teamId, items: workItems.Text() }).then((res) => {
            if (work.tag !== "submitting") return;
            if (res && res.ok) {
                work = { tag: "closed" };
                Dialog.Close();
                loadDetail();
            } else {
                work = { ...editing, tag: "editing", error: res ? (res.json && res.json.error) || res.text || `HTTP ${res.status}` : "Loop server unreachable" };
            }
            changed.Fire();
        });
    }

    ctx.AddDialog({
        id: "add-work",
        title: "Add work",
        size: "normal",
        onDismiss: () => {
            work = { tag: "closed" };
        },
        render: (view) => view.Memo("add-work", changed.Version(), () => {
            if (work.tag === "closed") return null;
            const busy = work.tag === "submitting";
            return ui.col({ key: "loop-work", w: "full", fill: "bg-base" }, [
                ui.dialogHeader({ key: "loop-work-header", title: `Add work to ${work.project.name}`, description: "One item per line. Add details after \" :: \". Agents take items in order and report each one done, in progress or blocked." }),
                ui.col({ key: "loop-work-body", w: "full", px: 16, pt: 4, pb: 8, gap: 10 }, [
                    ui.col({ gap: 4 }, [ui.text("Items", LABEL), ui.field({ key: "loop-work-items", w: "full", editor: workItems, multiline: true, placeholder: "Signal library :: one module per signal" })]),
                    ui.col({ gap: 4 }, [
                        ui.text("For", LABEL),
                        ui.select({ key: "loop-work-team", value: work.teamId, options: [{ value: "", label: "Any team" }, ...work.project.teams.map((t) => ({ value: t.id, label: `Team ${t.name}` }))], onChange: view.Handler((event) => {
                            if (work.tag === "editing") work = { ...work, teamId: event.value ?? "" };
                            changed.Fire();
                        }) }),
                    ]),
                    work.error ? ui.text(work.error, { size: 12, color: "status-danger", wrap: true }) : null,
                ]),
                ui.row({ key: "loop-work-footer", w: "full", px: 16, py: 12, gap: 8, justify: "end" }, [
                    ui.button({ key: "loop-work-cancel", text: "Cancel", variant: "ghost", onPress: view.Handler(() => Dialog.Close()) }),
                    ui.button({ key: "loop-work-submit", text: busy ? "Adding…" : "Add", variant: "primary", disabled: busy, onPress: view.Handler(submitWork) }),
                ]),
            ]);
        }),
    });

    // Launch team: a team, its agents ("role count every", one per line) and its first work, in one step.
    // closed → editing → submitting → (closed | editing with an error).
    const launchName = ctx.CreateEditor("");
    const launchMission = ctx.CreateEditor("");
    const launchMembers = ctx.CreateEditor("");
    const launchItems = ctx.CreateEditor("");
    let launch = { tag: "closed" };

    function openLaunchDialog(project) {
        launchName.SetText("");
        launchMission.SetText("");
        launchMembers.SetText("lead 1 60\ndeveloper 3 30");
        launchItems.SetText("");
        launch = { tag: "editing", project, model: project.defaultModel || "", error: "" };
        changed.Fire();
        Dialog.Open("launch-team");
        loadModels();
    }

    // "quant-dev 3 30" → { role, count, intervalMinutes }; count and minutes are optional.
    function parseMembers(text) {
        return text.split("\n").map((line) => line.trim()).filter(Boolean).map((line) => {
            const [role, count, every] = line.split(/\s+/);
            return { role, count: Number(count) || 1, ...(every !== undefined ? { intervalMinutes: Number(every) || 0 } : {}) };
        });
    }

    function submitLaunch() {
        if (launch.tag !== "editing") return;
        const editing = launch;
        launch = { ...editing, tag: "submitting", error: "" };
        changed.Fire();
        send("POST", `/api/projects/${editing.project.id}/teams`, {
            name: launchName.Text().trim(),
            mission: launchMission.Text(),
            members: parseMembers(launchMembers.Text()).map((m) => ({ ...m, model: editing.model })),
            items: launchItems.Text(),
        }).then((res) => {
            if (launch.tag !== "submitting") return;
            if (res && res.ok) {
                launch = { tag: "closed" };
                Dialog.Close();
                setTab("progress");
            } else {
                launch = { ...editing, tag: "editing", error: res ? (res.json && res.json.error) || res.text || `HTTP ${res.status}` : "Loop server unreachable" };
            }
            changed.Fire();
        });
    }

    ctx.AddDialog({
        id: "launch-team",
        title: "Launch team",
        size: "tall",
        onDismiss: () => {
            launch = { tag: "closed" };
        },
        render: (view) => view.Memo("launch-team", changed.Version(), () => {
            if (launch.tag === "closed") return null;
            const busy = launch.tag === "submitting";
            const field = (label, key, editor, extra) => ui.col({ gap: 4 }, [ui.text(label, LABEL), ui.field({ key, w: "full", editor, ...(extra || {}) })]);
            return ui.col({ key: "loop-launch", w: "full", fill: "bg-base" }, [
                ui.dialogHeader({ key: "loop-launch-header", title: `Launch a team in ${launch.project.name}`, description: "Leads and reviewers plan the board; the others take its items one at a time, each in its own worktree and session." }),
                ui.col({ key: "loop-launch-body", w: "full", px: 16, pt: 4, pb: 8, gap: 10 }, [
                    field("Team name", "loop-launch-name", launchName, { placeholder: "research" }),
                    field("Mission", "loop-launch-mission", launchMission, { multiline: true, placeholder: "What this team is for, in a sentence or two" }),
                    field("Agents: role, how many, run every (minutes), one role per line", "loop-launch-members", launchMembers, { multiline: true }),
                    ui.col({ gap: 4 }, [
                        ui.text(models.length ? "Model" : "Model (loading the list…)", LABEL),
                        ui.select({ key: "loop-launch-model", value: launch.model, options: modelOptionsFor(launch.model), onChange: view.Handler((event) => {
                            if (launch.tag === "editing") launch = { ...launch, model: event.value ?? "" };
                            changed.Fire();
                        }) }),
                    ]),
                    field("Work to start with: one item per line (\"title :: detail\")", "loop-launch-items", launchItems, { multiline: true }),
                    launch.error ? ui.text(launch.error, { size: 12, color: "status-danger", wrap: true }) : null,
                ]),
                ui.row({ key: "loop-launch-footer", w: "full", px: 16, py: 12, gap: 8, justify: "end" }, [
                    ui.button({ key: "loop-launch-cancel", text: "Cancel", variant: "ghost", onPress: view.Handler(() => Dialog.Close()) }),
                    ui.button({ key: "loop-launch-submit", text: busy ? "Launching…" : "Launch", variant: "primary", disabled: busy, onPress: view.Handler(submitLaunch) }),
                ]),
            ]);
        }),
    });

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

    // Home: one project or all of them, in one of four views. Progress and the board come from the Loop server
    // while they show; costs from `/api/metrics`.
    let selected = "";
    let tab = "progress";
    let metricsDays = 7;
    let metrics = null;
    let detail = null;

    function currentProject() {
        if (state.kind !== "ready") return undefined;
        const projects = state.data.projects;
        return projects.find((p) => p.id === selected) ?? (projects.length === 1 ? projects[0] : undefined);
    }

    function loadDetail() {
        if (state.kind !== "ready") return;
        const base = state.base;
        const project = currentProject();
        const json = (res) => (res && res.ok ? res.json ?? JSON.parse(res.text) : null);
        task.spawn(async () => {
            const scope = project ? `project=${project.id}&` : "";
            const progress = json(await Http.FetchAsync({ url: `${base}/api/progress?${scope}days=7` }).catch(() => null));
            const board = project ? json(await Http.FetchAsync({ url: `${base}/api/projects/${project.id}/board` }).catch(() => null)) : null;
            detail = { project: project ? project.id : "", progress, board };
            changed.Fire();
        });
    }

    function loadMetrics() {
        if (state.kind !== "ready") return;
        const base = state.base;
        const project = currentProject();
        task.spawn(async () => {
            const res = await Http.FetchAsync({ url: `${base}/api/metrics?days=${metricsDays}${project ? `&project=${project.id}` : ""}` }).catch(() => null);
            metrics = res && res.ok ? res.json ?? JSON.parse(res.text) : null;
            changed.Fire();
        });
    }

    task.spawn(async () => {
        for (let tick = 0; ; tick++) {
            if (tab === "costs" && tick % 3 === 0) loadMetrics();
            if (tab === "progress" || tab === "board") loadDetail();
            await task.wait(5);
        }
    });

    function setTab(next) {
        tab = next;
        if (tab === "costs") loadMetrics();
        loadDetail();
        changed.Fire();
    }

    function selectProject(id) {
        selected = id;
        detail = null;
        metrics = null;
        setTab(tab);
    }

    // Changes a board item, then refreshes the board.
    function patchItem(item, json) {
        send("PATCH", `/api/items/${item.id}`, json).then(loadDetail);
    }

    function header(view) {
        const projects = state.data.projects;
        const project = currentProject();
        const pill = (id, label) =>
            ui.button({ key: `loop-tab-${id}`, text: label, size: "small", variant: tab === id ? "neutral" : "ghost", onPress: view.Handler(() => setTab(id)) });
        return ui.col({ gap: 8 }, [
            ui.row({ gap: 10, align: "center" }, [
                ui.text(project ? project.name : "Loop", { size: 18, weight: "semibold", color: "text-strong" }),
                projects.length > 1
                    ? ui.select({
                          key: "loop-project",
                          value: project ? project.id : "",
                          options: [{ value: "", label: "All projects" }, ...projects.map((p) => ({ value: p.id, label: p.name }))],
                          onChange: view.Handler((event) => selectProject(event.value ?? "")),
                      })
                    : null,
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
            ui.row({ gap: 4, align: "center" }, [
                pill("progress", "Progress"),
                project ? pill("board", "Board") : null,
                pill("teams", "Teams"),
                pill("costs", "Costs"),
                ui.spacer(),
                project ? ui.button({ key: "loop-add-work", text: "Add work", size: "small", variant: "outline", onPress: view.Handler(() => openWorkDialog(project)) }) : null,
                project ? ui.button({ key: "loop-launch-team", text: "Launch team", size: "small", variant: "primary", onPress: view.Handler(() => openLaunchDialog(project)) }) : null,
            ]),
        ]);
    }

    function teamView(view) {
        if (state.kind !== "ready") return offlineView();
        if (!state.data.projects.length) return ui.col({ gap: 4, py: 12 }, [ui.text("Loop", { size: 18, weight: "semibold", color: "text-strong" }), ui.text("No projects yet. Create one with: node packages/loop/src/cli.ts project create <name> --repo <path>", LABEL)]);
        const project = currentProject();
        const body =
            tab === "costs" ? costsView(view)
            : tab === "teams" ? teamsView(view, project)
            : tab === "board" && project ? boardView(view, project)
            : project ? projectProgressView(view, project)
            : overviewView(view);
        return ui.col({ w: "full", gap: 16, py: 12 }, [header(view), body]);
    }

    const money = (n) => "$" + (n >= 1 ? n.toFixed(2) : n.toFixed(4));
    // Four columns that fit Home's content width (about 740 points) with their gaps.
    const BOARD_COL = 176;
    const STATUS_LABEL = { todo: "To do", doing: "In progress", blocked: "Blocked", done: "Done" };
    const STATUS_FILL = { todo: "text-weaker", doing: "status-warning", blocked: "status-danger", done: "status-success" };

    // A bar split by item status, `width` points wide.
    function progressBar(counts, total, width) {
        if (!total) return ui.box({ w: width, h: 8, radius: 4, fill: "surface-2" });
        const parts = ["done", "doing", "blocked", "todo"].filter((s) => counts[s] > 0);
        return ui.row({ w: width, h: 8, radius: 4, fill: "surface-2" }, parts.map((s) => ui.box({ key: s, w: Math.max(2, Math.round((width * counts[s]) / total)), h: 8, fill: STATUS_FILL[s] })));
    }

    function tile(label, value, note) {
        return ui.col({ w: 150, pad: 10, gap: 2, radius: 8, fill: "surface-1", border: "border-weak" }, [
            ui.text(label, LABEL),
            ui.text(value, { size: 20, weight: "semibold", color: "text-strong" }),
            note ? ui.text(note, { size: 11, color: "text-weaker" }) : null,
        ]);
    }

    function overviewView(view) {
        if (!detail || !detail.progress || detail.project) return ui.text("Loading progress…", LABEL);
        return ui.col({ gap: 10 }, [
            ui.text("ALL PROJECTS · LAST 7 DAYS", { size: 11, color: "text-weaker" }),
            ...detail.progress.projects.map((p) => {
                const c = p.progress.counts;
                const finished = p.progress.finished.reduce((n, d) => n + d.done, 0);
                return ui.col({ key: `ov-${p.id}`, w: "full", pad: 12, gap: 6, radius: 8, fill: "surface-1", border: "border-weak", hover: "surface-hover", cursor: "pointer", onPress: view.Handler(() => selectProject(p.id)) }, [
                    ui.row({ gap: 8, align: "center" }, [
                        ui.text(p.name, NAME),
                        ui.text(`${c.done} of ${p.progress.total} items done · ${finished} this week`, LABEL),
                        ui.spacer(),
                        ui.text(`${p.teams.length} team${p.teams.length === 1 ? "" : "s"} · ${p.agents} agents · ${p.running} running · ${money(p.cost)}`, LABEL),
                    ]),
                    progressBar(c, p.progress.total, 520),
                    ui.text(`${c.doing} in progress · ${c.blocked} blocked · ${c.todo} to do`, { size: 12, color: c.blocked ? "status-danger" : "text-weak" }),
                ]);
            }),
        ]);
    }

    function projectProgressView(view, project) {
        if (!detail || detail.project !== project.id || !detail.progress || !detail.board) return ui.text("Loading progress…", LABEL);
        const p = detail.progress.projects[0];
        if (!p) return ui.text("Project not found", LABEL);
        const c = p.progress.counts;
        const finished = p.progress.finished.reduce((n, d) => n + d.done, 0);
        const blocked = detail.board.items.filter((i) => i.status === "blocked");
        return ui.col({ gap: 14 }, [
            ui.row({ gap: 8, wrap: true }, [
                tile("Done", `${c.done} / ${p.progress.total}`, p.progress.total ? `${Math.round((100 * c.done) / p.progress.total)}% of the board` : "board is empty"),
                tile("In progress", String(c.doing)),
                tile("Blocked", String(c.blocked), c.blocked ? "needs you" : undefined),
                tile("To do", String(c.todo)),
                tile("Finished this week", String(finished)),
                tile("Cost this week", money(p.cost), finished ? `${money(p.cost / finished)} per item` : `${p.runs} runs`),
            ]),
            blocked.length
                ? ui.col({ gap: 4 }, [
                      ui.text("BLOCKED", { size: 11, color: "status-danger" }),
                      ...blocked.map((item) => ui.row({ key: `bl-${item.id}`, gap: 8, align: "center" }, [
                          ui.text(`${item.title}${item.result ? `: ${item.result}` : ""}`, { size: 12, color: "text-base", wrap: true, w: 560 }),
                          ui.text(item.agent, LABEL),
                          ui.spacer(),
                          ui.button({ key: `${item.id}:unblock`, text: "Back to do", size: "small", variant: "ghost", onPress: view.Handler(() => patchItem(item, { status: "todo" })) }),
                      ])),
                  ])
                : null,
            ui.col({ gap: 6 }, [
                ui.text("TEAMS", { size: 11, color: "text-weaker" }),
                ...p.teams.map((team) => ui.row({ key: `tp-${team.id}`, gap: 10, align: "center", py: 2 }, [
                    ui.text(team.name, { w: 120, size: 13, weight: "semibold", color: "text-strong", noWrap: true, truncate: true }),
                    progressBar(team.progress.counts, team.progress.total, 220),
                    ui.text(`${team.progress.counts.done}/${team.progress.total} done · ${team.agents} agents${team.active < team.agents ? ` (${team.agents - team.active} paused)` : ""} · ${team.running} running · ${money(team.cost)}`, LABEL),
                ])),
            ]),
            ui.col({ gap: 3 }, [
                ui.text("ACTIVITY", { size: 11, color: "text-weaker" }),
                ...(detail.board.events.length ? detail.board.events.slice(0, 20).map((e, n) => activityRow(e, n)) : [ui.text("Nothing yet: add work and launch a team.", LABEL)]),
            ]),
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

    function boardView(view, project) {
        if (!detail || detail.project !== project.id || !detail.board) return ui.text("Loading the board…", LABEL);
        const teams = new Map(project.teams.map((t) => [t.id, t.name]));
        const column = (status) => {
            const items = detail.board.items.filter((i) => i.status === status);
            const shown = status === "done" ? items.toSorted((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0)).slice(0, 30) : items;
            return ui.col({ key: `col-${status}`, w: BOARD_COL, gap: 6 }, [
                ui.row({ gap: 6, align: "center" }, [ui.box({ w: 8, h: 8, radius: 4, fill: STATUS_FILL[status] }), ui.text(`${STATUS_LABEL[status]} · ${items.length}`, { size: 12, weight: "semibold", color: "text-strong" })]),
                ...shown.map((item) => itemCard(view, item, teams)),
            ]);
        };
        return ui.row({ gap: 10, align: "start" }, ["doing", "blocked", "todo", "done"].map(column));
    }

    function itemCard(view, item, teams) {
        const action = (label, json) => ui.button({ key: `${item.id}:${label}`, text: label, size: "small", variant: "ghost", onPress: view.Handler(() => patchItem(item, json)) });
        return ui.col({ key: item.id, w: BOARD_COL, pad: 8, gap: 3, radius: 8, fill: "surface-1", border: "border-weak" }, [
            ui.text(item.title, { w: "full", size: 13, color: "text-strong", wrap: true, maxLines: 3, truncate: true }),
            ui.text([item.teamId ? teams.get(item.teamId) : "any team", item.agent].filter(Boolean).join(" · "), { w: "full", size: 11, color: "text-weaker", noWrap: true, truncate: true }),
            item.result ? ui.text(item.result, { w: "full", size: 12, color: item.status === "blocked" ? "status-danger" : "text-weak", wrap: true, maxLines: 3, truncate: true }) : null,
            ui.row({ gap: 2 }, [
                item.status === "done" ? action("Reopen", { status: "todo" }) : null,
                item.status === "blocked" || item.status === "doing" ? action("Back to do", { status: "todo" }) : null,
                item.status !== "done" ? action("Done", { status: "done" }) : null,
                item.agentId ? ui.button({ key: `${item.id}:open`, text: "Open", size: "small", variant: "ghost", onPress: view.Handler(() => Tabs.Open({ sessionId: `ses_loop_${item.agentId}` })) }) : null,
            ]),
        ]);
    }

    function costsView(view) {
        const compact = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + "M" : n >= 1e3 ? (n / 1e3).toFixed(1) + "k" : String(n));
        const rate = (r) => (r.runs - r.running ? Math.round((100 * r.done) / (r.runs - r.running)) + "%" : "–");
        const period = ui.select({
            key: "loop-metrics-days",
            value: String(metricsDays),
            options: [1, 7, 30, 90].map((d) => ({ value: String(d), label: `Last ${d} day${d === 1 ? "" : "s"}` })),
            onChange: view.Handler((event) => {
                metricsDays = Number(event.value) || 7;
                loadMetrics();
            }),
        });
        if (!metrics) return ui.col({ gap: 8 }, [period, ui.text("Loading figures…", LABEL)]);
        const t = metrics.totals;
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
        return ui.col({ gap: 12 }, [
            ui.row({ gap: 8, align: "center" }, [ui.text("Runs, models and cost", LABEL), ui.spacer(), period]),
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

    function teamsView(view, only) {
        const projects = only ? [only] : state.data.projects;
        return ui.col({ gap: 18 }, projects.map((project) => ui.col({ key: project.id, gap: 12 }, [
            only ? null : ui.text(project.name, { size: 14, weight: "semibold", color: "text-strong" }),
            ...project.teams.map((team) => teamBlock(view, project, team)),
        ])));
    }

    function teamBlock(view, project, team) {
        const agents = project.agents.filter((agent) => agent.teamId === team.id);
        const paused = agents.length > 0 && agents.every((agent) => !agent.enabled);
        return ui.col({ key: `team-${team.id}`, gap: 8 }, [
            ui.row({ gap: 8, align: "center" }, [
                ui.text(team.name, { size: 14, weight: "semibold", color: "text-strong" }),
                ui.text(`${agents.length} agents${paused ? " · paused" : ""}`, LABEL),
                ui.spacer(),
                agents.length ? ui.button({ key: `${team.id}:pause`, text: paused ? "Resume team" : "Pause team", size: "small", variant: "ghost", onPress: view.Handler(() => post(`/api/teams/${team.id}/${paused ? "resume" : "pause"}`)) }) : null,
                ui.button({ key: `${team.id}:add`, text: "Add agents", size: "small", variant: "outline", onPress: view.Handler(() => openAddDialog(project, team)) }),
            ]),
            team.mission ? ui.text(team.mission, { size: 12, color: "text-weak", wrap: true, w: 720 }) : null,
            agents.length ? ui.row({ gap: 8, wrap: true }, agents.map((agent) => agentCard(view, agent))) : ui.text("No agents yet.", LABEL),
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
        const groups = state.data.projects.flatMap((project) =>
            project.teams.map((team) => ({ team, label: state.data.projects.length > 1 ? `${project.name} · ${team.name}` : team.name, agents: project.agents.filter((a) => a.teamId === team.id) })),
        ).filter((group) => group.agents.length);
        return ui.col({ gap: 2, px: 8, py: 6 }, [
            ui.text(`Loop · ${state.data.running} running`, { size: 11, color: "text-weaker" }),
            ...groups.flatMap((group) => [ui.text(group.label, { key: `sg-${group.team.id}`, size: 11, color: "text-weak", pt: 4 }), ...group.agents.map((agent) =>
                ui.row({ key: agent.id, gap: 6, align: "center", py: 3, px: 4, radius: 6, hover: "surface-hover", cursor: "pointer", onPress: view.Handler(() => openAgent(agent)) }, [
                    ui.box({ w: 6, h: 6, radius: 3, fill: statusColor(agent.running ? "running" : agent.lastRun ? agent.lastRun.status : "idle") }),
                    ui.text(agent.name, { size: 12, color: "text-base" }),
                    ui.text(agent.shortID, { size: 11, color: "text-weaker" }),
                ]),
            )]),
        ]);
    }

    function offlineView() {
        return ui.col({ gap: 4, py: 12 }, [
            ui.text("Loop", { size: 18, weight: "semibold", color: "text-strong" }),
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
