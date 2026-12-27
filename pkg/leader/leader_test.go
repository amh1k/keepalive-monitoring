package leader_test

import (
	"context"
	"errors"
	"log/slog"
	"math/rand/v2"
	"net/url"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/amh1k/keepalive-monitoring/pkg/dbtest"
	"github.com/amh1k/keepalive-monitoring/pkg/leader"
)

// Each test uses its own random lock key, so parallel runs (and a dev scheduler using the real
// keys) never collide.
func testKey() int64 { return 9_000_000 + rand.Int64N(1_000_000) }

func testOptions() leader.Options {
	return leader.Options{
		CheckInterval: 200 * time.Millisecond,
		RetryDelay:    200 * time.Millisecond,
		Logger:        slog.New(slog.DiscardHandler),
	}
}

// lockHolders returns the backend pids that hold the key.
func lockHolders(t *testing.T, pool *pgxpool.Pool, key int64) []int32 {
	t.Helper()
	return pids(t, pool, `
		SELECT pid FROM pg_locks
		WHERE locktype = 'advisory' AND classid = 0 AND objid::bigint = $1 AND objsubid = 1 AND granted`, key)
}

// named adds an application name to the connection string, so that a test finds one elector's session.
func named(dbURL string, key int64, name string) (conn, app string) {
	app = "ka-test-" + strconv.FormatInt(key, 10) + "-" + name
	return dbURL + "&application_name=" + app, app
}

// sessions returns the backend pids of the elector with this application name.
func sessions(t *testing.T, pool *pgxpool.Pool, app string) []int32 {
	t.Helper()
	return pids(t, pool, `SELECT pid FROM pg_stat_activity WHERE application_name = $1`, app)
}

func pids(t *testing.T, pool *pgxpool.Pool, sql string, arg any) []int32 {
	t.Helper()
	rows, err := pool.Query(context.Background(), sql, arg)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var pids []int32
	for rows.Next() {
		var pid int32
		if err := rows.Scan(&pid); err != nil {
			t.Fatal(err)
		}
		pids = append(pids, pid)
	}
	return pids
}

// eventually polls cond every 20 ms until it holds or the timeout passes.
func eventually(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("not within %v: %s", timeout, what)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// runElector starts Run in the background and returns a function that stops it and returns
// Run's error.
func runElector(t *testing.T, e *leader.Elector, lead func(ctx context.Context)) (stop func() error) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- e.Run(ctx, lead) }()
	var once sync.Once
	var err error
	stop = func() error {
		once.Do(func() {
			cancel()
			select {
			case err = <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("Run didn't return within 5 s of cancel")
			}
		})
		return err
	}
	t.Cleanup(func() { _ = stop() })
	return stop
}

// Two replicas on one key: exactly one leads, and never two at the same time.
func TestSingleLeader(t *testing.T) {
	url := dbtest.URL(t)
	key := testKey()
	var started, running, maxRunning atomic.Int32
	lead := func(ctx context.Context) {
		started.Add(1)
		n := running.Add(1)
		for {
			m := maxRunning.Load()
			if n <= m || maxRunning.CompareAndSwap(m, n) {
				break
			}
		}
		<-ctx.Done()
		running.Add(-1)
	}
	a := leader.New(url, key, testOptions())
	b := leader.New(url, key, testOptions())
	runElector(t, a, lead)
	runElector(t, b, lead)

	time.Sleep(1500 * time.Millisecond)
	if started.Load() != 1 || maxRunning.Load() != 1 {
		t.Errorf("leaders started = %d, most at once = %d; want 1 and 1", started.Load(), maxRunning.Load())
	}
	if a.IsLeader() == b.IsLeader() {
		t.Errorf("IsLeader: a = %v, b = %v; want exactly one", a.IsLeader(), b.IsLeader())
	}
}

// When the leader's lock connection dies (e.g. the network to Postgres breaks), the leader stops
// working and the standby takes over, each within 2 s.
func TestFailoverWhenLeaderConnectionIsKilled(t *testing.T) {
	url := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()

	type replica struct {
		name    string
		leading chan struct{} // closed when this replica's lead starts
		stopped chan struct{} // closed when its lead context is cancelled
	}
	newReplica := func(name string) *replica {
		return &replica{name: name, leading: make(chan struct{}), stopped: make(chan struct{})}
	}
	replicas := []*replica{newReplica("a"), newReplica("b")}
	for _, r := range replicas {
		var once sync.Once
		runElector(t, leader.New(url, key, testOptions()), func(ctx context.Context) {
			once.Do(func() { close(r.leading) })
			<-ctx.Done()
			select {
			case <-r.stopped:
			default:
				close(r.stopped)
			}
		})
	}

	var first, second *replica
	select {
	case <-replicas[0].leading:
		first, second = replicas[0], replicas[1]
	case <-replicas[1].leading:
		first, second = replicas[1], replicas[0]
	case <-time.After(5 * time.Second):
		t.Fatal("no replica became leader within 5 s")
	}

	holders := lockHolders(t, pool, key)
	if len(holders) != 1 {
		t.Fatalf("lock holders = %v, want one", holders)
	}
	if _, err := pool.Exec(context.Background(), `SELECT pg_terminate_backend($1)`, holders[0]); err != nil {
		t.Fatal(err)
	}

	select {
	case <-first.stopped:
	case <-time.After(2 * time.Second):
		t.Fatalf("leader %s kept working for 2 s after losing its lock connection", first.name)
	}
	select {
	case <-second.leading:
	case <-time.After(2 * time.Second):
		t.Fatalf("standby %s didn't take over within 2 s", second.name)
	}
}

// Stopping a leader (deploy, shutdown) releases the lock at once, so the next replica doesn't wait.
func TestLockReleasedOnCancel(t *testing.T) {
	url := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()
	e := leader.New(url, key, testOptions())
	stop := runElector(t, e, func(ctx context.Context) { <-ctx.Done() })

	eventually(t, 5*time.Second, "becomes leader", e.IsLeader)
	if n := len(lockHolders(t, pool, key)); n != 1 {
		t.Fatalf("granted locks while leading = %d, want 1", n)
	}

	start := time.Now()
	if err := stop(); !errors.Is(err, context.Canceled) {
		t.Errorf("Run returned %v, want context.Canceled", err)
	}
	if e.IsLeader() {
		t.Error("still IsLeader after Run returned")
	}
	eventually(t, time.Second-time.Since(start), "lock released", func() bool {
		return len(lockHolders(t, pool, key)) == 0
	})
}

// Stopping a standby closes its session, so it can't take the lock later.
func TestStoppedStandbyLeavesNoSession(t *testing.T) {
	url := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()
	a := leader.New(url, key, testOptions())
	runElector(t, a, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "a becomes leader", a.IsLeader)

	conn, app := named(url, key, "b")
	stopB := runElector(t, leader.New(conn, key, testOptions()), func(ctx context.Context) { t.Error("b led while a held the lock"); <-ctx.Done() })
	eventually(t, 5*time.Second, "b stands by", func() bool { return len(sessions(t, pool, app)) == 1 })

	if err := stopB(); !errors.Is(err, context.Canceled) {
		t.Errorf("Run returned %v, want context.Canceled", err)
	}
	eventually(t, time.Second, "b's session closed", func() bool { return len(sessions(t, pool, app)) == 0 })
	if !a.IsLeader() || len(lockHolders(t, pool, key)) != 1 {
		t.Error("the leader was disturbed by the standby stopping")
	}
}

// A standby that crashes (kill -9, OOM) runs no cleanup code. Its session must end by itself. The standby runs in
// a child process (this test binary) that is killed for real.
func TestCrashedStandbyLeavesNoSession(t *testing.T) {
	url := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()
	a := leader.New(url, key, testOptions())
	runElector(t, a, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "a becomes leader", a.IsLeader)

	cmd := startChildElector(t, key)
	_, app := named(url, key, "child")
	eventually(t, 10*time.Second, "the child stands by", func() bool { return len(sessions(t, pool, app)) == 1 })

	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	eventually(t, 3*time.Second, "the crashed standby's session ended", func() bool { return len(sessions(t, pool, app)) == 0 })
}

// While a statement runs, its snapshot stops VACUUM from removing rows that died later, in every table. A standby
// waits for days, so it must not wait inside a statement: with pg_advisory_lock the tables and indexes that change
// each round grew until the next takeover.
func TestStandbyDoesNotHoldBackVacuum(t *testing.T) {
	url := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()
	a := leader.New(url, key, testOptions())
	runElector(t, a, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "a becomes leader", a.IsLeader)

	conn, app := named(url, key, "b")
	runElector(t, leader.New(conn, key, testOptions()), func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "b stands by", func() bool { return len(sessions(t, pool, app)) == 1 })
	time.Sleep(300 * time.Millisecond) // past its session settings and its first attempt

	var now int64
	for range 2 { // two transactions: a snapshot taken before the first is older than the second
		if err := pool.QueryRow(context.Background(), `SELECT pg_current_xact_id()::text::bigint`).Scan(&now); err != nil {
			t.Fatal(err)
		}
	}
	eventually(t, 2*time.Second, "no snapshot of b is older than this transaction", func() bool {
		var old int
		err := pool.QueryRow(context.Background(), `
			SELECT count(*) FROM pg_stat_activity
			WHERE application_name = $1 AND backend_xmin IS NOT NULL AND age(backend_xmin) > age(($2::text)::xid)`,
			app, strconv.FormatInt(now%(1<<32), 10)).Scan(&old)
		if err != nil {
			t.Fatal(err)
		}
		return old == 0
	})
}

// A leader whose process freezes (a paused container, a VM that stops answering, a network cut)
// leaves its connection open but silent, and a silent connection is not closed by Postgres until
// TCP keepalive gives up, about 2 hours later. Postgres must still release the lock within a few
// seconds, so the standby takes over. The frozen leader is a child process stopped with SIGSTOP.
func TestFrozenLeaderLosesTheLock(t *testing.T) {
	url := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()
	cmd := startChildElector(t, key)
	eventually(t, 10*time.Second, "the child becomes leader", func() bool { return len(lockHolders(t, pool, key)) == 1 })
	frozen := lockHolders(t, pool, key)[0]

	conn, app := named(url, key, "b")
	b := leader.New(conn, key, testOptions())
	runElector(t, b, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "b stands by", func() bool { return len(sessions(t, pool, app)) == 1 })

	if err := cmd.Process.Signal(syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	eventually(t, 3*time.Second, "the frozen leader's lock released and b leading", func() bool {
		holders := lockHolders(t, pool, key)
		return b.IsLeader() && len(holders) == 1 && holders[0] != frozen
	})
}

// An idle_session_timeout set for the role, the database or in the connection string would end the standby's session
// between two attempts, or the leader's between two checks; the lock connection overrides it.
func TestInheritedIdleTimeoutDoesntEndTheSession(t *testing.T) {
	dbURL := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()
	// The options parameter needs "=" escaped and spaces as %20 (pgx doesn't read "+" as a space).
	options := strings.ReplaceAll(url.QueryEscape("-c idle_session_timeout=40ms"), "+", "%20")
	connA, appA := named(dbURL+"&options="+options, key, "a")
	a := leader.New(connA, key, testOptions())
	runElector(t, a, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "a becomes leader", a.IsLeader)
	connB, appB := named(dbURL+"&options="+options, key, "b")
	runElector(t, leader.New(connB, key, testOptions()), func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "b stands by", func() bool { return len(sessions(t, pool, appB)) == 1 })

	for _, app := range []string{appA, appB} {
		before := sessions(t, pool, app)
		time.Sleep(1500 * time.Millisecond)
		if now := sessions(t, pool, app); len(before) != 1 || len(now) != 1 || now[0] != before[0] {
			t.Errorf("%s: sessions %v became %v, want the same one", app, before, now)
		}
	}
}

// startChildElector runs an elector for key in a child process (this test binary, running
// TestHelperElector), so a test can kill or freeze it for real. The child is killed at cleanup.
func startChildElector(t *testing.T, key int64) *exec.Cmd {
	t.Helper()
	cmd := exec.Command(os.Args[0], "-test.run=^TestHelperElector$")
	cmd.Env = append(os.Environ(), "KA_LEADER_HELPER_KEY="+strconv.FormatInt(key, 10))
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = cmd.Process.Kill() // also ends a stopped process
		_ = cmd.Wait()
	})
	return cmd
}

// Not a real test: the child process started by startChildElector. It campaigns, and leads when
// it wins, until it is killed.
func TestHelperElector(t *testing.T) {
	keyText := os.Getenv("KA_LEADER_HELPER_KEY")
	if keyText == "" {
		t.Skip("only runs as a child process of the tests above")
	}
	key, err := strconv.ParseInt(keyText, 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	conn, _ := named(dbtest.URL(t), key, "child")
	_ = leader.New(conn, key, testOptions()).Run(context.Background(), func(ctx context.Context) { <-ctx.Done() })
}

// If Postgres is unreachable, Run keeps retrying instead of giving up, and still stops on cancel.
func TestRetriesWhilePostgresIsUnreachable(t *testing.T) {
	e := leader.New("postgres://nobody@127.0.0.1:1/none?connect_timeout=1", testKey(), testOptions())
	stop := runElector(t, e, func(ctx context.Context) { t.Error("led without a database") })
	time.Sleep(500 * time.Millisecond)
	if e.IsLeader() {
		t.Error("IsLeader without a database")
	}
	if err := stop(); !errors.Is(err, context.Canceled) {
		t.Errorf("Run returned %v, want context.Canceled", err)
	}
}
