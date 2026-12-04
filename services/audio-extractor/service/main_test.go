package main

import "testing"

func TestCallbacksMustBeRegisteredHTTPS(t *testing.T) {
	c := Client{Name: "service", Token: "0123456789abcdef", Secret: "abcdefghijklmnop"}
	for _, bad := range []string{"http://example.org", "https:///path", "https://user@example.org", "https://example.org/#path", "https://a b"} {
		c.Callback = bad
		if validateClients([]Client{c}) == nil {
			t.Errorf("accepted %q", bad)
		}
	}
	c.Callback = "https://example.org/deliver"
	if err := validateClients([]Client{c}); err != nil {
		t.Fatal(err)
	}
	if validateClients([]Client{c, c}) == nil {
		t.Fatal("duplicate client")
	}
}
