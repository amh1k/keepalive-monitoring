package main

import (
	"slices"
	"testing"
)

func TestMainReadsTheNewVariables(t *testing.T) {
	t.Setenv("KA_FAST_LANE_MONTHLY_CAP", "abc")
	if _, _, err := fastLaneEnv(); err == nil {
		t.Fatal("KA_FAST_LANE_MONTHLY_CAP=abc accepted")
	}
	t.Setenv("KA_FAST_LANE_MONTHLY_CAP", "250")
	t.Setenv("KA_POLITENESS_EXEMPT_HOSTS", " Target.Example.org ,x")
	limit, hosts, err := fastLaneEnv()
	if err != nil || limit != 250 || !slices.Equal(hosts, []string{"target.example.org", "x"}) {
		t.Fatalf("%d %v %v", limit, hosts, err)
	}
	t.Setenv("KA_FAST_LANE_MONTHLY_CAP", "")
	t.Setenv("KA_POLITENESS_EXEMPT_HOSTS", "")
	if limit, hosts, err := fastLaneEnv(); err != nil || limit != 0 || hosts != nil {
		t.Fatalf("defaults: %d %v %v", limit, hosts, err)
	}
}
