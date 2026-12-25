package dbtest

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"os"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

// RedisURLEnv names the variable holding the test Redis URL.
const RedisURLEnv = "KA_TEST_REDIS_URL"

// RedisURL returns the test Redis URL, skipping or failing t like URL does.
func RedisURL(t testing.TB) string {
	t.Helper()
	url := os.Getenv(RedisURLEnv)
	if url != "" {
		return url
	}
	if os.Getenv(RequireEnv) == "1" {
		t.Fatalf("%s is not set but %s=1: Redis tests must run", RedisURLEnv, RequireEnv)
	}
	t.Skipf("%s is not set; skipping Redis test", RedisURLEnv)
	return ""
}

// Redis opens a client to the test Redis and closes it when the test ends.
func Redis(t *testing.T) *redis.Client {
	t.Helper()
	opts, err := redis.ParseURL(RedisURL(t))
	if err != nil {
		t.Fatalf("parse %s: %v", RedisURLEnv, err)
	}
	rdb := redis.NewClient(opts)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := rdb.Ping(ctx).Err(); err != nil {
		_ = rdb.Close()
		t.Fatalf("connect to test Redis: %v", err)
	}
	t.Cleanup(func() { _ = rdb.Close() })
	return rdb
}

// Key returns a Redis key unique to this test, "ka:test:<random>:<name>", and deletes it when
// the test ends.
func Key(t *testing.T, name string) string {
	t.Helper()
	var b [8]byte
	_, _ = rand.Read(b[:])
	key := "ka:test:" + hex.EncodeToString(b[:]) + ":" + name
	t.Cleanup(func() {
		opts, err := redis.ParseURL(RedisURL(t))
		if err != nil {
			return
		}
		rdb := redis.NewClient(opts)
		defer rdb.Close()
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_ = rdb.Del(ctx, key).Err()
	})
	return key
}
