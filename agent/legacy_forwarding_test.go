package main

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLegacyForwardingArchivesOnlyConfirmedLocalTombstones(t *testing.T) {
	root := t.TempDir()
	legacy := filepath.Join(root, legacyForwardingDir)
	dir := filepath.Join(legacy, "rules", "a")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "https-proxy"), 0700); err != nil {
		t.Fatal(err)
	}
	desired := filepath.Join(dir, "desired.json")
	for _, state := range []string{"enabled", "stopped", "delete"} {
		if err := os.WriteFile(desired, []byte(`{"id":"a","revision":2,"state":"`+state+`"}`), 0600); err != nil {
			t.Fatal(err)
		}
		err := archiveLegacyForwarding(root)
		if (state == "delete") != (err == nil) {
			t.Fatalf("state %s: %v", state, err)
		}
	}
	found, err := filepath.Glob(filepath.Join(root, "retired-forwarding-*", legacyForwardingDir, "rules", "a", "desired.json"))
	if err != nil || len(found) != 1 {
		t.Fatalf("expected exactly one archived copy, got %v %v", found, err)
	}
	if _, err := os.Stat(filepath.Join(root, "https-proxy")); err != nil {
		t.Fatal("HTTPS proxy state must remain available")
	}
	if _, err := os.Stat(legacy); !os.IsNotExist(err) {
		t.Fatal("old Agent startup path is still present")
	}
}
