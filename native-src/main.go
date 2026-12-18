// Google traffic uses Go's TLS and HTTP clients, as Antigravity's language server does.
// The JavaScript endpoint retains model injection and speaks framed JSON over stdio.
package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	badConfigExit = 78
	chunkSize     = 32 * 1024
	// The local endpoint accepts a 64 MiB request. Base64 and the JSON frame fit here.
	maxLine = 96 * 1024 * 1024
)

var badConfig = errors.New("invalid forwarder configuration")

type Header struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type Message struct {
	Type    string   `json:"type"`
	ID      uint64   `json:"id"`
	Method  string   `json:"method,omitempty"`
	URL     string   `json:"url,omitempty"`
	Headers []Header `json:"headers,omitempty"`
	Body    []byte   `json:"body,omitempty"`
	Status  int      `json:"status,omitempty"`
	Data    []byte   `json:"data,omitempty"`
	Error   string   `json:"error,omitempty"`
	Version string   `json:"version,omitempty"`
}

type call struct {
	ctx    context.Context
	cancel context.CancelFunc
	ack    chan struct{}
}

type forwarder struct {
	client    *http.Client
	emptyOnce *http.Client
	transport *http.Transport
	encoder   *json.Encoder
	writeMu   sync.Mutex
	callsMu   sync.Mutex
	calls     map[uint64]*call
	wg        sync.WaitGroup
}

func newForwarder(proxy string) (*forwarder, error) {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{MinVersion: tls.VersionTLS12, NextProtos: []string{"http/1.1"}}
	transport.ForceAttemptHTTP2 = false
	transport.DialContext = (&net.Dialer{Timeout: 10 * time.Second, KeepAlive: 30 * time.Second}).DialContext
	// No ambient proxy: the endpoint deliberately selects the only allowed value.
	transport.Proxy = nil
	if proxy != "" {
		parsed, err := url.Parse(proxy)
		if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
			transport.CloseIdleConnections()
			return nil, fmt.Errorf("invalid HTTP proxy")
		}
		// Let Go match NO_PROXY and loopback addresses. The first call caches
		// the bypass rules. Only a marker goes in the environment, never the
		// selected URL or its credentials. No request uses the marker itself.
		for _, key := range []string{"HTTP_PROXY", "HTTPS_PROXY"} {
			if err := os.Setenv(key, "http://proxy.invalid"); err != nil {
				return nil, fmt.Errorf("could not configure HTTP proxy")
			}
			defer os.Unsetenv(key)
		}
		if _, err := http.ProxyFromEnvironment(&http.Request{URL: parsed}); err != nil {
			return nil, fmt.Errorf("could not configure HTTP proxy")
		}
		transport.Proxy = func(r *http.Request) (*url.URL, error) {
			useProxy, err := http.ProxyFromEnvironment(r)
			if err != nil || useProxy == nil {
				return nil, err
			}
			return parsed, nil
		}
	}
	// An empty POST with an idempotency key is replayable by net/http even
	// without GetBody. A fresh connection may not take that retry path.
	emptyTransport := transport.Clone()
	emptyTransport.DisableKeepAlives = true
	redirects := func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse }
	return &forwarder{
		client:    &http.Client{Transport: transport, CheckRedirect: redirects},
		emptyOnce: &http.Client{Transport: emptyTransport, CheckRedirect: redirects},
		transport: transport,
		encoder:   json.NewEncoder(os.Stdout),
		calls:     make(map[uint64]*call),
	}, nil
}

func (f *forwarder) emit(message Message) error {
	f.writeMu.Lock()
	defer f.writeMu.Unlock()
	return f.encoder.Encode(message)
}

func (f *forwarder) register(id uint64) (*call, error) {
	f.callsMu.Lock()
	defer f.callsMu.Unlock()
	if _, exists := f.calls[id]; exists {
		return nil, fmt.Errorf("duplicate request id")
	}
	ctx, cancel := context.WithCancel(context.Background())
	entry := &call{ctx: ctx, cancel: cancel, ack: make(chan struct{})}
	f.calls[id] = entry
	f.wg.Add(1)
	return entry, nil
}

func (f *forwarder) finish(id uint64) {
	f.callsMu.Lock()
	entry := f.calls[id]
	delete(f.calls, id)
	f.callsMu.Unlock()
	if entry != nil {
		entry.cancel()
		f.wg.Done()
	}
}

func (f *forwarder) cancel(id uint64) {
	f.callsMu.Lock()
	entry := f.calls[id]
	f.callsMu.Unlock()
	if entry != nil {
		entry.cancel()
	}
}

func (f *forwarder) acknowledge(id uint64) {
	f.callsMu.Lock()
	entry := f.calls[id]
	f.callsMu.Unlock()
	if entry != nil {
		select {
		case entry.ack <- struct{}{}:
		case <-entry.ctx.Done():
		}
	}
}

func (f *forwarder) cancelAll() {
	f.callsMu.Lock()
	entries := make([]*call, 0, len(f.calls))
	for _, entry := range f.calls {
		entries = append(entries, entry)
	}
	f.callsMu.Unlock()
	for _, entry := range entries {
		entry.cancel()
	}
}

func hopByHop(name string) bool {
	switch strings.ToLower(name) {
	case "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length", "expect":
		return true
	}
	return false
}

// Go automatically decompresses only compression it negotiated itself. Antigravity's
// explicit Accept-Encoding is retained, so its gzip/deflate response is decoded here.
func decodedBody(response *http.Response) (io.ReadCloser, error) {
	// HEAD, 204 and 304 may carry representation metadata without a body.
	if (response.Request != nil && response.Request.Method == http.MethodHead) || response.StatusCode == http.StatusNoContent || response.StatusCode == http.StatusNotModified {
		return response.Body, nil
	}
	if response.Uncompressed {
		return response.Body, nil
	}
	switch strings.ToLower(strings.TrimSpace(response.Header.Get("Content-Encoding"))) {
	case "", "identity":
		return response.Body, nil
	case "gzip", "x-gzip":
		reader, err := gzip.NewReader(response.Body)
		if err != nil {
			response.Body.Close()
			return nil, err
		}
		return reader, nil
	case "deflate":
		reader, err := zlib.NewReader(response.Body)
		if err != nil {
			response.Body.Close()
			return nil, err
		}
		return reader, nil
	default:
		response.Body.Close()
		return nil, fmt.Errorf("unsupported content encoding")
	}
}

func (f *forwarder) start(message Message) {
	entry, err := f.register(message.ID)
	if err != nil {
		f.emit(Message{Type: "error", ID: message.ID, Error: err.Error()})
		return
	}
	go func() {
		defer f.finish(message.ID)
		f.serve(entry, message)
	}()
}

// Transport errors can quote request URLs, headers and arbitrary proxy replies.
// Only a fixed reason travels back to the daemon and its log.
func requestError(err error) string {
	var dns *net.DNSError
	var cert *tls.CertificateVerificationError
	switch {
	case errors.Is(err, syscall.ECONNREFUSED), runtime.GOOS == "windows" && errors.Is(err, syscall.Errno(10061)): // WSAECONNREFUSED
		return "connection refused"
	case errors.Is(err, context.Canceled):
		return "request canceled"
	case os.IsTimeout(err):
		return "request timed out"
	case errors.As(err, &dns):
		return "DNS lookup failed"
	case errors.As(err, &cert):
		return "TLS verification failed"
	default:
		return "HTTP transport failed"
	}
}

func (f *forwarder) serve(entry *call, message Message) {
	httpRequest, err := http.NewRequestWithContext(entry.ctx, message.Method, message.URL, bytes.NewReader(message.Body))
	if err != nil {
		f.emit(Message{Type: "error", ID: message.ID, Error: "invalid HTTP request"})
		return
	}
	httpRequest.ContentLength = int64(len(message.Body))
	// A non-empty POST may not be replayed after a partial write either.
	httpRequest.GetBody = nil
	for _, header := range message.Headers {
		if !hopByHop(header.Name) {
			httpRequest.Header.Add(header.Name, header.Value)
		}
	}
	client := f.client
	if httpRequest.Body == http.NoBody {
		_, idempotent := httpRequest.Header["Idempotency-Key"]
		_, xIdempotent := httpRequest.Header["X-Idempotency-Key"]
		if idempotent || xIdempotent {
			client = f.emptyOnce
		}
	}
	response, err := client.Do(httpRequest)
	if err != nil {
		f.emit(Message{Type: "error", ID: message.ID, Error: requestError(err)})
		return
	}
	body, err := decodedBody(response)
	if err != nil {
		f.emit(Message{Type: "error", ID: message.ID, Error: "could not decode HTTP response"})
		return
	}
	defer body.Close()
	headers := make([]Header, 0, len(response.Header))
	for name, values := range response.Header {
		if response.Uncompressed && strings.EqualFold(name, "Content-Encoding") {
			continue
		}
		for _, value := range values {
			headers = append(headers, Header{Name: name, Value: value})
		}
	}
	if err := f.emit(Message{Type: "head", ID: message.ID, Status: response.StatusCode, Headers: headers}); err != nil {
		return
	}
	buffer := make([]byte, chunkSize)
	for {
		n, readErr := body.Read(buffer)
		if n > 0 {
			// One outstanding chunk per request bounds a slow response's memory.
			if err := f.emit(Message{Type: "data", ID: message.ID, Data: append([]byte(nil), buffer[:n]...)}); err != nil {
				return
			}
			select {
			case <-entry.ctx.Done():
				return
			case <-entry.ack:
			}
		}
		if readErr != nil {
			if readErr != io.EOF && entry.ctx.Err() == nil {
				f.emit(Message{Type: "error", ID: message.ID, Error: requestError(readErr)})
			} else if entry.ctx.Err() == nil {
				f.emit(Message{Type: "end", ID: message.ID})
			}
			return
		}
	}
}

// Require a distinct first frame, including an explicit empty proxy for direct
// connections. An incomplete or incompatible startup cannot silently go direct.
func configure(data []byte) (*forwarder, error) {
	var config struct {
		Type, Version string
		Proxy         *string
	}
	if json.Unmarshal(data, &config) != nil || config.Type != "configure" || config.Version != "2" || config.Proxy == nil {
		return nil, fmt.Errorf("invalid startup frame")
	}
	return newForwarder(*config.Proxy)
}

func run() error {
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), maxLine)
	if !scanner.Scan() {
		return scanner.Err()
	}
	f, err := configure(scanner.Bytes())
	if err != nil {
		return badConfig
	}
	defer f.transport.CloseIdleConnections()
	defer f.emptyOnce.Transport.(*http.Transport).CloseIdleConnections()
	if err := f.emit(Message{Type: "ready", Version: "2"}); err != nil {
		return err
	}
	for scanner.Scan() {
		var message Message
		if err := json.Unmarshal(scanner.Bytes(), &message); err != nil {
			return fmt.Errorf("invalid input frame")
		}
		switch message.Type {
		case "request":
			f.start(message)
		case "ack":
			f.acknowledge(message.ID)
		case "cancel":
			f.cancel(message.ID)
		case "shutdown":
			f.cancelAll()
			f.wg.Wait()
			return nil
		default:
			return fmt.Errorf("unknown input frame")
		}
	}
	f.cancelAll()
	f.wg.Wait()
	if err := scanner.Err(); err != nil && !errors.Is(err, io.EOF) {
		return err
	}
	return nil
}

func main() {
	if err := run(); err != nil {
		if errors.Is(err, badConfig) {
			os.Exit(badConfigExit)
		}
		os.Exit(1)
	}
}
