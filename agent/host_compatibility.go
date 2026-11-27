package main

import (
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"
)

type hostCompatibilityReport struct {
	OSName      string `json:"osName,omitempty"`
	OSID        string `json:"osId,omitempty"`
	OSVersion   string `json:"osVersion,omitempty"`
	Platform    string `json:"platform"`
	Arch        string `json:"arch"`
	Kernel      string `json:"kernel,omitempty"`
	GostVersion string `json:"gostVersion,omitempty"`
	FXPVersion  string `json:"fxpVersion,omitempty"`
}

var hostCompatibilityCache struct {
	sync.Mutex
	report     hostCompatibilityReport
	refreshing bool
	checkedAt  time.Time
}

var gostVersionLine = regexp.MustCompile(`(?im)^(?:gost|forwardx-runtime) v?([0-9]+\.[0-9]+\.[0-9]+[0-9a-z.+-]*)\b`)
var fxpVersionLine = regexp.MustCompile(`(?im)^forwardx-fxp v?([0-9]+\.[0-9]+\.[0-9]+[0-9a-z.+-]*)\s*$`)

func compatibilityOSFields(data string) (id, version string) {
	for _, line := range strings.Split(data, "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		value = strings.Trim(strings.TrimSpace(value), `"'`)
		switch key {
		case "ID":
			id = value
		case "VERSION_ID":
			version = value
		}
	}
	return id, version
}

func hostCompatibilitySnapshot() hostCompatibilityReport {
	hostCompatibilityCache.Lock()
	defer hostCompatibilityCache.Unlock()
	if hostCompatibilityCache.report.Platform == "" {
		report := hostCompatibilityReport{OSName: osInfo(), Platform: runtime.GOOS, Arch: runtime.GOARCH}
		if runtime.GOOS == "linux" {
			release, _ := os.ReadFile("/etc/os-release")
			report.OSID, report.OSVersion = compatibilityOSFields(string(release))
			kernel, _ := os.ReadFile("/proc/sys/kernel/osrelease")
			report.Kernel = strings.TrimSpace(string(kernel))
		}
		hostCompatibilityCache.report = report
	}
	if runtime.GOOS == "linux" && !hostCompatibilityCache.refreshing && time.Since(hostCompatibilityCache.checkedAt) >= 10*time.Minute {
		hostCompatibilityCache.refreshing = true
		go refreshCompatibilityRuntimeVersions()
	}
	return hostCompatibilityCache.report
}

func localRuntimeVersion(path, option string, pattern *regexp.Regexp) string {
	out, err := commandCombinedOutputWithTimeout(2*time.Second, path, option)
	if err != nil {
		return ""
	}
	match := pattern.FindSubmatch(out)
	if len(match) != 2 || len(match[1]) > 64 {
		return ""
	}
	return string(match[1])
}

func refreshCompatibilityRuntimeVersions() {
	var gostVersion, fxpVersion string
	for _, candidate := range []string{"/usr/local/bin/forwardx-runtime", "/usr/local/bin/gost", "gost"} {
		if path, err := exec.LookPath(candidate); err == nil {
			gostVersion = localRuntimeVersion(path, "-V", gostVersionLine)
			break
		}
	}
	if path, err := findFXPRuntimeExecutable(); err == nil {
		fxpVersion = localRuntimeVersion(path, "-version", fxpVersionLine)
	}
	hostCompatibilityCache.Lock()
	defer hostCompatibilityCache.Unlock()
	hostCompatibilityCache.report.GostVersion = gostVersion
	hostCompatibilityCache.report.FXPVersion = fxpVersion
	hostCompatibilityCache.checkedAt = time.Now()
	hostCompatibilityCache.refreshing = false
}
