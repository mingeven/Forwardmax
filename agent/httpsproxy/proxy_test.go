package httpsproxy

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func makeCA(t *testing.T) (*x509.Certificate, *ecdsa.PrivateKey, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	issuer := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "isolated Forwardmax test CA"},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(90 * 24 * time.Hour), IsCA: true, BasicConstraintsValid: true,
		KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageCRLSign}
	der, err := x509.CreateCertificate(rand.Reader, issuer, issuer, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	issuer, err = x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(issuer)
	return issuer, key, roots
}

func makeBundle(t *testing.T, issuer *x509.Certificate, signingKey *ecdsa.PrivateKey, domain string, serial int64) []byte {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	cert := &x509.Certificate{SerialNumber: big.NewInt(serial), DNSNames: []string{domain},
		NotBefore: time.Now().Add(-time.Minute), NotAfter: time.Now().Add(60 * 24 * time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
	der, err := x509.CreateCertificate(rand.Reader, cert, issuer, key.Public(), signingKey)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return append(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: raw})...)
}

func TestTLSForwardHTTPAndHTTPS(t *testing.T) {
	const domain = "sg01.proxy.fixture.example"
	const username = "hello@世界"
	const password = "p@ss:word?#%+long"
	issuer, key, roots := makeCA(t)
	proxyCert, err := loadCertificate(makeBundle(t, issuer, key, domain, 2), domain, "production", roots)
	if err != nil {
		t.Fatal(err)
	}
	httpTarget := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Proxy-Authorization") != "" || r.Header.Get("X-Forwarded-For") != "" {
			t.Error("proxy leaked client authorization or forwarding headers")
		}
		w.Write([]byte("plain origin"))
	}))
	defer httpTarget.Close()
	httpsTarget := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Write([]byte("TLS origin"))
	}))
	targetCert, err := loadCertificate(makeBundle(t, issuer, key, "target.fixture.example", 3), "target.fixture.example", "production", roots)
	if err != nil {
		t.Fatal(err)
	}
	httpsTarget.TLS = &tls.Config{Certificates: []tls.Certificate{*targetCert}}
	httpsTarget.StartTLS()
	defer httpsTarget.Close()

	// Both destinations live on loopback in this fixture. Production uses the
	// verified numeric public IPv4 dialer, which is exercised separately.
	var connections atomic.Int32
	dial := func(ctx context.Context, network, address string) (net.Conn, error) {
		connections.Add(1)
		if address != httpTarget.Listener.Addr().String() && address != httpsTarget.Listener.Addr().String() {
			if strings.HasPrefix(address, "target.fixture.example:") {
				address = httpsTarget.Listener.Addr().String()
			} else {
				return targetDial(netip.Addr{})(ctx, network, address)
			}
		}
		return (&net.Dialer{}).DialContext(ctx, "tcp4", address)
	}
	meter, err := initTraffic(t.TempDir(), "11111111111111111111111111111111")
	if err != nil {
		t.Fatal(err)
	}
	handler, closeIdle := meteredProxyHandler(sha256.Sum256([]byte(username+":"+password)), dial, meter)
	defer closeIdle()
	server := httptest.NewUnstartedServer(handler)
	server.TLS = &tls.Config{Certificates: []tls.Certificate{*proxyCert}, MinVersion: tls.VersionTLS12}
	server.StartTLS()
	defer server.Close()
	proxy, _ := url.Parse(server.URL)
	proxy.Host = domain + ":" + proxy.Port()
	_, targetPort, _ := net.SplitHostPort(httpsTarget.Listener.Addr().String())
	transport := func(creds *url.Userinfo, name string) *http.Transport {
		copy := *proxy
		copy.User = creds
		return &http.Transport{Proxy: http.ProxyURL(&copy),
			TLSClientConfig: &tls.Config{RootCAs: roots, ServerName: name},
			DialContext: func(ctx context.Context, _, address string) (net.Conn, error) {
				if address != proxy.Host {
					t.Errorf("client bypassed HTTPS proxy: %s", address)
				}
				return (&net.Dialer{}).DialContext(ctx, "tcp4", server.Listener.Addr().String())
			}}
	}

	for _, test := range []struct{ rawURL, expected, name string }{
		{httpTarget.URL, "plain origin", domain},
		{"https://target.fixture.example:" + targetPort + "/", "TLS origin", ""}} {
		tr := transport(url.UserPassword(username, password), test.name)
		// TLS uses the URL host for both layers when ServerName is empty.
		req, _ := http.NewRequest(http.MethodGet, test.rawURL, nil)
		req.Header.Set("X-Forwarded-For", "192.0.2.4")
		resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		tr.CloseIdleConnections()
		if resp.StatusCode != 200 || string(body) != test.expected {
			t.Fatalf("request status %d, body %q", resp.StatusCode, body)
		}
	}
	meter.flush(time.Now(), false)
	before, err := readTraffic(meter.path)
	if err != nil || before.Total.In == 0 || before.Total.Out <= uint64(len("plain origin")+len("TLS origin")) {
		t.Fatalf("real proxy payload was not counted: %+v %v", before, err)
	}
	beforeRejected := connections.Load()
	for _, creds := range []*url.Userinfo{nil, url.UserPassword(username, "wrong")} {
		tr := transport(creds, domain)
		resp, err := (&http.Client{Transport: tr, Timeout: 5 * time.Second}).Get(httpTarget.URL)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		tr.CloseIdleConnections()
		if resp.StatusCode != 407 {
			t.Fatalf("invalid credentials accepted: %d", resp.StatusCode)
		}
	}
	if connections.Load() != beforeRejected {
		t.Fatal("rejected credentials reached an upstream target")
	}
	badTLS := transport(url.UserPassword(username, password), "other.fixture.example")
	if _, err := (&http.Client{Transport: badTLS, Timeout: 5 * time.Second}).Get(httpTarget.URL); err == nil {
		t.Fatal("proxy accepted hostname mismatch")
	}
	plain, err := http.Get("http://" + server.Listener.Addr().String())
	if err == nil {
		plain.Body.Close()
		if plain.StatusCode == 200 {
			t.Fatal("listener accepted plaintext")
		}
	}
	if curl, err := exec.LookPath("curl"); err == nil {
		dir := t.TempDir()
		rootFile := dir + "/trusted.pem"
		if err := atomicFile(rootFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: issuer.Raw})); err != nil {
			t.Fatal(err)
		}
		output, err := exec.Command(curl, "-q", "-4fsS", "--max-time", "5", "--noproxy", "",
			"--proxy", proxy.String(), "--proxy-user", username+":"+password, "--proxy-cacert", rootFile,
			"--resolve", domain+":"+proxy.Port()+":127.0.0.1", "--cacert", rootFile,
			"https://target.fixture.example:"+targetPort).CombinedOutput()
		if err != nil || string(output) != "TLS origin" {
			t.Fatalf("curl with verified outer/inner TLS: %v %s", err, output)
		}
	}
}

func TestRestrictedTargetsAndOccupiedPort(t *testing.T) {
	for _, address := range []string{"127.0.0.1:80", "10.1.0.1:80", "100.100.100.200:80",
		"169.254.169.254:80", "168.63.129.16:80", "192.168.0.1:80", "198.18.0.1:80", "[::1]:80", "[::ffff:8.8.8.8]:443"} {
		conn, err := targetDial(netip.Addr{})(context.Background(), "tcp", address)
		if conn != nil || err == nil {
			t.Fatalf("accepted restricted target %s", address)
		}
	}
	for _, domain := range []string{"sg01.proxy.fixture.example", "a-b.xn--fiqs8s.example"} {
		if !Domain(domain) {
			t.Fatal(domain)
		}
	}
	listener, err := net.Listen("tcp4", "0.0.0.0:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	if _, result := CheckPorts(listener.Addr().(*net.TCPAddr).Port, true, true); result != "listener_unavailable" {
		t.Fatalf("occupied port=%s", result)
	}
}
