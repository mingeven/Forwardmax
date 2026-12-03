package httpsproxy

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/acme"
)

// The local CA performs an actual HTTP-01 request and signs the CSR from the
// real ACME client. Its CA root is scoped to this fixture.
func TestACMEOrderAndCertificateReplacement(t *testing.T) {
	const domain = "sg01.proxy.fixture.example"
	const token = "fixed-isolated-challenge"
	issuer, issuerKey, roots := makeCA(t)
	account, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	challengeListener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer challengeListener.Close()
	checked := false
	var chain []byte
	var nonce int
	ca := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		base := "https://" + r.Host
		nonce++
		w.Header().Set("Replay-Nonce", fmt.Sprintf("nonce-%d", nonce))
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Link", "<"+base+"/dir>; rel=\"index\"")
		reply := func(value any) { _ = json.NewEncoder(w).Encode(value) }
		switch r.URL.Path {
		case "/dir":
			reply(map[string]string{"newNonce": base + "/nonce", "newAccount": base + "/account", "newOrder": base + "/order"})
		case "/nonce":
			w.WriteHeader(http.StatusOK)
		case "/account":
			w.Header().Set("Location", base+"/account/1")
			w.WriteHeader(http.StatusCreated)
			reply(map[string]string{"status": "valid"})
		case "/order", "/order/1":
			w.Header().Set("Location", base+"/order/1")
			status := "pending"
			if checked {
				status = "ready"
			}
			if r.URL.Path == "/order" {
				w.WriteHeader(http.StatusCreated)
			}
			reply(map[string]any{"status": status, "authorizations": []string{base + "/authz"},
				"finalize": base + "/finalize"})
		case "/authz":
			status := "pending"
			if checked {
				status = "valid"
			}
			reply(map[string]any{"status": status, "identifier": map[string]string{"type": "dns", "value": domain},
				"challenges": []map[string]string{{"type": "http-01", "url": base + "/challenge", "token": token, "status": status}}})
		case "/challenge":
			client := &http.Client{Timeout: 2 * time.Second}
			probe, _ := http.NewRequest(http.MethodGet, "http://"+challengeListener.Addr().String()+"/.well-known/acme-challenge/"+token, nil)
			probe.Host = domain
			response, err := client.Do(probe)
			if err != nil {
				t.Error(err)
				w.WriteHeader(500)
				return
			}
			body, _ := io.ReadAll(response.Body)
			response.Body.Close()
			thumbprint, _ := acme.JWKThumbprint(account.Public())
			checked = response.StatusCode == 200 && string(body) == token+"."+thumbprint
			if !checked {
				t.Error("incorrect ACME HTTP-01 authorization")
			}
			reply(map[string]string{"status": "valid", "url": base + "/challenge", "type": "http-01"})
		case "/finalize":
			raw, err := decodeCSR(r)
			if err != nil || raw.CheckSignature() != nil || !checked || len(raw.DNSNames) != 1 || raw.DNSNames[0] != domain {
				t.Error("invalid ACME CSR")
				w.WriteHeader(400)
				return
			}
			der, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{
				SerialNumber: big.NewInt(4), DNSNames: raw.DNSNames, NotBefore: time.Now().Add(-time.Minute),
				NotAfter: time.Now().Add(90 * 24 * time.Hour), ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
			}, issuer, raw.PublicKey, issuerKey)
			if err != nil {
				t.Error(err)
				w.WriteHeader(500)
				return
			}
			chain = append(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
				pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: issuer.Raw})...)
			reply(map[string]string{"status": "valid", "certificate": base + "/cert"})
		case "/cert":
			w.Header().Set("Content-Type", "application/pem-certificate-chain")
			w.Write(chain)
		default:
			http.NotFound(w, r)
		}
	}))
	defer ca.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	client := &acme.Client{Key: account, DirectoryURL: ca.URL + "/dir", HTTPClient: ca.Client()}
	bundle, err := issueOrder(ctx, client, domain, challengePorts{"http-01", challengeListener}, &atomic.Pointer[tls.Certificate]{})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "proxy.pem")
	old := makeBundle(t, issuer, issuerKey, domain, 2)
	if _, err := saveVerifiedCertificate(path, old, domain, "production", roots); err != nil {
		t.Fatal(err)
	}
	if _, err := saveVerifiedCertificate(path, bundle, "wrong.fixture.example", "production", roots); err == nil {
		t.Fatal("invalid replacement accepted")
	}
	saved, _ := os.ReadFile(path)
	if string(saved) != string(old) {
		t.Fatal("failed renewal changed old certificate")
	}
	newCert, err := saveVerifiedCertificate(path, bundle, domain, "production", roots)
	if err != nil || newCert.Leaf.SerialNumber.Int64() != 4 || len(newCert.Certificate) != 2 {
		t.Fatalf("certificate renewal/chain failed: %v", err)
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("certificate and key must have private permissions")
	}
}

func decodeCSR(r *http.Request) (*x509.CertificateRequest, error) {
	var envelope struct{ Payload string }
	var payload struct{ CSR string }
	if err := json.NewDecoder(r.Body).Decode(&envelope); err != nil {
		return nil, err
	}
	data, err := base64.RawURLEncoding.DecodeString(envelope.Payload)
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return nil, err
	}
	raw, err := base64.RawURLEncoding.DecodeString(payload.CSR)
	if err != nil {
		return nil, err
	}
	return x509.ParseCertificateRequest(raw)
}
