package main

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestOccurrencesKeepOtherOrder(t *testing.T) {
	list, err := entries([]byte("# playlist\n../../music/a.mp3\n../../music/b.flac\n../../music/b.flac\n../../music/a.mp3\n"), "/playlists/2/one.m3u")
	if err != nil || !reflect.DeepEqual(list, []string{"/music/a.mp3", "/music/b.flac", "/music/b.flac", "/music/a.mp3"}) {
		t.Fatal("playlist entries")
	}
}

func TestLiveOwnerCleanup(t *testing.T) {
	origin := os.Getenv("P21_GONIC")
	if origin == "" {
		t.Skip("isolated Gonic fixture required")
	}
	u, _ := url.Parse(origin)
	music, e := os.OpenRoot(os.Getenv("P21_MUSIC"))
	if e != nil {
		t.Fatal(e)
	}
	defer music.Close()
	lists, e := os.OpenRoot(os.Getenv("P21_LISTS"))
	if e != nil {
		t.Fatal(e)
	}
	defer lists.Close()
	g := guard{stateDir: t.TempDir(), upstream: u, lists: lists, music: music, client: &http.Client{Timeout: 5 * time.Second}}
	cutoff, _ := strconv.ParseInt(os.Getenv("P21_CUTOFF"), 10, 64)
	size := func(id string) int {
		path, e := relativeFile(id)
		if e != nil {
			t.Fatal(e)
		}
		l, _, e := g.readList(path)
		if e != nil {
			t.Fatal(e)
		}
		return len(l)
	}
	adminList, otherList := os.Getenv("P21_ADMIN_LIST"), os.Getenv("P21_USER_LIST")
	clean := func(name, pw string) []string {
		salt := "unit-fixture"
		p := proof{Username: name, S: salt, T: fmt.Sprintf("%x", md5.Sum([]byte(pw+salt)))}
		b, _ := json.Marshal(cleanup{Proof: p, Files: []deletion{{ID: "file", Key: "imports/album/deleted.mp3", Cutoff: cutoff}}})
		w := httptest.NewRecorder()
		g.clean(w, httptest.NewRequest("POST", "/cleanup", bytes.NewReader(b)))
		if w.Code != 200 {
			t.Fatalf("cleanup status %d", w.Code)
		}
		var done []string
		if json.Unmarshal(w.Body.Bytes(), &done) != nil {
			t.Fatal("invalid response")
		}
		return done
	}
	if size(adminList) != 4 || size(otherList) != 4 {
		t.Fatal("setup")
	}
	// A new file at the same path keeps both old occurrences pending.
	file := filepath.Join(os.Getenv("P21_MUSIC"), "imports/album/deleted.mp3")
	if e := os.WriteFile(file, []byte("replacement"), 0600); e != nil {
		t.Fatal(e)
	}
	if len(clean("listener", os.Getenv("P21_PASSWORD"))) != 0 || size(otherList) != 4 {
		t.Fatal("replacement")
	}
	if e := os.Remove(file); e != nil {
		t.Fatal(e)
	}
	if len(clean("listener", os.Getenv("P21_PASSWORD"))) != 1 || size(otherList) != 2 || size(adminList) != 4 {
		t.Fatal("owner boundary")
	}
	if len(clean("admin", os.Getenv("P21_ADMIN_PASSWORD"))) != 1 || size(adminList) != 2 {
		t.Fatal("admin cleanup")
	}
}

func TestLineageSurvivesRestartButNotAnOwnerEdit(t *testing.T) {
	dir := t.TempDir()
	g := guard{stateDir: dir}
	a := time.Unix(10, 0)
	b := time.Unix(20, 0)
	items := []string{"/music/kept"}
	if err := g.saveTime("private", items, b, a.UnixNano()); err != nil {
		t.Fatal(err)
	}
	resumed := guard{stateDir: dir}
	for _, tc := range []struct {
		list []string
		m    time.Time
		want int64
	}{
		{items, b, a.UnixNano()}, {items, b.Add(time.Nanosecond), b.UnixNano() + 1}, {[]string{"/music/new"}, b, b.UnixNano()},
	} {
		got, err := resumed.originalTime("private", tc.list, tc.m)
		if err != nil || got != tc.want {
			t.Fatalf("lineage %d %v", got, err)
		}
	}
}
func TestReusedIDOnlyRemovesOldFavorite(t *testing.T) {
	var removed []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/rest/getStarred2" {
			io.WriteString(w, `{"subsonic-response":{"status":"ok","starred2":{"song":[{"id":"old","starred":"2020-01-01T00:00:00Z"},{"id":"new","starred":"2022-01-01T00:00:00Z"},{"id":"unknown"}]}}}`)
			return
		}
		removed = append(removed, r.FormValue("id"))
		io.WriteString(w, `{"subsonic-response":{"status":"ok"}}`)
	}))
	defer upstream.Close()
	u, _ := url.Parse(upstream.URL)
	g := guard{upstream: u, client: upstream.Client()}
	cutoff := time.Date(2021, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	var files []deletion
	for _, id := range []string{"old", "new", "unknown"} {
		files = append(files, deletion{ID: id, StarTrack: id, Cutoff: cutoff})
	}
	blocked := map[string]bool{}
	if err := g.cleanStars(context.Background(), proof{}, files, blocked); err != nil || !reflect.DeepEqual(removed, []string{"old"}) || !blocked["unknown"] {
		t.Fatal("star generation")
	}
}
func TestCrashAfterGonicWriteBeforeReceipt(t *testing.T) {
	dir := t.TempDir()
	g := guard{stateDir: dir}
	before, after := []string{"a", "b"}, []string{"a"}
	original := time.Unix(5, 0)
	modified := time.Unix(10, 0)
	written := time.Unix(20, 0)
	for _, edited := range []bool{false, true} {
		if err := g.prepareChange("id", before, after, modified, original.UnixNano()); err != nil {
			t.Fatal(err)
		}
		recovered := guard{stateDir: dir}
		want := original.UnixNano()
		if err := recovered.invalidatePending("other"); err != nil {
			t.Fatal(err)
		}
		if edited {
			if err := recovered.invalidatePending("id"); err != nil {
				t.Fatal(err)
			}
			want = written.UnixNano()
		}
		got, err := recovered.originalTime("id", after, written)
		if err != nil || got != want {
			t.Fatal("pending lineage", edited)
		}
	}
}

func TestNativeWriteKeepsUnselectedAliasAndReplaysBody(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	g := guard{stateDir: t.TempDir(), lists: root}
	a, b := "pl-Mi9hLm0zdQ==", "pl-Mi9iLm0zdQ=="
	original := time.Unix(5, 0)
	modified := time.Unix(10, 0)
	written := time.Unix(20, 0)
	before, after := []string{"a", "b"}, []string{"a"}
	for _, id := range []string{a, b} {
		if err := g.prepareChange(id, before, after, modified, original.UnixNano()); err != nil {
			t.Fatal(err)
		}
	}
	body := url.Values{"id": {a, b}, "playlistId": {b}}.Encode()
	req := httptest.NewRequest("POST", "/rest/updatePlaylist", strings.NewReader(body))
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	if err := g.beforeNativeWrite(req); err != nil {
		t.Fatal(err)
	}
	forwarded, _ := io.ReadAll(req.Body)
	if string(forwarded) != body {
		t.Fatal("body changed")
	}
	for id, want := range map[string]int64{a: written.UnixNano(), b: original.UnixNano()} {
		got, err := g.originalTime(id, after, written)
		if err != nil || got != want {
			t.Fatal("wrong playlist")
		}
	}
}
