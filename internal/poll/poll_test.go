package poll

import (
	"cmp"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/require"

	"github.com/appetizers-io/outrider/internal/config"
	"github.com/appetizers-io/outrider/internal/github"
	"github.com/appetizers-io/outrider/internal/proc"
	"github.com/appetizers-io/outrider/internal/session"
)

// hub is an in-memory GitHub behind a fake gh.
type hub struct {
	t              *testing.T
	notifications  []map[string]any
	prs            map[string]map[string]any
	activity       map[string][]map[string]any // conversation comments
	reviewComments map[string][]map[string]any
	eyes           map[string]*string // where my reaction is; missing: lookup fails
	involved       []map[string]any
	searchFails    bool
	commits        map[string]*string          // head sha -> author login (nil: unlinked); missing: lookup fails
	reacted        map[string][]map[string]any // reaction search scope -> nodes
	reactedFails   map[string]bool             // reaction search scope -> fails
	reactedFailsP2 map[string]bool             // reaction search scope -> its second page fails
	clock          time.Time                   // Poller.Now with slowReads
	slowReads      bool                        // reading conversation comments takes an hour
	searches       []string                    // reaction search queries, in order
	launches       []launch
	launchOK       bool
}

type launch struct {
	key, trigger, event string
	gated               []github.Activity
	hasGate             bool
	scope               []string
}

func newHub(t *testing.T) *hub {
	return &hub{t: t, prs: map[string]map[string]any{}, activity: map[string][]map[string]any{},
		reviewComments: map[string][]map[string]any{}, eyes: map[string]*string{}, launchOK: true,
		commits: map[string]*string{}, reacted: map[string][]map[string]any{}, reactedFails: map[string]bool{}, reactedFailsP2: map[string]bool{}}
}

func (h *hub) pr(n int, author string, state ...string) {
	st := "OPEN"
	if len(state) > 0 {
		st = state[0]
	}
	h.prs[fmt.Sprintf("o/r#%d", n)] = map[string]any{"number": n, "title": fmt.Sprintf("PR %d", n), "state": st, "author": map[string]any{"login": author}}
}

// prIn is someone's open PR in repo.
func (h *hub) prIn(repo string, n int, author string) {
	h.prs[fmt.Sprintf("%s#%d", repo, n)] = map[string]any{"number": n, "title": fmt.Sprintf("PR %d", n), "state": "OPEN", "author": map[string]any{"login": author}}
}

// head sets the head commit of o/r#n.
func (h *hub) head(n int, sha string) {
	h.prs[fmt.Sprintf("o/r#%d", n)]["headRefOid"] = sha
}

func (h *hub) notify(nid string, n int, updated string, reason ...string) {
	r := "comment"
	if len(reason) > 0 {
		r = reason[0]
	}
	h.notifications = append(h.notifications, map[string]any{
		"id": nid, "updated_at": updated, "reason": r,
		"repository": map[string]any{"full_name": "o/r"},
		"subject":    map[string]any{"type": "PullRequest", "url": fmt.Sprintf("https://api.github.com/repos/o/r/pulls/%d", n)},
	})
}

func act(id int, at string, user string, body string) map[string]any {
	return map[string]any{"id": id, "updated_at": at, "user": map[string]any{"login": user}, "body": body}
}

func mention(id int, at, body string, user ...string) map[string]any {
	u := "bob"
	if len(user) > 0 {
		u = user[0]
	}
	m := act(id, at, u, body)
	m["html_url"] = fmt.Sprintf("https://x/c%d", id)
	return m
}

var (
	alias      = regexp.MustCompile(`p(\d+): repository\(owner: "([^"]*)", name: "([^"]*)"\) \{ pullRequest\(number: (\d+)\)`)
	pullsPath  = regexp.MustCompile(`^repos/([^/]+/[^/]+)/(pulls|issues)/(\d+)/(comments|reviews)\?per_page=100$`)
	commitOID  = regexp.MustCompile(`object\(oid: "([^"]*)"\)`)
	searchQ    = regexp.MustCompile(`search\(query: "is:pr is:open archived:false reactions:(?:>|\\u003e)0 -author:me ([^"]*)", type: ISSUE`)
	yesEyes    = map[string]any{"reactionGroups": []any{map[string]any{"content": "EYES", "viewerHasReacted": true}}}
	noReaction = map[string]any{"reactionGroups": []any{}}
)

func (h *hub) gh(_ context.Context, c proc.Cmd) (proc.Result, error) {
	a := c.Args[1:]
	out := func(v any) (proc.Result, error) {
		b, err := json.Marshal(v)
		require.NoError(h.t, err)
		return proc.Result{Stdout: string(b)}, nil
	}
	fail := func() (proc.Result, error) {
		return proc.Result{Code: 1}, &proc.Error{Args: c.Args, Code: 1, Stderr: "boom"}
	}
	switch {
	case a[0] == "pr" && a[1] == "view":
		pr, ok := h.prs[a[4]+"#"+a[2]]
		if !ok {
			return fail()
		}
		return out(pr)
	case a[0] == "api" && strings.HasPrefix(a[1], "notifications?"):
		return out([]any{h.notifications})
	case a[0] == "api" && a[1] == "graphql" && searchQ.MatchString(a[3]):
		h.searches = append(h.searches, a[3])
		sc := searchQ.FindStringSubmatch(a[3])[1]
		later := strings.Contains(a[3], "after:")
		if h.reactedFails[sc] || later && h.reactedFailsP2[sc] {
			return fail()
		}
		nodes := h.reacted[sc]
		if nodes == nil || later {
			nodes = []map[string]any{}
		}
		return out(map[string]any{"data": map[string]any{"search": map[string]any{
			"pageInfo": map[string]any{"hasNextPage": h.reactedFailsP2[sc], "endCursor": "x"}, "nodes": nodes}}})
	case a[0] == "api" && a[1] == "graphql" && commitOID.MatchString(a[3]):
		login, ok := h.commits[commitOID.FindStringSubmatch(a[3])[1]]
		if !ok {
			return fail()
		}
		var user any
		if login != nil {
			user = map[string]any{"login": *login}
		}
		return out(map[string]any{"data": map[string]any{"repository": map[string]any{"object": map[string]any{"author": map[string]any{"user": user}}}}})
	case a[0] == "api" && a[1] == "graphql":
		data := map[string]any{}
		for _, m := range alias.FindAllStringSubmatch(a[3], -1) {
			where, ok := h.eyes[m[2]+"/"+m[3]+"#"+m[4]]
			if !ok {
				return fail()
			}
			pr := map[string]any{
				"reactionGroups": []any{},
				"comments":       map[string]any{"nodes": []any{}},
				"reviews":        map[string]any{"nodes": []any{}},
				"reviewThreads":  map[string]any{"nodes": []any{}},
			}
			if where != nil {
				switch *where {
				case "PR description":
					pr["reactionGroups"] = []any{
						map[string]any{"content": "EYES", "viewerHasReacted": true},
						map[string]any{"content": "ROCKET", "viewerHasReacted": true},
					}
				case "comment":
					pr["comments"] = map[string]any{"nodes": []any{noReaction, yesEyes}}
				case "review comment":
					pr["reviewThreads"] = map[string]any{"nodes": []any{map[string]any{"comments": map[string]any{"nodes": []any{yesEyes}}}}}
				}
			}
			data["p"+m[1]] = map[string]any{"pullRequest": pr}
		}
		return out(map[string]any{"data": data})
	case a[0] == "api" && a[1] == "-X" && a[3] == "search/issues":
		if h.searchFails {
			return fail()
		}
		if strings.Contains(a[5], "involves:") {
			return out(map[string]any{"items": h.involved})
		}
		return out(map[string]any{"items": []any{}})
	case a[0] == "api":
		m := pullsPath.FindStringSubmatch(a[1])
		require.NotNil(h.t, m, a)
		k := m[1] + "#" + m[3]
		switch {
		case m[2] == "pulls" && m[4] == "comments":
			return out([]any{h.reviewComments[k]})
		case m[2] == "issues":
			if h.slowReads {
				h.clock = h.clock.Add(time.Hour)
			}
			return out([]any{h.activity[k]})
		}
		return out([]any{[]any{}})
	}
	h.t.Fatalf("unexpected gh call %v", a)
	return proc.Result{}, nil
}

func (h *hub) launch(ctx context.Context, r session.Request) bool {
	// Always evaluate the gate, so a broken one shows up here.
	l := launch{key: fmt.Sprintf("%s#%d", r.Repo, r.N), trigger: r.Trigger, event: r.Event, scope: r.Scope, hasGate: r.Gate != nil}
	if r.Gate != nil {
		items, err := r.Gate(ctx)
		require.NoError(h.t, err)
		l.gated = items
	}
	h.launches = append(h.launches, l)
	return h.launchOK
}

func (h *hub) poller(cfgText string) *Poller {
	cfg, err := config.Parse([]byte(cfgText), "c.yaml")
	require.NoError(h.t, err)
	return &Poller{
		GH: &github.Client{Run: h.gh}, Cfg: &cfg, Login: "me", Launch: h.launch,
		Log: slog.New(slog.DiscardHandler), Now: time.Now, StatePath: filepath.Join(h.t.TempDir(), "state.json"),
	}
}

func (h *hub) poll(p *Poller, s *State) {
	h.t.Helper()
	require.NoError(h.t, p.Poll(h.t.Context(), s))
}

func emptyState(t *testing.T) *State {
	s, err := LoadState(filepath.Join(t.TempDir(), "missing.json"))
	require.NoError(t, err)
	return s
}

func liveState(t *testing.T) *State {
	s := emptyState(t)
	s.Initialized = true
	return s
}

func ids(items []github.Activity) []int64 {
	var out []int64
	for _, x := range items {
		out = append(out, *x.ID)
	}
	return out
}

func fresh(minutesAgo int) string {
	return iso(time.Now().Add(-time.Duration(minutesAgo) * time.Minute))
}

func TestFirstRunOnlyRecordsExistingOwnNotifications(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	s := emptyState(t)
	h.poll(h.poller(""), s)
	require.Empty(t, h.launches)
	require.Equal(t, map[string]string{"n1": "t1"}, s.Seen)
	require.True(t, s.Initialized)
}

func TestProcessExistingLaunchesOnTheFirstRun(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	h.activity["o/r#1"] = []map[string]any{act(1, "2026-01-03", "bob", "")}
	p := h.poller("")
	p.ProcessExisting = true
	h.poll(p, emptyState(t))
	require.Len(t, h.launches, 1)
}

func TestOwnPRNotificationLaunchesWithNewActivity(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1", "review_requested")
	h.activity["o/r#1"] = []map[string]any{act(1, "2026-01-01", "bob", ""), act(2, "2026-01-03", "bob", "")}
	s := liveState(t)
	s.Handled["o/r#1"] = "2026-01-02"
	p := h.poller("")
	h.poll(p, s)
	r.Len(h.launches, 1)
	r.Equal("my PR notification (review_requested)", h.launches[0].trigger)
	r.True(h.launches[0].hasGate)
	r.Equal([]int64{2}, ids(h.launches[0].gated))
	r.Equal(map[string]string{"n1": "t1"}, s.Seen)
	r.Greater(s.Handled["o/r#1"], "2026-01-02")

	h.poll(p, s) // same notification again: nothing new
	r.Len(h.launches, 1)
}

func TestFailedLaunchKeepsNotificationPending(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	h.activity["o/r#1"] = []map[string]any{act(1, "2026-01-03", "bob", "")}
	h.launchOK = false
	s := liveState(t)
	p := h.poller("")
	h.poll(p, s)
	require.Empty(t, s.Seen)
	h.launchOK = true
	h.poll(p, s)
	require.Len(t, h.launches, 2)
	require.Equal(t, map[string]string{"n1": "t1"}, s.Seen)
}

func TestClosedPRIsIgnored(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me", "MERGED")
	h.notify("n1", 1, "t1")
	s := liveState(t)
	h.poll(h.poller(""), s)
	require.Empty(t, h.launches)
	require.Equal(t, map[string]string{"n1": "t1"}, s.Seen)
}

func TestRepoFilter(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	p := h.poller("")
	include, err := config.RepoGlobs([]string{"other/*"})
	require.NoError(t, err)
	p.Include = include
	h.poll(p, liveState(t))
	require.Empty(t, h.launches)
}

func TestEyesOnInvolvedPROptsInWithoutGate(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	h.pr(5, "bob")
	h.head(5, "h1")
	h.involved = []map[string]any{{"repository_url": "https://api.github.com/repos/o/r", "number": 5, "user": map[string]any{"login": "bob"}}}
	h.eyes["o/r#5"] = new("review comment")
	h.activity["o/r#5"] = []map[string]any{act(1, "2026-01-01", "bob", "")}
	s := liveState(t)
	p := h.poller("")
	h.poll(p, s)
	r.Len(h.launches, 1)
	r.Equal("👀 opt-in (on review comment)", h.launches[0].trigger)
	r.False(h.launches[0].hasGate) // explicit opt-in never asks the classifier
	r.Contains(s.Watched, "o/r#5")
	items, err := p.GH.Activity(t.Context(), "o/r", 5)
	r.NoError(err)
	r.Equal(Fingerprint(items), *s.Watched["o/r#5"].Fingerprint)
	r.Equal("h1", s.Watched["o/r#5"].Head) // a later push to it is new
	r.NotContains(s.Candidates, "o/r#5")
}

func TestOwnPRsFromSearchAreNotCandidates(t *testing.T) {
	h := newHub(t)
	h.involved = []map[string]any{{"repository_url": "https://api.github.com/repos/o/r", "number": 6, "user": map[string]any{"login": "me"}}}
	s := liveState(t)
	h.poll(h.poller(""), s)
	require.Empty(t, s.Candidates)
}

func watchedState(t *testing.T, fp *string) *State {
	s := liveState(t)
	s.Watched["o/r#5"] = Watched{Repo: "o/r", PR: 5, Fingerprint: fp}
	s.Handled["o/r#5"] = "2026-01-01"
	return s
}

func (h *hub) fingerprint(k string) string {
	n := strings.TrimPrefix(k, "o/r#")
	var num int
	_, _ = fmt.Sscan(n, &num)
	items, err := (&github.Client{Run: h.gh}).Activity(h.t.Context(), "o/r", num)
	require.NoError(h.t, err)
	return Fingerprint(items)
}

func TestWatchedPRRelaunchesOnChangeWithGate(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	h.pr(5, "bob")
	h.eyes["o/r#5"] = new("comment")
	h.activity["o/r#5"] = []map[string]any{act(1, "2026-01-01", "bob", ""), act(2, "2026-01-02", "bob", "")}
	s := watchedState(t, new("stale"))
	h.poll(h.poller(""), s)
	r.Len(h.launches, 1)
	r.Equal("review/discussion changed", h.launches[0].trigger)
	r.Equal([]int64{2}, ids(h.launches[0].gated))
	r.Equal(h.fingerprint("o/r#5"), *s.Watched["o/r#5"].Fingerprint)
}

func TestWatchedPRUnchangedDoesNothing(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob")
	h.eyes["o/r#5"] = new("comment")
	h.activity["o/r#5"] = []map[string]any{act(1, "2026-01-01", "bob", "")}
	h.poll(h.poller(""), watchedState(t, new(h.fingerprint("o/r#5"))))
	require.Empty(t, h.launches)
}

func TestRemovingEyesStopsWatch(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob")
	h.eyes["o/r#5"] = nil
	s := watchedState(t, new("x"))
	h.poll(h.poller(""), s)
	require.NotContains(t, s.Watched, "o/r#5")
}

func TestFailedEyesLookupKeepsWatch(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob") // the reaction lookup fails for o/r#5
	s := watchedState(t, new("x"))
	h.poll(h.poller(""), s)
	require.Contains(t, s.Watched, "o/r#5")
	require.Empty(t, h.launches)
}

func thread(replyAt string) []map[string]any {
	return []map[string]any{
		{"id": 10, "user": map[string]any{"login": "me"}, "body": "why?", "created_at": "2026-01-01"},
		{"id": 11, "in_reply_to_id": 10, "user": map[string]any{"login": "bob"}, "body": "because",
			"created_at": replyAt, "html_url": "https://x/c11"},
		// someone else's thread: never mine, never triggers
		{"id": 20, "user": map[string]any{"login": "carol"}, "body": "nit", "created_at": fresh(1)},
	}
}

func TestReplyInMyThreadLaunchesScopedToThatThread(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	h.pr(7, "bob")
	h.notify("n7", 7, "t1")
	h.reviewComments["o/r#7"] = thread(fresh(5))
	s := liveState(t)
	p := h.poller("")
	h.poll(p, s)
	r.Len(h.launches, 1)
	r.Equal("reply to my review comment(s): https://x/c11", h.launches[0].trigger)
	r.Equal([]string{"https://x/c11"}, h.launches[0].scope)
	var bodies []string
	for _, x := range h.launches[0].gated {
		bodies = append(bodies, x.Body)
	}
	r.Equal([]string{"why?", "because"}, bodies)
	r.Equal([]int64{11}, s.Replies["o/r#7"])

	h.notifications[0]["updated_at"] = "t2" // new notification, same reply
	h.poll(p, s)
	r.Len(h.launches, 1)
}

func TestOldReplyOutsideLookbackDoesNotLaunch(t *testing.T) {
	h := newHub(t)
	h.pr(7, "bob")
	h.notify("n7", 7, "t1")
	h.reviewComments["o/r#7"] = thread(fresh(5 * 60))
	s := liveState(t)
	h.poll(h.poller("lookback_hours: 2"), s)
	require.Empty(t, h.launches)
	require.Equal(t, map[string]string{"n7": "t1"}, s.Seen)
}

func TestWatchedPRIgnoresMyOwnActivity(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	h.pr(5, "bob")
	h.eyes["o/r#5"] = new("comment")
	h.activity["o/r#5"] = []map[string]any{act(1, "2026-01-01", "bob", ""), act(2, "2026-01-02", "ME", "tested this again")}
	s := watchedState(t, new("stale"))
	p := h.poller("")
	h.poll(p, s)
	r.Empty(h.launches)
	r.Equal(h.fingerprint("o/r#5"), *s.Watched["o/r#5"].Fingerprint)

	h.activity["o/r#5"] = append(h.activity["o/r#5"], act(3, "2099-01-01", "bob", "please fix"))
	h.poll(p, s)
	r.Len(h.launches, 1)
	r.Nil(h.launches[0].scope) // 👀: the whole PR
	r.Equal([]int64{3}, ids(h.launches[0].gated))
}

func TestDryRunChangesNothing(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	h.activity["o/r#1"] = []map[string]any{act(1, "2026-01-03", "bob", "")}
	s := liveState(t)
	p := h.poller("")
	p.DryRun = true
	h.poll(p, s)
	require.Len(t, h.launches, 1)
	require.Empty(t, s.Seen)
	_, err := os.Stat(p.StatePath)
	require.ErrorIs(t, err, os.ErrNotExist)
}

func TestSearchFailureIsNotFatal(t *testing.T) {
	h := newHub(t)
	h.searchFails = true
	h.poll(h.poller(""), liveState(t))
}

func TestNotificationFailureIsAnError(t *testing.T) {
	p := newHub(t).poller("")
	p.GH = &github.Client{Run: func(_ context.Context, c proc.Cmd) (proc.Result, error) {
		return proc.Result{Code: 1}, &proc.Error{Args: c.Args, Code: 1, Stderr: "connection reset"}
	}}
	require.ErrorContains(t, p.Poll(t.Context(), liveState(t)), "connection reset")
}

func TestPollSavesTheState(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	p := h.poller("")
	h.poll(p, emptyState(t))
	s, err := LoadState(p.StatePath)
	require.NoError(t, err)
	require.True(t, s.Initialized)
	require.Equal(t, map[string]string{"n1": "t1"}, s.Seen)
}

// --- behaviour configured through the YAML file ----------------------------

func TestOwnPRsDisabled(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	s := liveState(t)
	h.poll(h.poller("triggers: {own_prs: {enabled: false}}"), s)
	require.Empty(t, h.launches)
	require.Equal(t, map[string]string{"n1": "t1"}, s.Seen)
}

func TestNoCheckLaunchesWithoutGate(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	h.activity["o/r#1"] = []map[string]any{act(1, "2026-01-03", "bob", "")}
	h.poll(h.poller("triggers: {own_prs: {check: false}}"), liveState(t))
	require.Len(t, h.launches, 1)
	require.False(t, h.launches[0].hasGate)
}

// Opening a PR and pushing to it produce a notification but no review or
// comment activity: ignore_own_activity is what keeps those quiet.
func TestOwnPRIgnoresYourOwnActivity(t *testing.T) {
	for _, tc := range []struct {
		name, config, reason string
		activity             []map[string]any
		want                 int
	}{
		{name: "opened or pushed, nothing from anyone else", reason: "author"},
		{name: "only my own comment", reason: "author", activity: []map[string]any{act(1, "2026-01-03", "ME", "")}},
		{name: "someone else commented", reason: "author", activity: []map[string]any{act(1, "2026-01-03", "bob", "")}, want: 1},
		{name: "CI result", reason: "ci_activity", want: 1},
		{name: "turned off", config: "triggers: {own_prs: {ignore_own_activity: false}}", reason: "author", want: 1},
		// NewerThan caps a never-judged PR at ten items, which must not hide
		// the one comment that came from someone else.
		{name: "someone else behind ten comments of mine", reason: "author", want: 1, activity: append(
			[]map[string]any{act(1, "2026-01-01", "bob", "please fix")}, mineTimes(10)...)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHub(t)
			h.pr(1, "me")
			h.notify("n1", 1, "t1", tc.reason)
			h.activity["o/r#1"] = tc.activity
			s := liveState(t)
			h.poll(h.poller(tc.config), s)
			require.Len(t, h.launches, tc.want)
			require.Equal(t, map[string]string{"n1": "t1"}, s.Seen)
			if tc.want == 0 {
				// A comment arriving while the poll ran must still be judged.
				require.Empty(t, s.Handled)
			}
		})
	}
}

// mineTimes is n of my own comments, newest last.
func mineTimes(n int) []map[string]any {
	var out []map[string]any
	for i := range n {
		out = append(out, act(100+i, fmt.Sprintf("2026-02-%02d", i+1), "me", "wip"))
	}
	return out
}

// The launch check decides whether this notification is worth a session, and
// a skip is recorded as handled. It must see the comment that made the
// notification eligible, not only the ten newest items.
func TestOwnPRGateSeesWhatMadeTheNotificationEligible(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	h.activity["o/r#1"] = append([]map[string]any{act(1, "2026-01-01", "bob", "please fix")}, mineTimes(10)...)
	h.poll(h.poller(""), liveState(t))
	require.Len(t, h.launches, 1)
	require.Contains(t, ids(h.launches[0].gated), int64(1))
}

// GitHub groups activity by kind, and the launch check reads its batch oldest
// first, trimming the front away to fit its budget. An unsorted batch would
// drop the newest review rather than the oldest comment.
func TestOwnPRGateGetsChronologicalActivity(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	// Fetched first, but newer than the conversation comment below.
	h.reviewComments["o/r#1"] = []map[string]any{act(2, "2026-01-05", "bob", "inline")}
	h.activity["o/r#1"] = []map[string]any{act(1, "2026-01-01", "bob", "comment")}
	h.poll(h.poller(""), liveState(t))
	require.Len(t, h.launches, 1)
	require.Equal(t, []int64{1, 2}, ids(h.launches[0].gated))
}

// The gate must not see activity the filter already fetched as unchanged.
func TestOwnPRGateReusesTheFetchedActivity(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	h.activity["o/r#1"] = []map[string]any{act(1, "2026-01-01", "bob", ""), act(2, "2026-01-03", "bob", "")}
	s := liveState(t)
	s.Handled["o/r#1"] = "2026-01-02"
	h.poll(h.poller(""), s)
	require.Len(t, h.launches, 1)
	require.Equal(t, []int64{2}, ids(h.launches[0].gated))
}

func TestIgnoreAuthorsOnOwnPR(t *testing.T) {
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	h.activity["o/r#1"] = []map[string]any{act(1, "2026-01-02", "netlify[bot]", "")}
	s := liveState(t)
	p := h.poller(`ignore_authors: ["*[bot]"]`)
	h.poll(p, s)
	require.Empty(t, h.launches)
	require.Equal(t, map[string]string{"n1": "t1"}, s.Seen)

	h.notifications[0]["updated_at"] = "t2"
	h.activity["o/r#1"] = append(h.activity["o/r#1"], act(2, "2099-01-01", "alice", ""))
	h.poll(p, s)
	require.Len(t, h.launches, 1)
}

func TestIgnoreAuthorsOnWatchedPR(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob")
	h.eyes["o/r#5"] = new("comment")
	h.activity["o/r#5"] = []map[string]any{act(2, "2026-01-02", "coderabbitai[bot]", "")}
	h.poll(h.poller(`ignore_authors: ["coderabbitai*"]`), watchedState(t, new("stale")))
	require.Empty(t, h.launches)
}

func TestOverridesScopeIgnoreAuthorsToOthersPRs(t *testing.T) {
	const cfg = `overrides: [{match: [{prs: others}], ignore_authors: ["*[bot]"]}]`
	h := newHub(t)
	h.pr(1, "me")
	h.notify("n1", 1, "t1")
	h.activity["o/r#1"] = []map[string]any{act(1, "2026-01-02", "coderabbitai[bot]", "")}
	h.poll(h.poller(cfg), liveState(t))
	require.Len(t, h.launches, 1) // your own PR: the bot's findings count

	h = newHub(t)
	h.pr(5, "bob")
	h.eyes["o/r#5"] = new("comment")
	h.activity["o/r#5"] = []map[string]any{act(2, "2026-01-02", "coderabbitai[bot]", "")}
	h.poll(h.poller(cfg), watchedState(t, new("stale")))
	require.Empty(t, h.launches) // someone else's: ignored
}

func TestPassResolvesEachScopeOnce(t *testing.T) {
	ps := &pass{Poller: newHub(t).poller(`overrides: [{match: [{prs: others}], ignore_authors: ["*[bot]"]}]`), scopes: map[scope]resolved{}}
	for _, tc := range []struct {
		repo   string
		own    bool
		ignore bool
	}{
		{repo: "o/r", own: false, ignore: true},
		{repo: "o/r", own: false, ignore: true},
		{repo: "o/r", own: true},
	} {
		_, ignore := ps.scoped(tc.repo, tc.own)
		require.Equal(t, tc.ignore, ignore.MatchLogin("x[bot]"))
	}
	require.Len(t, ps.scopes, 2)
}

func TestOverridesScopeTheOptInTrigger(t *testing.T) {
	for _, tc := range []struct {
		name   string
		config string
		want   int
	}{
		{name: "off for the repo", config: "overrides: [{match: [{repo: o/*}], triggers: {opt_in: {enabled: false}}}]"},
		{name: "off for another repo", config: "overrides: [{match: [{repo: x/*}], triggers: {opt_in: {enabled: false}}}]", want: 1},
		{name: "on only for the repo", config: "triggers: {opt_in: {enabled: false}}\noverrides: [{match: [{url: 'https://github.com/o/r'}], triggers: {opt_in: {enabled: true}}}]", want: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHub(t)
			h.pr(5, "bob")
			h.eyes["o/r#5"] = new("comment")
			h.activity["o/r#5"] = []map[string]any{act(2, "2026-01-02", "alice", "")}
			h.poll(h.poller(tc.config), watchedState(t, new("stale")))
			require.Len(t, h.launches, tc.want)
		})
	}
}

func TestOwnActivityRelaunchesWhenNotIgnored(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob")
	h.eyes["o/r#5"] = new("comment")
	h.activity["o/r#5"] = []map[string]any{act(2, "2026-01-02", "me", "")}
	h.poll(h.poller("triggers: {opt_in: {on_change: {ignore_own_activity: false}}}"), watchedState(t, new("stale")))
	require.Len(t, h.launches, 1)
}

func TestOptInDisabledSkipsReactionLookups(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob")
	h.involved = []map[string]any{{"repository_url": "https://api.github.com/repos/o/r", "number": 5, "user": map[string]any{"login": "bob"}}}
	h.eyes["o/r#5"] = new("comment")
	s := watchedState(t, new("stale"))
	h.poll(h.poller("triggers: {opt_in: {enabled: false}}"), s)
	require.Empty(t, h.launches)
	require.Empty(t, s.Candidates)
}

func TestCustomReactionInTrigger(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob")
	h.involved = []map[string]any{{"repository_url": "https://api.github.com/repos/o/r", "number": 5, "user": map[string]any{"login": "bob"}}}
	h.eyes["o/r#5"] = new("PR description")
	h.poll(h.poller("triggers: {opt_in: {reaction: rocket}}"), liveState(t))
	require.Len(t, h.launches, 1)
	require.Equal(t, "🚀 opt-in (on PR description)", h.launches[0].trigger)
}

func TestRepliesScopePRAndDisabled(t *testing.T) {
	h := newHub(t)
	h.pr(7, "bob")
	h.notify("n7", 7, "t1")
	h.reviewComments["o/r#7"] = thread(fresh(5))
	h.poll(h.poller("triggers: {review_replies: {scope: pr}}"), liveState(t))
	require.Len(t, h.launches, 1)
	require.Nil(t, h.launches[0].scope)

	h.launches = nil
	h.poll(h.poller("triggers: {review_replies: {enabled: false}}"), liveState(t))
	require.Empty(t, h.launches)
}

func TestRepliesFreshnessWindow(t *testing.T) {
	h := newHub(t)
	h.pr(7, "bob")
	h.notify("n7", 7, "t1")
	h.reviewComments["o/r#7"] = thread(fresh(3 * 60)) // 3h old
	h.poll(h.poller("triggers: {review_replies: {fresh_within_hours: 2}}\nlookback_hours: 24"), liveState(t))
	require.Empty(t, h.launches)
	h.notifications[0]["updated_at"] = "t2" // the next notification
	h.poll(h.poller("triggers: {review_replies: {fresh_within_hours: 4}}\nlookback_hours: 24"), liveState(t))
	require.Len(t, h.launches, 1)
}

// --- @mentions --------------------------------------------------------------

func TestMentionOnOthersPRLaunchesScoped(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	h.pr(9, "bob")
	h.notify("n9", 9, "t1", "mention")
	h.activity["o/r#9"] = []map[string]any{
		mention(1, fresh(600), "@me old mention"), // outside the 2h window
		mention(2, fresh(5), "what do you think, @Me?"),
		mention(3, fresh(5), "cc @meadow and me@example.com"), // not me
		mention(4, fresh(5), "note to self @me", "me"),        // my own mention counts too
	}
	s := liveState(t)
	p := h.poller("lookback_hours: 2")
	h.poll(p, s)
	r.Len(h.launches, 1)
	r.Equal("@me mentioned: https://x/c2 https://x/c4", h.launches[0].trigger)
	r.Equal([]string{"https://x/c2", "https://x/c4"}, h.launches[0].scope)
	r.Equal([]int64{2, 4}, ids(h.launches[0].gated))
	r.Equal([]string{"comment:2", "comment:4"}, s.Mentions["o/r#9"])

	h.notifications[0]["updated_at"] = "t2" // same mention, next notification
	h.poll(p, s)
	r.Len(h.launches, 1)
}

func TestMentionInDescription(t *testing.T) {
	h := newHub(t)
	h.pr(9, "bob")
	h.prs["o/r#9"]["body"] = "Implements X. @me could you review?"
	h.prs["o/r#9"]["createdAt"] = fresh(10)
	h.prs["o/r#9"]["url"] = "https://github.com/o/r/pull/9"
	h.notify("n9", 9, "t1", "mention")
	s := liveState(t)
	h.poll(h.poller(""), s)
	require.Len(t, h.launches, 1)
	require.Equal(t, []string{"https://github.com/o/r/pull/9"}, h.launches[0].scope)
	require.Equal(t, []string{"description:0"}, s.Mentions["o/r#9"])
}

func TestMentionThatIsAHandledReplyDoesNotLaunchTwice(t *testing.T) {
	h := newHub(t)
	h.pr(7, "bob")
	h.notify("n7", 7, "t1")
	h.reviewComments["o/r#7"] = thread(fresh(5)) // reply id 11
	h.activity["o/r#7"] = []map[string]any{mention(11, fresh(5), "@me because")}
	h.poll(h.poller(""), liveState(t))
	require.Len(t, h.launches, 1)
	require.True(t, strings.HasPrefix(h.launches[0].trigger, "reply to my review comment(s)"))
}

func TestMentionsDisabledAndScopePR(t *testing.T) {
	h := newHub(t)
	h.pr(9, "bob")
	h.notify("n9", 9, "t1", "mention")
	h.activity["o/r#9"] = []map[string]any{mention(2, fresh(5), "@me?")}
	h.poll(h.poller("triggers: {mentions: {enabled: false}}"), liveState(t))
	require.Empty(t, h.launches)
	h.notifications[0]["updated_at"] = "t2"
	h.poll(h.poller("triggers: {mentions: {scope: pr}}"), liveState(t))
	require.Len(t, h.launches, 1)
	require.Nil(t, h.launches[0].scope)
}

func TestMentionByIgnoredAuthor(t *testing.T) {
	h := newHub(t)
	h.pr(9, "bob")
	h.notify("n9", 9, "t1", "mention")
	h.activity["o/r#9"] = []map[string]any{mention(2, fresh(5), "@me ping", "renovate[bot]")}
	h.poll(h.poller(`ignore_authors: ["*[bot]"]`), liveState(t))
	require.Empty(t, h.launches)
}

func TestKnownCandidateOnlyRechecksNewNotifications(t *testing.T) {
	h := newHub(t)
	h.pr(9, "bob")
	h.notify("n9", 9, "t1", "mention")
	h.activity["o/r#9"] = []map[string]any{mention(2, fresh(5), "@me?")}
	s := liveState(t)
	p := h.poller("")
	h.poll(p, s) // first sight: PR becomes a candidate, mention launches
	require.Len(t, h.launches, 1)
	h.activity["o/r#9"] = append(h.activity["o/r#9"], mention(3, fresh(1), "@me again"))
	h.poll(p, s) // same notification: no lookups, nothing new
	require.Len(t, h.launches, 1)
	h.notifications[0]["updated_at"] = "t2"
	h.poll(p, s)
	require.Len(t, h.launches, 2)
	require.Equal(t, "@me mentioned: https://x/c3", h.launches[1].trigger)
}

func TestWatchedMentions(t *testing.T) {
	for _, tc := range []struct {
		name, author, body, config string
		old, dryRun                bool
		want                       int
	}{
		{name: "self mention without notification", author: "ME", body: "@me check again", want: 1},
		{name: "other author", author: "bob", body: "@me check again", want: 1},
		{name: "ordinary self comment", author: "me", body: "checked again"},
		{name: "not my login", author: "me", body: "@meadow check again"},
		{name: "disabled", author: "me", body: "@me check again", config: "triggers: {mentions: {enabled: false}}"},
		{name: "ignored author", author: "bot", body: "@me check again", config: "ignore_authors: [bot]"},
		{name: "stale", author: "me", body: "@me check again", old: true},
		{name: "dry run", author: "me", body: "@me check again", dryRun: true, want: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHub(t)
			h.pr(5, "bob")
			h.eyes["o/r#5"] = new("comment")
			at := fresh(5)
			if tc.old {
				at = fresh(180)
			}
			h.activity["o/r#5"] = []map[string]any{mention(2, at, tc.body, tc.author)}
			fp := "stale"
			s := watchedState(t, new(fp))
			p := h.poller("lookback_hours: 2\n" + tc.config)
			p.DryRun = tc.dryRun
			h.poll(p, s)
			require.Len(t, h.launches, tc.want)
			if tc.want > 0 {
				require.Equal(t, "@me mentioned: https://x/c2", h.launches[0].trigger)
				require.Equal(t, []string{"https://x/c2"}, h.launches[0].scope)
				require.Equal(t, []int64{2}, ids(h.launches[0].gated))
			}
			if tc.dryRun {
				require.Empty(t, s.Mentions)
				require.Equal(t, fp, *s.Watched["o/r#5"].Fingerprint)
				require.Equal(t, "2026-01-01", s.Handled["o/r#5"])
				return
			}
			h.poll(p, s)
			require.Len(t, h.launches, tc.want, "same mention must not launch twice")
		})
	}
}

func TestWatchedMentionRetriesFailedLaunch(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob")
	h.eyes["o/r#5"] = new("comment")
	h.activity["o/r#5"] = []map[string]any{mention(2, fresh(5), "@me check again", "me")}
	s := watchedState(t, new("stale"))
	p := h.poller("triggers: {mentions: {check: false, scope: pr}}")
	h.launchOK = false
	h.poll(p, s)
	require.Len(t, h.launches, 1)
	require.Empty(t, s.Mentions)
	require.Equal(t, "stale", *s.Watched["o/r#5"].Fingerprint)
	require.Equal(t, "2026-01-01", s.Handled["o/r#5"])
	h.launchOK = true
	h.poll(p, s)
	require.Len(t, h.launches, 2)
	require.False(t, h.launches[1].hasGate)
	require.Nil(t, h.launches[1].scope)
	require.Equal(t, []string{"comment:2"}, s.Mentions["o/r#5"])
	h.poll(p, s)
	require.Len(t, h.launches, 2)
}

func TestCrewChecksOptInBeforeNotificationBacklog(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob")
	h.involved = []map[string]any{{"repository_url": "https://api.github.com/repos/o/r", "number": 5, "user": map[string]any{"login": "bob"}}}
	h.eyes["o/r#5"] = new("PR description")
	h.activity["o/r#5"] = []map[string]any{act(1, "2026-01-01", "bob", "")}
	p := h.poller("")
	p.OptInFirst = true
	original := p.GH.Run
	p.GH.Run = func(ctx context.Context, cmd proc.Cmd) (proc.Result, error) {
		if strings.Contains(strings.Join(cmd.Args, " "), "notifications?") {
			require.Len(t, h.launches, 1, "explicit opt-in must be processed before notifications")
		}
		return original(ctx, cmd)
	}
	h.poll(p, liveState(t))
	require.Len(t, h.launches, 1)
	require.Contains(t, h.launches[0].trigger, "opt-in")
}

// --- pushes to watched PRs ---------------------------------------------------

// pushed is o/r#5, watched at head h1 with its current activity judged, and
// pushed to: its head is now h2, a commit by author (nil: no GitHub account).
func (h *hub) pushed(author *string) *State {
	h.pr(5, "bob")
	h.head(5, "h2")
	h.eyes["o/r#5"] = new("PR description")
	h.commits["h2"] = author
	s := liveState(h.t)
	s.Watched["o/r#5"] = Watched{Repo: "o/r", PR: 5, Fingerprint: new(h.fingerprint("o/r#5")), Head: "h1"}
	s.Handled["o/r#5"] = "2026-01-01"
	return s
}

func TestWatchedPRPush(t *testing.T) {
	for _, tc := range []struct {
		name, config string
		author       *string
		head         string // current head; "": pushed to (h2)
		activity     bool   // someone else commented since the last judgement
		trigger      string // "": no launch
		gate         bool
	}{
		{name: "someone else pushed", author: new("bob"), trigger: "new commits pushed"},
		// the launch check judges comments; a push is always worth a review
		{name: "pushed, check on", config: "triggers: {opt_in: {on_change: {check: true}}}", author: new("bob"), trigger: "new commits pushed"},
		{name: "pushed and commented", author: new("bob"), activity: true, trigger: "review/discussion changed, new commits pushed"},
		{name: "commented only", author: new("bob"), head: "h1", activity: true, trigger: "review/discussion changed", gate: true},
		{name: "author without account", author: nil, trigger: "new commits pushed"},
		{name: "my own push", author: new("ME")},
		{name: "my own push, not ignored", config: "triggers: {opt_in: {on_change: {ignore_own_activity: false}}}", author: new("me"), trigger: "new commits pushed"},
		{name: "ignored author", config: `ignore_authors: ["*[bot]"]`, author: new("renovate[bot]")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := require.New(t)
			h := newHub(t)
			s := h.pushed(tc.author)
			if tc.head != "" {
				h.head(5, tc.head)
			}
			if tc.activity {
				h.activity["o/r#5"] = []map[string]any{act(1, "2026-01-02", "alice", "looks off")}
			}
			p := h.poller(tc.config)
			h.poll(p, s)
			want := cmp.Or(tc.head, "h2")
			if tc.trigger == "" {
				r.Empty(h.launches)
			} else {
				r.Len(h.launches, 1)
				r.Equal("review_change", h.launches[0].event)
				r.Equal(tc.trigger, h.launches[0].trigger)
				r.Equal(tc.gate, h.launches[0].hasGate)
			}
			// launched or skipped, this head and activity are judged
			r.Equal(want, s.Watched["o/r#5"].Head)
			r.Equal(h.fingerprint("o/r#5"), *s.Watched["o/r#5"].Fingerprint)
			r.Greater(s.Handled["o/r#5"], "2026-01-01")

			n := len(h.launches)
			h.poll(p, s)
			r.Len(h.launches, n, "the same push must not launch twice")
		})
	}
}

// Without the push's author the push waits for the next pass, but the
// activity is judged now, as if nothing had been pushed.
func TestFailedCommitAuthorLookupKeepsThePushPending(t *testing.T) {
	for _, tc := range []struct {
		name     string
		activity map[string]any
		trigger  string // first pass; "": no launch
		gated    []int64
	}{
		{name: "nothing new"},
		{name: "my own comment", activity: act(1, "2026-01-02", "me", "tested")},
		{name: "comment from someone else", activity: act(1, "2026-01-02", "alice", "looks off"), trigger: "review/discussion changed", gated: []int64{1}},
		{name: "mention", activity: mention(2, fresh(5), "@me have a look"), trigger: "@me mentioned: https://x/c2", gated: []int64{2}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := require.New(t)
			h := newHub(t)
			s := h.pushed(new("bob"))
			delete(h.commits, "h2")
			if tc.activity != nil {
				h.activity["o/r#5"] = []map[string]any{tc.activity}
			}
			p := h.poller("triggers: {opt_in: {on_change: {check: true}}}")
			h.poll(p, s)
			if tc.trigger == "" {
				r.Empty(h.launches)
			} else {
				r.Len(h.launches, 1)
				r.Equal(tc.trigger, h.launches[0].trigger)
				r.True(h.launches[0].hasGate)
				r.Equal(tc.gated, ids(h.launches[0].gated))
			}
			r.Equal("h1", s.Watched["o/r#5"].Head)
			r.Equal(h.fingerprint("o/r#5"), *s.Watched["o/r#5"].Fingerprint)
			r.Greater(s.Handled["o/r#5"], "2026-01-01")

			n := len(h.launches)
			h.commits["h2"] = new("bob")
			h.poll(p, s)
			r.Len(h.launches, n+1, "only the push, nothing judged before")
			r.Equal("new commits pushed", h.launches[n].trigger)
			r.False(h.launches[n].hasGate)
			r.Equal("h2", s.Watched["o/r#5"].Head)
		})
	}
}

// Handled is when the activity was read: a comment written while the pass
// ran, too late to be read, is new to the next pass.
func TestCommentDuringThePassIsNewNextTime(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	h.pr(5, "bob")
	h.eyes["o/r#5"] = new("PR description")
	h.activity["o/r#5"] = []map[string]any{act(1, "2026-01-02T00:00:00Z", "alice", "first")}
	s := watchedState(t, new("stale"))
	h.clock = time.Date(2026, 3, 1, 0, 0, 0, 0, time.UTC)
	read := h.clock
	h.slowReads = true
	p := h.poller("")
	p.Now = func() time.Time { return h.clock }
	h.poll(p, s)
	r.Len(h.launches, 1)
	r.Equal(iso(read), s.Handled["o/r#5"])

	// written half way through the slow read, so the pass didn't see it
	h.activity["o/r#5"] = append(h.activity["o/r#5"], act(2, iso(read.Add(30*time.Minute)), "alice", "second"))
	h.poll(p, s)
	r.Len(h.launches, 2)
	r.Equal([]int64{2}, ids(h.launches[1].gated))
}

func TestRefusedPushLaunchRetries(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	s := h.pushed(new("bob"))
	h.launchOK = false
	p := h.poller("")
	h.poll(p, s)
	r.Len(h.launches, 1)
	r.Equal("h1", s.Watched["o/r#5"].Head)

	h.launchOK = true
	h.poll(p, s)
	r.Len(h.launches, 2)
	r.Equal("new commits pushed", h.launches[1].trigger)
	r.Equal("h2", s.Watched["o/r#5"].Head)
}

// A watch from before heads were stored has none: its first pass records the
// head instead of relaunching every watched PR at once.
func TestWatchWithoutHeadRecordsItWithoutLaunching(t *testing.T) {
	for _, dryRun := range []bool{false, true} {
		t.Run(fmt.Sprintf("dry run %v", dryRun), func(t *testing.T) {
			r := require.New(t)
			h := newHub(t)
			s := h.pushed(new("bob"))
			s.Watched["o/r#5"] = Watched{Repo: "o/r", PR: 5, Fingerprint: s.Watched["o/r#5"].Fingerprint}
			p := h.poller("")
			p.DryRun = dryRun
			h.poll(p, s)
			r.Empty(h.launches)
			if dryRun {
				r.Empty(s.Watched["o/r#5"].Head)
				return
			}
			r.Equal("h2", s.Watched["o/r#5"].Head)
			h.poll(p, s)
			r.Empty(h.launches)
		})
	}
}

func TestMentionDoesNotSwallowAPush(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	s := h.pushed(new("bob"))
	h.activity["o/r#5"] = []map[string]any{mention(2, fresh(5), "@me pushed a fix")}
	h.poll(h.poller(""), s)
	r.Len(h.launches, 2)
	r.Equal("@me mentioned: https://x/c2", h.launches[0].trigger)
	r.True(strings.HasSuffix(h.launches[1].trigger, "new commits pushed"), h.launches[1].trigger)
	r.False(h.launches[1].hasGate)
	r.Equal("h2", s.Watched["o/r#5"].Head)
}

// --- finding reactions nobody notified about ----------------------------------

// reactedNode is a search result: repo#n by author, with my reactions on its
// description.
func reactedNode(repo string, n int, author string, reactions ...string) map[string]any {
	groups := []any{map[string]any{"content": "HEART", "viewerHasReacted": false}}
	for _, x := range reactions {
		groups = append(groups, map[string]any{"content": x, "viewerHasReacted": true})
	}
	return map[string]any{"number": n, "repository": map[string]any{"nameWithOwner": repo},
		"author": map[string]any{"login": author}, "reactionGroups": groups}
}

func (h *hub) include(p *Poller, globs ...string) {
	g, err := config.RepoGlobs(globs)
	require.NoError(h.t, err)
	p.Include = g
}

func TestReactionOnUninvolvedPRIsFound(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	h.pr(7, "bob")
	h.head(7, "h1")
	h.eyes["o/r#7"] = new("PR description")
	h.reacted["repo:o/r"] = []map[string]any{reactedNode("o/r", 7, "bob", "EYES")}
	s := liveState(t)
	p := h.poller("")
	h.include(p, "o/r")
	h.poll(p, s)
	r.Len(h.launches, 1)
	r.Equal("o/r#7", h.launches[0].key)
	r.Equal("opt_in", h.launches[0].event)
	r.Equal("👀 opt-in (on PR description)", h.launches[0].trigger)
	r.False(h.launches[0].hasGate)
	r.Equal("h1", s.Watched["o/r#7"].Head)
}

func TestReactionSearchScopes(t *testing.T) {
	for _, tc := range []struct {
		name, config string
		include      []string
		want         []string
	}{
		{name: "no include globs", want: nil},
		{name: "repos and owners", include: []string{"o/r", "x/*"}, want: []string{"repo:o/r", "user:x"}},
		{name: "other glob shapes", include: []string{"o/r-*", "*/r", "o*/*", "*"}, want: nil},
		// the repo's own rule rejects the hits
		{name: "reaction not on descriptions", config: "triggers: {opt_in: {where: [comment]}}", include: []string{"o/r"}, want: []string{"repo:o/r"}},
		{name: "opt-in off", config: "triggers: {opt_in: {enabled: false}}", include: []string{"o/r"}, want: nil},
		// the hits carry their reactions: one search per scope, whatever the reactions in use
		{name: "two reactions in use", config: "overrides: [{match: [{repo: x/*}], triggers: {opt_in: {reaction: rocket}}}]",
			include: []string{"o/r", "x/*"}, want: []string{"repo:o/r", "user:x"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newHub(t)
			p := h.poller(tc.config)
			if tc.include != nil {
				h.include(p, tc.include...)
			}
			h.poll(p, liveState(t))
			var got []string
			for _, q := range h.searches {
				got = append(got, searchQ.FindStringSubmatch(q)[1])
			}
			require.ElementsMatch(t, tc.want, got)
		})
	}
}

// Only PRs of others, in repos where my reaction there opts in, become
// candidates. Each one leaking through would launch: its reaction is there.
func TestFoundReactionsAreFiltered(t *testing.T) {
	r := require.New(t)
	h := newHub(t)
	for _, k := range []struct {
		repo   string
		n      int
		author string
	}{{"o/r", 5, "bob"}, {"o/r", 6, "me"}, {"o/r", 7, "bob"}, {"o/ex", 1, "bob"}, {"o/off", 2, "bob"}, {"o/rk", 3, "bob"}, {"o/rk", 4, "bob"}, {"o/rk", 9, "bob"}, {"o/cm", 8, "bob"}} {
		h.prIn(k.repo, k.n, k.author)
		h.eyes[fmt.Sprintf("%s#%d", k.repo, k.n)] = new("PR description")
	}
	h.reacted["user:o"] = []map[string]any{
		reactedNode("o/r", 5, "bob", "EYES"),  // already watched
		reactedNode("o/r", 6, "me", "EYES"),   // mine
		reactedNode("o/r", 7, "bob", "EYES"),  // found
		reactedNode("o/ex", 1, "bob", "EYES"), // excluded repo
		reactedNode("o/off", 2, "bob", "EYES"),
		reactedNode("o/rk", 3, "bob", "EYES"),           // o/rk opts in with 🚀
		reactedNode("o/rk", 4, "bob", "ROCKET"),         // found
		reactedNode("o/rk", 9, "bob", "EYES", "ROCKET"), // found
		reactedNode("o/cm", 8, "bob", "EYES"),           // o/cm opts in on comments only
	}
	s := watchedState(t, new(h.fingerprint("o/r#5")))
	p := h.poller(`overrides:
  - {match: [{repo: o/off}], triggers: {opt_in: {enabled: false}}}
  - {match: [{repo: o/rk}], triggers: {opt_in: {reaction: rocket}}}
  - {match: [{repo: o/cm}], triggers: {opt_in: {where: [comment]}}}`)
	h.include(p, "o/*")
	ex, err := config.RepoGlobs([]string{"o/ex"})
	r.NoError(err)
	p.Exclude = ex
	h.poll(p, s)
	var got []string
	for _, l := range h.launches {
		got = append(got, l.key+" "+l.trigger)
	}
	r.ElementsMatch([]string{"o/r#7 👀 opt-in (on PR description)", "o/rk#4 🚀 opt-in (on PR description)", "o/rk#9 🚀 opt-in (on PR description)"}, got)
	for _, k := range []string{"o/r#6", "o/ex#1", "o/off#2", "o/rk#3", "o/cm#8"} {
		r.NotContains(s.Candidates, k)
	}
}

func TestFailingReactionSearchIsNotFatal(t *testing.T) {
	h := newHub(t)
	h.pr(5, "bob")
	h.pr(7, "bob")
	h.involved = []map[string]any{{"repository_url": "https://api.github.com/repos/o/r", "number": 5, "user": map[string]any{"login": "bob"}}}
	h.eyes["o/r#5"] = new("PR description")
	h.eyes["o/r#7"] = new("PR description")
	h.prIn("o/y", 3, "bob")
	h.eyes["o/y#3"] = new("PR description")
	h.reactedFails["repo:o/x"] = true
	h.reactedFailsP2["repo:o/y"] = true // the hits of its first page still count
	h.reacted["repo:o/y"] = []map[string]any{reactedNode("o/y", 3, "bob", "EYES")}
	h.reacted["repo:o/r"] = []map[string]any{reactedNode("o/r", 7, "bob", "EYES")}
	p := h.poller("")
	h.include(p, "o/x", "o/y", "o/r")
	h.poll(p, liveState(t))
	var got []string
	for _, l := range h.launches {
		got = append(got, l.key)
	}
	require.ElementsMatch(t, []string{"o/r#5", "o/r#7", "o/y#3"}, got)
}
