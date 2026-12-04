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

func installComponent(ctx context.Context, root, panel string, httpClient *http.Client) (string, error) {
	digest := componentDigest()
	if runtime.GOOS != "linux" || digest == "" {
		return "", errors.New("component_unsupported")
	}
	dir := filepath.Join(root, "components", XrayVersion)
	binary := filepath.Join(dir, "xray")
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
	endpoint := strings.TrimRight(panel, "/") + "/api/agent/assets/v" + XrayVersion + "/forwardmax-xray-linux-" + runtime.GOARCH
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
	if err != nil || !strings.HasPrefix(string(output), "Xray "+XrayVersion+" ") {
		return "", errors.New("component_execution")
	}
	if err := os.Rename(file.Name(), binary); err != nil {
		return "", errors.New("component_storage")
	}
	return binary, nil
}
