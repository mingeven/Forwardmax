package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
)

const legacyForwardingDir = "vless-reality"

func checkLegacyForwarding(root string) (bool, error) {
	legacy := filepath.Join(root, legacyForwardingDir)
	info, err := os.Lstat(legacy)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil || !info.IsDir() {
		return false, errors.New("无法核对旧转发状态目录")
	}
	rules := filepath.Join(legacy, "rules")
	info, err = os.Lstat(rules)
	if err != nil || !info.IsDir() {
		return false, errors.New("无法核对旧转发规则目录")
	}
	entries, err := os.ReadDir(rules)
	if err != nil {
		return false, err
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			return false, errors.New("旧转发规则目录包含无法识别的内容")
		}
		path := filepath.Join(rules, entry.Name(), "desired.json")
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() || info.Size() > 16384 {
			return false, errors.New("无法确认旧规则已撤销")
		}
		file, err := os.Open(path)
		if err != nil {
			return false, err
		}
		var desired struct {
			ID       string `json:"id"`
			Revision int    `json:"revision"`
			State    string `json:"state"`
		}
		err = json.NewDecoder(io.LimitReader(file, 16384)).Decode(&desired)
		_ = file.Close()
		if err != nil || desired.State != "delete" || desired.Revision < 1 || desired.ID != entry.Name() {
			return false, errors.New("请在主控撤销全部旧规则，等待旧 Agent 确认后再升级")
		}
	}
	return true, nil
}

func archiveLegacyForwarding(root string) error {
	present, err := checkLegacyForwarding(root)
	if err != nil || !present {
		return err
	}
	archive, err := os.MkdirTemp(root, "retired-forwarding-")
	if err != nil {
		return err
	}
	if err := os.Rename(filepath.Join(root, legacyForwardingDir), filepath.Join(archive, legacyForwardingDir)); err != nil {
		_ = os.Remove(archive)
		return fmt.Errorf("archive retired forwarding: %w", err)
	}
	return nil
}
