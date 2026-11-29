package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"
)

type exitResilienceCache struct {
	Policy   *tcpExitPolicyInput `json:"policy,omitempty"`
	Revision int64               `json:"revision"`
	Until    time.Time           `json:"until"`
}

// restoreResilience runs before the listeners start accepting connections.
// An owned but unreadable or incompatible cache closes admission until sync.
func (a *tcpExitAdmission) restoreResilience(entries map[int]*entryRuntime) error {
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
		a.lastRevision, a.rules = cached.Revision, nil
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
	file, err := os.CreateTemp(filepath.Dir(a.cachePath), ".fxp-exit-policy-*")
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
	return os.Rename(file.Name(), a.cachePath)
}
