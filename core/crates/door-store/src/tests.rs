use crate::{
    DoorStore, ImportOutcome, ImportSessionData, NewSessionRecord, SessionSearchQuery,
    parse_rfc3339_ms, schema,
};
use door_proto::{
    BackgroundTaskSummary, BlobHash, ContentBlock, DoorError, Entry, EntryId, EntryPayload, MsgId,
    NodeId, PushSubscription, PushSubscriptionKeys, SessionAttention, SessionId, SessionLifecycle,
    TokenUsage,
};
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

struct TempDir(PathBuf);

impl TempDir {
    fn new(label: &str) -> Self {
        let path = std::env::temp_dir().join(format!("door-store-test-{label}-{}", Uuid::new_v4()));
        fs::create_dir_all(&path).expect("create temp dir");
        Self(path)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn user_payload(text: &str) -> EntryPayload {
    EntryPayload::User {
        content: vec![ContentBlock::Text {
            text: text.to_string(),
        }],
        source: None,
        skill: None,
        files: Vec::new(),
    }
}

fn assistant_payload(text: &str) -> EntryPayload {
    EntryPayload::Assistant {
        content: vec![ContentBlock::Text {
            text: text.to_string(),
        }],
        model: Some("test-model".to_string()),
        provider: Some("test-provider".to_string()),
        stop_reason: None,
        error_message: None,
        usage: None,
    }
}

#[test]
fn open_creates_schema_wal_and_owner_perms() {
    let dir = TempDir::new("schema");
    let db_path = dir.path().join("door.db");
    let blobs_dir = dir.path().join("blobs");

    let store = DoorStore::open(db_path.clone(), blobs_dir.clone()).expect("open store");

    // Verify idempotent re-migration.
    {
        let conn = store.lock_conn().expect("lock conn");
        schema::migrate(&conn).expect("re-migrate");

        let mode: String = conn
            .pragma_query_value(None, "journal_mode", |row| row.get(0))
            .expect("read journal_mode");
        assert_eq!(mode.to_ascii_lowercase(), "wal");

        let fk: i64 = conn
            .pragma_query_value(None, "foreign_keys", |row| row.get(0))
            .expect("read foreign_keys");
        assert_eq!(fk, 1);

        let expected_tables = [
            "sessions",
            "entries",
            "entries_fts",
            "blobs",
            "bg_tasks",
            "mcp_oauth_tokens",
            "push_subscriptions",
            "kv_state",
        ];
        for table in expected_tables {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .expect("query sqlite_master");
            assert_eq!(count, 1, "missing table {table}");
        }
    }

    assert_eq!(
        store.get_kv("schema_version").expect("get schema_version"),
        Some(schema::SCHEMA_VERSION.to_string())
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&db_path)
            .expect("db metadata")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    // Re-opening existing DB succeeds cleanly.
    drop(store);
    let reopened = DoorStore::open(db_path, blobs_dir).expect("reopen store");
    assert_eq!(
        reopened
            .get_kv("schema_version")
            .expect("get schema_version"),
        Some(schema::SCHEMA_VERSION.to_string())
    );
}

#[test]
fn session_crud_and_updates() {
    let dir = TempDir::new("sessions");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    let parent_rec = NewSessionRecord::new("/tmp/project", "magpie", "model-a");
    let parent_id = parent_rec.id.clone();
    let created = store.create_session(parent_rec.clone()).expect("create parent");
    assert_eq!(created.id, parent_id);
    assert_eq!(created.lifecycle, SessionLifecycle::Active);
    assert_eq!(created.attention, SessionAttention::None);
    assert_eq!(created.last_seq, 0);
    assert_eq!(created.model_ref().provider, "magpie");
    assert_eq!(created.model_ref().id, "model-a");

    // Duplicate session id returns Conflict.
    let dup = store.create_session(parent_rec);
    assert!(matches!(dup, Err(DoorError::Conflict(_))));

    // Create subagent linked to parent.
    let mut sub_rec = NewSessionRecord::new("/tmp/project", "magpie", "model-b");
    sub_rec.parent_session_id = Some(parent_id.clone());
    sub_rec.parent_node_id = Some(NodeId::local());
    sub_rec.subagent_ref = Some("sub-1".to_string());
    sub_rec.subagent_name = Some("researcher".to_string());
    sub_rec.subagent_type = Some("research".to_string());
    let sub_id = sub_rec.id.clone();
    store.create_session(sub_rec).expect("create subagent");

    let all = store.list_sessions().expect("list sessions");
    assert_eq!(all.len(), 2);

    let subs = store.list_subagents(&parent_id).expect("list subagents");
    assert_eq!(subs.len(), 1);
    assert_eq!(subs[0].id, sub_id);
    assert_eq!(subs[0].subagent_ref.as_deref(), Some("sub-1"));

    // Field updates.
    store
        .update_session_title(&parent_id, "Refactor store")
        .expect("title");
    store
        .update_session_model(&parent_id, "anthropic", "claude-test")
        .expect("model");
    store
        .update_session_thinking(&parent_id, "high")
        .expect("thinking");
    store
        .update_session_lifecycle(&parent_id, SessionLifecycle::Archived, Some("done"))
        .expect("archive");
    store
        .update_session_attention(&parent_id, SessionAttention::Done)
        .expect("attention");

    let fetched = store
        .get_session(&parent_id)
        .expect("get parent")
        .expect("exists");
    assert_eq!(fetched.title, "Refactor store");
    assert_eq!(fetched.model_provider, "anthropic");
    assert_eq!(fetched.model_id, "claude-test");
    assert_eq!(fetched.thinking_level, "high");
    assert_eq!(fetched.lifecycle, SessionLifecycle::Archived);
    assert_eq!(fetched.archive_reason.as_deref(), Some("done"));
    assert_eq!(fetched.attention, SessionAttention::Done);
    assert!(fetched.attention_at.is_some());

    // Reopening clears archive_reason.
    store
        .update_session_lifecycle(&parent_id, SessionLifecycle::Active, None)
        .expect("reopen");
    let reopened = store.get_session(&parent_id).expect("get").expect("exists");
    assert_eq!(reopened.lifecycle, SessionLifecycle::Active);
    assert_eq!(reopened.archive_reason, None);

    // Archiving clears any pending attention flag and timestamp.
    store
        .update_session_attention(&parent_id, SessionAttention::Done)
        .expect("set attention");
    store
        .update_session_lifecycle(&parent_id, SessionLifecycle::Archived, Some("wrapped"))
        .expect("archive clears attention");
    let rearchived = store.get_session(&parent_id).expect("get").expect("exists");
    assert_eq!(rearchived.lifecycle, SessionLifecycle::Archived);
    assert_eq!(rearchived.attention, SessionAttention::None);
    assert_eq!(rearchived.attention_at, None);
    store
        .update_session_lifecycle(&parent_id, SessionLifecycle::Active, None)
        .expect("reopen again");

    // Usage accumulation.
    store
        .add_session_usage(
            &parent_id,
            &TokenUsage {
                input: 100,
                output: 50,
                cache_read: 20,
                cache_write: 10,
            },
            0.25,
        )
        .expect("usage 1");
    store
        .add_session_usage(
            &parent_id,
            &TokenUsage {
                input: 40,
                output: 10,
                cache_read: 0,
                cache_write: 5,
            },
            0.15,
        )
        .expect("usage 2");

    // Append one entry then mark seen.
    let e1 = store
        .append_entry(&parent_id, None, None, user_payload("hello"))
        .expect("append")
        .expect("inserted");
    store.mark_session_seen(&parent_id).expect("mark seen");

    let after = store.get_session(&parent_id).expect("get").expect("exists");
    assert_eq!(after.usage.input, 140);
    assert_eq!(after.usage.output, 60);
    assert_eq!(after.usage.cache_read, 20);
    assert_eq!(after.usage.cache_write, 15);
    assert!((after.cost_usd - 0.40).abs() < 1e-9);
    assert_eq!(after.last_seq, 1);
    assert_eq!(after.last_seen_seq, 1);
    assert_eq!(after.attention, SessionAttention::None);
    assert_eq!(after.attention_at, None);
    assert_eq!(after.head_entry_id, Some(e1.id));

    // Unknown session returns NotFound on updates and None on get.
    let missing = SessionId::new();
    assert!(store.get_session(&missing).expect("get missing").is_none());
    assert!(matches!(
        store.update_session_title(&missing, "x"),
        Err(DoorError::NotFound(_))
    ));
}

#[test]
fn dag_active_branch_and_parent_validation() {
    let dir = TempDir::new("dag");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    let s1 = store
        .create_session(NewSessionRecord::new("/tmp", "p", "m"))
        .expect("s1")
        .id;
    let s2 = store
        .create_session(NewSessionRecord::new("/tmp", "p", "m"))
        .expect("s2")
        .id;

    // Empty session returns empty active branch.
    assert!(store.get_active_branch(&s1).expect("empty branch").is_empty());

    // Build linear history: e1 -> e2 -> e3.
    let e1 = store
        .append_entry(&s1, None, None, user_payload("root"))
        .expect("e1")
        .expect("inserted");
    let e2 = store
        .append_entry(&s1, None, None, assistant_payload("reply 1"))
        .expect("e2")
        .expect("inserted");
    let e3 = store
        .append_entry(&s1, None, None, user_payload("branch A"))
        .expect("e3")
        .expect("inserted");

    assert_eq!(e1.seq, 1);
    assert_eq!(e1.parent_entry_id, None);
    assert_eq!(e2.seq, 2);
    assert_eq!(e2.parent_entry_id, Some(e1.id.clone()));
    assert_eq!(e3.seq, 3);
    assert_eq!(e3.parent_entry_id, Some(e2.id.clone()));

    let branch_a = store.get_active_branch(&s1).expect("branch A");
    assert_eq!(branch_a.len(), 3);
    assert_eq!(
        branch_a.iter().map(|e| e.seq).collect::<Vec<_>>(),
        vec![1, 2, 3]
    );

    // Branch from e2 via parent_entry_id_override -> e4.
    let e4 = store
        .append_entry(&s1, Some(e2.id.clone()), None, user_payload("branch B"))
        .expect("e4")
        .expect("inserted");
    assert_eq!(e4.seq, 4);
    assert_eq!(e4.parent_entry_id, Some(e2.id.clone()));

    let branch_b = store.get_active_branch(&s1).expect("branch B");
    assert_eq!(
        branch_b.iter().map(|e| &e.id).collect::<Vec<_>>(),
        vec![&e1.id, &e2.id, &e4.id]
    );

    // get_entries_since returns all entries across branches ordered by seq.
    let since_2 = store.get_entries_since(&s1, 2).expect("since 2");
    assert_eq!(
        since_2.iter().map(|e| e.seq).collect::<Vec<_>>(),
        vec![3, 4]
    );

    // Cross-session parent override must fail.
    let foreign_entry = store
        .append_entry(&s2, None, None, user_payload("other"))
        .expect("s2 entry")
        .expect("inserted");
    assert!(matches!(
        store.append_entry(&s1, Some(foreign_entry.id), None, user_payload("bad parent")),
        Err(DoorError::NotFound(_))
    ));
}

#[test]
fn msg_id_deduplication_is_idempotent_per_session() {
    let dir = TempDir::new("msgid");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    let s1 = store
        .create_session(NewSessionRecord::new("/tmp", "p", "m"))
        .expect("s1")
        .id;
    let s2 = store
        .create_session(NewSessionRecord::new("/tmp", "p", "m"))
        .expect("s2")
        .id;

    let msg_id = MsgId("bus-msg-42".to_string());
    let first = store
        .append_entry(&s1, None, Some(msg_id.clone()), user_payload("once"))
        .expect("first append");
    assert!(first.is_some());
    let first = first.unwrap();

    // Duplicate in same session returns Ok(None) and does not advance seq.
    let dup = store
        .append_entry(&s1, None, Some(msg_id.clone()), user_payload("duplicate"))
        .expect("dup append");
    assert!(dup.is_none());

    let s1_row = store.get_session(&s1).expect("get").expect("exists");
    assert_eq!(s1_row.last_seq, 1);
    assert_eq!(s1_row.head_entry_id, Some(first.id.clone()));

    // Next distinct entry gets seq 2.
    let second = store
        .append_entry(&s1, None, None, user_payload("next"))
        .expect("second append")
        .expect("inserted");
    assert_eq!(second.seq, 2);

    // Same msg_id in a different session succeeds independently.
    let other_session_entry = store
        .append_entry(&s2, None, Some(msg_id), user_payload("once in s2"))
        .expect("s2 append");
    assert!(other_session_entry.is_some());
}

#[test]
fn fts5_search_across_sessions() {
    let dir = TempDir::new("fts");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    let s1 = store
        .create_session(NewSessionRecord::new("/tmp", "p", "m"))
        .expect("s1")
        .id;
    let s2 = store
        .create_session(NewSessionRecord::new("/tmp", "p", "m"))
        .expect("s2")
        .id;

    let e1 = store
        .append_entry(
            &s1,
            None,
            None,
            user_payload("configuring door-store with sqlite wal mode"),
        )
        .expect("e1")
        .expect("inserted");
    let _e2 = store
        .append_entry(
            &s1,
            None,
            None,
            assistant_payload("completely unrelated answer"),
        )
        .expect("e2")
        .expect("inserted");
    let e3 = store
        .append_entry(
            &s2,
            None,
            None,
            assistant_payload("sqlite compaction and wal checkpointing details"),
        )
        .expect("e3")
        .expect("inserted");

    let hits = store.search_entries("sqlite", 10).expect("search sqlite");
    assert_eq!(hits.len(), 2);
    let ids: Vec<_> = hits.iter().map(|e| &e.id).collect();
    assert!(ids.contains(&&e1.id));
    assert!(ids.contains(&&e3.id));

    let limited = store.search_entries("sqlite", 1).expect("search limit");
    assert_eq!(limited.len(), 1);

    // Hyphenated identifier triggers safe quoted fallback instead of FTS5 column error.
    let hyphen_hits = store
        .search_entries("door-store", 10)
        .expect("search hyphenated");
    assert_eq!(hyphen_hits.len(), 1);
    assert_eq!(hyphen_hits[0].id, e1.id);

    // Empty / whitespace query returns empty list.
    assert!(store.search_entries("   ", 10).expect("empty").is_empty());
    assert!(store.search_entries("sqlite", 0).expect("zero").is_empty());
}

#[test]
fn blobs_content_addressed_dedup_and_atomic_read() {
    let dir = TempDir::new("blobs");
    let blobs_dir = dir.path().join("blobs");
    let store = DoorStore::open_in_memory(blobs_dir.clone()).expect("open");

    let payload = b"hello content-addressed world";
    let h1 = store
        .put_blob(&NodeId::local(), payload, "text/plain")
        .expect("put 1");
    assert!(BlobHash::is_valid(h1.as_str()));

    let expected_path = blobs_dir.join(&h1.as_str()[..2]).join(h1.as_str());
    assert!(expected_path.exists());

    // Dedup returns identical hash and leaves single metadata row.
    let h2 = store
        .put_blob(&NodeId::local(), payload, "application/octet-stream")
        .expect("put 2");
    assert_eq!(h1, h2);

    {
        let conn = store.lock_conn().expect("lock");
        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM blobs", [], |row| row.get(0))
            .expect("count blobs");
        assert_eq!(count, 1);
    }

    // Original mime_type is preserved on dedup.
    let (read_bytes, mime) = store.get_blob(&h1).expect("get blob");
    assert_eq!(read_bytes, payload);
    assert_eq!(mime, "text/plain");

    // No stray .tmp-* files remain.
    let subdir_entries: Vec<_> = fs::read_dir(blobs_dir.join(&h1.as_str()[..2]))
        .expect("read subdir")
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    assert_eq!(subdir_entries, vec![h1.as_str().to_string()]);

    // Re-putting heals a missing on-disk blob file.
    fs::remove_file(&expected_path).expect("remove blob file");
    assert!(matches!(store.get_blob(&h1), Err(DoorError::NotFound(_))));
    store
        .put_blob(&NodeId::local(), payload, "text/plain")
        .expect("heal blob");
    let (healed_bytes, _) = store.get_blob(&h1).expect("get healed");
    assert_eq!(healed_bytes, payload);

    // Invalid hash is rejected before touching disk.
    let bad = BlobHash("../etc/passwd".to_string());
    assert!(matches!(
        store.get_blob(&bad),
        Err(DoorError::InvalidArgument(_))
    ));

    // Valid but absent hash returns NotFound.
    let absent = BlobHash("0".repeat(64));
    assert!(matches!(
        store.get_blob(&absent),
        Err(DoorError::NotFound(_))
    ));
}

#[test]
fn state_tables_bg_tasks_oauth_push_and_kv() {
    let dir = TempDir::new("state");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    // Background tasks.
    let sid = SessionId::new();
    let t1 = BackgroundTaskSummary {
        id: "bg-1".to_string(),
        kind: "bash".to_string(),
        command: "cargo build".to_string(),
        started_at: 100,
        running: true,
        exit_code: None,
    };
    store.upsert_bg_task(&sid, &t1).expect("upsert bg");
    assert_eq!(store.list_bg_tasks(&sid).expect("list bg"), vec![t1.clone()]);

    let mut t1_done = t1.clone();
    t1_done.running = false;
    t1_done.exit_code = Some(0);
    store.upsert_bg_task(&sid, &t1_done).expect("update bg");
    assert_eq!(store.list_bg_tasks(&sid).expect("list bg"), vec![t1_done]);

    let t2 = BackgroundTaskSummary {
        id: "bg-2".to_string(),
        kind: "monitor".to_string(),
        command: "tail -f app.log".to_string(),
        started_at: 200,
        running: true,
        exit_code: None,
    };
    store.upsert_bg_task(&sid, &t2).expect("upsert bg-2");
    assert_eq!(store.mark_all_bg_tasks_stopped().expect("stop all"), 1);
    assert!(store.list_bg_tasks(&sid).expect("list bg").iter().all(|t| !t.running));

    // MCP OAuth tokens.
    assert_eq!(store.get_oauth_token("github").expect("get none"), None);
    store
        .set_oauth_token("github", r#"{"access_token":"abc"}"#)
        .expect("set oauth");
    assert_eq!(
        store.get_oauth_token("github").expect("get oauth"),
        Some(r#"{"access_token":"abc"}"#.to_string())
    );
    store
        .set_oauth_token("github", r#"{"access_token":"xyz"}"#)
        .expect("overwrite oauth");
    assert_eq!(
        store.get_oauth_token("github").expect("get updated"),
        Some(r#"{"access_token":"xyz"}"#.to_string())
    );
    assert!(store.delete_oauth_token("github").expect("del oauth"));
    assert!(!store.delete_oauth_token("github").expect("del again"));

    // Push subscriptions.
    let sub1 = PushSubscription {
        endpoint: "https://push.example/1".to_string(),
        keys: PushSubscriptionKeys {
            p256dh: "k1".to_string(),
            auth: "a1".to_string(),
        },
    };
    store.upsert_push_subscription(&sub1).expect("upsert push");
    assert_eq!(
        store.list_push_subscriptions().expect("list push"),
        vec![sub1.clone()]
    );
    let sub1_upd = PushSubscription {
        endpoint: sub1.endpoint.clone(),
        keys: PushSubscriptionKeys {
            p256dh: "k2".to_string(),
            auth: "a2".to_string(),
        },
    };
    store
        .upsert_push_subscription(&sub1_upd)
        .expect("update push");
    assert_eq!(
        store.list_push_subscriptions().expect("list updated"),
        vec![sub1_upd]
    );
    assert!(
        store
            .delete_push_subscription(&sub1.endpoint)
            .expect("del push")
    );
    assert!(
        store
            .list_push_subscriptions()
            .expect("list empty")
            .is_empty()
    );

    // KV state.
    assert_eq!(store.get_kv("vapid_public").expect("missing kv"), None);
    store.set_kv("vapid_public", "pub123").expect("set kv");
    assert_eq!(
        store.get_kv("vapid_public").expect("get kv"),
        Some("pub123".to_string())
    );
    store.set_kv("vapid_public", "pub456").expect("update kv");
    assert_eq!(
        store.get_kv("vapid_public").expect("get kv 2"),
        Some("pub456".to_string())
    );
}

#[tokio::test]
async fn async_wrappers_round_trip() {
    let dir = TempDir::new("async");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    let session = store
        .create_session_async(NewSessionRecord::new("/tmp", "magpie", "m1"))
        .await
        .expect("create async");
    let e1 = store
        .append_entry_async(
            session.id.clone(),
            None,
            Some(MsgId("m1".to_string())),
            user_payload("async tokio test entry"),
        )
        .await
        .expect("append async")
        .expect("inserted");

    let branch = store
        .get_active_branch_async(session.id.clone())
        .await
        .expect("branch async");
    assert_eq!(branch, vec![e1]);

    let hits = store
        .search_entries_async("tokio".to_string(), 5)
        .await
        .expect("search async");
    assert_eq!(hits.len(), 1);

    let hash = store
        .put_blob_async(NodeId::local(), b"async-bytes".to_vec(), "text/plain".to_string())
        .await
        .expect("put blob async");
    let (data, mime) = store.get_blob_async(hash).await.expect("get blob async");
    assert_eq!(data, b"async-bytes");
    assert_eq!(mime, "text/plain");
}

#[test]
fn import_session_bulk_idempotent_overwrite_and_fts() {
    let dir = TempDir::new("import-session");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    let sid = SessionId::from("hist-sess-1");
    let e1 = Entry {
        id: EntryId::from("e1".to_string()),
        session_id: sid.clone(),
        seq: 1,
        parent_entry_id: None,
        msg_id: None,
        payload: user_payload("Original historical zebra prompt"),
        created_at: 1_700_000_001_000,
    };
    let e2 = Entry {
        id: EntryId::from("e2".to_string()),
        session_id: sid.clone(),
        seq: 2,
        parent_entry_id: Some(e1.id.clone()),
        msg_id: None,
        payload: assistant_payload("Branch A answer"),
        created_at: 1_700_000_002_000,
    };
    let e3 = Entry {
        id: EntryId::from("e3".to_string()),
        session_id: sid.clone(),
        seq: 3,
        parent_entry_id: Some(e1.id.clone()),
        msg_id: None,
        payload: assistant_payload("Branch B active answer"),
        created_at: 1_700_000_003_000,
    };

    let data = ImportSessionData {
        id: sid.clone(),
        node_id: NodeId::local(),
        parent_session_id: Some(SessionId::from("parent-sess-0")),
        parent_node_id: Some(NodeId::local()),
        subagent_ref: Some("abc123".to_string()),
        subagent_name: Some("worker-1".to_string()),
        subagent_type: Some("research".to_string()),
        cwd: "/repo/demo".to_string(),
        scope_id: None,
        title: "Imported Session".to_string(),
        lifecycle: SessionLifecycle::Archived,
        archive_reason: Some("completed".to_string()),
        model_provider: "anthropic".to_string(),
        model_id: "claude-sonnet-4-6".to_string(),
        thinking_level: "high".to_string(),
        head_entry_id: Some(e3.id.clone()),
        last_seq: 3,
        last_seen_seq: 3,
        usage: TokenUsage {
            input: 1200,
            output: 340,
            cache_read: 5000,
            cache_write: 200,
        },
        cost_usd: 0.042,
        created_at: 1_700_000_000_000,
        updated_at: 1_700_000_003_000,
        entries: vec![e1.clone(), e2.clone(), e3.clone()],
    };

    assert!(!store.session_exists(&sid).expect("exists false"));
    assert_eq!(
        store
            .import_session(data.clone(), false)
            .expect("initial import"),
        ImportOutcome::Imported
    );
    assert!(store.session_exists(&sid).expect("exists true"));

    let stored = store.get_session(&sid).expect("get").expect("present");
    assert_eq!(stored.created_at, 1_700_000_000_000);
    assert_eq!(stored.updated_at, 1_700_000_003_000);
    assert_eq!(stored.lifecycle, SessionLifecycle::Archived);
    assert_eq!(stored.archive_reason.as_deref(), Some("completed"));
    assert_eq!(stored.head_entry_id, Some(e3.id.clone()));
    assert_eq!(stored.last_seq, 3);
    assert_eq!(stored.last_seen_seq, 3);
    assert_eq!(stored.attention, SessionAttention::None);
    assert_eq!(stored.usage.input, 1200);
    assert_eq!(stored.usage.output, 340);
    assert_eq!(stored.usage.cache_read, 5000);
    assert_eq!(stored.usage.cache_write, 200);
    assert!((stored.cost_usd - 0.042).abs() < 1e-9);
    assert_eq!(
        stored.parent_session_id,
        Some(SessionId::from("parent-sess-0"))
    );
    assert_eq!(stored.subagent_ref.as_deref(), Some("abc123"));
    assert_eq!(stored.subagent_name.as_deref(), Some("worker-1"));
    assert_eq!(stored.subagent_type.as_deref(), Some("research"));
    assert_eq!(stored.thinking_level, "high");

    // Active branch follows head e3 -> e1, skipping sibling e2.
    let branch = store.get_active_branch(&sid).expect("branch");
    assert_eq!(branch, vec![e1.clone(), e3.clone()]);

    // All entries remain accessible by seq.
    let all_entries = store.get_entries_since(&sid, 0).expect("entries since");
    assert_eq!(all_entries, vec![e1.clone(), e2.clone(), e3.clone()]);

    // FTS5 index works on imported entries.
    let hits = store.search_entries("zebra", 10).expect("fts zebra");
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, e1.id);

    // Idempotent re-import without overwrite skips without altering existing data.
    let mut updated = data.clone();
    updated.title = "Should Not Replace".to_string();
    assert_eq!(
        store
            .import_session(updated.clone(), false)
            .expect("skip existing"),
        ImportOutcome::SkippedExisting
    );
    let still_original = store.get_session(&sid).expect("get").expect("present");
    assert_eq!(still_original.title, "Imported Session");

    // Overwrite replaces session, entries, and FTS5 rows cleanly.
    let replacement_entry = Entry {
        id: EntryId::from("e9".to_string()),
        session_id: sid.clone(),
        seq: 1,
        parent_entry_id: None,
        msg_id: None,
        payload: user_payload("Overwritten giraffe prompt"),
        created_at: 1_700_000_010_000,
    };
    updated.title = "Replaced Title".to_string();
    updated.lifecycle = SessionLifecycle::Active;
    updated.archive_reason = Some("ignored-when-active".to_string());
    updated.head_entry_id = Some(replacement_entry.id.clone());
    updated.last_seq = 1;
    updated.last_seen_seq = 1;
    updated.updated_at = 1_700_000_010_000;
    updated.entries = vec![replacement_entry.clone()];

    assert_eq!(
        store.import_session(updated, true).expect("overwrite"),
        ImportOutcome::Imported
    );

    let replaced = store.get_session(&sid).expect("get").expect("present");
    assert_eq!(replaced.title, "Replaced Title");
    assert_eq!(replaced.lifecycle, SessionLifecycle::Active);
    assert_eq!(replaced.archive_reason, None);
    assert_eq!(store.get_active_branch(&sid).expect("branch"), vec![replacement_entry.clone()]);
    assert!(
        store
            .search_entries("zebra", 10)
            .expect("old fts cleared")
            .is_empty()
    );
    let new_hits = store.search_entries("giraffe", 10).expect("new fts");
    assert_eq!(new_hits.len(), 1);
    assert_eq!(new_hits[0].id, replacement_entry.id);
}

#[test]
fn parse_rfc3339_and_hash_blob_helpers() {
    assert_eq!(
        parse_rfc3339_ms("2026-12-20T10:00:00.000Z"),
        Some(1_797_760_800_000)
    );
    assert_eq!(
        parse_rfc3339_ms("2026-12-20T13:00:00+03:00"),
        Some(1_797_760_800_000)
    );
    assert_eq!(parse_rfc3339_ms("not-a-timestamp"), None);

    let dir = TempDir::new("hash-blob");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");
    let expected = DoorStore::hash_blob(b"hello-world");
    let stored = store
        .put_blob(&NodeId::local(), b"hello-world", "text/plain")
        .expect("put");
    assert_eq!(expected, stored);
}


#[test]
fn migrate_v1_sessions_and_persist_system_prompt_and_loaded_deferred() {
    let dir = TempDir::new("migrate-v2");
    let db_path = dir.path().join("door.db");
    let blobs_dir = dir.path().join("blobs");

    // Seed a legacy v1 database lacking `system_prompt` and `loaded_deferred_json`.
    {
        let conn = rusqlite::Connection::open(&db_path).expect("open raw sqlite");
        conn.execute_batch(
            r#"
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                node_id TEXT NOT NULL DEFAULT 'local',
                parent_session_id TEXT,
                parent_node_id TEXT,
                subagent_ref TEXT,
                subagent_name TEXT,
                subagent_type TEXT,
                cwd TEXT NOT NULL,
                scope_id TEXT,
                title TEXT NOT NULL DEFAULT '',
                lifecycle TEXT NOT NULL DEFAULT 'active',
                archive_reason TEXT,
                model_provider TEXT NOT NULL,
                model_id TEXT NOT NULL,
                thinking_level TEXT NOT NULL DEFAULT 'off',
                head_entry_id TEXT,
                last_seq INTEGER NOT NULL DEFAULT 0,
                last_seen_seq INTEGER NOT NULL DEFAULT 0,
                attention TEXT NOT NULL DEFAULT 'none',
                attention_at INTEGER,
                tokens_in INTEGER NOT NULL DEFAULT 0,
                tokens_out INTEGER NOT NULL DEFAULT 0,
                tokens_cache_read INTEGER NOT NULL DEFAULT 0,
                tokens_cache_write INTEGER NOT NULL DEFAULT 0,
                cost_usd REAL NOT NULL DEFAULT 0.0,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL
            );
            CREATE TABLE kv_state (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL,
                updated_at INTEGER NOT NULL
            );
            INSERT INTO kv_state (key, value, updated_at) VALUES ('schema_version', '1', 100);
            INSERT INTO sessions (id, cwd, model_provider, model_id, created_at, updated_at)
            VALUES ('legacy-1', '/tmp/work', 'magpie', 'claude', 1000, 2000);
            "#,
        )
        .expect("seed v1");
    }

    let store = DoorStore::open(db_path, blobs_dir).expect("migrate v1 -> v2");
    assert_eq!(
        store.get_kv("schema_version").expect("schema_version"),
        Some(schema::SCHEMA_VERSION.to_string())
    );

    let sid = SessionId::from("legacy-1");
    let legacy = store.get_session(&sid).expect("get").expect("present");
    assert_eq!(legacy.system_prompt, None);
    assert!(legacy.loaded_deferred.is_empty());
    assert_eq!(legacy.updated_at, 2000);

    store
        .update_session_system_prompt(&sid, "Verbatim system prompt.")
        .expect("update system_prompt");
    store
        .update_session_loaded_deferred(
            &sid,
            &[
                "web_search".to_string(),
                "bg_stop".to_string(),
                "web_search".to_string(),
            ],
        )
        .expect("update loaded_deferred");

    let updated = store.get_session(&sid).expect("get").expect("present");
    assert_eq!(
        updated.system_prompt.as_deref(),
        Some("Verbatim system prompt.")
    );
    assert_eq!(
        updated.loaded_deferred,
        vec!["bg_stop".to_string(), "web_search".to_string()]
    );
    // Neither system_prompt nor loaded_deferred persistence should reorder sidebar updated_at.
    assert_eq!(updated.updated_at, 2000);
}


#[test]
fn kv_take_is_atomic_and_single_use() {
    let dir = TempDir::new("kv-take");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    assert_eq!(store.take_kv("restart_checkpoint").unwrap(), None);
    store.set_kv("restart_checkpoint", r#"{"sessions":[]}"#).unwrap();
    assert_eq!(
        store.take_kv("restart_checkpoint").unwrap().as_deref(),
        Some(r#"{"sessions":[]}"#)
    );
    assert_eq!(store.take_kv("restart_checkpoint").unwrap(), None);
    assert_eq!(store.get_kv("restart_checkpoint").unwrap(), None);
}

#[test]
fn federation_peer_cache_and_outbox_round_trip() {
    use door_proto::{
        ModelRef, MsgId, SessionCommand, SessionLifecycle, SessionStatus, SessionSummary,
    };

    let dir = TempDir::new("fed-store");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    let peer_a = NodeId("node-a".to_string());
    let summary = SessionSummary {
        id: SessionId("sess-remote-1".to_string()),
        node_id: peer_a.clone(),
        parent_session_id: None,
        parent_node_id: None,
        cwd: "/srv/app".to_string(),
        title: "Remote Build".to_string(),
        status: SessionStatus::Idle,
        lifecycle: SessionLifecycle::Active,
        archive_reason: None,
        attention: SessionAttention::None,
        attention_at: None,
        active_work: false,
        paused_for_restart: false,
        scope_label: Some("infra".to_string()),
        scope_root: Some("/srv".to_string()),
        model: ModelRef {
            provider: "magpie".to_string(),
            id: "test-model".to_string(),
            name: None,
            reasoning: Some(false),
            context_window: None,
            max_tokens: None,
        },
        thinking_level: "off".to_string(),
        last_seq: 3,
        last_seen_seq: 3,
        created_at: 100,
        updated_at: 200,
        subagents: Vec::new(),
        node_offline: false,
    };

    store
        .replace_peer_sessions(&peer_a, std::slice::from_ref(&summary))
        .expect("replace peer sessions");
    let cached = store
        .list_cached_peer_sessions(&peer_a)
        .expect("list cached peer sessions");
    assert_eq!(cached.len(), 1);
    assert_eq!(cached[0].id, summary.id);
    assert_eq!(cached[0].title, "Remote Build");

    // Replacing with empty clears the peer cache.
    store.replace_peer_sessions(&peer_a, &[]).expect("clear");
    assert!(store.list_cached_peer_sessions(&peer_a).unwrap().is_empty());

    // Outbox enqueue is idempotent per msg_id and supports filtering + backoff + delete.
    let msg_id = MsgId::new();
    let target_sid = SessionId("parent-1".to_string());
    let cmd = SessionCommand::DeliverSubagentResult {
        msg_id: msg_id.clone(),
        subagent_id: SessionId("child-1".to_string()),
        subagent_ref: "abc123".to_string(),
        subagent_name: "worker".to_string(),
        status: "done".to_string(),
        output: "finished ok".to_string(),
        template: None,
        model: None,
        turns: Some(1),
        tokens: Some(42),
    };
    store
        .enqueue_outbox(&msg_id, &peer_a, &target_sid, &cmd)
        .expect("enqueue");
    // Duplicate msg_id is ignored.
    store
        .enqueue_outbox(&msg_id, &peer_a, &target_sid, &cmd)
        .expect("enqueue dup");

    let due = store
        .list_due_outbox(Some(&peer_a), i64::MAX, 10)
        .expect("list due");
    assert_eq!(due.len(), 1);
    assert_eq!(due[0].msg_id, msg_id);
    assert_eq!(due[0].attempts, 0);

    // Scheduling future retry hides it until due time.
    let future_ms = due[0].next_retry_at + 60_000;
    store
        .mark_outbox_retry(&msg_id, 1, future_ms)
        .expect("mark retry");
    assert!(
        store
            .list_due_outbox(Some(&peer_a), future_ms - 1, 10)
            .unwrap()
            .is_empty()
    );
    let due_later = store
        .list_due_outbox(Some(&peer_a), future_ms, 10)
        .unwrap();
    assert_eq!(due_later.len(), 1);
    assert_eq!(due_later[0].attempts, 1);

    assert!(store.delete_outbox(&msg_id).expect("delete"));
    assert!(store.list_due_outbox(None, i64::MAX, 10).unwrap().is_empty());
}


#[test]
fn fts_indexes_only_qa_dialogue_and_rebuilds_on_v5_migration() {
    let dir = TempDir::new("fts-qa-only");
    let db_path = dir.path().join("door.db");
    let blobs_dir = dir.path().join("blobs");
    let store = DoorStore::open(db_path.clone(), blobs_dir.clone()).expect("open");

    let mut rec = NewSessionRecord::new("/tmp/project-a", "magpie", "model-a");
    rec.title = "Original Title Alpha".to_string();
    let s1 = store.create_session(rec).expect("create s1").id;

    // Indexed: user text, assistant text (without thinking), compaction summary.
    store
        .append_entry(&s1, None, None, user_payload("How do we rotate nebula_cert?"))
        .unwrap();
    store
        .append_entry(
            &s1,
            None,
            None,
            EntryPayload::Assistant {
                content: vec![
                    ContentBlock::Thinking {
                        thinking: "secret_thinking_token_xyz".to_string(),
                        signature: None,
                        redacted: false,
                        duration_ms: None,
                    },
                    ContentBlock::Text {
                        text: "Use mkcert for nebula_cert renewal.".to_string(),
                    },
                ],
                provider: None,
                model: None,
                stop_reason: None,
                usage: None,
                error_message: None,
            },
        )
        .unwrap();
    store
        .append_entry(
            &s1,
            None,
            None,
            EntryPayload::Compaction {
                summary: "Compacted summary mentioning aurora_policy".to_string(),
                kept_from_entry_id: None,
                tokens_before: 1000,
            },
        )
        .unwrap();

    // Not indexed: tool_result, system_update, custom, model_change.
    store
        .append_entry(
            &s1,
            None,
            None,
            EntryPayload::ToolResult {
                tool_call_id: "tc1".to_string(),
                tool_name: "bash".to_string(),
                content: vec![ContentBlock::Text {
                    text: "noisy_tool_output_token_999".to_string(),
                }],
                is_error: false,
                duration_ms: Some(10),
                display: None,
                details: None,
                full_output_blob: None,
            },
        )
        .unwrap();
    store
        .append_entry(
            &s1,
            None,
            None,
            EntryPayload::SystemUpdate {
                section: "env".to_string(),
                content: "noisy_system_update_token_888".to_string(),
            },
        )
        .unwrap();
    store
        .append_entry(
            &s1,
            None,
            None,
            EntryPayload::Custom {
                custom_type: "note".to_string(),
                content: vec![ContentBlock::Text {
                    text: "noisy_custom_token_777".to_string(),
                }],
                display: true,
                details: None,
            },
        )
        .unwrap();

    assert_eq!(store.search_entries("nebula_cert", 10).unwrap().len(), 2);
    assert_eq!(store.search_entries("aurora_policy", 10).unwrap().len(), 1);
    assert!(store.search_entries("secret_thinking_token_xyz", 10).unwrap().is_empty());
    assert!(store.search_entries("noisy_tool_output_token_999", 10).unwrap().is_empty());
    assert!(store.search_entries("noisy_system_update_token_888", 10).unwrap().is_empty());
    assert!(store.search_entries("noisy_custom_token_777", 10).unwrap().is_empty());

    // Title updates sync sessions_fts.
    store
        .update_session_title(&s1, "Renamed Title Helios")
        .unwrap();
    let title_hits = store
        .search_sessions(&SessionSearchQuery {
            query: "Helios".to_string(),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(title_hits.len(), 1);
    assert!(title_hits[0].title_matched);
    assert!(
        store
            .search_sessions(&SessionSearchQuery {
                query: "Original Title Alpha".to_string(),
                ..Default::default()
            })
            .unwrap()
            .is_empty()
    );

    // Simulate a legacy v4 DB with polluted entries_fts and empty sessions_fts.
    {
        let conn = store.lock_conn().unwrap();
        conn.execute(
            "INSERT INTO entries_fts (entry_id, session_id, content) VALUES ('polluted', ?1, 'noisy_tool_output_token_999')",
            rusqlite::params![s1.as_str()],
        )
        .unwrap();
        conn.execute("DELETE FROM sessions_fts", []).unwrap();
        conn.execute(
            "UPDATE kv_state SET value = '4' WHERE key = 'schema_version'",
            [],
        )
        .unwrap();
    }
    drop(store);

    // Re-opening migrates v4 -> v5 and rebuilds both FTS indexes cleanly.
    let migrated = DoorStore::open(db_path, blobs_dir).expect("reopen migrate v5");
    assert_eq!(
        migrated.get_kv("schema_version").unwrap(),
        Some(schema::SCHEMA_VERSION.to_string())
    );
    assert!(
        migrated
            .search_entries("noisy_tool_output_token_999", 10)
            .unwrap()
            .is_empty()
    );
    assert_eq!(migrated.search_entries("nebula_cert", 10).unwrap().len(), 2);
    let rebuilt_title_hits = migrated
        .search_sessions(&SessionSearchQuery {
            query: "Helios".to_string(),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(rebuilt_title_hits.len(), 1);

    // Deleting a session cleans both entries_fts and sessions_fts.
    assert!(migrated.delete_session(&s1).unwrap());
    assert!(migrated.search_entries("nebula_cert", 10).unwrap().is_empty());
    assert!(
        migrated
            .search_sessions(&SessionSearchQuery {
                query: "Helios".to_string(),
                ..Default::default()
            })
            .unwrap()
            .is_empty()
    );
}

#[test]
fn search_sessions_filters_and_grouping() {
    let dir = TempDir::new("search-sessions");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    let mut r1 = NewSessionRecord::new("/home/dev/app", "magpie", "m1");
    r1.title = "Active App Cache Fix".to_string();
    let s_active = store.create_session(r1).unwrap().id;

    let mut r2 = NewSessionRecord::new("/home/dev/app/sub", "magpie", "m1");
    r2.title = "Archived Subdir Quasar".to_string();
    let s_archived = store.create_session(r2).unwrap().id;
    store
        .update_session_lifecycle(&s_archived, SessionLifecycle::Archived, Some("done"))
        .unwrap();

    let mut r3 = NewSessionRecord::new("/home/dev/app-old", "magpie", "m1");
    r3.title = "Sibling Prefix Dir".to_string();
    let s_sibling = store.create_session(r3).unwrap().id;

    let mut r_sub = NewSessionRecord::new("/home/dev/app", "magpie", "m1");
    r_sub.parent_session_id = Some(s_active.clone());
    r_sub.title = "Subagent Worker".to_string();
    let s_sub = store.create_session(r_sub).unwrap().id;

    store
        .append_entry(&s_active, None, None, user_payload("quasar-router config first"))
        .unwrap();
    store
        .append_entry(&s_active, None, None, assistant_payload("quasar-router config second"))
        .unwrap();
    store
        .append_entry(&s_active, None, None, assistant_payload("quasar-router config third"))
        .unwrap();
    store
        .append_entry(&s_archived, None, None, user_payload("quasar-router archived note"))
        .unwrap();
    store
        .append_entry(&s_sibling, None, None, user_payload("quasar-router in app-old"))
        .unwrap();
    store
        .append_entry(&s_sub, None, None, user_payload("quasar-router in subagent"))
        .unwrap();

    // Default query (hyphenated triggers safe fallback): includes archived, excludes subagents,
    // groups snippets per session (max 2).
    let hits = store
        .search_sessions(&SessionSearchQuery {
            query: "quasar-router".to_string(),
            exclude_session_id: Some(s_active.clone()),
            cwd_prefix: Some("/home/dev/app".to_string()),
            include_archived: true,
            include_subagents: false,
            limit: 8,
            snippets_per_session: 2,
            ..Default::default()
        })
        .unwrap();
    // Should match ONLY s_archived (/home/dev/app/sub); s_active excluded, s_sibling (/app-old) excluded, s_sub excluded.
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].session_id, s_archived);
    assert!(!hits[0].snippets.is_empty());

    // Without exclude_session_id, s_active gets capped at 2 snippets.
    let all_app = store
        .search_sessions(&SessionSearchQuery {
            query: "quasar-router".to_string(),
            cwd_prefix: Some("/home/dev/app/".to_string()),
            include_archived: false,
            include_subagents: false,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(all_app.len(), 1);
    assert_eq!(all_app[0].session_id, s_active);
    assert_eq!(all_app[0].snippets.len(), 2);

    // With include_subagents = true, subagent session is included.
    let with_sub = store
        .search_sessions(&SessionSearchQuery {
            query: "quasar-router".to_string(),
            cwd_prefix: Some("/home/dev/app".to_string()),
            include_archived: false,
            include_subagents: true,
            ..Default::default()
        })
        .unwrap();
    assert_eq!(with_sub.len(), 2);
}

#[test]
fn get_session_dialogue_window_skips_non_dialogue_and_respects_bounds() {
    let dir = TempDir::new("dialogue-window");
    let store = DoorStore::open_in_memory(dir.path().join("blobs")).expect("open");

    let mut rec = NewSessionRecord::new("/tmp/repo", "magpie", "m1");
    rec.title = "Dialogue Window Test".to_string();
    let sid = store.create_session(rec).unwrap().id;

    // seq 1: user
    store.append_entry(&sid, None, None, user_payload("Q1")).unwrap();
    // seq 2: thinking-only assistant (skipped)
    store
        .append_entry(
            &sid,
            None,
            None,
            EntryPayload::Assistant {
                content: vec![ContentBlock::Thinking {
                    thinking: "internal".to_string(),
                    signature: None,
                    redacted: false,
                    duration_ms: None,
                }],
                provider: None,
                model: None,
                stop_reason: None,
                usage: None,
                error_message: None,
            },
        )
        .unwrap();
    // seq 3: tool_result (skipped)
    store
        .append_entry(
            &sid,
            None,
            None,
            EntryPayload::ToolResult {
                tool_call_id: "tc1".to_string(),
                tool_name: "bash".to_string(),
                content: vec![ContentBlock::Text {
                    text: "huge output".to_string(),
                }],
                is_error: false,
                duration_ms: None,
                display: None,
                details: None,
                full_output_blob: None,
            },
        )
        .unwrap();
    // seq 4: assistant text
    store.append_entry(&sid, None, None, assistant_payload("A1")).unwrap();
    // seq 5: user
    store.append_entry(&sid, None, None, user_payload("Q2")).unwrap();
    // seq 6: assistant text
    store.append_entry(&sid, None, None, assistant_payload("A2")).unwrap();
    // seq 7: user
    store.append_entry(&sid, None, None, user_payload("Q3")).unwrap();
    // seq 8: assistant text
    store.append_entry(&sid, None, None, assistant_payload("A3")).unwrap();

    // Default tail mode (limit=3) -> A2, Q3, A3
    let tail = store.get_session_dialogue_window(&sid, None, None, 3).unwrap();
    assert_eq!(
        tail.entries.iter().map(|e| e.text.as_str()).collect::<Vec<_>>(),
        vec!["A2", "Q3", "A3"]
    );
    assert!(tail.has_earlier);
    assert!(!tail.has_later);

    // around_seq = 5 (Q2), limit = 3 -> A1 (seq 4), Q2 (seq 5), A2 (seq 6)
    let around = store.get_session_dialogue_window(&sid, Some(5), None, 3).unwrap();
    assert_eq!(
        around.entries.iter().map(|e| e.text.as_str()).collect::<Vec<_>>(),
        vec!["A1", "Q2", "A2"]
    );
    assert!(around.has_earlier);
    assert!(around.has_later);

    // from_seq = 4 (A1), limit = 2 -> A1, Q2
    let from = store.get_session_dialogue_window(&sid, None, Some(4), 2).unwrap();
    assert_eq!(
        from.entries.iter().map(|e| e.text.as_str()).collect::<Vec<_>>(),
        vec!["A1", "Q2"]
    );
    assert!(from.has_earlier);
    assert!(from.has_later);
}
