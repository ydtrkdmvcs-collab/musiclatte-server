// Gonic v0.22 stores occurrence positions in its M3U, including unindexed paths.
// The private socket serializes conditional cleanup with ordinary Gonic playlist writes.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"path"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

type proof struct{ Username, S, T string }
type deletion struct {
	ID, Key, StarTrack string
	Cutoff             int64
}
type cleanup struct {
	Proof proof
	Files []deletion
}
type playlist struct {
	ID, Owner string
	SongCount int
}
type envelope struct {
	Result struct {
		Status    string
		Playlists *struct{ Playlist []playlist }
		Starred2  *struct {
			Song []struct{ ID, Starred string }
		}
	} `json:"subsonic-response"`
}
type guard struct {
	stateDir     string
	upstream     *url.URL
	lists, music *os.Root
	mu           sync.Mutex
	client       *http.Client
}

var deferCleanup = errors.New("playlist cleanup pending")

func entries(raw []byte, filename string) ([]string, error) {
	if !utf8.Valid(raw) || bytes.IndexByte(raw, 0) >= 0 {
		return nil, deferCleanup
	}
	result := []string{}
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if !path.IsAbs(line) {
			line = path.Join(path.Dir(filename), line)
		}
		result = append(result, line)
	}
	return result, scanner.Err()
}
func relativeFile(id string) (string, error) {
	encoded, ok := strings.CutPrefix(id, "pl-")
	b, err := base64.URLEncoding.DecodeString(encoded)
	s := string(b)
	if !ok || err != nil || !fs.ValidPath(s) || path.Clean(s) != s || strings.ContainsAny(s, "\\\x00") || !utf8.ValidString(s) || (path.Ext(s) != ".m3u" && path.Ext(s) != ".m3u8") {
		return "", deferCleanup
	}
	return s, nil
}
func (g *guard) readList(rel string) ([]string, time.Time, error) {
	parent := ""
	for _, part := range strings.Split(rel, "/") {
		parent = path.Join(parent, part)
		s, err := g.lists.Lstat(parent)
		if err != nil || s.Mode()&os.ModeSymlink != 0 {
			return nil, time.Time{}, deferCleanup
		}
	}
	f, err := g.lists.Open(rel)
	if err != nil {
		return nil, time.Time{}, err
	}
	defer f.Close()
	s, err := f.Stat()
	if err != nil || !s.Mode().IsRegular() || s.Sys().(*syscall.Stat_t).Nlink != 1 || s.Size() > 4<<20 {
		return nil, time.Time{}, deferCleanup
	}
	raw, err := io.ReadAll(io.LimitReader(f, (4<<20)+1))
	if err != nil || int64(len(raw)) != s.Size() {
		return nil, time.Time{}, deferCleanup
	}
	list, err := entries(raw, path.Join("/playlists", rel))
	return list, s.ModTime(), err
}
func (g *guard) call(ctx context.Context, p proof, operation string, params url.Values) (envelope, error) {
	var result envelope
	for k, v := range map[string]string{"u": p.Username, "s": p.S, "t": p.T, "v": "1.15.0", "c": "musiclatte", "f": "json"} {
		params.Set(k, v)
	}
	req, err := http.NewRequestWithContext(ctx, "POST", g.upstream.String()+"/rest/"+operation, strings.NewReader(params.Encode()))
	if err != nil {
		return result, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := g.client.Do(req)
	if err != nil {
		return result, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return result, deferCleanup
	}
	if err = json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(&result); err != nil || result.Result.Status != "ok" {
		return result, deferCleanup
	}
	return result, nil
}
func (g *guard) absent(key string) bool {
	if !utf8.ValidString(key) || key == "" || path.IsAbs(key) || key == "." || key == ".." || strings.HasPrefix(key, "../") || path.Clean(key) != key || strings.ContainsAny(key, "\\\x00") {
		return false
	}
	dir := ""
	for _, part := range strings.Split(key, "/") {
		dir = path.Join(dir, part)
		s, err := g.music.Lstat(dir)
		if errors.Is(err, os.ErrNotExist) {
			return true
		}
		if err != nil || s.Mode()&os.ModeSymlink != 0 {
			return false
		}
	}
	return false
}

// A cleanup changes Gonic's M3U mtime. Retain the original time only while both
// the full ordered contents and post-write mtime remain exactly as we verified.
type lineage struct {
	Stamp    string
	Original int64
	Expected string
}

func stamp(items []string, modified time.Time) string {
	b, _ := json.Marshal(items)
	return fmt.Sprintf("%d-%x", modified.UnixNano(), sha256.Sum256(b))
}
func (g *guard) receiptPath(id string) string {
	return path.Join(g.stateDir, fmt.Sprintf("playlist-%x.json", sha256.Sum256([]byte(id))))
}
func (g *guard) originalTime(id string, items []string, modified time.Time) (int64, error) {
	data, err := os.ReadFile(g.receiptPath(id))
	if errors.Is(err, os.ErrNotExist) {
		return modified.UnixNano(), nil
	}
	if err != nil {
		return 0, err
	}
	var saved lineage
	if json.Unmarshal(data, &saved) != nil {
		return 0, deferCleanup
	}
	if saved.Stamp == stamp(items, modified) {
		return saved.Original, nil
	}
	if saved.Expected != "" && saved.Expected == stamp(items, time.Time{}) {
		if err = g.saveTime(id, items, modified, saved.Original); err != nil {
			return 0, err
		}
		return saved.Original, nil
	}
	return modified.UnixNano(), nil
}
func (g *guard) invalidatePending(id string) error {
	target := g.receiptPath(id)
	data, err := os.ReadFile(target)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var saved lineage
	if json.Unmarshal(data, &saved) != nil {
		return deferCleanup
	}
	if saved.Expected == "" {
		return nil
	}
	// Finish a previous owner's authorized write before a native request can
	// race it. A later real edit will change the verified content/mtime stamp.
	if rel, err := relativeFile(id); err == nil {
		items, modified, err := g.readList(rel)
		if err == nil && stamp(items, time.Time{}) == saved.Expected {
			return g.saveTime(id, items, modified, saved.Original)
		}
	}
	saved.Expected = ""
	return g.writeState(target, saved)
}
func (g *guard) prepareChange(id string, before, after []string, modified time.Time, original int64) error {
	return g.writeState(g.receiptPath(id), lineage{Stamp: stamp(before, modified), Original: original, Expected: stamp(after, time.Time{})})
}

// Inspect the same form fields Gonic reads, then replay the original HTTP body.
type replayBody struct {
	io.Reader
	io.Closer
}

func (g *guard) beforeNativeWrite(r *http.Request) error {
	original := r.Body
	var consumed bytes.Buffer
	if original != nil {
		r.Body = replayBody{io.TeeReader(original, &consumed), original}
	}
	err := r.ParseForm()
	if original != nil {
		r.Body = replayBody{io.MultiReader(&consumed, original), original}
	}
	if err != nil {
		return err
	}
	for _, field := range []string{"id", "playlistId"} {
		values, ok := r.Form[field]
		if !ok || len(values) == 0 {
			continue
		}
		enc, ok := strings.CutPrefix(values[0], "pl-")
		if !ok {
			return nil
		}
		raw, err := base64.URLEncoding.DecodeString(enc)
		if err != nil {
			return nil
		}
		return g.invalidatePending("pl-" + base64.URLEncoding.EncodeToString([]byte(path.Clean(string(raw)))))
	}
	return nil
}
func (g *guard) saveTime(id string, items []string, modified time.Time, original int64) error {
	return g.writeState(g.receiptPath(id), lineage{Stamp: stamp(items, modified), Original: original})
}
func (g *guard) writeState(target string, value any) error {
	f, err := os.CreateTemp(g.stateDir, ".playlist-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(value)
	if err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if err = os.Rename(f.Name(), target); err != nil {
		return err
	}
	dir, err := os.Open(g.stateDir)
	if err != nil {
		return err
	}
	defer dir.Close()
	return dir.Sync()
}
func (g *guard) cleanStars(ctx context.Context, p proof, files []deletion, blocked map[string]bool) error {
	cutoffs := map[string]deletion{}
	for _, f := range files {
		if f.StarTrack != "" {
			cutoffs[f.StarTrack] = f
		}
	}
	if len(cutoffs) == 0 {
		return nil
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	result, err := g.call(ctx, p, "getStarred2", url.Values{})
	if err != nil || result.Result.Starred2 == nil {
		return deferCleanup
	}
	for _, song := range result.Result.Starred2.Song {
		f, ok := cutoffs[song.ID]
		if !ok {
			continue
		}
		when, err := time.Parse(time.RFC3339Nano, song.Starred)
		if err != nil {
			blocked[f.ID] = true
			continue
		}
		if when.Before(time.UnixMilli(f.Cutoff)) {
			if _, err = g.call(ctx, p, "unstar", url.Values{"id": {song.ID}}); err != nil {
				return err
			}
		}
	}
	return nil
}
func (g *guard) cleanList(ctx context.Context, p proof, pl playlist, files []deletion, blocked map[string]bool) error {
	g.mu.Lock()
	defer g.mu.Unlock()
	rel, err := relativeFile(pl.ID)
	if err != nil {
		return err
	}
	before, modified, err := g.readList(rel)
	if err != nil {
		return err
	}
	original, err := g.originalTime(pl.ID, before, modified)
	if err != nil {
		return err
	}
	targets := map[string]deletion{}
	for _, f := range files {
		targets["/music/"+f.Key] = f
	}
	kept := []string{}
	indexes := url.Values{"playlistId": {pl.ID}}
	for i, entry := range before {
		f, ok := targets[entry]
		if ok {
			if original > time.UnixMilli(f.Cutoff).UnixNano() || !g.absent(f.Key) {
				blocked[f.ID] = true
			} else {
				indexes.Add("songIndexToRemove", strconv.Itoa(i))
				continue
			}
		}
		kept = append(kept, entry)
	}
	if len(kept) == len(before) {
		return nil
	}
	if err = g.prepareChange(pl.ID, before, kept, modified, original); err != nil {
		return err
	}
	if _, err = g.call(ctx, p, "updatePlaylist", indexes); err != nil {
		return err
	}
	after, written, err := g.readList(rel)
	if err != nil || !slices.Equal(kept, after) {
		return deferCleanup
	}
	return g.saveTime(pl.ID, after, written, original)
}
func (g *guard) clean(w http.ResponseWriter, r *http.Request) {
	if r.Method != "POST" || r.URL.Path != "/cleanup" {
		http.NotFound(w, r)
		return
	}
	var work cleanup
	if json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(&work) != nil || len(work.Files) == 0 || len(work.Files) > 128 {
		w.WriteHeader(400)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
	defer cancel()
	result, err := g.call(ctx, work.Proof, "getPlaylists", url.Values{})
	if err != nil || result.Result.Playlists == nil {
		w.WriteHeader(503)
		return
	}
	blocked := map[string]bool{}
	allReadable := true
	for _, pl := range result.Result.Playlists.Playlist {
		if pl.Owner != work.Proof.Username {
			continue
		}
		if err = g.cleanList(ctx, work.Proof, pl, work.Files, blocked); err != nil {
			allReadable = false
		}
	}
	if err = g.cleanStars(ctx, work.Proof, work.Files, blocked); err != nil {
		w.WriteHeader(409)
		return
	}
	done := []string{}
	for _, f := range work.Files {
		if allReadable && !blocked[f.ID] {
			done = append(done, f.ID)
		}
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(done)
}
func (g *guard) public() http.Handler {
	proxy := httputil.NewSingleHostReverseProxy(g.upstream)
	proxy.ErrorLog = log.New(io.Discard, "", 0)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Only known streaming/read operations may bypass the write lock.
		switch strings.TrimSuffix(r.URL.EscapedPath(), ".view") {
		case "/rest/stream", "/rest/download", "/rest/getCoverArt", "/rest/getLyrics", "/rest/getSong", "/rest/getAlbum", "/rest/getMusicDirectory", "/rest/getIndexes", "/rest/ping":
		default:
			g.mu.Lock()
			defer g.mu.Unlock()
		}
		operation := strings.TrimSuffix(path.Base(path.Clean(r.URL.Path)), ".view")
		switch strings.ToLower(operation) {
		case "createplaylist", "updateplaylist", "deleteplaylist":
			if err := g.beforeNativeWrite(r); err != nil {
				w.WriteHeader(http.StatusServiceUnavailable)
				return
			}
		}
		proxy.ServeHTTP(w, r)
	})
}
func main() {
	upstream, _ := url.Parse("http://127.0.0.1:4747")
	lists, err := os.OpenRoot("/playlists")
	if err != nil {
		os.Exit(1)
	}
	music, err := os.OpenRoot("/music")
	if err != nil {
		os.Exit(1)
	}
	g := guard{stateDir: "/playlist-control", upstream: upstream, lists: lists, music: music, client: &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	socket := "/playlist-control/cleanup.sock"
	if err := os.Remove(socket); err != nil && !errors.Is(err, os.ErrNotExist) {
		os.Exit(1)
	}
	listener, err := net.Listen("unix", socket)
	if err != nil || os.Chmod(socket, 0600) != nil {
		os.Exit(1)
	}
	go func() {
		server := http.Server{Handler: http.HandlerFunc(g.clean), ReadHeaderTimeout: 5 * time.Second}
		if server.Serve(listener) != nil {
			os.Exit(1)
		}
	}()
	server := http.Server{Addr: ":80", Handler: g.public(), ReadHeaderTimeout: 10 * time.Second}
	if server.ListenAndServe() != nil {
		os.Exit(1)
	}
}
