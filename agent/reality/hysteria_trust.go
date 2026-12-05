package reality

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"time"
)

type certificateTrust struct {
	CA          string `json:"ca"`
	CAExpiresAt int64  `json:"caExpiresAt"`
	ExpiresAt   int64  `json:"expiresAt"`
	Fingerprint string `json:"fingerprint"`
}

type hysteriaTLS struct {
	bundle string
	caPath string
	trust  *certificateTrust
}

func privateHysteriaTLS(directory, name, address string, now time.Time) (hysteriaTLS, error) {
	if err := os.MkdirAll(directory, 0700); err != nil {
		return hysteriaTLS{}, err
	}
	caPath := filepath.Join(directory, "ca.crt")
	authorityPath := filepath.Join(directory, "authority.pem")
	bundlePath := filepath.Join(directory, "tls.pem")

	authority, err := os.ReadFile(authorityPath)
	if errors.Is(err, os.ErrNotExist) {
		// An existing public CA records the identity clients trust. Never
		// replace it automatically if its private key is lost.
		if _, statErr := os.Stat(caPath); !errors.Is(statErr, os.ErrNotExist) {
			return hysteriaTLS{}, errors.New("private CA key is missing")
		}
		template := &x509.Certificate{Subject: pkix.Name{CommonName: name},
			NotBefore: now.Add(-5 * time.Minute), NotAfter: now.AddDate(5, 0, 0),
			KeyUsage: x509.KeyUsageCertSign, BasicConstraintsValid: true, IsCA: true, MaxPathLenZero: true}
		authority, err = signHysteriaTLS(template, template, nil)
		if err == nil {
			err = writeHysteriaPEM(authorityPath, authority)
		}
	}
	if err != nil {
		return hysteriaTLS{}, err
	}
	caPair, err := tls.X509KeyPair(authority, authority)
	if err != nil || caPair.Leaf == nil || !caPair.Leaf.IsCA || now.Before(caPair.Leaf.NotBefore) || !now.Before(caPair.Leaf.NotAfter) {
		return hysteriaTLS{}, errors.New("invalid or expired private CA")
	}
	ca := caPair.Leaf
	public := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: ca.Raw})
	if previous, readErr := os.ReadFile(caPath); errors.Is(readErr, os.ErrNotExist) {
		if err := writeHysteriaPEM(caPath, public); err != nil {
			return hysteriaTLS{}, err
		}
	} else if readErr != nil || string(previous) != string(public) {
		return hysteriaTLS{}, errors.New("private CA identity changed")
	}

	roots := x509.NewCertPool()
	roots.AddCert(ca)
	check := func(bundle []byte) *x509.Certificate {
		pair, err := tls.X509KeyPair(bundle, bundle)
		if err != nil || pair.Leaf == nil || pair.Leaf.VerifyHostname(address) != nil {
			return nil
		}
		_, err = pair.Leaf.Verify(x509.VerifyOptions{Roots: roots, DNSName: name, CurrentTime: now})
		if err != nil {
			return nil
		}
		return pair.Leaf
	}
	bundle, _ := os.ReadFile(bundlePath)
	leaf := check(bundle)
	if leaf == nil || leaf.NotAfter.Sub(now) < 21*24*time.Hour {
		template := &x509.Certificate{Subject: pkix.Name{CommonName: name},
			DNSNames: []string{name}, IPAddresses: []net.IP{net.ParseIP(address).To4()},
			NotBefore: now.Add(-5 * time.Minute), NotAfter: minTime(now.AddDate(0, 3, 0), ca.NotAfter),
			KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}
		next, err := signHysteriaTLS(template, ca, caPair.PrivateKey)
		if err == nil {
			err = writeHysteriaPEM(bundlePath, next)
		}
		if err == nil {
			leaf = check(next)
		} else if leaf == nil {
			return hysteriaTLS{}, err
		}
	}
	if leaf == nil {
		return hysteriaTLS{}, errors.New("no verified leaf certificate")
	}
	pin := sha256.Sum256(leaf.Raw)
	return hysteriaTLS{bundle: bundlePath, caPath: caPath, trust: &certificateTrust{
		CA: string(public), CAExpiresAt: ca.NotAfter.Unix(), ExpiresAt: leaf.NotAfter.Unix(), Fingerprint: hex.EncodeToString(pin[:]),
	}}, nil
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func signHysteriaTLS(template, issuer *x509.Certificate, signer any) ([]byte, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	template.SerialNumber, err = rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 128))
	if err != nil {
		return nil, err
	}
	if signer == nil {
		signer = key
	}
	der, err := x509.CreateCertificate(rand.Reader, template, issuer, &key.PublicKey, signer)
	if err != nil {
		return nil, err
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return nil, err
	}
	return append(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})...), nil
}

func writeHysteriaPEM(path string, payload []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".pem-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	if _, err = file.Write(payload); err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil || closeErr != nil {
		return errors.Join(err, closeErr)
	}
	return os.Rename(file.Name(), path)
}
