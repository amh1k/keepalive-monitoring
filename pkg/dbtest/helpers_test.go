package dbtest

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

func TestProxyCutAndRestore(t *testing.T) {
	rdb := Redis(t)
	proxy := NewProxy(t, rdb.Options().Addr)
	opts := *rdb.Options()
	opts.Addr = proxy.Addr()
	opts.MaxRetries = -1
	opts.DialTimeout = time.Second
	opts.ReadTimeout = time.Second
	via := redis.NewClient(&opts)
	t.Cleanup(func() { _ = via.Close() })
	ctx := context.Background()
	key := Key(t, "proxy")

	if err := via.Set(ctx, key, "1", 0).Err(); err != nil {
		t.Fatalf("before Cut: %v", err)
	}
	proxy.Cut()
	if err := via.Get(ctx, key).Err(); err == nil {
		t.Fatal("Redis still answered after Cut")
	}
	proxy.Restore()
	if got, err := via.Get(ctx, key).Result(); err != nil || got != "1" {
		t.Fatalf("after Restore: %q, %v", got, err)
	}
}

func TestKeyIsUniqueAndNamed(t *testing.T) {
	a, b := Key(t, "x"), Key(t, "x")
	if a == b || !strings.HasPrefix(a, "ka:test:") || !strings.HasSuffix(a, ":x") {
		t.Fatalf("keys %q %q", a, b)
	}
}

func TestPoolAsRunsAsTheRole(t *testing.T) {
	pool := PoolAs(t, "ka_scheduler")
	var role string
	if err := pool.QueryRow(context.Background(), "SELECT current_user").Scan(&role); err != nil {
		t.Fatal(err)
	}
	if role != "ka_scheduler" {
		t.Fatalf("current_user = %q, want ka_scheduler", role)
	}
}
