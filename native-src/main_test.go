package main

import (
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func closeForwarder(f *forwarder) {
	f.transport.CloseIdleConnections()
	f.emptyOnce.Transport.(*http.Transport).CloseIdleConnections()
}

func TestTransportUsesHTTP1AndNoAmbientProxy(t *testing.T) {
	forwarder, err := newForwarder("")
	if err != nil {
		t.Fatal(err)
	}
	defer closeForwarder(forwarder)
	if got := forwarder.transport.TLSClientConfig.NextProtos; len(got) != 1 || got[0] != "http/1.1" {
		t.Fatal(got)
	}
	if forwarder.transport.Proxy != nil {
		t.Fatal("an unset proxy must not read ambient proxy variables")
	}
	if !forwarder.emptyOnce.Transport.(*http.Transport).DisableKeepAlives {
		t.Fatal("empty idempotent POST must not use a replayable pooled connection")
	}
}

func TestExplicitProxyKeepsNoProxy(t *testing.T) {
	t.Setenv("NO_PROXY", "bypass.invalid")
	var proxied int
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { proxied++; w.WriteHeader(500) }))
	defer proxy.Close()
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.Write([]byte("direct")) }))
	defer origin.Close()
	address := strings.Replace(proxy.URL, "http://", "http://example:TEST-ONLY@", 1)
	forwarder, err := newForwarder(address)
	if err != nil {
		t.Fatal(err)
	}
	defer closeForwarder(forwarder)
	for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY"} {
		if _, ok := os.LookupEnv(key); ok {
			t.Fatalf("%s remains after initialization", key)
		}
	}
	for _, protocol := range []string{"https", "http"} {
		for _, dest := range []string{"bypass.invalid", "through.invalid"} {
			req, _ := http.NewRequest(http.MethodPost, protocol+"://"+dest, nil)
			got, err := forwarder.transport.Proxy(req)
			if err != nil || dest == "bypass.invalid" && got != nil || dest == "through.invalid" && (got == nil || got.String() != address) {
				t.Fatalf("unexpected proxy choice for %s", req.URL)
			}
		}
	}
	response, err := forwarder.client.Get(origin.URL)
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(response.Body)
	response.Body.Close()
	if string(body) != "direct" || proxied != 0 {
		t.Fatalf("body %q, proxied %d", body, proxied)
	}
}

func TestStartupNeedsAnExplicitValidProxyChoice(t *testing.T) {
	for _, data := range []string{
		"{}", `{"type":"request"}`, `{"type":"configure","version":"2"}`,
		`{"type":"configure","version":"1","proxy":""}`,
		`{"type":"configure","version":"2","proxy":null}`,
		`{"type":"configure","version":"2","proxy":"socks://example:TEST-ONLY@localhost:123"}`,
	} {
		if f, err := configure([]byte(data)); err == nil || f != nil || strings.Contains(err.Error(), "TEST-ONLY") {
			t.Fatal("invalid startup frame accepted or disclosed")
		}
	}
	if got := requestError(errors.New("failure from http://example:TEST-ONLY@localhost:123")); strings.Contains(got, "TEST-ONLY") {
		t.Fatal("error disclosed the proxy")
	}
}

func TestNoBodyGzipIsMetadata(t *testing.T) {
	for _, test := range []struct {
		method string
		status int
	}{{"HEAD", 200}, {"GET", 204}, {"GET", 304}} {
		response := &http.Response{StatusCode: test.status, Request: &http.Request{Method: test.method}, Header: http.Header{"Content-Encoding": []string{"gzip"}}, Body: http.NoBody}
		body, err := decodedBody(response)
		if err != nil {
			t.Fatalf("%s %d: %v", test.method, test.status, err)
		}
		body.Close()
	}
}

// This is the real process, not run() with os.Stdout replaced across test runners.
func TestHelperExitsAtEndOfStdin(t *testing.T) {
	binary := t.TempDir() + "/forwarder"
	command := exec.Command("go", "build", "-o", binary, ".")
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, output)
	}
	helper := exec.Command(binary)
	stdout, err := helper.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdin, err := helper.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := helper.Start(); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(stdin, `{"type":"configure","version":"2","proxy":""}`+"\n"); err != nil {
		t.Fatal(err)
	}
	first := make(chan byte, 1)
	go func() {
		buffer := []byte{0}
		_, err := stdout.Read(buffer)
		if err == nil {
			first <- buffer[0]
		}
	}()
	select {
	case <-first:
	case <-time.After(3 * time.Second):
		helper.Process.Kill()
		t.Fatal("helper did not become ready")
	}
	stdin.Close()
	done := make(chan error, 1)
	go func() { done <- helper.Wait() }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		helper.Process.Kill()
		t.Fatal("helper did not exit when its parent closed stdin")
	}
}
