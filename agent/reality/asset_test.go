package reality

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"sync/atomic"
	"testing"
)

func TestComponentRejectsUntrustedAndCorrupt(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.URL.Path != "/api/agent/assets/v"+XrayVersion+"/forwardmax-xray-linux-"+runtime.GOARCH {
			t.Errorf("unexpected component request: %s", req.URL.Path)
		}
		if requests.Add(1) == 1 {
			http.NotFound(w, req)
			return
		}
		w.Write([]byte("corrupt asset"))
	}))
	defer server.Close()
	root := t.TempDir()
	for _, item := range []struct{ origin, error string }{
		{"http://127.0.0.1:81", "component_https_required"},
		{server.URL, "component_download"},
		{server.URL, "component_checksum"},
	} {
		result, err := installComponent(context.Background(), root, item.origin, server.Client())
		if result != "" || err == nil || err.Error() != item.error {
			t.Fatalf("expected %s, got %v", item.error, err)
		}
	}
}

func TestNativeComponentInstallAndReuse(t *testing.T) {
	testNativeInstall(t, "FORWARDMAX_TEST_XRAY", componentDigest(), installComponent)
}

func TestNativeHysteriaInstallAndReuse(t *testing.T) {
	testNativeInstall(t, "FORWARDMAX_TEST_HYSTERIA", hysteriaDigest(), installHysteria)
}

func testNativeInstall(t *testing.T, pathVar, digest string, install func(context.Context, string, string, *http.Client) (string, error)) {
	t.Helper()
	binary := os.Getenv(pathVar)
	if binary == "" || os.Getenv(pathVar+"_INSTALL") != "1" {
		t.Skip("set " + pathVar + " and " + pathVar + "_INSTALL")
	}
	if !verifiedBinary(binary, digest) {
		t.Fatal("unexpected test archive digest")
	}
	var requests atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		requests.Add(1)
		http.ServeFile(w, req, binary)
	}))
	defer server.Close()
	root := t.TempDir()
	installed, err := install(context.Background(), root, server.URL, server.Client())
	if err != nil || !verifiedBinary(installed, digest) {
		t.Fatalf("runtime install failed: %v", err)
	}
	server.Close()
	reused, err := install(context.Background(), root, server.URL, server.Client())
	if err != nil || reused != installed || requests.Load() != 1 {
		t.Fatalf("runtime was not reused: %v; requests %d", err, requests.Load())
	}
}
