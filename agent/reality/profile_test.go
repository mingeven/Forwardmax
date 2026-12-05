package reality

import (
	"bufio"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
	"time"

	"golang.org/x/net/proxy"
)

func freePort(t *testing.T) int {
	t.Helper()
	ln, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return ln.Addr().(*net.TCPAddr).Port
}

func fixtureSpec(t *testing.T) Spec {
	t.Helper()
	private, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return Spec{
		ID: "78dfe82656ee1c43e95c4566cd620c74", Revision: 1, State: "enabled", HostIP: "11.77.55.80", Port: freePort(t),
		TargetIP: "11.77.55.81", TargetPort: 8081, CoverIP: "11.77.55.82", ServerName: "example.com",
		UUID: "fd920335-a7d9-4370-9e4c-a6910fe10f0a", ShortID: "24311becc65dce38",
		PrivateKey: base64.RawURLEncoding.EncodeToString(private.Bytes()),
	}
}

func TestSpecPublicIPv4(t *testing.T) {
	s := fixtureSpec(t)
	if !s.valid() {
		t.Fatal("valid spec rejected")
	}
	for _, bad := range []string{s.HostIP, "127.0.0.1", "169.254.169.254", "::1", "::ffff:11.77.55.81", "10.20.30.40", "192.0.2.22", "168.63.129.16", "example.com"} {
		badSpec := s
		badSpec.TargetIP = bad
		if badSpec.valid() {
			t.Errorf("unsafe target accepted: %s", bad)
		}
	}
}

func TestNativeRealityFixedTarget(t *testing.T) {
	binary := os.Getenv("FORWARDMAX_TEST_XRAY")
	if binary == "" {
		t.Skip("set FORWARDMAX_TEST_XRAY to verified Xray")
	}
	if !verifiedBinary(binary, componentDigest()) {
		t.Fatal("expected exact pinned native Xray binary")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 50*time.Second)
	defer cancel()
	cover := startCover(t, ctx)
	landing, err := net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer landing.Close()
	go func() {
		for {
			conn, err := landing.Accept()
			if err != nil {
				return
			}
			go func() { defer conn.Close(); _, _ = io.Copy(conn, conn) }()
		}
	}()
	setup := func(name string) (Spec, *relay, int, string, context.CancelFunc) {
		t.Helper()
		ruleCtx, stop := context.WithCancel(ctx)
		dir := t.TempDir()
		s := fixtureSpec(t)
		s.ServerName = "cover.fixture.example"
		r, err := newRelay(ruleCtx, s, filepath.Join(dir, "traffic.json"))
		if err != nil {
			t.Fatal(err)
		}
		// The requested public tuple is never dialed in this test. Only the
		// controlled loopback echo service is reachable through the fixture.
		r.target = landing.Addr().String()
		var done []chan struct{}
		start := func(filename string, profile object) {
			t.Helper()
			config := filepath.Join(dir, filename)
			if err := saveJSON(config, profile); err != nil {
				t.Fatal(err)
			}
			cmd := xrayCommand(ruleCtx, binary, config)
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			exited := make(chan struct{})
			done = append(done, exited)
			go func() {
				_ = cmd.Wait()
				if cmd.ProcessState != nil {
					if usage, ok := cmd.ProcessState.SysUsage().(*syscall.Rusage); ok {
						t.Logf("%s %s maxRSSKiB=%d userCPUms=%.2f sysCPUms=%.2f", name, filename, usage.Maxrss,
							float64(usage.Utime.Nano())/1e6, float64(usage.Stime.Nano())/1e6)
					}
				}
				close(exited)
			}()
			t.Logf("%s %s native Xray pid=%d", name, filename, cmd.Process.Pid)
		}
		start("server.json", serverProfile(s, "127.0.0.1", cover,
			r.listener.Addr().(*net.TCPAddr).Port, r.secret))
		if !waitTCPListener(ruleCtx, net.JoinHostPort("127.0.0.1", strconv.Itoa(s.Port))) {
			t.Fatal("native IPv4 listener not observed")
		}
		if err := probe(ruleCtx, binary, dir, "127.0.0.1", s, r); err != nil {
			t.Fatalf("%s managed readiness probe: %v", name, err)
		}
		if !r.matched.Load() {
			t.Fatal("the compatible client did not reach the authenticated fixed-target relay")
		}
		port, secret := freePort(t), newSecret()
		start("client.json", clientProfile(s, "127.0.0.1", port, secret))
		cleanup := func() {
			stop()
			for _, exited := range done {
				<-exited
			}
			<-r.closed
		}
		t.Cleanup(cleanup)
		return s, r, port, secret, cleanup
	}

	dial := func(port int, secret, target string) (net.Conn, error) {
		dialer, err := proxy.SOCKS5("tcp4", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)),
			&proxy.Auth{User: "forwardmax", Password: secret}, &net.Dialer{})
		if err != nil {
			return nil, err
		}
		probe, stop := context.WithTimeout(ctx, 3*time.Second)
		defer stop()
		for {
			conn, err := dialer.(proxy.ContextDialer).DialContext(probe, "tcp", target)
			if err == nil {
				_ = conn.SetDeadline(time.Now().Add(3 * time.Second))
				return conn, nil
			}
			select {
			case <-probe.Done():
				return nil, err
			case <-time.After(30 * time.Millisecond):
			}
		}
	}
	echo := func(conn net.Conn, payload string, timeout time.Duration) error {
		_ = conn.SetDeadline(time.Now().Add(timeout))
		if _, err := io.WriteString(conn, payload); err != nil {
			return err
		}
		read := make([]byte, len(payload))
		if _, err := io.ReadFull(conn, read); err != nil {
			return err
		}
		if string(read) != payload {
			return fmt.Errorf("unexpected bytes")
		}
		return nil
	}
	_, first, port, secret, _ := setup("primary")
	conn, err := dial(port, secret, first.request)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := echo(conn, "alpha", 12*time.Second); err != nil {
		t.Fatal(err)
	}
	_, second, secondPort, secondSecret, stopSecond := setup("secondary")
	secondConn, err := dial(secondPort, secondSecret, second.request)
	if err != nil {
		t.Fatal(err)
	}
	if err := echo(secondConn, "independent", 12*time.Second); err != nil {
		t.Fatal(err)
	}
	secondConn.Close()
	history := second.snapshot(time.Now().Add(2*time.Second), false)
	if history.In != 11 || history.Out != 11 || history.Today != 22 || history.ThisMonth != 22 {
		t.Fatal("secondary counters must reflect the single relay boundary")
	}
	stopSecond()
	if err := echo(conn, "omega", 3*time.Second); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(8 * time.Second)
	for first.active.Load() != 1 && time.Now().Before(deadline) {
		time.Sleep(25 * time.Millisecond)
	}
	sample := first.snapshot(time.Now(), false)
	if sample.In != 10 || sample.Out != 10 || sample.Today != 20 || sample.ThisMonth != 20 || sample.Connection != 1 {
		t.Fatalf("unexpected primary counters: %+v", sample)
	}
	for _, invalid := range []string{"11.77.55.81:8082", "11.77.55.79:8081", "localhost:8081", "127.0.0.1:8081", "169.254.169.254:8081", "[::1]:8081"} {
		bad, err := dial(port, secret, invalid)
		if err != nil {
			continue
		}
		err = echo(bad, "blocked", time.Second)
		bad.Close()
		if err == nil {
			t.Errorf("unexpected successful target %s", invalid)
		}
	}
	t.Log("exact destination, isolated counters, and unrelated connection continuity verified")
}

func startCover(t *testing.T, ctx context.Context) string {
	t.Helper()
	dir := t.TempDir()
	key, certificate := filepath.Join(dir, "cover.key"), filepath.Join(dir, "cover.crt")
	if err := exec.CommandContext(ctx, "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
		"-subj", "/CN=cover.fixture.example", "-addext", "subjectAltName=DNS:cover.fixture.example",
		"-keyout", key, "-out", certificate).Run(); err != nil {
		t.Fatal(err)
	}
	code := `
 const { createSecureServer } = require("node:http2");
 const { readFileSync } = require("node:fs");
 const cover = createSecureServer({
   key: readFileSync(process.argv[1]), cert: readFileSync(process.argv[2]),
   minVersion: "TLSv1.3", ecdhCurve: "X25519", allowHTTP1: true
 }, (_request, response) => response.end("fixture"));
 cover.listen(0, "127.0.0.1", () => console.log(cover.address().port));
 `
	local, stop := context.WithCancel(ctx)
	cmd := exec.CommandContext(local, "node", "-e", code, key, certificate)
	output, err := cmd.StdoutPipe()
	if err != nil {
		stop()
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		stop()
		t.Fatal(err)
	}
	t.Cleanup(func() { stop(); _ = cmd.Wait() })
	port, err := bufio.NewReader(output).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	portNumber, err := strconv.Atoi(port[:len(port)-1])
	if err != nil {
		t.Fatal(err)
	}
	return net.JoinHostPort("127.0.0.1", strconv.Itoa(portNumber))
}

func TestRelayRateLimit(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	spec := fixtureSpec(t)
	spec.RateMbps = 0.2
	link, err := newRelay(ctx, spec, filepath.Join(t.TempDir(), "traffic.json"))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { cancel(); <-link.closed }()
	sender, source := net.Pipe()
	dest, receiver := net.Pipe()
	defer source.Close()
	defer dest.Close()
	payload := make([]byte, 16<<10)
	go func() { defer sender.Close(); _, _ = sender.Write(payload) }()
	done := make(chan error, 1)
	start := time.Now()
	go func() { defer dest.Close(); done <- link.copy(dest, source, link.inLimit, true) }()
	bytes, err := io.Copy(io.Discard, receiver)
	receiver.Close()
	if err != nil || bytes != int64(len(payload)) || <-done != nil {
		t.Fatal("rate-limited stream did not deliver all bytes")
	}
	elapsed := time.Since(start)
	if elapsed < 500*time.Millisecond {
		t.Fatalf("copy completed too quickly for the configured rate: %s", elapsed)
	}
	t.Logf("configured=0.2 Mbps payload=%d elapsed=%s", bytes, elapsed)
}
