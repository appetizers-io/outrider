package session

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/appetizers-io/outrider/internal/classifier"
	"github.com/appetizers-io/outrider/internal/config"
	"github.com/appetizers-io/outrider/internal/github"
	"github.com/appetizers-io/outrider/internal/proc"
)

// As the agent of a session the test binary reports what it sees.
func TestMain(m *testing.M) {
	if os.Getenv("FAKE_AGENT") != "" {
		lock, _ := os.ReadFile(os.Getenv("FAKE_AGENT_LOCK"))
		path := strings.Split(os.Getenv("PATH"), string(os.PathListSeparator))[0]
		wd, _ := os.Getwd()
		report := fmt.Sprintf("args=%q\nlock=%s\npush=%s\npath=%s\nwd=%s\ntypesafe=%s\n", os.Args[1:], lock, os.Getenv("OUTRIDER_PUSH"), path, wd, os.Getenv("TYPESAFE_API_KEY"))
		_ = os.WriteFile(os.Getenv("FAKE_AGENT_OUT"), []byte(report), 0o600)
		os.Exit(3)
	}
	os.Exit(m.Run())
}

var (
	jevGate   = &classifier.Resolved{Name: "jev", Kind: "jev", HookCmd: []string{"jev-use", "hook", "gate"}, Timeout: 5 * time.Second}
	localGate = &classifier.Resolved{Name: "local", Kind: "command", HookCmd: []string{"cls", "hook"}, Timeout: 5 * time.Second}
)

type calls struct{ args [][]string }

func (c *calls) run(_ context.Context, cmd proc.Cmd) (proc.Result, error) {
	c.args = append(c.args, cmd.Args)
	if cmd.Args[0] == "jev-use" { // the launch check: skip "noise"
		answer := 0.9
		if strings.Contains(cmd.Stdin, "noise") {
			answer = 0.1
		}
		return proc.Result{Stdout: fmt.Sprintf(`{"verdicts": [{"answer": %v, "confidence": 0.9}]}`, answer)}, nil
	}
	// what a sandboxed session asks for first
	switch strings.Join(cmd.Args[:min(3, len(cmd.Args))], " ") {
	case "gh pr view":
		return proc.Result{Stdout: `{"title": "T", "statusCheckRollup": []}`}, nil
	case "gh pr diff":
		return proc.Result{Stdout: "diff --git a/x b/x\n"}, nil
	case "git rev-parse --path-format=absolute":
		return proc.Result{Stdout: "/repo/.git\n"}, nil
	}
	if cmd.Args[0] == "gh" && cmd.Args[1] == "api" {
		return proc.Result{Stdout: "[[]]"}, nil
	}
	return proc.Result{}, nil
}

func newLauncher(t *testing.T, cfgText string) (*Launcher, *calls) {
	t.Helper()
	cfg, err := config.Parse([]byte(cfgText), "c.yaml")
	require.NoError(t, err)
	cfg.Agent = "claude"
	c := &calls{}
	return &Launcher{
		Root: t.TempDir(), Self: os.Args[0], Cfg: &cfg, Login: "me", Owner: "Matthias",
		Launcher: "tmux", GOOS: runtime.GOOS, Run: c.run,
		LookPath: func(f string) (string, error) { return "/bin/" + f, nil },
		Log:      slog.New(slog.DiscardHandler),
	}, c
}

func pr(author string) github.PR {
	return github.PR{
		Title: "T", Author: &github.User{Login: author}, URL: "https://github.com/o/r/pull/1",
		HeadRepositoryOwner: &github.User{Login: author}, HeadRepository: &struct {
			Name string `json:"name"`
		}{Name: "r"},
	}
}

type launched struct {
	policy   map[string]any
	prompt   string
	spec     Spec
	settings map[string]any
}

func (l *Launcher) launched(t *testing.T, author string) launched {
	t.Helper()
	require.True(t, l.Launch(t.Context(), Request{Repo: "o/r", N: 1, PR: pr(author), Trigger: "t"}))
	dir := filepath.Join(l.Root, "sessions", "o__r", "pr-1")
	var got launched
	read := func(name string, v any) bool {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if errors.Is(err, os.ErrNotExist) {
			return false
		}
		require.NoError(t, err)
		require.NoError(t, json.Unmarshal(raw, v))
		return true
	}
	read("policy.json", &got.policy)
	read("session.json", &got.spec)
	if !read("claude-settings.json", &got.settings) {
		got.settings = nil
	}
	p, err := os.ReadFile(filepath.Join(dir, "prompt.txt"))
	require.NoError(t, err)
	got.prompt = string(p)
	return got
}

func (g launched) deny() []string {
	var out []string
	for _, r := range g.settings["permissions"].(map[string]any)["deny"].([]any) {
		out = append(out, r.(string))
	}
	return out
}

func (g launched) settingsEnv() map[string]any { return g.settings["env"].(map[string]any) }

func (g launched) usesSettings() bool {
	return strings.Contains(strings.Join(g.spec.Agent, " "), "--settings")
}

func dialogRule() string { return dialogDenyRules(runtime.GOOS)[0] }

func TestReviewOnlySessionDeniesEditsAndPushes(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "")
	l.ToolGate = jevGate
	got := l.launched(t, "bob")
	r.Subset(got.deny(), []string{"Edit", "Write", "Bash(git commit:*)", "Bash(git push:*)"})
	hook := got.settings["hooks"].(map[string]any)["PreToolUse"].([]any)[0].(map[string]any)
	r.Equal("Bash|Write|Edit|NotebookEdit", hook["matcher"])
	r.Contains(hook["hooks"].([]any)[0].(map[string]any)["command"], "outrider-gate")
	r.Equal([]any{"jev-use", "hook", "gate"}, got.policy["guard"].(map[string]any)["hook"])
	r.Contains(got.settingsEnv()["JEV_GATE_STATE"], "REVIEW ONLY")
	r.True(got.usesSettings())
	r.Equal("review-only", got.spec.Env["OUTRIDER_PUSH"])
	r.Contains(got.prompt, "REVIEW ONLY")
	r.Equal([]string{"/bin/claude", "--setting-sources", "user", "--strict-mcp-config", "--name", "PR o/r#1", "--remote-control", "PR o/r#1", "--settings"}, got.spec.Agent[:9])
}

func TestOwnPRSessionAllowsWorkButNotForce(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "")
	l.ToolGate = jevGate
	got := l.launched(t, "me")
	r.NotContains(got.deny(), "Edit")
	r.Contains(got.deny(), "Bash(git push --force:*)")
	r.NotContains(got.deny(), "Bash(git push:*)")
	r.Contains(got.deny(), dialogRule()) // can't click its own approval dialog
	r.Contains(got.settingsEnv()["JEV_GATE_STATE"], "own PR")
	r.Contains(got.settingsEnv()["JEV_GATE_STATE"], "asks the owner")
	r.Equal("ask", got.spec.Env["OUTRIDER_PUSH"])
	r.Equal("5", got.spec.Env["GIT_CONFIG_COUNT"])
	r.Equal("url.outrider-push-blocked://.pushInsteadOf", got.spec.Env["GIT_CONFIG_KEY_0"])
	r.Equal("git@", got.spec.Env["GIT_CONFIG_VALUE_0"])
	r.Equal("ask", got.policy["push"])
	r.Contains(got.prompt, "opens a dialog for")
}

func TestPushNeverKeepsCommitsLocal(t *testing.T) {
	l, _ := newLauncher(t, "push: never\n")
	l.ToolGate = jevGate
	got := l.launched(t, "me")
	require.Contains(t, got.deny(), "Bash(git push:*)")
	require.Equal(t, "never", got.spec.Env["OUTRIDER_PUSH"])
	require.Contains(t, got.prompt, "do not push")
	require.Equal(t, false, got.policy["push_allowed"])
}

func TestWithoutAGateDenyRulesStillApply(t *testing.T) {
	l, _ := newLauncher(t, "")
	got := l.launched(t, "bob")
	require.NotContains(t, got.settings, "hooks")
	require.Contains(t, got.deny(), "Bash(git push:*)")
	require.Contains(t, got.spec.Header[1], "tools gated by deny rules")
}

func TestAutonomousModeHasNoGatingAndMayPush(t *testing.T) {
	l, _ := newLauncher(t, "mode: autonomous\n")
	l.ToolGate = jevGate // resolved, but autonomous mode ignores it at startup; here: not supervised
	got := l.launched(t, "bob")
	require.Nil(t, got.settings)
	require.False(t, got.usesSettings())
	require.Equal(t, "allow", got.spec.Env["OUTRIDER_PUSH"])
	require.NotContains(t, got.spec.Env, "GIT_CONFIG_COUNT")
}

func TestAutonomousModeCanStillAskBeforePushing(t *testing.T) {
	l, _ := newLauncher(t, "mode: autonomous\npush: ask\n")
	require.Equal(t, "ask", l.launched(t, "me").spec.Env["OUTRIDER_PUSH"])
}

func TestAutonomousModeRespectsExplicitReviewOnly(t *testing.T) {
	l, _ := newLauncher(t, "mode: autonomous\nothers_prs: {allow_push: false}\n")
	got := l.launched(t, "bob")
	require.Equal(t, "review-only", got.spec.Env["OUTRIDER_PUSH"])
	require.Nil(t, got.settings)
}

func TestPolicyNamesThePRAndRules(t *testing.T) {
	text := Rules("o/r", 7, "bob", "Matthias", false, "review-only", "never")
	require.Contains(t, text, "o/r#7 by bob")
	require.Contains(t, text, "deny every file edit, git commit, git push")
}

func TestCustomRulesAndThresholdReachTheGate(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "tool_gate:\n  threshold: 0.8\n  matcher: Bash\n"+
		"  rules: [\"never modify generated/\"]\n  include_prompt_extra: true\n"+
		"prompts: {extra: 'no make release'}\n")
	l.ToolGate = jevGate
	got := l.launched(t, "me")
	env := got.settingsEnv()
	r.Contains(env["JEV_GATE_STATE"], "(1) never modify generated/ (2) no make release")
	r.Equal("0.8", env["JEV_GATE_THRESHOLD"])
	r.Equal("Bash", got.settings["hooks"].(map[string]any)["PreToolUse"].([]any)[0].(map[string]any)["matcher"])
	r.Equal("0.8", got.spec.Env["JEV_GATE_THRESHOLD"]) // for codex too
	r.InDelta(0.8, got.policy["tool_gate"].(map[string]any)["threshold"], 0)
}

func TestLocalClassifierAsToolGate(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "")
	l.ToolGate = localGate
	got := l.launched(t, "bob")
	hook := got.settings["hooks"].(map[string]any)["PreToolUse"].([]any)[0].(map[string]any)["hooks"].([]any)[0].(map[string]any)
	r.Contains(hook["command"], "outrider-gate")
	r.Equal([]any{"cls", "hook"}, got.policy["guard"].(map[string]any)["hook"])
	r.Equal("Tool gate (local): checking this action", hook["statusMessage"])
	env := got.settingsEnv()
	r.Contains(env["OUTRIDER_GATE_TEXT"], "REVIEW ONLY")
	r.NotContains(env, "JEV_GATE_STATE")
	r.True(strings.HasSuffix(env["OUTRIDER_POLICY_FILE"].(string), "policy.json"))
}

func TestPolicyFileDescribesTheSession(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "")
	l.ToolGate = jevGate
	l.ConfigSource = "/c.yaml"
	got := l.launched(t, "bob")
	p := got.policy
	r.Equal(true, p["review_only"])
	r.Equal(false, p["own_pr"])
	r.Equal("supervised", p["mode"])
	r.Equal("jev", p["tool_gate"].(map[string]any)["classifier"])
	r.Contains(p["deny_rules"], "Bash(git push:*)")
	r.Nil(p["scope"])
	r.Equal("/c.yaml", p["config"])
	r.Contains(got.prompt, "policy.json")
	r.Contains(got.spec.Env, "OUTRIDER_POLICY_FILE")
}

func TestOverridesShapeTheSession(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, `
classifiers: {local: {kind: command, hook_command: cls hook}}
overrides:
  - match: [{prs: others}]
    tool_gate: {classifier: local}
    prompts: {extra: be brief}
  - match: [{repo: o/*, prs: others}]
    agent: codex
`)
	l.ToolGate = jevGate
	got := l.launched(t, "bob")
	r.Equal([]any{"overrides[0] (prs: others)", "overrides[1] (repo: o/*, prs: others)"}, got.policy["overrides"])
	r.Equal([]string{"/bin/codex"}, got.spec.Agent)
	r.Equal("local", got.policy["tool_gate"].(map[string]any)["classifier"])
	r.Contains(got.prompt, "be brief")

	l, _ = newLauncher(t, "overrides: [{match: [{prs: others}], agent: codex}]")
	got = l.launched(t, "me")
	r.NotContains(got.policy, "overrides")
	r.Equal("/bin/claude", got.spec.Agent[0])
}

func TestGitHubWritesAskByDefaultInSupervisedMode(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "")
	got := l.launched(t, "bob")
	r.Equal("ask", got.spec.Env["OUTRIDER_GH_WRITES"])
	r.Equal("o/r", got.spec.Env["OUTRIDER_REPO"])
	r.Equal("1", got.spec.Env["OUTRIDER_PR"])
	r.Equal("PR o/r#1", got.spec.Env["OUTRIDER_SESSION"])
	r.Equal("ask", got.policy["github_writes"])
	r.Contains(got.prompt, "post to GitHub only when")
	r.Contains(got.prompt, "opens a dialog for")
	r.NotContains(got.prompt, "do NOT post comments")
	r.Contains(got.prompt, "do NOT merge/close the PR")
	r.Equal("agent: claude (gh posts to this PR ask you first, review only: git push blocked, tools gated by deny rules)", got.spec.Header[1])
}

func TestGitHubWritesNeverKeepsGitHubReadOnly(t *testing.T) {
	l, _ := newLauncher(t, "github_writes: never\n")
	got := l.launched(t, "me")
	require.Equal(t, "never", got.spec.Env["OUTRIDER_GH_WRITES"])
	require.Contains(t, got.spec.Header[1], "gh is read-only")
	require.Contains(t, got.prompt, "do NOT post comments")
}

func TestGitHubWritesFollowsMode(t *testing.T) {
	l, _ := newLauncher(t, "mode: autonomous\n")
	got := l.launched(t, "me")
	require.Equal(t, "allow", got.policy["github_writes"])
	require.NotContains(t, got.prompt, "opens a dialog for Matthias showing")
}

func TestReviewForksSessionMayCommitAndPushToForks(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "others_prs: {review_forks: [me/*]}\n")
	got := l.launched(t, "bob")
	env := got.spec.Env
	r.Equal("review-only", env["OUTRIDER_PUSH"])      // security review B2: no forks variable, no push
	r.Equal("ask", env["OUTRIDER_REVIEW_FORKS_PUSH"]) // each fork push follows push
	r.Equal("me/*", env["OUTRIDER_REVIEW_FORKS"])
	r.Equal("bob/r", env["OUTRIDER_HEAD_REPO"])
	r.Equal("o/r", env["OUTRIDER_REPO"])
	r.Equal("url.outrider-push-blocked://.pushInsteadOf", env["GIT_CONFIG_KEY_0"]) // the trap stays
	r.Equal(true, got.policy["review_only"])
	r.Equal("ask", got.policy["push"])
	r.Equal([]any{"me/*"}, got.policy["review_forks"])
	deny := got.deny()
	r.NotContains(deny, "Edit")
	r.NotContains(deny, "Bash(git commit:*)")
	r.NotContains(deny, "Bash(git push:*)")
	r.Contains(deny, "Bash(git push --force:*)")
	r.Contains(deny, "Bash(git rebase:*)")
	for _, path := range []string{"//**/.git/**", "~/.claude/**", "/" + filepath.ToSlash(l.Root) + "/**"} {
		r.Contains(deny, "Edit("+path+")") // security review B4
		r.Contains(deny, "Write("+path+")")
	}
	r.Contains(got.prompt, "REVIEW WITH EVIDENCE")
	r.Contains(got.prompt, "to a branch under `review/` works")
	r.Contains(got.prompt, "review forks (me/*)")
	r.Contains(got.spec.Header[1], "git push only to your review forks (ask)")

	// allow drops neither the trap nor the fork check
	l, _ = newLauncher(t, "push: allow\nothers_prs: {review_forks: [me/*]}\n")
	got = l.launched(t, "bob")
	r.Equal("review-only", got.spec.Env["OUTRIDER_PUSH"])
	r.Equal("allow", got.spec.Env["OUTRIDER_REVIEW_FORKS_PUSH"])
	r.Equal("me/*", got.spec.Env["OUTRIDER_REVIEW_FORKS"])
	r.Contains(got.spec.Env, "GIT_CONFIG_COUNT")

	// your own PRs are unaffected
	l, _ = newLauncher(t, "others_prs: {review_forks: [me/*]}\n")
	got = l.launched(t, "me")
	r.NotContains(got.spec.Env, "OUTRIDER_REVIEW_FORKS")
	r.Nil(got.policy["review_forks"])
}

// The auto-resolved origin fork (#40) reaches the guard the same way: startup
// writes the resolved list into the config, and the session keeps
// OUTRIDER_PUSH review-only with the forks in their own variables.
func TestAutoReviewForkReachesTheGuard(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "") // review_forks unset: auto
	r.Nil(l.Cfg.OthersPRs.ReviewForks)
	l.Cfg.OthersPRs.ReviewForks = &[]string{"me/r"} // what watch.ResolveReviewForks resolved
	env := l.launched(t, "bob").spec.Env
	r.Equal("review-only", env["OUTRIDER_PUSH"])
	r.Equal("me/r", env["OUTRIDER_REVIEW_FORKS"])
	r.Equal("ask", env["OUTRIDER_REVIEW_FORKS_PUSH"])
}

func TestGateTextAllowsPostsOnlyThroughGH(t *testing.T) {
	text := Rules("o/r", 7, "bob", "Matthias", false, "review-only", "ask")
	require.Contains(t, text, "with plain `gh` is fine; the gh guard asks the owner")
	require.Contains(t, text, "except the posts allowed below")
	require.NotContains(t, Rules("o/r", 7, "bob", "Matthias", false, "review-only", "never"), "with plain `gh`")
}

func TestGateTextAllowsGitHubReads(t *testing.T) {
	for _, push := range []string{"review-only", "review-forks", "ask", "never"} {
		require.Contains(t, Rules("o/r", 7, "bob", "Matthias", push == "ask", push, "ask"),
			"gh api graphql queries (not mutations)", push)
	}
}

func TestCodexSessionHasNoSettings(t *testing.T) {
	l, _ := newLauncher(t, "")
	l.Cfg.Agent = "codex"
	l.ToolGate = jevGate
	got := l.launched(t, "bob")
	require.Equal(t, []string{"/bin/codex"}, got.spec.Agent)
	require.Nil(t, got.settings)
	require.Empty(t, got.policy["deny_rules"])
	require.Contains(t, got.spec.Env["JEV_GATE_STATE"], "REVIEW ONLY") // the gate's environment still reaches codex
}

// --- launching --------------------------------------------------------------

func (l *Launcher) lock(t *testing.T, n int) string {
	t.Helper()
	p := lockPath(l.Root, "o/r", n)
	require.NoError(t, os.MkdirAll(filepath.Dir(p), 0o700))
	return p
}

func gate(context.Context) ([]github.Activity, error) { return nil, nil }

func TestSkipCountsAsHandled(t *testing.T) {
	l, c := newLauncher(t, "")
	l.DryRun = true
	l.LaunchCheck = &classifier.Resolved{Name: "jev", Kind: "jev", LaunchCmd: []string{"jev-use", "judge"}}
	require.True(t, l.Launch(t.Context(), Request{Repo: "o/r", N: 1, PR: pr("bob"), Trigger: "noise", Gate: gate}))
	require.Len(t, c.args, 1) // asked, said skip, nothing started
}

func TestNoGateNeverAsks(t *testing.T) {
	l, c := newLauncher(t, "")
	l.DryRun = true
	l.LaunchCheck = &classifier.Resolved{Name: "jev", Kind: "jev", LaunchCmd: []string{"jev-use", "judge"}}
	require.True(t, l.Launch(t.Context(), Request{Repo: "o/r", N: 1, PR: pr("bob"), Trigger: "👀"}))
	require.Empty(t, c.args)
}

func TestStaleLockOfThisPRDoesNotBlockItsLaunch(t *testing.T) {
	l, _ := newLauncher(t, "")
	old := float64(time.Now().Add(-2 * LaunchGrace).Unix())
	require.NoError(t, os.WriteFile(l.lock(t, 1), []byte(fmt.Sprintf(`{"started": %v, "pid": null}`, old)), 0o600)) // runner never started
	require.True(t, l.Launch(t.Context(), Request{Repo: "o/r", N: 1, PR: pr("bob"), Trigger: "t"}))
}

func TestRunningAgentKeepsEventPendingWithoutAsking(t *testing.T) {
	l, c := newLauncher(t, "")
	l.LaunchCheck = &classifier.Resolved{Name: "jev", Kind: "jev", LaunchCmd: []string{"jev-use", "judge"}}
	require.NoError(t, os.WriteFile(l.lock(t, 1), []byte("{}"), 0o600))
	require.False(t, l.Launch(t.Context(), Request{Repo: "o/r", N: 1, PR: pr("bob"), Trigger: "t", Gate: gate}))
	require.Empty(t, c.args)
}

func TestAgentLimitKeepsEventPendingWithoutAsking(t *testing.T) {
	l, c := newLauncher(t, "max_agents: 1\n")
	l.LaunchCheck = &classifier.Resolved{Name: "jev", Kind: "jev", LaunchCmd: []string{"jev-use", "judge"}}
	require.NoError(t, os.WriteFile(l.lock(t, 2), []byte("{}"), 0o600)) // another PR's agent
	require.False(t, l.Launch(t.Context(), Request{Repo: "o/r", N: 1, PR: pr("bob"), Trigger: "t", Gate: gate}))
	require.Empty(t, c.args)
}

func TestLaunchErrorsKeepEventPending(t *testing.T) {
	l, _ := newLauncher(t, "")
	l.Run = func(_ context.Context, c proc.Cmd) (proc.Result, error) {
		return proc.Result{Code: 1}, &proc.Error{Args: c.Args, Code: 1, Stderr: "network down"}
	}
	require.False(t, l.Launch(t.Context(), Request{Repo: "o/r", N: 1, PR: pr("bob"), Trigger: "t"}))
	_, err := os.Stat(l.lock(t, 1))
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestFailedOpenRemovesTheLock(t *testing.T) {
	l, _ := newLauncher(t, "")
	l.Run = func(_ context.Context, c proc.Cmd) (proc.Result, error) {
		if c.Args[0] == "tmux" && c.Args[1] == "new-session" {
			return proc.Result{Code: 1}, &proc.Error{Args: c.Args, Code: 1}
		}
		return proc.Result{}, nil
	}
	require.False(t, l.Launch(t.Context(), Request{Repo: "o/r", N: 1, PR: pr("bob"), Trigger: "t"}))
	_, err := os.Stat(l.lock(t, 1))
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestSessionStartsInTmuxWithTheRunner(t *testing.T) {
	r := require.New(t)
	l, c := newLauncher(t, "")
	l.launched(t, "bob")
	last := c.args[len(c.args)-1]
	dir := filepath.Join(l.Root, "sessions", "o__r", "pr-1")
	wt := filepath.Join(l.Root, "worktrees", "o__r", "pr-1")
	r.Equal([]string{"tmux", "new-session", "-d", "-s", "pr-o-r-1", "-c", wt, os.Args[0], "session", "run", dir}, last)
	r.Contains(c.args, []string{"gh", "repo", "clone", "o/r", filepath.Join(l.Root, "repos", "o__r"), "--", "--filter=blob:none"})
	r.Contains(c.args, []string{"gh", "pr", "checkout", "1", "--repo", "o/r", "--branch", "review/pr-1"})
	var meta LockMeta
	raw, err := os.ReadFile(l.lock(t, 1))
	r.NoError(err)
	r.NoError(json.Unmarshal(raw, &meta))
	r.Nil(meta.PID) // stamped by the runner
	r.Equal("pr-o-r-1", *meta.Tmux)
	guardPath := filepath.Join(dir, "bin", "git"+exeSuffix(runtime.GOOS))
	st, err := os.Lstat(guardPath)
	r.NoError(err)
	r.True(st.Mode().IsRegular())
	r.NotEqual(filepath.Join(l.Root, "bin"), filepath.Dir(guardPath))
}

func TestSessionOpensInTheTerminal(t *testing.T) {
	r := require.New(t)
	l, c := newLauncher(t, "")
	l.Launcher = "terminal"
	l.GOOS = "darwin"
	l.Terminal = Terminal{Name: "iterm"}
	l.launched(t, "bob")
	dir := filepath.Join(l.Root, "sessions", "o__r", "pr-1")
	script := filepath.Join(dir, "run-agent.command")
	r.Equal([]string{"osascript", "-e", itermScript, "--", script, "PR o/r#1"}, c.args[len(c.args)-1])
	text, err := os.ReadFile(script)
	r.NoError(err)
	r.Contains(string(text), "session run")
}

func TestOthersPRsAreReviewOnlyOwnAsk(t *testing.T) {
	for _, tc := range []struct{ author, push string }{{"bob", "review-only"}, {"me", "ask"}} {
		l, _ := newLauncher(t, "")
		got := l.launched(t, tc.author)
		require.Equal(t, tc.push, got.spec.Env["OUTRIDER_PUSH"])
		require.Equal(t, tc.push == "review-only", strings.Contains(got.prompt, "REVIEW ONLY"))
	}
}

func TestLocksDropDeadAndNeverStartedAgents(t *testing.T) {
	l, _ := newLauncher(t, "")
	old := float64(time.Now().Add(-2 * LaunchGrace).Unix())
	cases := map[int]string{
		1: fmt.Sprintf(`{"started": %v, "pid": %d, "tmux": null}`, old, os.Getpid()), // running
		2: fmt.Sprintf(`{"started": %v, "pid": %d, "tmux": null}`, old, 1<<22+12345), // exited without cleanup
		3: fmt.Sprintf(`{"started": %v, "pid": null, "tmux": null}`, old),            // runner never started
		4: fmt.Sprintf(`{"started": %v, "pid": null, "tmux": null}`, float64(time.Now().Unix())),
		5: fmt.Sprintf(`{"started": %v, "tmux": null}`, old),            // lock from before pid stamping
		6: fmt.Sprintf(`{"started": %v, "pid": 0, "tmux": null}`, old),  // 0 would signal our own process group
		7: fmt.Sprintf(`{"started": %v, "pid": -1, "tmux": null}`, old), // so would negatives
	}
	for n, meta := range cases {
		require.NoError(t, os.WriteFile(l.lock(t, n), []byte(meta), 0o600))
	}
	var names []string
	for _, p := range Locks(t.Context(), l.Root, 24, l.Run, l.Log) {
		names = append(names, filepath.Base(p))
	}
	require.ElementsMatch(t, []string{"o__r__1.lock", "o__r__4.lock", "o__r__5.lock"}, names)
}

func TestGoneTmuxSessionAndOldLocksAreStale(t *testing.T) {
	l, _ := newLauncher(t, "")
	run := func(_ context.Context, c proc.Cmd) (proc.Result, error) {
		return proc.Result{Code: 1}, &proc.Error{Args: c.Args, Code: 1} // no such tmux session
	}
	require.NoError(t, os.WriteFile(l.lock(t, 1), []byte(`{"tmux": "pr-o-r-1"}`), 0o600))
	old := l.lock(t, 2)
	require.NoError(t, os.WriteFile(old, []byte(`{}`), 0o600))
	require.NoError(t, os.Chtimes(old, time.Now().Add(-25*time.Hour), time.Now().Add(-25*time.Hour)))
	require.Empty(t, Locks(t.Context(), l.Root, 24, run, l.Log))
}

func TestRunnerStampsItsPidRunsTheAgentAndCleansUp(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "")
	l.LookPath = func(f string) (string, error) {
		if f == "claude" {
			return os.Args[0], nil
		}
		return "/bin/" + f, nil
	}
	got := l.launched(t, "bob")
	wt := t.TempDir()
	got.spec.Dir = wt
	dir := filepath.Join(l.Root, "sessions", "o__r", "pr-1")
	require.NoError(t, writeJSON(filepath.Join(dir, "session.json"), got.spec))
	t.Setenv("FAKE_AGENT", "1")
	t.Setenv("FAKE_AGENT_LOCK", got.spec.Lock)
	report := filepath.Join(t.TempDir(), "report")
	t.Setenv("FAKE_AGENT_OUT", report)

	var out strings.Builder
	status := Run(dir, strings.NewReader("\n"), &out)
	r.Equal(3, status)
	r.Contains(out.String(), "GitHub PR review agent: o/r#1")
	r.Contains(out.String(), "agent exited: 3")
	raw, err := os.ReadFile(report)
	r.NoError(err)
	text := string(raw)
	r.Contains(text, fmt.Sprintf(`"pid": %d`, os.Getpid()))
	r.Contains(text, "push=review-only")
	r.Contains(text, "path="+filepath.Join(dir, "bin"))
	r.Contains(text, "REVIEW ONLY") // the prompt is the last argument
	resolved, _ := filepath.EvalSymlinks(wt)
	r.True(strings.Contains(text, "wd="+wt) || strings.Contains(text, "wd="+resolved))
	_, err = os.Stat(got.spec.Lock)
	r.ErrorIs(err, os.ErrNotExist)
}

// --- terminals --------------------------------------------------------------

func env(kv map[string]string) func(string) string { return func(k string) string { return kv[k] } }

func found(names ...string) func(string) (string, error) {
	return func(f string) (string, error) {
		for _, n := range names {
			if n == f {
				return "/usr/bin/" + f, nil
			}
		}
		return "", errors.New("not found")
	}
}

func TestDetectTerminal(t *testing.T) {
	for _, tc := range []struct {
		goos string
		env  map[string]string
		path []string
		want string
	}{
		{"darwin", map[string]string{"TERM_PROGRAM": "iTerm.app"}, nil, "iTerm2 (from $TERM_PROGRAM)"},
		{"darwin", map[string]string{"TERM_PROGRAM": "Apple_Terminal"}, nil, "Terminal.app (from $TERM_PROGRAM)"},
		{"darwin", map[string]string{"TERM_PROGRAM": "tmux", "LC_TERMINAL": "iTerm2"}, nil, "iTerm2 (from $LC_TERMINAL)"},
		{"darwin", map[string]string{"TERM_PROGRAM": "tmux", "__CFBundleIdentifier": "com.mitchellh.ghostty"}, nil, "Ghostty (from $__CFBundleIdentifier)"},
		{"linux", map[string]string{"TERM_PROGRAM": "tmux", "GHOSTTY_RESOURCES_DIR": "/x"}, nil, "Ghostty (from $GHOSTTY_RESOURCES_DIR)"},
		{"linux", map[string]string{"WEZTERM_EXECUTABLE": "/x"}, nil, "WezTerm (from $WEZTERM_EXECUTABLE)"},
		{"linux", map[string]string{"KITTY_WINDOW_ID": "1"}, nil, "kitty (from $KITTY_WINDOW_ID)"},
		{"windows", map[string]string{"WT_SESSION": "x"}, nil, "Windows Terminal (from $WT_SESSION)"},
		{"linux", map[string]string{"TERMINAL": "foot"}, nil, "foot -e {cmd} (from $TERMINAL)"},
		{"darwin", nil, nil, "Terminal.app (fallback)"},
		{"linux", nil, []string{"x-terminal-emulator"}, "x-terminal-emulator (fallback)"},
		{"linux", nil, nil, "none (none found)"},
		{"windows", nil, []string{"wt.exe"}, "Windows Terminal (fallback)"},
		{"windows", nil, nil, "cmd (fallback)"},
		{"darwin", map[string]string{"TERM_PROGRAM": "vscode"}, nil, "Terminal.app (fallback)"},
	} {
		require.Equal(t, tc.want, DetectTerminal(tc.goos, env(tc.env), found(tc.path...)).String(), tc)
	}
}

func TestResolveTerminal(t *testing.T) {
	iterm := env(map[string]string{"TERM_PROGRAM": "iTerm.app"})
	require.Equal(t, "iTerm2 (from $TERM_PROGRAM)", ResolveTerminal(config.Terminal{Name: "auto"}, "darwin", iterm, found()).String())
	require.Equal(t, "kitty (config)", ResolveTerminal(config.Terminal{Name: "kitty"}, "darwin", iterm, found()).String())
	custom := ResolveTerminal(config.Terminal{Command: []string{"alacritty", "-e", "{cmd}"}}, "linux", iterm, found())
	require.Equal(t, []string{"alacritty", "-e", "/x", "session", "run", "/s"}, custom.OpenCommand("linux", "", "t", []string{"/x", "session", "run", "/s"}))
}

func TestOpenCommands(t *testing.T) {
	cmd := []string{"/bin/lra", "session", "run", "/s dir"}
	for _, tc := range []struct {
		name, goos string
		want       []string
	}{
		{"terminal-app", "darwin", []string{"open", "-g", "-a", "Terminal", "/s/run-agent.command"}},
		{"iterm", "darwin", []string{"osascript", "-e", itermScript, "--", "/s/run-agent.command", "PR o/r#1"}},
		{"ghostty", "linux", append([]string{"ghostty", "-e"}, cmd...)},
		{"wezterm", "darwin", append([]string{"open", "-g", "-n", "-a", "WezTerm", "--args", "start", "--"}, cmd...)},
		{"windows-terminal", "windows", append([]string{"wt.exe", "-w", "new", "new-tab", "--title", "PR o/r#1"}, cmd...)},
		{"cmd", "windows", append([]string{"cmd", "/c", "start", "PR o/r#1"}, cmd...)},
		{"x-terminal-emulator", "linux", append([]string{"x-terminal-emulator", "-e"}, cmd...)},
	} {
		require.Equal(t, tc.want, Terminal{Name: tc.name}.OpenCommand(tc.goos, "/s/run-agent.command", "PR o/r#1", cmd), tc.name)
	}
	quoted := Terminal{Command: []string{"sh", "-c", "exec {cmd}"}}.OpenCommand("linux", "", "", cmd)
	require.Equal(t, []string{"sh", "-c", "exec /bin/lra session run '/s dir'"}, quoted)
}

// A terminal app starts the runner with its own environment: the watcher's
// (an API key the tool gate needs) reaches the agent, without overriding the
// session's variables and the guards on PATH.
func TestTerminalSessionGetsTheWatchersEnvironment(t *testing.T) {
	r := require.New(t)
	l, _ := newLauncher(t, "")
	l.Launcher, l.GOOS, l.Terminal = "terminal", "darwin", Terminal{Name: "iterm"}
	l.LookPath = func(f string) (string, error) {
		if f == "claude" {
			return os.Args[0], nil
		}
		return "/bin/" + f, nil
	}
	t.Setenv("TYPESAFE_API_KEY", "from-the-shell")
	t.Setenv("OUTRIDER_PUSH", "allow")
	t.Setenv("PATH", "/watcher/bin"+string(os.PathListSeparator)+os.Getenv("PATH"))
	got := l.launched(t, "bob")
	dir := filepath.Join(l.Root, "sessions", "o__r", "pr-1")
	envFile := filepath.Join(dir, watcherEnvFile)
	if runtime.GOOS != "windows" {
		st, err := os.Stat(envFile)
		r.NoError(err)
		r.Equal(os.FileMode(0o600), st.Mode().Perm())
	}
	got.spec.Dir = t.TempDir()
	r.NoError(writeJSON(filepath.Join(dir, "session.json"), got.spec))

	// the terminal's environment: without the shell's exports
	r.NoError(os.Unsetenv("TYPESAFE_API_KEY"))
	r.NoError(os.Unsetenv("OUTRIDER_PUSH"))
	t.Setenv("FAKE_AGENT", "1")
	t.Setenv("FAKE_AGENT_LOCK", got.spec.Lock)
	report := filepath.Join(t.TempDir(), "report")
	t.Setenv("FAKE_AGENT_OUT", report)
	r.Equal(3, Run(dir, strings.NewReader("\n"), io.Discard))

	raw, err := os.ReadFile(report)
	r.NoError(err)
	text := string(raw)
	r.Contains(text, "typesafe=from-the-shell\n")
	r.Contains(text, "push=review-only\n")
	r.Contains(text, "path="+filepath.Join(dir, "bin")+"\n")
	_, err = os.Stat(envFile)
	r.ErrorIs(err, os.ErrNotExist)
}

func TestWatcherEnvDropsTerminalAndOutriderVariables(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, writeJSON(filepath.Join(dir, watcherEnvFile), []string{"A=1", "TERM=tmux-256color", "TMUX=/s,1,0", "OUTRIDER_PUSH=allow", "B=x=y"}))
	env, err := watcherEnv(dir)
	require.NoError(t, err)
	require.Equal(t, []string{"A=1", "B=x=y"}, env)
	env, err = watcherEnv(dir) // deleted once read
	require.NoError(t, err)
	require.Nil(t, env)
	require.Equal(t, "2", lookup([]string{"P=1", "Q=0", "P=2"}, "P"))
}

// An existing clean worktree is refreshed before the session starts: if that
// fails, the session would review an old head, so the launch stays pending.
// Local changes are kept as they are, without a checkout.
func TestExistingWorktreeRefresh(t *testing.T) {
	for _, tc := range []struct {
		name, status string
		launched     bool
	}{
		{name: "clean, checkout fails", launched: false},
		{name: "local changes", status: " M main.go\n", launched: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := require.New(t)
			l, c := newLauncher(t, "")
			r.NoError(os.MkdirAll(filepath.Join(l.Root, "repos", "o__r"), 0o700))
			r.NoError(os.MkdirAll(filepath.Join(l.Root, "worktrees", "o__r", "pr-1"), 0o700))
			checkouts := 0
			l.Run = func(ctx context.Context, cmd proc.Cmd) (proc.Result, error) {
				switch strings.Join(cmd.Args[:min(3, len(cmd.Args))], " ") {
				case "git status --porcelain":
					return proc.Result{Stdout: tc.status}, nil
				case "gh pr checkout":
					checkouts++
					return proc.Result{Code: 1}, &proc.Error{Args: cmd.Args, Code: 1, Stderr: "network down"}
				}
				return c.run(ctx, cmd)
			}
			r.Equal(tc.launched, l.Launch(t.Context(), Request{Repo: "o/r", N: 1, PR: pr("bob"), Trigger: "t"}))
			r.Equal(!tc.launched, checkouts == 1)
			if !tc.launched {
				_, err := os.Stat(l.lock(t, 1))
				r.ErrorIs(err, os.ErrNotExist)
			}
		})
	}
}
