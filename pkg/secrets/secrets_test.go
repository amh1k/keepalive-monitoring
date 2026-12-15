package secrets

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"os"
	"strings"
	"testing"
)

var update = flag.Bool("update", false, "rewrite testdata/golden.json")

type golden struct {
	KeyRing   string `json:"keyRing"`
	KeyID     int16  `json:"keyId"`
	NonceHex  string `json:"nonceHex"`
	Plaintext string `json:"plaintext"`
	AAD       string `json:"aad"`
	DataHex   string `json:"dataHex"`
}

const goldenPath = "testdata/golden.json"

func keyB64(b byte) string {
	return base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{b}, 32))
}

func TestGolden(t *testing.T) {
	raw, err := os.ReadFile(goldenPath)
	if err != nil {
		t.Fatal(err)
	}
	var g golden
	if err := json.Unmarshal(raw, &g); err != nil {
		t.Fatal(err)
	}
	ring, err := ParseKeyRing(g.KeyRing)
	if err != nil {
		t.Fatal(err)
	}
	nonce, _ := hex.DecodeString(g.NonceHex)
	sealed, err := sealWithNonce(ring.keys[g.KeyID], nonce, []byte(g.Plaintext), g.AAD)
	if err != nil {
		t.Fatal(err)
	}
	if *update {
		g.DataHex = hex.EncodeToString(sealed)
		out, _ := json.MarshalIndent(g, "", "  ")
		if err := os.WriteFile(goldenPath, append(out, '\n'), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if got := hex.EncodeToString(sealed); got != g.DataHex {
		t.Fatalf("seal = %s, golden = %s", got, g.DataHex)
	}
	data, _ := hex.DecodeString(g.DataHex)
	pt, err := ring.Decrypt(g.KeyID, data, g.AAD)
	if err != nil {
		t.Fatal(err)
	}
	if string(pt) != g.Plaintext {
		t.Fatalf("decrypt = %q", pt)
	}
}

func TestNewestKeyEncryptsAndOldKeysStillDecrypt(t *testing.T) {
	old, err := ParseKeyRing("1:" + keyB64(1))
	if err != nil {
		t.Fatal(err)
	}
	id1, data1, err := old.Encrypt([]byte("hello"), AADMonitorHeaders)
	if err != nil || id1 != 1 {
		t.Fatalf("id=%d err=%v", id1, err)
	}
	ring, err := ParseKeyRing("2:" + keyB64(2) + ",1:" + keyB64(1))
	if err != nil {
		t.Fatal(err)
	}
	id2, data2, err := ring.Encrypt([]byte("world"), AADMonitorHeaders)
	if err != nil || id2 != 2 {
		t.Fatalf("id=%d err=%v", id2, err)
	}
	if pt, err := ring.Decrypt(1, data1, AADMonitorHeaders); err != nil || string(pt) != "hello" {
		t.Fatalf("old: %q %v", pt, err)
	}
	if pt, err := ring.Decrypt(2, data2, AADMonitorHeaders); err != nil || string(pt) != "world" {
		t.Fatalf("new: %q %v", pt, err)
	}
}

func TestTamperingIsDetected(t *testing.T) {
	ring, err := ParseKeyRing("1:" + keyB64(1) + ",2:" + keyB64(2))
	if err != nil {
		t.Fatal(err)
	}
	id, data, err := ring.Encrypt([]byte("secret"), AADMonitorHeaders)
	if err != nil {
		t.Fatal(err)
	}
	for i := range data {
		bad := bytes.Clone(data)
		bad[i] ^= 0x01
		if _, err := ring.Decrypt(id, bad, AADMonitorHeaders); err == nil {
			t.Fatalf("flipped byte %d decrypted", i)
		}
	}
	if _, err := ring.Decrypt(id, data, "ka:notification_channels.config_enc"); err == nil {
		t.Fatal("wrong AAD decrypted")
	}
	if _, err := ring.Decrypt(1, data, AADMonitorHeaders); err == nil {
		t.Fatal("wrong key id decrypted")
	}
	if _, err := ring.Decrypt(9, data, AADMonitorHeaders); err == nil {
		t.Fatal("unknown key id decrypted")
	}
	if _, err := ring.Decrypt(id, data[:20], AADMonitorHeaders); err == nil {
		t.Fatal("short data decrypted")
	}
}

func TestParseKeyRingRejects(t *testing.T) {
	short := base64.StdEncoding.EncodeToString(make([]byte, 16))
	for name, spec := range map[string]string{
		"16-byte key":  "1:" + short,
		"duplicate id": "1:" + keyB64(1) + ",1:" + keyB64(2),
		"id 0":         "0:" + keyB64(1),
		"id too big":   "32768:" + keyB64(1),
		"garbage":      "not a key ring",
		"bad base64":   "1:!!!",
		"empty":        "",
	} {
		if _, err := ParseKeyRing(spec); err == nil {
			t.Errorf("%s: accepted %q", name, spec)
		} else if strings.Contains(err.Error(), keyB64(1)) {
			t.Errorf("%s: error leaks key material", name)
		}
	}
}

func TestNoncesAreRandom(t *testing.T) {
	ring, err := ParseKeyRing("1:" + keyB64(1))
	if err != nil {
		t.Fatal(err)
	}
	_, a, _ := ring.Encrypt([]byte("same"), AADMonitorHeaders)
	_, b, _ := ring.Encrypt([]byte("same"), AADMonitorHeaders)
	if bytes.Equal(a, b) || bytes.Equal(a[:NonceSize], b[:NonceSize]) {
		t.Fatal("two encryptions are identical")
	}
}
