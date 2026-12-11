// SiYuan - https://github.com/siyuan-note/siyuan
// Copyright (c) 2020-present, b3log.org
// SPDX-License-Identifier: AGPL-3.0-or-later

package model

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/siyuan-note/siyuan/kernel/util"
)

const dataRestoreTestLocalBox = "20261020180000-localaa"
const dataRestoreTestSharedBox = "20261020180000-shareda"
const dataRestoreTestSkippedBox = "20261020180000-skipped"

func TestNormalizeDataRestoreURL(t *testing.T) {
	notebookArchiveTestWorkspace(t)
	valid := map[string]string{
		"https://example.com":             "https://example.com",
		"http://127.0.0.1:6806/":          "http://127.0.0.1:6806",
		"  https://example.com/siyuan/  ": "https://example.com/siyuan",
	}
	for input, expected := range valid {
		actual, err := normalizeDataRestoreURL(input)
		if err != nil || actual != expected {
			t.Fatalf("normalize %q: %q %v", input, actual, err)
		}
	}
	invalid := []string{"", "example.com", "ftp://example.com", "https://user@example.com",
		"https://example.com?a=1", "https://example.com#fragment", "https:///path", "https://"}
	for _, input := range invalid {
		if _, err := normalizeDataRestoreURL(input); err == nil {
			t.Fatalf("accepted invalid address %q", input)
		}
	}
}

func writeDataRestoreTestManifest(t *testing.T, root string, manifest *dataRestoreManifest) {
	t.Helper()
	data, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, dataRestoreManifestName), data, 0600); err != nil {
		t.Fatal(err)
	}
}

func TestVerifyDataRestoreManifest(t *testing.T) {
	notebookArchiveTestWorkspace(t)
	root := t.TempDir()
	if err := writeDataImportBytes(filepath.Join(root, dataRestoreTestSharedBox, "a.sy"), []byte("hello")); err != nil {
		t.Fatal(err)
	}
	files, err := dataImportIncomingFiles(root)
	if err != nil || len(files) != 1 {
		t.Fatalf("incoming files: %v %v", files, err)
	}
	if verified, verifyErr := verifyDataRestoreManifest(root, files); verified || verifyErr != nil {
		t.Fatalf("missing manifest was not reported as unverified: %v %v", verified, verifyErr)
	}
	writeDataRestoreTestManifest(t, root, &dataRestoreManifest{Version: 1, Created: 1, Files: files})
	if verified, verifyErr := verifyDataRestoreManifest(root, files); !verified || verifyErr != nil {
		t.Fatalf("matching manifest rejected: %v %v", verified, verifyErr)
	}

	name := dataRestoreTestSharedBox + "/a.sy"
	cases := map[string]func() *dataRestoreManifest{
		"unsupported version": func() *dataRestoreManifest {
			return &dataRestoreManifest{Version: 2, Files: files}
		},
		"empty files": func() *dataRestoreManifest {
			return &dataRestoreManifest{Version: 1, Files: map[string]notebookArchiveFile{}}
		},
		"missing entry": func() *dataRestoreManifest {
			return &dataRestoreManifest{Version: 1, Files: map[string]notebookArchiveFile{}}
		},
		"size mismatch": func() *dataRestoreManifest {
			return &dataRestoreManifest{Version: 1, Files: map[string]notebookArchiveFile{name: {Size: 99, SHA256: files[name].SHA256}}}
		},
		"hash mismatch": func() *dataRestoreManifest {
			return &dataRestoreManifest{Version: 1, Files: map[string]notebookArchiveFile{name: {Size: files[name].Size, SHA256: strings.Repeat("0", 64)}}}
		},
		"short hash": func() *dataRestoreManifest {
			return &dataRestoreManifest{Version: 1, Files: map[string]notebookArchiveFile{name: {Size: files[name].Size, SHA256: "abc"}}}
		},
		"unsafe path": func() *dataRestoreManifest {
			return &dataRestoreManifest{Version: 1, Files: map[string]notebookArchiveFile{"../evil": files[name]}}
		},
	}
	for label, build := range cases {
		writeDataRestoreTestManifest(t, root, build())
		if verified, verifyErr := verifyDataRestoreManifest(root, files); verified || verifyErr == nil {
			t.Fatalf("%s was not rejected: %v %v", label, verified, verifyErr)
		}
	}
	// 恢复清单缺失的条目数与暂存文件数不一致时也必须拒绝。
	writeDataRestoreTestManifest(t, root, &dataRestoreManifest{Version: 1, Files: files})
	if err = writeDataImportBytes(filepath.Join(root, dataRestoreTestSharedBox, "b.sy"), []byte("extra")); err != nil {
		t.Fatal(err)
	}
	extra, err := dataImportIncomingFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	if verified, verifyErr := verifyDataRestoreManifest(root, extra); verified || verifyErr == nil {
		t.Fatalf("extra staged file was not rejected: %v %v", verified, verifyErr)
	}
}

func TestDataRestoreRemovalsMirrorsOrdinaryNotebooks(t *testing.T) {
	kek := dataImportTestWorkspace(t)
	defer zeroAndClear(kek)
	for name, content := range map[string]string{
		dataRestoreTestLocalBox + "/a.sy":      "local only",
		dataRestoreTestSharedBox + "/a.sy":     "same",
		dataRestoreTestSharedBox + "/extra.sy": "extra",
		dataRestoreTestSkippedBox + "/a.sy":    "skipped",
	} {
		if err := writeDataImportBytes(filepath.Join(util.DataDir, filepath.FromSlash(name)), []byte(content)); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string]notebookArchiveFile{
		dataRestoreTestSharedBox + "/a.sy":   {Size: 4, SHA256: strings.Repeat("1", 64)},
		dataRestoreTestSharedBox + "/new.sy": {Size: 3, SHA256: strings.Repeat("2", 64)},
	}
	removals, err := dataRestoreRemovals(files, []string{dataRestoreTestSkippedBox})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(removals)
	expected := []string{dataRestoreTestLocalBox + "/a.sy", dataRestoreTestSharedBox + "/extra.sy"}
	if !reflect.DeepEqual(removals, expected) {
		t.Fatalf("removals: %v", removals)
	}
	for _, name := range removals {
		if strings.HasPrefix(name, dataImportTestID) {
			t.Fatal("encrypted notebook was scheduled for removal")
		}
	}
}

func dataRestoreTestSnapshot(t *testing.T) (string, map[string]notebookArchiveFile) {
	t.Helper()
	root := t.TempDir()
	if err := archiveWalk(util.DataDir, func(name, p string) error {
		return copyDataImportFile(p, filepath.Join(root, filepath.FromSlash(name)))
	}); err != nil {
		t.Fatal(err)
	}
	files, err := archiveDirectoryFiles(root)
	if err != nil {
		t.Fatal(err)
	}
	writeDataRestoreTestManifest(t, root, &dataRestoreManifest{Version: 1, Created: time.Now().Unix(), Files: files})
	return root, files
}

func dataRestoreTestServer(t *testing.T, zipPath string, files int, size int64, sha256 string, status int) (*httptest.Server, *[]string) {
	t.Helper()
	auth := []string{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth = append(auth, r.Header.Get("Authorization"))
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		switch r.URL.Path {
		case "/api/export/exportDataSnapshot":
			payload := map[string]any{"code": 0, "msg": "", "data": map[string]any{
				"zip": "/export/snapshot.zip", "files": files, "size": size, "sha256": sha256,
			}}
			if err := json.NewEncoder(w).Encode(payload); err != nil {
				t.Errorf("encode snapshot: %v", err)
			}
		case "/export/snapshot.zip":
			http.ServeFile(w, r, zipPath)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(server.Close)
	return server, &auth
}

func TestPrepareRemoteDataRestoreDownloadsAndVerifiesSnapshot(t *testing.T) {
	kek := dataImportTestWorkspace(t)
	defer zeroAndClear(kek)
	root, files := dataRestoreTestSnapshot(t)
	zipPath := dataImportTestZip(t, root)
	info, err := os.Stat(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	fingerprint, err := archiveFingerprint(file)
	file.Close()
	if err != nil {
		t.Fatal(err)
	}
	server, auth := dataRestoreTestServer(t, zipPath, len(files), info.Size(), fingerprint.SHA256, http.StatusOK)
	plan, err := PrepareRemoteDataRestore(server.URL+"/", "restore-token")
	if err != nil {
		t.Fatal(err)
	}
	defer CancelDataImport(plan.ID)
	if !reflect.DeepEqual(plan.Conflicts, []string{dataImportTestID}) {
		t.Fatalf("conflicts: %v", plan.Conflicts)
	}
	if !reflect.DeepEqual(plan.Encrypted, []string{dataImportTestID}) {
		t.Fatalf("encrypted: %v", plan.Encrypted)
	}
	for _, header := range *auth {
		if header != "Token restore-token" {
			t.Fatalf("missing token header: %q", header)
		}
	}
	if status := GetDataRestoreStatus(); status.Phase != "prepared" || status.ID != plan.ID {
		t.Fatalf("status: %+v", status)
	}
}

func TestPrepareRemoteDataRestoreRejectsSnapshotMismatch(t *testing.T) {
	kek := dataImportTestWorkspace(t)
	defer zeroAndClear(kek)
	root, files := dataRestoreTestSnapshot(t)
	zipPath := dataImportTestZip(t, root)
	info, err := os.Stat(zipPath)
	if err != nil {
		t.Fatal(err)
	}
	server, _ := dataRestoreTestServer(t, zipPath, len(files), info.Size()+1, "", http.StatusOK)
	if _, err = PrepareRemoteDataRestore(server.URL, ""); err == nil {
		t.Fatal("accepted a snapshot with a mismatched size")
	}
	if status := GetDataRestoreStatus(); status.Phase != "error" {
		t.Fatalf("failure status: %+v", status)
	}
}

func TestPrepareRemoteDataRestoreReportsAuthenticationFailure(t *testing.T) {
	kek := dataImportTestWorkspace(t)
	defer zeroAndClear(kek)
	server, _ := dataRestoreTestServer(t, "", 0, 0, "", http.StatusUnauthorized)
	_, err := PrepareRemoteDataRestore(server.URL, "wrong-token")
	if err == nil || err.Error() != Conf.Language(480) {
		t.Fatalf("authentication error: %v", err)
	}
	if status := GetDataRestoreStatus(); status.Phase != "error" {
		t.Fatalf("failure status: %+v", status)
	}
}
