// SiYuan - https://github.com/siyuan-note/siyuan
// Copyright (c) 2020-present, b3log.org
// SPDX-License-Identifier: AGPL-3.0-or-later

package model

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/88250/lute/ast"
	"github.com/siyuan-note/siyuan/kernel/apicontract"
	"github.com/siyuan-note/siyuan/kernel/util"
)

const dataRestoreManifestName = ".restore-manifest.json"

// dataRestoreManifest 描述快照包内全部文件，准备与提交阶段都必须重新核对。
type dataRestoreManifest struct {
	Version int                            `json:"version"`
	Created int64                          `json:"created"`
	Files   map[string]notebookArchiveFile `json:"files"`
}

var dataRestoreHTTPClient = &http.Client{Timeout: 60 * time.Minute}

var dataRestoreMu sync.Mutex
var dataRestoreState = apicontract.DataRestoreStatus{Skipped: []string{}}

// SetDataRestoreStatus 供接口层在提交前标记阶段，阶段名只用于前端映射。
func SetDataRestoreStatus(phase string, current, total int64, id string, skipped []string) {
	dataRestoreMu.Lock()
	defer dataRestoreMu.Unlock()
	dataRestoreState.Phase = phase
	dataRestoreState.Current = current
	dataRestoreState.Total = total
	dataRestoreState.ID = id
	dataRestoreState.Skipped = append([]string{}, skipped...)
	dataRestoreState.Updated = time.Now().Unix()
	if phase == "committing" {
		dataRestoreState.Message = Conf.Language(73)
	}
}

func GetDataRestoreStatus() apicontract.DataRestoreStatus {
	dataRestoreMu.Lock()
	defer dataRestoreMu.Unlock()
	status := dataRestoreState
	status.Skipped = append([]string{}, dataRestoreState.Skipped...)
	return status
}

func resetDataRestoreStatus() {
	dataRestoreMu.Lock()
	defer dataRestoreMu.Unlock()
	dataRestoreState = apicontract.DataRestoreStatus{Phase: "downloading", Message: Conf.Language(65), Skipped: []string{},
		Updated: time.Now().Unix()}
}

func failDataRestore(err error) {
	dataRestoreMu.Lock()
	defer dataRestoreMu.Unlock()
	dataRestoreState.Phase = "error"
	dataRestoreState.Message = err.Error()
	dataRestoreState.Updated = time.Now().Unix()
}

// PrepareRemoteDataRestore 下载远端快照到本机暂存区，复用既有预检生成安装计划。
func PrepareRemoteDataRestore(remoteURL, token string) (plan DataImportPlan, err error) {
	resetDataRestoreStatus()
	defer func() {
		if err != nil {
			failDataRestore(err)
		}
	}()
	base, err := normalizeDataRestoreURL(remoteURL)
	if err != nil {
		return
	}
	snapshot, err := fetchRemoteSnapshot(base, token)
	if err != nil {
		return
	}
	zipPath, err := downloadRemoteSnapshot(base, snapshot, token)
	if err != nil {
		return
	}
	defer os.Remove(zipPath)
	SetDataRestoreStatus("preparing", 0, 0, "", nil)
	plan, err = prepareDataImport(zipPath, true)
	if err != nil {
		return
	}
	SetDataRestoreStatus("prepared", 0, 0, plan.ID, nil)
	return
}

// CommitDataRestore 以镜像模式提交并重建索引，失败时由导入事务保留整份本地数据。
func CommitDataRestore(id, password string) (skipped []string, err error) {
	SetDataRestoreStatus("committing", 0, 0, id, nil)
	skipped, err = CommitDataImport(id, string(apicontract.DataImportMirror), password)
	if err != nil {
		failDataRestore(err)
		return
	}
	FullReindexDirect()
	SetDataRestoreStatus("done", 0, 0, id, skipped)
	return
}

func normalizeDataRestoreURL(remoteURL string) (string, error) {
	parsed, err := url.Parse(strings.TrimSpace(remoteURL))
	if err != nil || parsed.Scheme != "http" && parsed.Scheme != "https" || parsed.Host == "" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", errors.New(Conf.Language(478))
	}
	return strings.TrimSuffix(parsed.String(), "/"), nil
}

func dataRestoreRequest(method, target, token string) (*http.Response, error) {
	request, err := http.NewRequest(method, target, nil)
	if err != nil {
		return nil, err
	}
	if token != "" {
		request.Header.Set("Authorization", "Token "+token)
	}
	response, err := dataRestoreHTTPClient.Do(request)
	if err != nil {
		return nil, errors.New(Conf.Language(479))
	}
	if response.StatusCode != http.StatusOK {
		response.Body.Close()
		if response.StatusCode == http.StatusUnauthorized || response.StatusCode == http.StatusForbidden {
			return nil, errors.New(Conf.Language(480))
		}
		return nil, errors.New(Conf.Language(479))
	}
	return response, nil
}

func fetchRemoteSnapshot(base, token string) (snapshot apicontract.ExportSnapshotData, err error) {
	response, err := dataRestoreRequest(http.MethodPost, base+"/api/export/exportDataSnapshot", token)
	if err != nil {
		return
	}
	defer response.Body.Close()
	data, err := io.ReadAll(io.LimitReader(response.Body, 8*1024*1024))
	if err != nil {
		return
	}
	payload := struct {
		Code int                            `json:"code"`
		Msg  string                         `json:"msg"`
		Data apicontract.ExportSnapshotData `json:"data"`
	}{}
	if err = json.Unmarshal(data, &payload); err != nil {
		return
	}
	if payload.Code != 0 || payload.Data.Zip == "" || !strings.HasPrefix(payload.Data.Zip, "/export/") {
		if payload.Msg != "" {
			err = errors.New(payload.Msg)
		} else {
			err = errors.New(Conf.Language(422))
		}
		return
	}
	snapshot = payload.Data
	return
}

type dataRestoreProgressWriter struct {
	total   int64
	written int64
	updated int64
}

func (writer *dataRestoreProgressWriter) Write(p []byte) (int, error) {
	writer.written += int64(len(p))
	if writer.written-writer.updated >= 8*1024*1024 || writer.total > 0 && writer.written >= writer.total {
		writer.updated = writer.written
		SetDataRestoreStatus("downloading", writer.written, writer.total, "", nil)
	}
	return len(p), nil
}

func downloadRemoteSnapshot(base string, snapshot apicontract.ExportSnapshotData, token string) (string, error) {
	response, err := dataRestoreRequest(http.MethodGet, base+snapshot.Zip, token)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	output, err := os.CreateTemp(util.TempDir, "data-restore-*.zip")
	if err != nil {
		return "", err
	}
	path := output.Name()
	cleanup := func(cause error) (string, error) {
		output.Close()
		os.Remove(path)
		return "", cause
	}
	hash := sha256.New()
	progress := &dataRestoreProgressWriter{total: snapshot.Size}
	if _, err = io.Copy(io.MultiWriter(output, hash, progress), response.Body); err != nil {
		return cleanup(err)
	}
	if err = output.Sync(); err != nil {
		return cleanup(err)
	}
	if err = output.Close(); err != nil {
		os.Remove(path)
		return "", err
	}
	actual := notebookArchiveFile{Size: progress.written, SHA256: hex.EncodeToString(hash.Sum(nil))}
	if snapshot.Size > 0 && snapshot.Size != actual.Size ||
		snapshot.SHA256 != "" && snapshot.SHA256 != actual.SHA256 {
		os.Remove(path)
		return "", errors.New(Conf.Language(422))
	}
	SetDataRestoreStatus("downloading", actual.Size, actual.Size, "", nil)
	return path, nil
}

func dataImportIncomingFiles(root string) (map[string]notebookArchiveFile, error) {
	files, err := archiveDirectoryFiles(root)
	if err != nil {
		return nil, err
	}
	delete(files, dataRestoreManifestName)
	return files, nil
}

// verifyDataRestoreManifest 在准备和提交阶段核对清单与暂存文件完全一致。
func verifyDataRestoreManifest(root string, files map[string]notebookArchiveFile) (bool, error) {
	path := filepath.Join(root, dataRestoreManifestName)
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() || info.Size() > notebookArchiveMaxManifestSize {
		return false, errors.New(Conf.Language(422))
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return false, err
	}
	manifest := &dataRestoreManifest{}
	if json.Unmarshal(data, manifest) != nil || manifest.Version != 1 || len(manifest.Files) == 0 || len(manifest.Files) != len(files) {
		return false, errors.New(Conf.Language(422))
	}
	for name, expected := range manifest.Files {
		actual, ok := files[name]
		if !ok || actual != expected || !archiveRelativePath(name) || expected.Size < 0 || len(expected.SHA256) != 64 {
			return false, errors.New(Conf.Language(422))
		}
	}
	return true, nil
}

// dataRestoreRemovals 只镜像普通笔记本；加密笔记本和跳过的冲突目录整份保留。
func dataRestoreRemovals(files map[string]notebookArchiveFile, skipped []string) (removals []string, err error) {
	incoming := map[string]bool{}
	for name := range files {
		boxID := strings.SplitN(name, "/", 2)[0]
		if ast.IsNodeIDPattern(boxID) {
			incoming[boxID] = true
		}
	}
	entries, err := os.ReadDir(util.DataDir)
	if err != nil {
		return
	}
	removals = []string{}
	for _, entry := range entries {
		boxID := entry.Name()
		if !entry.IsDir() || !ast.IsNodeIDPattern(boxID) || slices.Contains(skipped, boxID) || IsEncryptedBox(boxID) {
			continue
		}
		root := filepath.Join(util.DataDir, boxID)
		if err = archiveWalk(root, func(name, _ string) error {
			path := boxID + "/" + name
			if !incoming[boxID] {
				removals = append(removals, path)
				return nil
			}
			if _, keep := files[path]; !keep {
				removals = append(removals, path)
			}
			return nil
		}); err != nil {
			return
		}
	}
	sort.Strings(removals)
	return
}

// cleanupEmptyNotebookDirs 在提交完成后移除镜像清空但未删除的空目录。
func cleanupEmptyNotebookDirs(removals []string) {
	dirs := map[string]bool{}
	for _, name := range removals {
		for dir := filepath.Dir(name); dir != "." && dir != "/"; dir = filepath.Dir(dir) {
			dirs[dir] = true
		}
	}
	names := make([]string, 0, len(dirs))
	for dir := range dirs {
		names = append(names, dir)
	}
	sort.Slice(names, func(i, j int) bool { return len(names[i]) > len(names[j]) })
	for _, name := range names {
		_ = os.Remove(filepath.Join(util.DataDir, filepath.FromSlash(name)))
	}
}
