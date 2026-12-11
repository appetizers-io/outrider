import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import test from "node:test";
import { selectQueue } from "../ui/queue.mjs";

const root = fileURLToPath(new URL("../ui/", import.meta.url));
const fixture = () => ({
  config: {
    repos: ["o/r", "o/other"],
    interval: 60,
    max_sessions: 3,
    folders: { "o/r": "folder" },
    validation_remotes: { "o/r": "upstream" },
    repo_settings: {
      "o/r": {
        workflows: [
          { name: "review", on: "activity", steps: ["Inspect code"] },
        ],
      },
    },
  },
  items: [
    {
      id: "a",
      repo: "o/r",
      pr: 1,
      title: "Fix a bug",
      head: "12345678",
      run: { status: "pending" },
      validation: { status: "stopped", session_missing: true, slot: "closed" },
    },
    {
      id: "b",
      repo: "o/other",
      pr: 2,
      title: "Update docs",
      head: "abcdefgh",
      run: { status: "pending" },
    },
  ],
  events: [{ time: 1, level: "info", message: "Polling restored: active" }],
});

// Load the same build-free module graph as Crew. React/SDK are host-provided;
// this harness checks component contracts and actions, not browser layout.
async function mount(data = fixture()) {
  const values = [],
    requests = [],
    confirms = [],
    modules = new Map();
  let cursor = 0;
  const api = {
    get: async (url) =>
      url.endsWith("/status")
        ? data
        : url.endsWith("/folders")
          ? [{ id: "folder", name: "Project" }]
          : url.endsWith("/members")
            ? { agents: [{ name: "reviewer" }] }
            : {},
    post: async (url, payload) => {
      requests.push({ url, payload });
      if (url.endsWith("/checkout"))
        return {
          remotes: [
            { name: "origin", repo: "me/fork" },
            { name: "upstream", repo: "upstream/repo" },
          ],
        };
      if (url.endsWith("/config")) data.config = payload;
      return { settings: {}, yaml: "{}" };
    },
  };
  const react = {
    createElement: (type, props, ...children) => ({
      type,
      props: props || {},
      children,
    }),
    useState: (initial) => {
      const i = cursor++;
      if (!(i in values)) values[i] = initial;
      return [
        values[i],
        (next) => {
          values[i] = typeof next === "function" ? next(values[i]) : next;
        },
      ];
    },
    useCallback: (fn) => fn,
    useEffect: () => {},
    useRef: (value) => ({ current: value }),
  };
  const context = vm.createContext({
    URL,
    setInterval,
    clearInterval,
    console,
    window: { confirm: (message) => (confirms.push(message), true) },
    navigator: { clipboard: { writeText: async () => {} } },
  });
  for (const [name, exports] of [
    ["react", react],
    ["@kirocrew/app-sdk", { useAppApi: () => api }],
  ]) {
    modules.set(
      name,
      new vm.SyntheticModule(
        Object.keys(exports),
        function () {
          for (const [key, value] of Object.entries(exports))
            this.setExport(key, value);
        },
        { context },
      ),
    );
  }
  async function load(file) {
    if (!modules.has(file))
      modules.set(
        file,
        new vm.SourceTextModule(await readFile(file, "utf8"), {
          identifier: file,
          context,
        }),
      );
    return modules.get(file);
  }
  const entry = await load(path.join(root, "index.mjs"));
  await entry.link(
    (name, parent) =>
      modules.get(name) ||
      load(path.resolve(path.dirname(parent.identifier), name)),
  );
  await entry.evaluate();
  const controller = () => {
    cursor = 0;
    return modules
      .get(path.join(root, "hooks/useOutriderController.mjs"))
      .namespace.useOutriderController();
  };
  function expand(node) {
    if (Array.isArray(node)) return node.flatMap(expand);
    if (!node || typeof node !== "object") return node ? [node] : [];
    if (typeof node.type === "function")
      return expand(node.type({ ...node.props, children: node.children }));
    return [{ ...node, children: node.children.flatMap(expand) }];
  }
  const render = () => {
    cursor = 0;
    return expand(entry.namespace.default());
  };
  await controller().feedback.refresh();
  function renderView(file, name, props, state) {
    values.splice(0, values.length, ...state);
    cursor = 0;
    return expand(modules.get(path.join(root, file)).namespace[name](props));
  }
  return { controller, render, requests, data, renderView, confirms };
}
function nodes(tree) {
  return tree.flatMap((n) =>
    typeof n === "object" ? [n, ...nodes(n.children)] : [],
  );
}
function text(tree) {
  return tree
    .map((n) => (typeof n === "object" ? text(n.children) : String(n)))
    .join(" ");
}

test("every view renders through the complete module graph", async () => {
  const app = await mount();
  for (const [view, expected] of [
    ["inbox", "Fix a bug"],
    ["repositories", "Import CLI configuration"],
    ["settings", "Global session defaults"],
    ["setup", "Review folder"],
    ["activity", "Polling restored: active"],
    ["doctor", "Check your setup"],
    ["manual", "Review a pull request"],
  ]) {
    await app.controller().header.configure(view);
    const tree = app.render();
    assert.ok(text(tree).includes(expected), view);
    assert.ok(text(tree).includes("Support / report an issue"));
    const selected = nodes(tree).filter(
      (n) => n.props["aria-current"] === "page",
    );
    assert.equal(selected.length, 1);
  }
});

test("queue filters, session links and explicit retry preserve their actions", async () => {
  const app = await mount();
  app.controller().queue.setQueueRepo("o/r");
  let tree = app.render();
  assert.ok(!text(tree).includes("Update docs"));
  const retry = nodes(tree).find(
    (n) => n.type === "button" && text(n.children) === "Retry session",
  );
  await retry.props.onClick();
  assert.equal(app.requests.at(-1).url, "/apps/outrider/api/validate");
  assert.equal(app.requests.at(-1).payload.retry, true);
  assert.equal(
    nodes(tree).filter(
      (n) => n.type === "a" && n.props.href?.startsWith("/chat?sid="),
    ).length,
    0,
  );
  app.data.items[0].validation = { status: "started", slot: "session/one" };
  tree = app.render();
  assert.ok(
    nodes(tree).some((n) => n.props.href === "/chat?sid=session%2Fone"),
  );
});

test("every ended or stuck session can be started again", async () => {
  const app = await mount();
  app.controller().queue.setQueueRepo("o/r");
  const buttons = () =>
    nodes(app.render())
      .filter((n) => n.type === "button")
      .map((n) => text(n.children));
  for (const [validation, expected] of [
    [undefined, "Start session"],
    [{ status: "failed", worktree: "/w" }, "Retry session"],
    [{ status: "stopped" }, "Retry session"],
    [{ status: "uncertain", worktree: "/w" }, "Retry session"],
  ]) {
    app.data.items[0].validation = validation;
    assert.ok(buttons().includes(expected), JSON.stringify(validation));
  }
  // Retrying an uncertain session asks first: it may still be running.
  const retry = nodes(app.render()).find(
    (n) => n.type === "button" && text(n.children) === "Retry session",
  );
  await retry.props.onClick();
  assert.equal(app.confirms.length, 1);
  assert.equal(app.requests.at(-1).url, "/apps/outrider/api/validate");
  assert.equal(app.requests.at(-1).payload.retry, true);
  // Full capacity no longer disables starting; the request waits instead.
  app.data.active_sessions = 3;
  app.data.items[0].validation = undefined;
  const start = nodes(app.render()).find(
    (n) => n.type === "button" && text(n.children) === "Start session",
  );
  assert.ok(!start.props.disabled);
  app.data.priority = ["a"];
  const tree = app.render();
  assert.ok(text(tree).includes("Waiting for a free session slot"));
  assert.ok(!buttons().includes("Start session"));
});

test("global save does not persist unsaved repository drafts", async () => {
  const app = await mount();
  await app.controller().header.configure("settings");
  app.controller().repository.editor.editOptions((current) => ({
    ...current,
    ignore_authors: ["draft-only"],
  }));
  app.controller().settings.setLookback(4);
  await app.controller().settings.saveGlobal({ preventDefault() {} });
  const payload = app.requests.at(-1).payload;
  assert.equal(payload.lookback_hours, 4);
  assert.equal(payload.repo_settings["o/r"].ignore_authors, undefined);
});

test("queue selector keeps active older work and hides completed history", () => {
  const data = {
    items: [
      { id: "new", repo: "o/r", pr: 1, run: { status: "pending" } },
      {
        id: "active",
        repo: "o/r",
        pr: 1,
        run: { status: "pending" },
        validation: { status: "started" },
      },
      { id: "done", repo: "o/r", pr: 2, run: { status: "completed" } },
    ],
  };
  assert.deepEqual(
    selectQueue(data, "o/r", false).items.map((i) => i.id),
    ["new", "active"],
  );
  assert.equal(selectQueue(data, "", false).pendingCount, 1);
  assert.equal(selectQueue(data, "", true).items.length, 3);
});

test("CLI import applies polling only when its repository draft is saved", async () => {
  const app = await mount();
  await app.controller().header.configure("repositories");
  app.controller().setImportPreview({
    settings: {},
    yaml: "{}",
    polling: { interval_seconds: 10, lookback_hours: 4, candidate_limit: 12 },
  });
  app.controller().useImport();
  assert.equal(app.requests.filter((r) => r.url.endsWith("/config")).length, 0);
  await app.controller().repository.save({ preventDefault() {} });
  const saved = app.requests.find((r) => r.url.endsWith("/config")).payload;
  assert.equal(saved.interval, 10);
  assert.equal(saved.lookback_hours, 4);
  assert.equal(saved.candidate_limit, 12);
  assert.equal(saved.max_sessions, 3);
});

test("adding a Crew folder suggests upstream and persists its remote", async () => {
  const app = await mount();
  await app.controller().header.configure("setup");
  await app.controller().add.setNewFolder("folder");
  assert.equal(app.controller().add.newRepo, "upstream/repo");
  assert.equal(app.controller().add.newRemote, "upstream");
  await app.controller().add.addRepository({ preventDefault() {} });
  const save = app.requests.find((r) => r.url.endsWith("/config"));
  assert.equal(save.payload.folders["upstream/repo"], "folder");
  assert.equal(save.payload.validation_remotes["upstream/repo"], "upstream");
});

test("wizard preview never saves progress or starts polling", async () => {
  const app = await mount();
  let done = false;
  const api = {
    post: async () => {
      throw Error("preview must not write");
    },
  };
  const draft = {
    repo: "o/r",
    folder: "folder",
    remote: "upstream",
    automatic: true,
    maximum: 2,
    trust: "inherit",
  };
  for (const step of [1, 3]) {
    const tree = app.renderView(
      "views/WelcomeView.mjs",
      "WelcomeView",
      {
        api,
        previewOnly: true,
        onDone: () => {
          done = true;
        },
      },
      [step, draft, true, [], [], null, false, "", null],
    );
    const next = nodes(tree).find(
      (n) =>
        n.type === "button" &&
        text(n.children) === (step === 3 ? "Close preview" : "Continue"),
    );
    assert.ok(next);
    await next.props.onClick();
  }
  assert.equal(done, true);
});

test("a queue entry says when its worktree was removed or kept", async () => {
  const app = await mount();
  app.controller().queue.setQueueRepo("o/r");
  const lines = () =>
    nodes(app.render())
      .filter((n) => n.type === "p")
      .map((n) => text(n.children));
  app.data.items[0].validation = { status: "stopped", worktree: "/w" };
  assert.ok(lines().includes("Worktree: /w"));
  app.data.items[0].validation = { status: "stopped", worktree: "/w", cleaned: true };
  assert.ok(lines().includes("Worktree removed: /w"));
  app.data.items[0].validation = { status: "failed", worktree: "/w", cleanup_error: "the checkout has moved" };
  assert.ok(lines().includes("Cleanup failed: the checkout has moved"));
});
