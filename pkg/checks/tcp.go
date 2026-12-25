package checks

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"

	"github.com/amh1k/keepalive-monitoring/pkg/kapb"
)

// TCP checks that a connection to the target (host:port) opens in time. It closes the
// connection at once and never writes to it or reads from it.
func TCP(ctx context.Context, spec *kapb.CheckSpec, opts Options) *kapb.CheckResult {
	r, ctx, cancel := newRun(ctx, spec, opts)
	defer cancel()
	res := &kapb.CheckResult{}

	host, port, err := splitTarget(spec.GetTarget(), "")
	if err != nil {
		return r.fail(res, UnknownError, err.Error())
	}
	conn, err := r.dial(ctx, "tcp", net.JoinHostPort(host, port))
	if err != nil {
		return r.fail(res, classify(err, r.currentPhase()), err.Error())
	}
	defer conn.Close()
	res.Ok = true
	return r.finish(res)
}

// splitTarget splits host:port. A missing port becomes defaultPort, or an error if that is "".
func splitTarget(target, defaultPort string) (host, port string, err error) {
	if target == "" {
		return "", "", errors.New("target is empty")
	}
	host, port, err = net.SplitHostPort(target)
	var ae *net.AddrError
	if errors.As(err, &ae) && ae.Err == "missing port in address" {
		if defaultPort == "" {
			return "", "", fmt.Errorf("target %q has no port", target)
		}
		host, port, err = net.SplitHostPort(target + ":" + defaultPort)
	}
	if err != nil {
		return "", "", fmt.Errorf("target %q must be host:port, or [address]:port for IPv6", target)
	}
	if strings.TrimSuffix(host, ".") == "" {
		return "", "", fmt.Errorf("target %q has no host", target)
	}
	if n, perr := strconv.ParseUint(port, 10, 16); perr != nil || n == 0 {
		return "", "", fmt.Errorf("target %q needs a port from 1 to 65535", target)
	}
	return host, port, nil
}
