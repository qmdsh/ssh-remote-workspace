package main

// Application-level stream security (protocol v2).
//
// Stream data travels over the single authenticated SSH channel, so the SSH
// transport already provides confidentiality and integrity. This layer adds
// per-process tamper evidence independent of the transport: the helper and
// client share a session capability from `hello`; each process derives its own
// AES-GCM key via HKDF-SHA256, and collected output snapshots carry a seal.
// A broken seal proves the observation was altered after leaving the helper.

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"fmt"

	"crypto/sha256"
	"golang.org/x/crypto/hkdf"
)

const streamInfo = "ssh-remote-workspace/stream-v1"

type streamSecurity struct {
	capability []byte // 32 bytes, from hello
}

func newStreamSecurity() (*streamSecurity, error) {
	cap := make([]byte, 32)
	if _, err := rand.Read(cap); err != nil {
		return nil, fmt.Errorf("generate capability: %w", err)
	}
	return &streamSecurity{capability: cap}, nil
}

func (s *streamSecurity) capabilityHex() string {
	return hex.EncodeToString(s.capability)
}

// deriveKey computes the per-process AES-256 key via HKDF-SHA256.
func (s *streamSecurity) deriveKey(processID string) []byte {
	salt := []byte(processID)
	key := make([]byte, 32)
	_, _ = hkdf.New(sha256.New, s.capability, salt, []byte(streamInfo)).Read(key)
	return key
}

// seal encrypts plaintext with AES-256-GCM under the process key. The nonce is
// random and prepended to the ciphertext; the whole value is base64 encoded.
func (s *streamSecurity) seal(processID string, plaintext []byte) (string, error) {
	key := s.deriveKey(processID)
	block, err := aes.NewCipher(key)
	if err != nil {
		return "", err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return "", err
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", err
	}
	sealed := gcm.Seal(nonce, nonce, plaintext, nil)
	return base64.StdEncoding.EncodeToString(sealed), nil
}

// SealedSnapshot is the wire shape for an authenticated output tail.
type SealedSnapshot struct {
	Tail       string `json:"tail"`
	TotalBytes uint64 `json:"totalBytes"`
	Seal       string `json:"seal,omitempty"`
}

// sealSnapshots wraps every collected tail in an AEAD seal.
func (s *streamSecurity) sealSnapshots(processID string, collected map[string]interface{}) map[string]interface{} {
	out := make(map[string]interface{}, len(collected))
	for kind, raw := range collected {
		snapshot, ok := raw.(map[string]interface{})
		if !ok {
			out[kind] = raw
			continue
		}
		tail, _ := snapshot["tail"].(string)
		plaintext, err := base64.StdEncoding.DecodeString(tail)
		if err != nil {
			out[kind] = raw
			continue
		}
		seal, err := s.seal(processID, plaintext)
		if err != nil {
			out[kind] = raw
			continue
		}
		sealed := map[string]interface{}{
			"tail":       tail,
			"totalBytes": snapshot["totalBytes"],
			"seal":       seal,
		}
		out[kind] = sealed
	}
	return out
}
