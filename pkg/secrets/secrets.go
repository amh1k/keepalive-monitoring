// Package secrets encrypts column secrets with AES-256-GCM and a key ring.
// Stored form: nonce(12) ‖ ciphertext ‖ tag(16). The AAD is a purpose label
// (DATABASE.md section 3), so a ciphertext copied into another column fails.
package secrets

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// AADMonitorHeaders labels monitors.headers_enc.
const AADMonitorHeaders = "ka:monitors.headers_enc"

const (
	// NonceSize is the GCM nonce length in bytes.
	NonceSize = 12
	tagSize   = 16
	keySize   = 32
	maxKeyID  = 32767
)

// KeyRing holds the AES-256 keys by id; the highest id encrypts.
type KeyRing struct {
	current int16
	keys    map[int16][]byte
}

// ParseKeyRing reads "1:<base64>,2:<base64>": ids 1–32767 and unique, keys exactly 32 bytes.
// Errors never contain key material.
func ParseKeyRing(spec string) (*KeyRing, error) {
	ring := &KeyRing{keys: map[int16][]byte{}}
	for i, part := range strings.Split(spec, ",") {
		idStr, b64, ok := strings.Cut(strings.TrimSpace(part), ":")
		if !ok {
			return nil, fmt.Errorf("secrets: key ring entry %d: want <id>:<base64>", i+1)
		}
		n, err := strconv.Atoi(strings.TrimSpace(idStr))
		if err != nil || n < 1 || n > maxKeyID {
			return nil, fmt.Errorf("secrets: key ring entry %d: id must be 1-%d", i+1, maxKeyID)
		}
		id := int16(n)
		if _, dup := ring.keys[id]; dup {
			return nil, fmt.Errorf("secrets: key ring: duplicate id %d", id)
		}
		key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
		if err != nil {
			return nil, fmt.Errorf("secrets: key %d: invalid base64", id)
		}
		if len(key) != keySize {
			return nil, fmt.Errorf("secrets: key %d: want %d bytes, got %d", id, keySize, len(key))
		}
		ring.keys[id] = key
		if id > ring.current {
			ring.current = id
		}
	}
	return ring, nil
}

// Encrypt seals plaintext with the newest (highest) key and a random nonce.
func (k *KeyRing) Encrypt(plaintext []byte, aad string) (keyID int16, data []byte, err error) {
	nonce := make([]byte, NonceSize)
	if _, err := rand.Read(nonce); err != nil {
		return 0, nil, fmt.Errorf("secrets: nonce: %w", err)
	}
	data, err = sealWithNonce(k.keys[k.current], nonce, plaintext, aad)
	if err != nil {
		return 0, nil, err
	}
	return k.current, data, nil
}

// Decrypt opens data with the key named by keyID. An unknown id or a bad tag is an error.
func (k *KeyRing) Decrypt(keyID int16, data []byte, aad string) ([]byte, error) {
	key, ok := k.keys[keyID]
	if !ok {
		return nil, fmt.Errorf("secrets: unknown key id %d", keyID)
	}
	if len(data) < NonceSize+tagSize {
		return nil, errors.New("secrets: ciphertext too short")
	}
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	pt, err := gcm.Open(nil, data[:NonceSize], data[NonceSize:], []byte(aad))
	if err != nil {
		return nil, errors.New("secrets: decryption failed")
	}
	return pt, nil
}

// sealWithNonce is the deterministic core of Encrypt; tests use it for the golden vector.
func sealWithNonce(key, nonce, plaintext []byte, aad string) ([]byte, error) {
	if len(nonce) != NonceSize {
		return nil, errors.New("secrets: bad nonce length")
	}
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	return gcm.Seal(nonce[:NonceSize:NonceSize], nonce, plaintext, []byte(aad)), nil
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("secrets: %w", err)
	}
	return cipher.NewGCM(block)
}
