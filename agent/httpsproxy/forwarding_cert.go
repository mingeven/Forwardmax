package httpsproxy

import (
	"context"
	"crypto/tls"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"
)

// ForwardingCertificate uses the same IPv4-only issuer and verification as
// the HTTPS proxy. Its callers keep this directory private and serialize
// orders per resource. Both protocols reserve actual TCP challenge sockets.
func ForwardingCertificate(ctx context.Context, dir, domain string, allowHTTP, allowTLS bool) (string, time.Time, error) {
	path := filepath.Join(dir, "tls.pem")
	bundle, _ := os.ReadFile(path)
	cached, _ := loadCertificate(bundle, domain, "production", nil)
	if cached != nil && time.Until(cached.Leaf.NotAfter) >= 30*24*time.Hour {
		return path, cached.Leaf.NotAfter, nil
	}
	lastAttempt := filepath.Join(dir, "last-order")
	if info, err := os.Stat(lastAttempt); err == nil && time.Since(info.ModTime()) < 30*time.Minute {
		if cached != nil {
			return path, cached.Leaf.NotAfter, nil
		}
		return "", time.Time{}, os.ErrDeadlineExceeded
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", time.Time{}, err
	}
	ports, err := reserveChallenge(0, allowHTTP, allowTLS)
	if err != nil {
		if cached != nil {
			return path, cached.Leaf.NotAfter, nil
		}
		return "", time.Time{}, err
	}
	defer ports.listener.Close()
	if err := atomicFile(lastAttempt, nil); err != nil {
		return "", time.Time{}, err
	}
	order, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	bundle, err = issueCertificate(order, dir, Config{Domain: domain, Environment: "production"}, ports, &atomic.Pointer[tls.Certificate]{})
	if err == nil {
		cert, writeErr := saveVerifiedCertificate(path, bundle, domain, "production", nil)
		if writeErr == nil {
			return path, cert.Leaf.NotAfter, nil
		}
		err = writeErr
	}
	if cached != nil {
		return path, cached.Leaf.NotAfter, nil
	}
	return "", time.Time{}, err
}
