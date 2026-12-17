package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"io"
	"os"
	"sync"
)

// RequestFrame represents an incoming request or cancel from client.
type RequestFrame struct {
	Type   string          `json:"type"` // "request" | "cancel"
	ID     string          `json:"id"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
}

// ResultFrame represents a successful response to client.
type ResultFrame struct {
	Type  string      `json:"type"` // "result"
	ID    string      `json:"id"`
	Value interface{} `json:"value"`
}

// ErrorDetail represents remote failure details.
type ErrorDetail struct {
	Name    string `json:"name"`
	Message string `json:"message"`
	Code    string `json:"code,omitempty"`
}

// ErrorFrame represents an error response to client.
type ErrorFrame struct {
	Type  string      `json:"type"` // "error"
	ID    string      `json:"id"`
	Error ErrorDetail `json:"error"`
}

// Transport handles framed I/O over stdin/stdout.
type Transport struct {
	in  io.Reader
	out io.Writer
	mu  sync.Mutex
}

func NewTransport() *Transport {
	return &Transport{
		in:  os.Stdin,
		out: os.Stdout,
	}
}

// ReadFrame reads a single 4-byte BE length-prefixed JSON frame.
func (t *Transport) ReadFrame() (*RequestFrame, error) {
	var length uint32
	if err := binary.Read(t.in, binary.BigEndian, &length); err != nil {
		return nil, err
	}
	if length == 0 || length > 64*1024*1024 {
		return nil, errors.New("invalid frame length")
	}

	buf := make([]byte, length)
	if _, err := io.ReadFull(t.in, buf); err != nil {
		return nil, err
	}

	var req RequestFrame
	if err := json.Unmarshal(buf, &req); err != nil {
		return nil, err
	}
	return &req, nil
}

// WriteResult writes a framed success response to stdout in a thread-safe manner.
func (t *Transport) WriteResult(id string, value interface{}) error {
	frame := ResultFrame{
		Type:  "result",
		ID:    id,
		Value: value,
	}
	return t.writeJSON(frame)
}

// WriteError writes a framed error response to stdout.
func (t *Transport) WriteError(id string, err ErrorDetail) error {
	frame := ErrorFrame{
		Type:  "error",
		ID:    id,
		Error: err,
	}
	return t.writeJSON(frame)
}

func (t *Transport) writeJSON(v interface{}) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}

	length := uint32(len(data))
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], length)

	t.mu.Lock()
	defer t.mu.Unlock()

	if _, err := t.out.Write(header[:]); err != nil {
		return err
	}
	if _, err := t.out.Write(data); err != nil {
		return err
	}
	return nil
}
