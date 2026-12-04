package reality

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const XrayVersion = "26.11.9"
const HysteriaVersion = "2.14.0"
const maxComponentBytes = 96 << 20

func componentDigest() string {
	switch runtime.GOARCH {
	case "amd64":
		return "e87bce586acdb9136aa5b1f1d9c8db9f1ea1d145b6d86368c7f6f662f9f6a66d"
	case "arm64":
		return "c2d1e66a130556d32089adcf38202fcb6f9027e41fb456cc2cda9a5fabdc093a"
	}
	return ""
}

func verifiedBinary(path, digest string) bool {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > maxComponentBytes {
		return false
	}
	file, err := os.Open(path)
	if err != nil {
		return false
	}
	defer file.Close()
	sum := sha256.New()
	_, err = io.Copy(sum, file)
	return err == nil && hex.EncodeToString(sum.Sum(nil)) == digest
}

func hysteriaDigest() string {
	switch runtime.GOARCH {
	case "amd64":
		return "fc25edff9948708cb00a4ff01f3bccde677660aca050133bb1ad46c6860362d2"
	case "arm64":
		return "e7c52241299fe85aba11e9d36e85d8d88ddbb5799ac0e33d272219d20e313bab"
	}
	return ""
}

func installComponent(ctx context.Context, root, panel string, httpClient *http.Client) (string, error) {
	return installVerified(ctx, root, panel, httpClient, "xray", XrayVersion, componentDigest())
}

func installHysteria(ctx context.Context, root, panel string, httpClient *http.Client) (string, error) {
	return installVerified(ctx, root, panel, httpClient, "hysteria", HysteriaVersion, hysteriaDigest())
}

func installVerified(ctx context.Context, root, panel string, httpClient *http.Client, name, version, digest string) (string, error) {
	if runtime.GOOS != "linux" || digest == "" {
		return "", errors.New("component_unsupported")
	}
	dir := filepath.Join(root, "components", version)
	binary := filepath.Join(dir, name)
	if verifiedBinary(binary, digest) {
		return binary, nil
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", errors.New("component_storage")
	}
	origin, err := url.Parse(panel)
	if err != nil || origin.Scheme != "https" || origin.Hostname() == "" || origin.User != nil {
		return "", errors.New("component_https_required")
	}
	endpoint := strings.TrimRight(panel, "/") + "/api/agent/assets/v" + version + "/forwardmax-" + name + "-linux-" + runtime.GOARCH
	ctx, cancel := context.WithTimeout(ctx, 60*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return "", errors.New("component_download")
	}
	response, err := httpClient.Do(req)
	if err != nil {
		return "", errors.New("component_download")
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return "", errors.New("component_download")
	}
	file, err := os.CreateTemp(dir, ".download-*")
	if err != nil {
		return "", errors.New("component_storage")
	}
	defer os.Remove(file.Name())
	sum := sha256.New()
	size, err := io.Copy(io.MultiWriter(file, sum), io.LimitReader(response.Body, maxComponentBytes+1))
	closeErr := file.Close()
	if err != nil || closeErr != nil || size > maxComponentBytes || hex.EncodeToString(sum.Sum(nil)) != digest {
		return "", errors.New("component_checksum")
	}
	if err := os.Chmod(file.Name(), 0700); err != nil {
		return "", errors.New("component_storage")
	}
	probeCtx, stop := context.WithTimeout(ctx, 4*time.Second)
	defer stop()
	output, err := exec.CommandContext(probeCtx, file.Name(), "version").Output()
	valid := strings.HasPrefix(string(output), "Xray "+version+" ")
	if name == "hysteria" {
		valid = strings.Contains(string(output), "\nVersion:\tv"+version+"\n")
	}
	if err != nil || !valid {
		return "", errors.New("component_execution")
	}
	if err := os.Rename(file.Name(), binary); err != nil {
		return "", errors.New("component_storage")
	}
	return binary, nil
}
