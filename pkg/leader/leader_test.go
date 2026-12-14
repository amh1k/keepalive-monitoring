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

// lockHolders returns the backend pids that hold (granted) or wait for (not granted) the key.
func lockHolders(t *testing.T, pool *pgxpool.Pool, key int64, granted bool) []int32 {
	t.Helper()
	rows, err := pool.Query(context.Background(), `
		SELECT pid FROM pg_locks
		WHERE locktype = 'advisory' AND classid = 0 AND objid::bigint = $1 AND objsubid = 1 AND granted = $2`,
		key, granted)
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

	holders := lockHolders(t, pool, key, true)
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
	if n := len(lockHolders(t, pool, key, true)); n != 1 {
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
		return len(lockHolders(t, pool, key, true)) == 0
	})
}

// Stopping a standby that is waiting for the lock removes it from Postgres's queue too, so it
// can't grab the lock later as a zombie.
func TestCancelWhileWaitingLeavesNoWaiter(t *testing.T) {
	url := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()
	a := leader.New(url, key, testOptions())
	runElector(t, a, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "a becomes leader", a.IsLeader)

	b := leader.New(url, key, testOptions())
	stopB := runElector(t, b, func(ctx context.Context) { t.Error("b led while a held the lock"); <-ctx.Done() })
	eventually(t, 5*time.Second, "b waits for the lock", func() bool { return len(lockHolders(t, pool, key, false)) == 1 })

	if err := stopB(); !errors.Is(err, context.Canceled) {
		t.Errorf("Run returned %v, want context.Canceled", err)
	}
	eventually(t, time.Second, "b's wait removed from Postgres", func() bool {
		return len(lockHolders(t, pool, key, false)) == 0
	})
	if !a.IsLeader() || len(lockHolders(t, pool, key, true)) != 1 {
		t.Error("the leader was disturbed by the standby stopping")
	}
}

// A standby that crashes while waiting (kill -9, OOM) runs no cleanup code. Postgres must still
// drop its wait, or the dead waiter would be granted the lock later and hold it until Postgres
// noticed. The waiter runs in a child process (this test binary) that is killed for real.
func TestCrashedWaiterLeavesTheQueue(t *testing.T) {
	url := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()
	a := leader.New(url, key, testOptions())
	runElector(t, a, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "a becomes leader", a.IsLeader)

	cmd := startChildElector(t, key)
	eventually(t, 10*time.Second, "the child waits for the lock", func() bool { return len(lockHolders(t, pool, key, false)) == 1 })

	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	eventually(t, 3*time.Second, "the crashed waiter dropped from Postgres's queue", func() bool {
		return len(lockHolders(t, pool, key, false)) == 0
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
	eventually(t, 10*time.Second, "the child becomes leader", func() bool { return len(lockHolders(t, pool, key, true)) == 1 })
	frozen := lockHolders(t, pool, key, true)[0]

	b := leader.New(url, key, testOptions())
	runElector(t, b, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "b waits for the lock", func() bool { return len(lockHolders(t, pool, key, false)) == 1 })

	if err := cmd.Process.Signal(syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	eventually(t, 3*time.Second, "the frozen leader's lock released and b leading", func() bool {
		holders := lockHolders(t, pool, key, true)
		return b.IsLeader() && len(holders) == 1 && holders[0] != frozen
	})
}

// A statement_timeout or lock_timeout set for the role, the database or in the connection string
// would end the standby's wait for the lock every few seconds; the lock connection overrides them.
func TestInheritedTimeoutsDontEndTheWait(t *testing.T) {
	dbURL := dbtest.URL(t)
	pool := dbtest.Pool(t)
	key := testKey()
	a := leader.New(dbURL, key, testOptions())
	runElector(t, a, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "a becomes leader", a.IsLeader)

	// The options parameter needs "=" escaped and spaces as %20 (pgx doesn't read "+" as a space).
	options := strings.ReplaceAll(url.QueryEscape("-c statement_timeout=300ms -c lock_timeout=300ms"), "+", "%20")
	withTimeouts := dbURL + "&options=" + options
	b := leader.New(withTimeouts, key, testOptions())
	runElector(t, b, func(ctx context.Context) { <-ctx.Done() })
	eventually(t, 5*time.Second, "b waits for the lock", func() bool { return len(lockHolders(t, pool, key, false)) == 1 })
	waiter := lockHolders(t, pool, key, false)[0]

	time.Sleep(1500 * time.Millisecond)
	if now := lockHolders(t, pool, key, false); len(now) != 1 || now[0] != waiter {
		t.Errorf("b's wait was interrupted: waiters %v, want still [%d]", now, waiter)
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
	_ = leader.New(dbtest.URL(t), key, testOptions()).Run(context.Background(), func(ctx context.Context) { <-ctx.Done() })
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
