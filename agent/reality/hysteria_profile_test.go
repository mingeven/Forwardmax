package reality

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestNativeHysteriaFixedTCP(t *testing.T) {
	bin := os.Getenv("FORWARDMAX_TEST_HYSTERIA")
	if bin == "" {
		t.Skip("set FORWARDMAX_TEST_HYSTERIA")
	}
	if !verifiedBinary(bin, hysteriaDigest()) {
		t.Fatal("expected pinned Hysteria runtime")
	}
	ctx, stop := context.WithTimeout(context.Background(), 25*time.Second)
	t.Cleanup(stop)
	dir := t.TempDir()
	host := "quic.fixture.example"
	bundle, cert := testHysteriaCertificate(t, ctx, dir, host)

	httpTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ip, _, _ := net.SplitHostPort(r.RemoteAddr)
		_, _ = fmt.Fprint(w, "landing="+ip)
	}))
	t.Cleanup(httpTarget.Close)
	link, err := newRelay(ctx, fixtureSpec(t), filepath.Join(dir, "traffic.json"))
	if err != nil {
		t.Fatal(err)
	}
	link.target = httpTarget.Listener.Addr().String()
	t.Cleanup(func() { stop(); <-link.closed })

	port := udpFixturePort(t)

	start := func(mode, name string, profile object) {
		path := filepath.Join(dir, name+".json")
		if err := saveJSON(path, profile); err != nil {
			t.Fatal(err)
		}
		runCtx, cancel := context.WithCancel(ctx)
		cmd := exec.CommandContext(runCtx, bin, mode, "-c", path, "--disable-update-check", "-l", "error")
		if err := cmd.Start(); err != nil {
			cancel()
			t.Fatal(err)
		}
		t.Cleanup(func() {
			cancel()
			_ = cmd.Wait()
			if u, ok := cmd.ProcessState.SysUsage().(*syscall.Rusage); ok && name == "server" {
				t.Logf("server maxRSSKiB=%d cpuMs=%.2f", u.Maxrss, float64(u.Utime.Nano()+u.Stime.Nano())/1e6)
			}
		})
	}
	password, local := newSecret(), newSecret()
	start("server", "server", hysteriaServerProfile(port, "127.0.0.1", bundle, password, link))
	clientPort := freePort(t)
	start("client", "client", hysteriaClientProfile(port, "127.0.0.1", host, password, clientPort, local, cert))
	request := func(proxyPort int, dst string) ([]byte, error) {
		return exec.CommandContext(ctx, "curl", "-q", "-4fsS", "--noproxy", "", "--max-time", "2", "--socks5-hostname",
			"127.0.0.1:"+strconv.Itoa(proxyPort), "--proxy-user", "forwardmax:"+local, "http://"+dst+"/").Output()
	}
	var output []byte
	for i := 0; i < 30; i++ {
		output, err = request(clientPort, link.request)
		if err == nil {
			break
		}
		var exit *exec.ExitError
		if !errors.As(err, &exit) || exit.ExitCode() != 7 {
			t.Fatalf("native QUIC request failed: %v", err)
		}
		time.Sleep(100 * time.Millisecond)
	}
	if strings.TrimSpace(string(output)) != "landing=127.0.0.1" {
		t.Fatalf("no authorized IPv4 TCP response: %v", err)
	}
	for _, target := range []string{"11.77.55.81:8082", "11.77.55.82:8081", "169.254.169.254:80", "127.0.0.1:8081", "[::1]:8081", "unknown.fixture.invalid:8081"} {
		if _, err := request(clientPort, target); err == nil {
			t.Errorf("request unexpectedly passed: %s", target)
		}
	}
	badPort := freePort(t)
	start("client", "invalid", hysteriaClientProfile(port, "127.0.0.1", host, newSecret(), badPort, local, cert))
	time.Sleep(500 * time.Millisecond)
	if _, err := request(badPort, link.request); err == nil {
		t.Fatal("unauthenticated client reached landing")
	}
	sample := link.snapshot(time.Now(), false)
	if sample.In == 0 || sample.Out == 0 {
		t.Fatal("missing fixed-relay counters")
	}
	t.Logf("actual QUIC authentication, IPv4 fixed TCP, rejected requests and independent counters %d/%d", sample.In, sample.Out)
}

func testHysteriaCertificate(t *testing.T, ctx context.Context, dir, host string) (string, string) {
	t.Helper()
	key, cert := filepath.Join(dir, "tls.key"), filepath.Join(dir, "tls.crt")
	if err := exec.CommandContext(ctx, "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
		"-days", "1", "-subj", "/CN="+host, "-addext", "subjectAltName=DNS:"+host, "-keyout", key, "-out", cert).Run(); err != nil {
		t.Fatal(err)
	}
	certBytes, _ := os.ReadFile(cert)
	keyBytes, _ := os.ReadFile(key)
	bundle := filepath.Join(dir, "tls.pem")
	if err := os.WriteFile(bundle, append(certBytes, keyBytes...), 0600); err != nil {
		t.Fatal(err)
	}

	return bundle, cert
}
func udpFixturePort(t *testing.T) int {
	t.Helper()
	udp, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	defer udp.Close()
	return udp.LocalAddr().(*net.UDPAddr).Port
}
