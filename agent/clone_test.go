package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCloneWithRetry(t *testing.T) {
	failure := errors.New("exit status 128")
	for _, tc := range []struct {
		name               string
		failures, attempts int
		want               error
	}{
		{"first success", 0, 1, nil},
		{"transient", 1, 2, nil},
		{"last retry", 3, 4, nil},
		{"exhausted", 4, 4, failure},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			calls := 0
			err := cloneWithRetry(newBuildRunner(1), &stepLogger{}, dir, 0, func() error {
				calls++
				if err := os.Mkdir(filepath.Join(dir, ".git"), 0755); err != nil {
					t.Fatal(err)
				}
				if calls <= tc.failures {
					return failure
				}
				return nil
			})
			if calls != tc.attempts || err != tc.want {
				t.Fatalf("calls=%d err=%v", calls, err)
			}
		})
	}
}

func TestCancelCloneRetry(t *testing.T) {
	runner := newBuildRunner(1)
	dir := t.TempDir()
	started := make(chan struct{})
	result := make(chan error, 1)
	go func() {
		result <- cloneWithRetry(runner, &stepLogger{}, dir, time.Minute, func() error {
			close(started)
			return errors.New("clone failed")
		})
	}()
	<-started
	runner.kill()
	select {
	case err := <-result:
		if err != errBuildCancelled {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("cancel did not interrupt retry")
	}
}
