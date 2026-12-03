package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"modernc.org/sqlite"
	sqlite3 "modernc.org/sqlite/lib"
)

const staticPrefix = "tq_static_"

func openStateDB(stateDir, filename, mode string) (*sql.DB, error) {
	local := filepath.Join(stateDir, filename)
	info, err := os.Lstat(local)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("Alink %s must be a regular file", filename)
	}
	path := filepath.ToSlash(local)
	if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	uri := url.URL{Scheme: "file", Path: path}
	params := url.Values{"mode": {mode}, "_pragma": {"busy_timeout(5000)"}}
	if mode == "rw" {
		params.Set("_txlock", "immediate")
		params.Add("_pragma", "foreign_keys(1)")
	}
	uri.RawQuery = params.Encode()
	db, err := sql.Open("sqlite", uri.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := db.Ping(); err != nil {
		db.Close()
		return nil, err
	}
	return db, nil
}

type toolGrant struct {
	clientID string
	tools    []string
}

func staticToolGrants(ctx context.Context, db *sql.DB, token string) (toolGrant, error) {
	var grant toolGrant
	if db == nil || !strings.HasPrefix(token, staticPrefix) {
		return grant, sql.ErrNoRows
	}
	digest := sha256.Sum256([]byte(token))
	var id, encoded string
	err := db.QueryRowContext(ctx, "select id, allowed_tools from static_tokens where token_hash=? and revoked_at is null",
		hex.EncodeToString(digest[:])).Scan(&id, &encoded)
	if err != nil {
		return grant, err
	}
	grant.clientID = "static:" + id
	return grant, json.Unmarshal([]byte(encoded), &grant.tools)
}

func claimRoot(canonicalDir string) string {
	root := canonicalDir
	for cursor := canonicalDir; ; cursor = filepath.Dir(cursor) {
		if _, err := os.Stat(filepath.Join(cursor, ".git")); err == nil {
			root = cursor
			break
		}
		if filepath.Dir(cursor) == cursor {
			break
		}
	}
	if runtime.GOOS == "windows" {
		return strings.ToLower(root)
	}
	return root
}

type workspaceClaims struct {
	db           *sql.DB
	releaseLease func()
	owner        string
}

const leasedReadOwnerPrefix = "alink-go-read-v1:"
const mutationOwnerPrefix = "alink-node-mutation-v1:"
const mutationLeaseFile = "alink-bridge-mutation.sqlite"

func recoverBridgeMutations(stateDir string) (bool, error) {
	if _, err := os.Lstat(filepath.Join(stateDir, mutationLeaseFile)); errors.Is(err, os.ErrNotExist) {
		return true, nil
	} else if err != nil {
		return false, err
	}
	release, err := acquireSQLiteLease(stateDir, mutationLeaseFile)
	if err != nil {
		var sqliteErr *sqlite.Error
		if errors.As(err, &sqliteErr) && sqliteErr.Code()&0xff == sqlite3.SQLITE_BUSY {
			return false, nil // The worker still holds the lease through its file operations.
		}
		return false, err
	}
	defer release()
	db, err := openStateDB(stateDir, "devspace.sqlite", "rw")
	if err != nil {
		return false, err
	}
	defer db.Close()
	// The lease proves no bridge mutation can still touch the files. Leave
	// the work ledger intact so a recorded key never repeats a partial write.
	_, err = db.Exec(`delete from execution_claims
		where owner_id glob ? and kind='mutation' and access_mode='write' and execution_id is null`, mutationOwnerPrefix+"*")
	return err == nil, err
}

func openWorkspaceClaims(stateDir string) (*workspaceClaims, error) {
	db, err := openStateDB(stateDir, "devspace.sqlite", "rw")
	if err != nil {
		return nil, err
	}
	var version int
	var name string
	if err := db.QueryRow("select version, name from devspace_schema_migrations order by version desc limit 1").
		Scan(&version, &name); err != nil || version != 28 || name != "agent-usage-snapshot-order" {
		db.Close()
		return nil, errors.New("Alink state must be initialized by the Node reference with migration 28")
	}
	claims := &workspaceClaims{db: db, owner: leasedReadOwnerPrefix + rand.Text()}
	claims.releaseLease, err = acquireSQLiteLease(stateDir, "go-read-claims.sqlite")
	if err != nil {
		claims.close()
		return nil, err
	}
	// The separate SQLite writer lock proves that all previous leased Go
	// hosts have exited. It does not block ordinary readers or writers here.
	if _, err := claims.db.Exec(`delete from execution_claims
		where owner_id glob ? and kind='read' and access_mode='read' and execution_id is null`, leasedReadOwnerPrefix+"*"); err != nil {
		claims.close()
		return nil, fmt.Errorf("recover abandoned Go read claims: %w", err)
	}
	return claims, nil
}

func acquireSQLiteLease(stateDir, leaseFile string) (func(), error) {
	file, err := os.OpenFile(filepath.Join(stateDir, leaseFile), os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err == nil {
		if err := file.Close(); err != nil {
			return nil, err
		}
	} else if !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	db, err := openStateDB(stateDir, leaseFile, "rw")
	if err != nil {
		return nil, err
	}
	if _, err := db.Exec("pragma busy_timeout=0"); err != nil {
		db.Close()
		return nil, err
	}
	lease, err := db.Begin()
	if err != nil {
		db.Close()
		return nil, fmt.Errorf("hold Alink %s lease: %w", leaseFile, err)
	}
	return func() {
		lease.Rollback()
		db.Close()
	}, nil
}

func (claims *workspaceClaims) close() {
	claims.db.Close()
	if claims.releaseLease != nil {
		claims.releaseLease()
	}
}

func (claims *workspaceClaims) idle(ctx context.Context) bool {
	var busy bool
	err := claims.db.QueryRowContext(ctx, `select exists(select 1 from execution_claims)
		or exists(select 1 from execution_waiters)
		or exists(select 1 from local_agent_sessions where status in ('starting','queued','running'))`).Scan(&busy)
	return err == nil && !busy
}
func (claims *workspaceClaims) acquire(ctx context.Context, canonicalDir string) (string, error) {
	root := claimRoot(canonicalDir)
	tx, err := claims.db.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()

	rows, err := tx.QueryContext(ctx, `select id, checkout_root from execution_claims where access_mode <> 'read'
		union all
		select id, checkout_root from execution_waiters
		where access_mode <> 'read' and (expires_at_ms is null or expires_at_ms > ?)`, time.Now().UnixMilli())
	if err != nil {
		return "", err
	}
	defer rows.Close()
	for rows.Next() {
		var id, other string
		if err := rows.Scan(&id, &other); err != nil {
			return "", err
		}
		if withinPath(root, other) || withinPath(other, root) {
			return "", fmt.Errorf("source is occupied by another execution. Claim: %s", id)
		}
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	var nonce [16]byte
	rand.Read(nonce[:])
	id := "claim_" + hex.EncodeToString(nonce[:])
	_, err = tx.ExecContext(ctx, `insert into execution_claims
		(id, owner_id, owner_pid, kind, checkout_root, resources, acquired_at, access_mode)
		values (?, ?, ?, 'read', ?, '[]', ?, 'read')`, id, claims.owner, os.Getpid(), root,
		time.Now().UTC().Format("2006-01-02T15:04:05.000Z"))
	if err != nil {
		return "", err
	}
	return id, tx.Commit()
}

func (claims *workspaceClaims) release(id string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, err := claims.db.ExecContext(ctx, "delete from execution_claims where id=? and owner_id=?", id, claims.owner)
	return err
}
