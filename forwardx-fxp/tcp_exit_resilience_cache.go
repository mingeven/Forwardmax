package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type exitResilienceCache struct {
	Policy   *tcpExitPolicyInput `json:"policy,omitempty"`
	Revision int64               `json:"revision"`
	Until    time.Time           `json:"until"`
	BootID   string              `json:"bootId,omitempty"`
}

func (a *tcpExitAdmission) configureBootFence(tunnel int) {
	if dir := os.Getenv("FORWARDMAX_EXIT_FENCE_DIRECTORY"); filepath.IsAbs(dir) {
		a.fencePath = filepath.Join(dir, "tunnel-"+strconv.Itoa(tunnel)+".managed")
		id, _ := os.ReadFile("/proc/sys/kernel/random/boot_id")
		a.bootID = strings.TrimSpace(string(id))
	}
}

// A durable fence records ownership only. The renewable lease remains in
// /run and is never carried into a new system boot.
func (a *tcpExitAdmission) persistBootFence() error {
	if a.fencePath == "" || a.fenced {
		return nil
	}
	dir := filepath.Dir(a.fencePath)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return err
	}
	if info, err := os.Lstat(dir); err != nil || !info.IsDir() || info.Mode().Perm() != 0700 {
		return errors.New("exit ownership directory must be private")
	}
	if err := writeExitState(a.fencePath, []byte("managed\n")); err != nil {
		return err
	}
	if err := syncExitStateDirectory(dir); err != nil {
		return err
	}
	if err := syncExitStateDirectory(filepath.Dir(dir)); err != nil {
		return err
	}
	a.fenced = true
	return nil
}

func (a *tcpExitAdmission) clearBootFence() error {
	if err := os.Remove(a.fencePath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if err := syncExitStateDirectory(filepath.Dir(a.fencePath)); err != nil {
		return err
	}
	a.fenced = false
	return nil
}

func syncExitStateDirectory(path string) error {
	dir, err := os.Open(path)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}

// restoreResilience runs before the listeners start accepting connections.
// An owned but unreadable or incompatible cache closes admission until sync.
func (a *tcpExitAdmission) restoreResilience(entries map[int]*entryRuntime) error {
	if a.fencePath != "" {
		_, err := os.Lstat(a.fencePath)
		if !errors.Is(err, os.ErrNotExist) {
			a.fenced = true
			a.rules = make(map[int]tcpExitRule)
			if err != nil {
				return err
			}
		}
	}
	if a.cachePath == "" {
		return nil
	}
	info, err := os.Lstat(a.cachePath)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	a.rules = make(map[int]tcpExitRule)
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0600 || info.Size() > 128<<10 {
		return errors.New("invalid local exit cache")
	}
	raw, err := os.ReadFile(a.cachePath)
	if err != nil {
		return err
	}
	var cached exitResilienceCache
	if err := json.Unmarshal(raw, &cached); err != nil {
		return err
	}
	if cached.Policy == nil {
		a.lastRevision = cached.Revision
		if !a.fenced {
			a.rules = nil
		}
		return nil
	}
	if a.fencePath != "" && (a.bootID == "" || cached.BootID != a.bootID) {
		a.lastRevision = cached.Revision
		return nil
	}
	if cached.Policy.Resilience == nil || cached.Policy.Resilience.Revision != cached.Revision ||
		cached.Until.IsZero() || cached.Until.After(time.Now().Add(time.Duration(cached.Policy.LeaseSeconds)*time.Second)) {
		return errors.New("invalid local exit lease")
	}
	if err := a.replaceAt(*cached.Policy, entries, cached.Until); err != nil {
		a.lastRevision = cached.Revision
		return err
	}
	return nil
}

func (a *tcpExitAdmission) writeResilienceCache(cached exitResilienceCache) error {
	raw, err := json.Marshal(cached)
	if err != nil {
		return err
	}
	return writeExitState(a.cachePath, raw)
}

func writeExitState(path string, raw []byte) error {
	file, err := os.CreateTemp(filepath.Dir(path), ".fxp-exit-policy-*")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(raw)
	if err == nil {
		err = file.Sync()
	}
	closeErr := file.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Rename(file.Name(), path)
}
