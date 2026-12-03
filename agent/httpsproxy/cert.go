package httpsproxy

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/acme"
	"golang.org/x/net/netutil"
)

const (
	productionDirectory = "https://acme-v02.api.letsencrypt.org/directory"
	stagingDirectory    = "https://acme-staging-v02.api.letsencrypt.org/directory"
	challengeProtocol   = "acme-tls/1"
)

func atomicFile(path string, data []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".https-proxy-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(data); err == nil {
		err = file.Sync()
	}
	if closeErr := file.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

type challengePorts struct {
	method   string
	listener net.Listener
}

func reserveChallenge(port int, allowHTTP, allowTLS bool) (challengePorts, error) {
	if port == 443 && allowTLS {
		return challengePorts{method: "tls-alpn-01"}, nil
	}
	if port != 80 && allowHTTP {
		if listener, err := net.Listen("tcp4", "0.0.0.0:80"); err == nil {
			return challengePorts{"http-01", listener}, nil
		}
	}
	if allowTLS {
		if listener, err := net.Listen("tcp4", "0.0.0.0:443"); err == nil {
			return challengePorts{"tls-alpn-01", listener}, nil
		}
	}
	return challengePorts{}, errors.New("no verification port")
}

// CheckPorts is advisory. Service startup rechecks by retaining actual sockets.
func CheckPorts(port int, allowHTTP, allowTLS bool) (string, string) {
	listener, err := net.Listen("tcp4", net.JoinHostPort("0.0.0.0", portString(port)))
	if err != nil {
		return "", "listener_unavailable"
	}
	defer listener.Close()
	challenge, err := reserveChallenge(port, allowHTTP, allowTLS)
	if err != nil {
		return "", "acme_ports_unavailable"
	}
	if challenge.listener != nil {
		defer challenge.listener.Close()
	}
	return challenge.method, ""
}

func certKey(path string) (*ecdsa.PrivateKey, error) {
	data, err := os.ReadFile(path)
	if err == nil {
		return x509.ParseECPrivateKey(data)
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	data, err = x509.MarshalECPrivateKey(key)
	if err == nil {
		err = atomicFile(path, data)
	}
	return key, err
}

func loadCertificate(bundle []byte, domain, environment string, roots *x509.CertPool) (*tls.Certificate, error) {
	certificate, err := tls.X509KeyPair(bundle, bundle)
	if err != nil {
		return nil, err
	}
	leaf, err := x509.ParseCertificate(certificate.Certificate[0])
	if err != nil || leaf.VerifyHostname(domain) != nil || time.Now().Before(leaf.NotBefore) || !time.Now().Before(leaf.NotAfter) {
		return nil, errors.New("certificate does not match the proxy or is outside its validity period")
	}
	if environment == "production" {
		intermediates := x509.NewCertPool()
		for _, raw := range certificate.Certificate[1:] {
			cert, err := x509.ParseCertificate(raw)
			if err != nil {
				return nil, err
			}
			intermediates.AddCert(cert)
		}
		if _, err := leaf.Verify(x509.VerifyOptions{DNSName: domain, Roots: roots, Intermediates: intermediates}); err != nil {
			return nil, err
		}
	}
	certificate.Leaf = leaf
	return &certificate, nil
}

func saveVerifiedCertificate(path string, bundle []byte, domain, environment string, roots *x509.CertPool) (*tls.Certificate, error) {
	cert, err := loadCertificate(bundle, domain, environment, roots)
	if err != nil {
		return nil, err
	}
	if err := atomicFile(path, bundle); err != nil {
		return nil, err
	}
	return cert, nil
}

func issueCertificate(ctx context.Context, dir string, config Config, ports challengePorts, challengeCert *atomic.Pointer[tls.Certificate]) ([]byte, error) {
	accountKey, err := certKey(filepath.Join(dir, "account-"+config.Environment+".key"))
	if err != nil {
		return nil, err
	}
	directory := productionDirectory
	if config.Environment == "staging" {
		directory = stagingDirectory
	}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _ string, address string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 10 * time.Second, Resolver: ipv4Resolver}).DialContext(ctx, "tcp4", address)
		},
		TLSHandshakeTimeout: 10 * time.Second, ResponseHeaderTimeout: 15 * time.Second,
	}
	defer transport.CloseIdleConnections()
	client := &acme.Client{Key: accountKey, DirectoryURL: directory, HTTPClient: &http.Client{Transport: transport, Timeout: 25 * time.Second}}
	return issueOrder(ctx, client, config.Domain, ports, challengeCert)
}

func issueOrder(ctx context.Context, client *acme.Client, domain string, ports challengePorts, challengeCert *atomic.Pointer[tls.Certificate]) ([]byte, error) {
	_, err := client.Register(ctx, &acme.Account{}, acme.AcceptTOS)
	if err != nil && !errors.Is(err, acme.ErrAccountAlreadyExists) {
		return nil, err
	}
	order, err := client.AuthorizeOrder(ctx, acme.DomainIDs(domain))
	if err != nil {
		return nil, err
	}
	for _, authURL := range order.AuthzURLs {
		auth, err := client.GetAuthorization(ctx, authURL)
		if err != nil {
			return nil, err
		}
		if auth.Status == acme.StatusValid {
			continue
		}
		var selection *acme.Challenge
		for _, candidate := range auth.Challenges {
			if candidate.Type == ports.method {
				selection = candidate
				break
			}
		}
		if selection == nil {
			return nil, errors.New("CA did not offer selected challenge")
		}
		if err := answerChallenge(ctx, client, domain, authURL, selection, ports, challengeCert); err != nil {
			return nil, err
		}
	}
	order, err = client.WaitOrder(ctx, order.URI)
	if err != nil {
		return nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	csr, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{DNSNames: []string{domain}}, key)
	if err != nil {
		return nil, err
	}
	chain, _, err := client.CreateOrderCert(ctx, order.FinalizeURL, csr, true)
	if err != nil {
		return nil, err
	}
	var bundle []byte
	for _, cert := range chain {
		bundle = append(bundle, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert})...)
	}
	rawKey, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, err
	}
	return append(bundle, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: rawKey})...), nil
}

func answerChallenge(ctx context.Context, client *acme.Client, domain, authURL string, challenge *acme.Challenge,
	ports challengePorts, challengeCert *atomic.Pointer[tls.Certificate]) error {
	if ports.method == "http-01" {
		response, err := client.HTTP01ChallengeResponse(challenge.Token)
		if err != nil {
			return err
		}
		server := &http.Server{ReadHeaderTimeout: 4 * time.Second, MaxHeaderBytes: 4096,
			Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != http.MethodGet || r.Host != domain || r.URL.Path != client.HTTP01ChallengePath(challenge.Token) {
					http.NotFound(w, r)
					return
				}
				_, _ = w.Write([]byte(response))
			})}
		defer server.Close()
		go server.Serve(netutil.LimitListener(ports.listener, 12))
	} else {
		cert, err := client.TLSALPN01ChallengeCert(challenge.Token, domain)
		if err != nil {
			return err
		}
		challengeCert.Store(&cert)
		defer challengeCert.Store(nil)
		if ports.listener != nil {
			server := &http.Server{ReadHeaderTimeout: 4 * time.Second, Handler: http.NotFoundHandler(),
				TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{challengeProtocol},
					GetCertificate: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
						if hello.ServerName != domain || len(hello.SupportedProtos) != 1 || hello.SupportedProtos[0] != challengeProtocol {
							return nil, errors.New("ACME TLS-ALPN required")
						}
						return &cert, nil
					}}}
			defer server.Close()
			go server.Serve(tls.NewListener(netutil.LimitListener(ports.listener, 12), server.TLSConfig))
		}
	}
	if _, err := client.Accept(ctx, challenge); err != nil {
		return err
	}
	_, err := client.WaitAuthorization(ctx, authURL)
	return err
}
