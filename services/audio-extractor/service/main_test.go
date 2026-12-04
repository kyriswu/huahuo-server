package main

import "testing"

func TestValidateClients(t *testing.T) {
	client := Client{Name: "service", Token: "0123456789abcdef"}
	if err := validateClients([]Client{client}); err != nil {
		t.Fatal(err)
	}
	for _, clients := range [][]Client{
		nil,
		{client, client},
		{client, {Name: "other", Token: client.Token}},
		{{Name: "service", Token: "short"}},
		{{Name: "has space", Token: client.Token}},
	} {
		if validateClients(clients) == nil {
			t.Errorf("accepted invalid client configuration")
		}
	}
}
