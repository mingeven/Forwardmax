package httpsproxy

import (
	"context"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"sync/atomic"
	"time"

	"golang.org/x/net/netutil"
)

type Config struct {
	ID          string `json:"id"`
	Revision    int    `json:"revision"`
	Domain      string `json:"domain"`
	Port        int    `json:"port"`
	PublicIP    string `json:"publicIp"`
	AuthDigest  string `json:"authDigest"`
	Environment string `json:"environment"`
	State       string `json:"state"`
	AllowHTTP   bool   `json:"allowHttp"`
	AllowTLS    bool   `json:"allowTls"`
}

type Report struct {
	ID        string `json:"id"`
	Revision  int    `json:"revision"`
	Phase     string `json:"phase"`
	Error     string `json:"error,omitempty"`
	Method    string `json:"method,omitempty"`
	ExpiresAt int64  `json:"expiresAt,omitempty"`
}

func portString(port int) string { return strconv.Itoa(port) }

func validID(id string) bool {
	bytes, err := hex.DecodeString(id)
	return err == nil && len(bytes) == 16 && hex.EncodeToString(bytes) == id
}

func (c Config) Valid() bool {
	ip, _ := netip.ParseAddr(c.PublicIP)
	digest, _ := hex.DecodeString(c.AuthDigest)
	return validID(c.ID) && c.Revision > 0 && Domain(c.Domain) && publicIPv4(ip) &&
		c.Port > 0 && c.Port <= 65535 && len(digest) == 32 && (c.AllowHTTP || c.AllowTLS) &&
		(c.Environment == "production" || c.Environment == "staging") &&
		(c.State == "enabled" || c.State == "stopped")
}

// Serve is called only in the dedicated proxy child. Existing forwarding and
// Agent transports have no shared listener, certificate or process state.
func Serve(ctx context.Context, dir string) error {
	config, err := readConfig(dir)
	if err != nil || config.State != "enabled" {
		return errors.New("invalid HTTPS proxy configuration")
	}
	// Accounting failure must not stop an already configured proxy.
	meter, _ := initTraffic(dir, config.ID)
	if meter != nil {
		flushDone := make(chan struct{})
		stopFlush := make(chan struct{})
		go func() {
			defer close(flushDone)
			ticker := time.NewTicker(5 * time.Second)
			defer ticker.Stop()
			for {
				select {
				case now := <-ticker.C:
					meter.flush(now, false)
				case <-stopFlush:
					return
				}
			}
		}()
		defer func() {
			close(stopFlush)
			<-flushDone
			meter.flush(time.Now(), true)
		}()
	}
	report := Report{ID: config.ID, Revision: config.Revision, Phase: "config"}
	save := func() { _ = writeJSON(filepath.Join(dir, "status.json"), report) }
	listener, err := net.Listen("tcp4", "0.0.0.0:"+portString(config.Port))
	if err != nil {
		report.Phase, report.Error = "failed", "listener_unavailable"
		save()
		return nil
	}
	defer listener.Close()

	var current, challenge atomic.Pointer[tls.Certificate]
	parsed, _ := netip.ParseAddr(config.PublicIP)
	digest, _ := hex.DecodeString(config.AuthDigest)
	handler, closeIdle := meteredProxyHandler([32]byte(digest), targetDial(parsed), meter)
	defer closeIdle()
	server := &http.Server{Handler: handler, ReadHeaderTimeout: 8 * time.Second, IdleTimeout: 45 * time.Second,
		MaxHeaderBytes: 32 << 10, TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12,
			NextProtos: []string{challengeProtocol, "http/1.1"},
			GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
				if slices.Contains(hello.SupportedProtos, challengeProtocol) {
					if hello.ServerName == config.Domain && len(hello.SupportedProtos) == 1 {
						if cert := challenge.Load(); cert != nil {
							return cert, nil
						}
					}
					return nil, errors.New("no matching ACME challenge")
				}
				cert := current.Load()
				if cert == nil || !time.Now().Before(cert.Leaf.NotAfter) {
					return nil, errors.New("proxy certificate is unavailable")
				}
				return cert, nil
			}}}
	defer server.Close()
	exited := make(chan error, 1)
	go func() {
		exited <- server.Serve(tls.NewListener(netutil.LimitListener(listener, 128), server.TLSConfig))
	}()

	certPath := filepath.Join(dir, config.Environment+".pem")
	if data, err := os.ReadFile(certPath); err == nil {
		if cert, err := loadCertificate(data, config.Domain, config.Environment, nil); err == nil {
			current.Store(cert)
		}
	}
	retryPath := filepath.Join(dir, config.Environment+".next-attempt")
	for {
		cert := current.Load()
		if cert != nil && !time.Now().Before(cert.Leaf.NotAfter) {
			current.Store(nil)
			cert = nil
			report.ExpiresAt = 0
		}
		next := time.Now().Add(time.Hour)
		if cert == nil || time.Until(cert.Leaf.NotAfter) < 30*24*time.Hour {
			var retryAt time.Time
			if raw, _ := os.ReadFile(retryPath); len(raw) > 0 {
				if seconds, err := strconv.ParseInt(string(raw), 10, 64); err == nil {
					retryAt = time.Unix(seconds, 0)
				}
			}
			if time.Now().Before(retryAt) {
				next = retryAt
				report.Error = "acme_retry_pending"
			} else {
				ports, err := reserveChallenge(config.Port, config.AllowHTTP, config.AllowTLS)
				if err != nil {
					report.Error = "acme_ports_unavailable"
				} else {
					report.Phase, report.Method, report.Error = "certificate", ports.method, ""
					save()
					// Persist the CA cooldown before making the order. Restarting a
					// service or Agent cannot loop on the same CA failure.
					next = time.Now().Add(3 * time.Hour)
					if err = atomicFile(retryPath, []byte(strconv.FormatInt(next.Unix(), 10))); err == nil {
						var bundle []byte
						issueCtx, cancel := context.WithTimeout(ctx, 2*time.Minute)
						bundle, err = issueCertificate(issueCtx, dir, config, ports, &challenge)
						cancel()
						if err == nil {
							var replacement *tls.Certificate
							replacement, err = saveVerifiedCertificate(certPath, bundle, config.Domain, config.Environment, nil)
							if err == nil {
								current.Store(replacement)
								cert = replacement
								report.Error = ""
								_ = os.Remove(retryPath)
								next = time.Now().Add(time.Hour)
							}
						}
					}
					if ports.listener != nil {
						_ = ports.listener.Close()
					}
					if err != nil {
						report.Error = "acme_failed"
					}
				}
			}
		}
		if cert != nil {
			report.Phase, report.ExpiresAt = "listening", cert.Leaf.NotAfter.Unix()
			if expiry := cert.Leaf.NotAfter; expiry.Before(next) {
				next = expiry
			}
		} else {
			report.Phase = "failed"
		}
		save()
		timer := time.NewTimer(max(time.Second, time.Until(next)))
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil
		case err := <-exited:
			timer.Stop()
			return err
		case <-timer.C:
			if report.Error == "acme_retry_pending" {
				report.Error = ""
			}
		}
	}
}

func readConfig(dir string) (Config, error) {
	var config Config
	data, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err == nil {
		err = json.Unmarshal(data, &config)
	}
	if err == nil && (!config.Valid() || config.ID != filepath.Base(dir)) {
		err = errors.New("invalid proxy configuration")
	}
	return config, err
}

func writeJSON(path string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	return atomicFile(path, data)
}
