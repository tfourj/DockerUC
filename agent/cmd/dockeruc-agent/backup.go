package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"strconv"
	"time"

	"github.com/tfourj/DockerUC/agent/internal/backup"
	"github.com/tfourj/DockerUC/agent/internal/core"
	"github.com/tfourj/DockerUC/agent/internal/docker"
)

const (
	// backupTime limits a backup or restore. Keep in sync with src/server/backups/jobs.ts.
	backupTime = 12 * time.Hour
	// backupTries is how often a backup starts over when files changed while they were read.
	backupTries = 3
	// restoreBatch is how many links of a backup are requested at once.
	restoreBatch = 100
)

var errBackupsNotAllowed = errors.New("backups are not allowed on this machine")

// backups copies the data of projects to the storage DockerUC signs links for, and back.
type backups struct {
	client   *docker.Client
	caller   *core.Caller
	reporter *reporter
	allowed  bool
}

type linksReply struct {
	Key   string   `json:"key"`
	Links []string `json:"links"`
}

// links asks for signed links. The server decides from the state of the backup whether they read or write.
func (b *backups) links(ctx context.Context, id string, first, count int) (key []byte, links []string, err error) {
	var reply linksReply
	params := map[string]any{"backupId": id, "first": first, "count": count}
	if err := b.caller.Call(ctx, "backup-links", params, &reply); err != nil {
		return nil, nil, err
	}
	key, err = base64.RawURLEncoding.DecodeString(reply.Key)
	return key, reply.Links, err
}

func (b *backups) backup(ctx context.Context, payload json.RawMessage) (core.Reply, error) {
	if !b.allowed {
		return core.Reply{}, errBackupsNotAllowed
	}
	var command struct {
		docker.Scope
		ID      string `json:"id"`
		Stop    string `json:"stop"`
		Folders string `json:"folders"`
		// Include and Exclude are JSON, since payloads only hold text.
		Include string `json:"include"`
		Exclude string `json:"exclude"`
	}
	if err := json.Unmarshal(payload, &command); err != nil {
		return core.Reply{}, errors.New("the command is incomplete")
	}
	opts := docker.BackupOptions{Scope: command.Scope, Stop: command.Stop == "true", Folders: command.Folders == "true"}
	for text, list := range map[string]*[]string{command.Include: &opts.Include, command.Exclude: &opts.Exclude} {
		if text != "" && json.Unmarshal([]byte(text), list) != nil {
			return core.Reply{}, errors.New("the command is incomplete")
		}
	}
	log.Printf("backing up %s", command.Project+command.Service)

	var writer *backup.Writer
	open := func() (io.WriteCloser, error) {
		key, first, err := b.links(ctx, command.ID, 0, 1)
		if err != nil {
			return nil, err
		}
		writer, err = backup.NewWriter(ctx, key, func(ctx context.Context, from, count int) ([]string, error) {
			if from == 0 && first != nil {
				links := first
				first = nil
				return links, nil
			}
			_, links, err := b.links(ctx, command.ID, from, count)
			return links, err
		})
		return writer, err
	}
	report, err := b.client.Backup(ctx, opts, open)
	for try := 1; docker.Changed(err) && try < backupTries; try++ {
		log.Printf("starting the backup again: %v", err)
		report, err = b.client.Backup(ctx, opts, open)
	}
	b.report(ctx)
	if err != nil {
		log.Printf("could not back up %s: %v", command.Project+command.Service, err)
		return core.Reply{}, err
	}
	result := map[string]any{
		"sources": report.Sources, "skipped": report.Skipped, "files": report.Files, "chunks": 0, "size": 0,
	}
	if writer != nil {
		result["chunks"], result["size"] = writer.Chunks, writer.Bytes
		indexChunks, err := b.saveIndex(ctx, command.ID, writer.Chunks, report.Index)
		if err != nil {
			// The backup itself is complete.
			log.Printf("could not save the file list of the backup: %v", err)
		}
		result["indexChunks"] = indexChunks
	}
	return core.Reply{Result: result}, nil
}

// saveIndex stores the list of files behind the objects of a backup and returns how many objects it takes.
func (b *backups) saveIndex(ctx context.Context, id string, first int, index []byte) (int, error) {
	if len(index) == 0 {
		return 0, nil
	}
	key, _, err := b.links(ctx, id, first, 1)
	if err != nil {
		return 0, err
	}
	writer, err := backup.NewWriter(ctx, key, func(ctx context.Context, from, count int) ([]string, error) {
		_, links, err := b.links(ctx, id, from, count)
		return links, err
	})
	if err != nil {
		return 0, err
	}
	writer.First = first
	if _, err := writer.Write(index); err != nil {
		return 0, err
	}
	if err := writer.Close(); err != nil {
		return 0, err
	}
	return writer.Chunks, nil
}

func (b *backups) restore(ctx context.Context, payload json.RawMessage) (core.Reply, error) {
	if !b.allowed {
		return core.Reply{}, errBackupsNotAllowed
	}
	var command struct {
		docker.Scope
		ID     string `json:"id"`
		Chunks string `json:"chunks"`
		// Images is JSON, since payloads only hold text.
		Images string `json:"images"`
	}
	if err := json.Unmarshal(payload, &command); err != nil {
		return core.Reply{}, errors.New("the command is incomplete")
	}
	var images []docker.ServiceImage
	chunks, err := strconv.Atoi(command.Chunks)
	if err != nil || chunks < 1 || json.Unmarshal([]byte(command.Images), &images) != nil {
		return core.Reply{}, errors.New("the command is incomplete")
	}
	err = b.download(ctx, command.ID, chunks, command.Scope, images)
	b.report(ctx)
	if err != nil {
		log.Printf("could not restore %s: %v", command.Project+command.Service, err)
	}
	return core.Reply{}, err
}

func (b *backups) download(ctx context.Context, id string, chunks int, scope docker.Scope,
	images []docker.ServiceImage) error {
	var key []byte
	var all []string
	for len(all) < chunks {
		var links []string
		var err error
		if key, links, err = b.links(ctx, id, len(all), min(restoreBatch, chunks-len(all))); err != nil {
			return err
		}
		if len(links) == 0 {
			return fmt.Errorf("DockerUC sent %d of %d storage links", len(all), chunks)
		}
		all = append(all, links...)
	}
	reader, err := backup.NewReader(ctx, key, all)
	if err != nil {
		return err
	}
	return b.client.Restore(ctx, scope, images, reader)
}

// report sends the new state before the server learns that the command is done.
func (b *backups) report(ctx context.Context) {
	if _, err := b.reporter.report(ctx, true); err != nil {
		log.Printf("could not report after the backup: %v", err)
	}
}
